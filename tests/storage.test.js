import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EMPTY_SHA256, signRequest } from '../core/s3.js';
import { client, startApp } from './helpers.js';

// The signature against the example AWS publishes for Signature Version 4
// (Amazon S3 API reference, "GET Object"): same inputs, same signature.
test('S3 requests are signed as AWS signs them', () => {
  const signed = signRequest({
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9' }, payloadHash: EMPTY_SHA256,
    region: 'us-east-1', accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(signed.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

// A bucket in memory: it accepts a PUT only if the body is what the signed
// header says, as a real one does.
function fakeBucket() {
  const objects = new Map();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const key = decodeURIComponent(req.url.split('?')[0]);
    if (!/^AWS4-HMAC-SHA256 Credential=test-key\//.test(req.headers.authorization || '')) return res.writeHead(403).end();
    if (req.method === 'PUT') {
      if (createHash('sha256').update(body).digest('hex') !== req.headers['x-amz-content-sha256']) return res.writeHead(400).end('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
      objects.set(key, body);
      return res.writeHead(200).end();
    }
    if (req.method === 'GET') return objects.has(key) ? res.writeHead(200, { 'Content-Length': objects.get(key).length }).end(objects.get(key)) : res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
    if (req.method === 'DELETE') {
      objects.delete(key);
      return res.writeHead(204).end();
    }
    return res.writeHead(405).end();
  });
  return { server, objects };
}

describe('attachments in a bucket', () => {
  let app;
  let org;
  let c;
  let bucket;
  before(async () => {
    bucket = fakeBucket();
    await new Promise((resolve) => bucket.server.listen(0, '127.0.0.1', resolve));
    app = await startApp({
      FILES_BACKEND: 's3', S3_ENDPOINT: `http://127.0.0.1:${bucket.server.address().port}`, S3_BUCKET: 'chat', S3_PATH_STYLE: '1',
      S3_ACCESS_KEY: 'test-key', S3_SECRET_KEY: 'test-secret', S3_PREFIX: 'files',
    });
    org = await app.org('Bucket');
    await app.user(org, { email: 'ana@b.ro' });
    c = client(app.base);
    await c.login('ana@b.ro');
  });
  after(async () => {
    await app.stop();
    await new Promise((resolve) => bucket.server.close(resolve));
  });

  test('an upload goes to the bucket and nothing stays on the node; it is read back from the bucket; deleted there', async () => {
    const up = await c.post(`/api/o/${org.slug}/files`, { body: 'salut din bucket', headers: { 'X-File-Name': 'a.txt', 'Content-Type': 'application/octet-stream' } });
    assert.equal(up.status, 200);
    const row = await app.db.get('SELECT storage_key, size FROM attachments WHERE id = ?', [up.data.file.id]);
    const key = `/chat/files/${row.storage_key}`;
    assert.equal(bucket.objects.get(key).toString(), 'salut din bucket');
    assert.equal(existsSync(path.join(app.config.filesDir, org.id)), false);
    assert.deepEqual(readdirSync(path.join(app.config.filesDir, '.tmp')), []);

    const down = await c.get(`/api/o/${org.slug}/files/${up.data.file.id}`);
    assert.equal(down.status, 200);
    assert.equal(down.text, 'salut din bucket');

    // Gone from the bucket (lost there): not found, not an error page.
    const saved = bucket.objects.get(key);
    bucket.objects.delete(key);
    assert.equal((await c.get(`/api/o/${org.slug}/files/${up.data.file.id}`)).status, 404);
    bucket.objects.set(key, saved);

    // The row removed: its bytes leave the bucket through the deletion queue.
    await app.db.run('DELETE FROM attachments WHERE id = ?', [up.data.file.id]);
    assert.equal(await app.services.files.processDeletions(), 1);
    assert.equal(bucket.objects.has(key), false);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_deletions')).n, 0);
  });

  test('the bucket refusing an upload leaves no row and no bytes', async () => {
    bucket.server.removeAllListeners('request');
    bucket.server.on('request', (req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(500).end('<Error><Code>InternalError</Code></Error>'));
    });
    const up = await c.post(`/api/o/${org.slug}/files`, { body: 'nu ajunge', headers: { 'X-File-Name': 'b.txt', 'Content-Type': 'application/octet-stream' } });
    assert.equal(up.status, 500);
    assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM attachments WHERE name = 'b.txt'")).n, 0);
    assert.deepEqual(readdirSync(path.join(app.config.filesDir, '.tmp')), []);
  });
});
