import { createHash, createHmac } from 'node:crypto';

// A minimal S3 client: the requests attachment storage needs (PUT, GET,
// HEAD, DELETE), signed with AWS Signature Version 4. Works with any
// S3-compatible service. No dependency: the signature is node:crypto, the
// transport fetch.
//
//   const s3 = createS3({ endpoint, region, bucket, accessKey, secretKey, pathStyle })
//   await s3.request('PUT', key, { body, length, sha256 })   → Response
//
// Bucket addressing: virtual-hosted (bucket.host) by default; pathStyle for
// services that need /bucket/key.

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

// RFC 3986 encoding as SigV4 wants it (encodeURIComponent leaves !'()* alone).
const encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (key) => key.split('/').map(encode).join('/');

// The signature itself, apart so that it can be checked against AWS's
// published examples (tests/s3.test.js).
export function signRequest({ method, host, path, query = {}, headers = {}, payloadHash, region, accessKey, secretKey, date = new Date() }) {
  const amzDate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(all).sort();
  const canonicalQuery = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(String(query[k]))}`).join('&');
  const canonical = [method, path, canonicalQuery, names.map((n) => `${n}:${all[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  let key = hmac(`AWS4${secretKey}`, day);
  for (const part of [region, 's3', 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return {
    headers: { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
    canonicalQuery,
    signature,
  };
}

export function createS3({ endpoint, region, bucket, accessKey, secretKey, pathStyle = false, timeoutMs = 60_000 }) {
  if (!endpoint || !bucket || !accessKey || !secretKey) throw new Error('S3 needs S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY');
  const base = new URL(endpoint);
  const host = pathStyle ? base.host : `${bucket}.${base.host}`;
  const prefixPath = pathStyle ? `/${encode(bucket)}` : '';

  // body: a Buffer, a string, or a readable stream / async iterable whose
  // length and SHA-256 are given (a file streamed from disk).
  async function request(method, key, { query = {}, headers = {}, body, length, sha256, signal } = {}) {
    const path = `${prefixPath}/${key ? encodePath(key) : ''}`;
    let payloadHash = EMPTY_SHA256;
    let send;
    if (body !== undefined && body !== null) {
      if (Buffer.isBuffer(body) || typeof body === 'string') {
        send = Buffer.from(body);
        payloadHash = sha256 || sha256Hex(send);
        headers = { ...headers, 'content-length': send.length };
      } else {
        if (!sha256 || length === undefined) throw new Error('A streamed body needs its length and SHA-256');
        send = body;
        payloadHash = sha256;
        headers = { ...headers, 'content-length': length };
      }
    }
    const signed = signRequest({ method, host, path, query, headers, payloadHash, region, accessKey, secretKey });
    const { host: _host, 'content-length': contentLength, ...sendHeaders } = signed.headers;
    if (contentLength !== undefined) sendHeaders['content-length'] = contentLength;
    const url = `${base.protocol}//${host}${path}${signed.canonicalQuery ? `?${signed.canonicalQuery}` : ''}`;
    return fetch(url, {
      method,
      headers: sendHeaders,
      body: send,
      ...(send && !Buffer.isBuffer(send) ? { duplex: 'half' } : {}),
      signal: signal || AbortSignal.timeout(timeoutMs),
    });
  }

  // An error that says which request failed and how, without the signature.
  async function failure(res, what) {
    const text = await res.text().catch(() => '');
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || '';
    return Object.assign(new Error(`S3 ${what}: ${res.status} ${code}`.trim()), { status: res.status, s3Code: code });
  }

  // Every object under a prefix (ListObjectsV2, a page at a time).
  async function* list(prefix) {
    let token = '';
    do {
      const query = { 'list-type': '2', prefix, 'max-keys': '1000', ...(token ? { 'continuation-token': token } : {}) };
      const res = await request('GET', '', { query });
      if (!res.ok) throw await failure(res, `list ${prefix}`);
      const xml = await res.text();
      for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([^<]*)<\/Key>/.exec(entry)?.[1];
        if (key) yield { key: unescapeXml(key), size: Number(/<Size>(\d+)<\/Size>/.exec(entry)?.[1] || 0) };
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unescapeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] || '') : '';
    } while (token);
  }

  return { request, list, failure, bucket, endpoint: base.origin };
}

const unescapeXml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
