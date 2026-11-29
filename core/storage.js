import { createReadStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createS3 } from './s3.js';

// Where attachment bytes are kept (core/files.js decides who may read them).
// One interface, two places:
//
//   put(key, file, { size, sha256 })  the finished upload (a temp file on this
//                                     node) becomes the object `key`
//   open(key)                         → a readable stream, or null if it is gone
//   remove(key)                       → true once the object is gone (also if
//                                       it was not there)
//
// "local" (default): files under FILES_DIR, as before. "s3": a bucket, so
// that several nodes serve the same attachments and none of them holds the
// only copy (FILES_BACKEND=s3 and S3_*). Keys are "<org>/<opaque id>".
const KEY = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/;

export function createStorage(config) {
  return config.files?.backend === 's3' ? s3Storage(config.files.s3) : localStorage(path.resolve(config.filesDir));
}

function localStorage(root) {
  const fileOf = (key) => {
    const full = path.resolve(root, String(key));
    return full.startsWith(root + path.sep) ? full : null;
  };
  return {
    backend: 'local',
    async put(key, file) {
      const target = fileOf(key);
      if (!target) throw new Error('Bad storage key');
      await mkdir(path.dirname(target), { recursive: true });
      await rename(file, target);
    },
    async open(key) {
      const full = fileOf(key);
      if (!full || !(await stat(full).catch(() => null))) return null;
      return createReadStream(full);
    },
    async remove(key) {
      const full = fileOf(key);
      if (!full) return true;
      try {
        await unlink(full);
      } catch (err) {
        if (err.code !== 'ENOENT') return false;
      }
      return true;
    },
  };
}

function s3Storage({ prefix = '', ...settings }) {
  const s3 = createS3(settings);
  const base = prefix ? `${String(prefix).replace(/^\/+|\/+$/g, '')}/` : '';
  const name = (key) => (KEY.test(String(key)) ? `${base}${key}` : null);
  return {
    backend: 's3',
    // The request is signed with the content's SHA-256: the service refuses
    // bytes that are not the ones that were checked here.
    async put(key, file, { size, sha256 }) {
      const object = name(key);
      if (!object) throw new Error('Bad storage key');
      const res = await s3.request('PUT', object, { body: createReadStream(file), length: size, sha256 });
      if (!res.ok) throw await s3.failure(res, 'put');
      await res.arrayBuffer();
      await unlink(file).catch(() => {});
    },
    async open(key) {
      const object = name(key);
      if (!object) return null;
      const res = await s3.request('GET', object);
      if (res.status === 404) {
        await res.arrayBuffer();
        return null;
      }
      if (!res.ok) throw await s3.failure(res, 'get');
      return Readable.fromWeb(res.body);
    },
    async remove(key) {
      const object = name(key);
      if (!object) return true;
      const res = await s3.request('DELETE', object).catch(() => null);
      if (!res) return false;
      await res.arrayBuffer().catch(() => {});
      return res.ok || res.status === 404;
    },
  };
}
