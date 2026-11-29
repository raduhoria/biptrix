import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createStorage } from './storage.js';
import { createStorageHook } from './storage-hook.js';
import { appError, newId, nowIso } from './util.js';

// MIME allowlist by extension; the stored type comes from this table, never
// from the client. Inline display only for types that cannot run script.
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', log: 'text/plain', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  zip: 'application/zip', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'video/mp4', 'video/webm', 'audio/mpeg']);
// Magic numbers for the types a browser would render inline.
const MAGIC = {
  'image/png': [0x89, 0x50, 0x4e, 0x47],
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/gif': [0x47, 0x49, 0x46, 0x38],
  'application/pdf': [0x25, 0x50, 0x44, 0x46],
};

export const ALLOWED_EXTENSIONS = Object.keys(TYPES);

function cleanName(name) {
  const base = path.basename(String(name || 'file').replace(/\\/g, '/')).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').trim();
  return (base || 'file').slice(0, 180);
}

// createFiles: attachments are stored as <org>/<opaque id> (outside the
// webroot, no extension, never executed) under FILES_DIR or in a bucket
// (core/storage.js), registered in the
// attachments table and linked to a message by chat.send. Downloads check
// conversation membership on every request (spec §7.3, §15).
export function createFiles({ db, config, policies }) {
  const root = path.resolve(config.filesDir);
  const tmpDir = path.join(root, '.tmp');
  const storage = createStorage(config);
  const hook = createStorageHook({ db, config });

  function avScan(file) {
    if (!config.avScanCmd) return Promise.resolve();
    const [cmd, ...args] = config.avScanCmd.split(/\s+/);
    return new Promise((resolve, reject) => {
      execFile(cmd, [...args, file], { timeout: 120_000 }, (err) => (err ? reject(appError('invalid', 'File rejected by antivirus', { reason: 'virus' })) : resolve()));
    });
  }

  // Bytes of uploads in progress on this node, per organization: concurrent
  // uploads cannot each assume the whole remaining quota is theirs.
  const inFlight = new Map();

  async function storageUsed(orgId) {
    return (await db.get('SELECT COALESCE(SUM(size), 0) AS bytes FROM attachments WHERE org_id = ?', [orgId])).bytes;
  }

  async function upload(org, user, req) {
    const name = cleanName(decodeURIComponent(String(req.headers['x-file-name'] || 'file')));
    const ext = path.extname(name).slice(1).toLowerCase();
    const mime = TYPES[ext];
    if (!mime) throw appError('invalid', 'File type not allowed', { reason: 'type' });
    const policy = await policies.get(org.id);
    const limit = Math.min(config.maxUploadBytes, policy.max_file_mb * 1024 * 1024);
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) throw appError('invalid', 'File too large', { reason: 'size', max: Math.round(limit / 1048576) });
    // The quota is enforced on the bytes actually received (Content-Length
    // may be absent or wrong), against what is stored plus uploads already
    // running here; the final insert re-checks it atomically in the DB.
    // An organization whose space is counted by the portal has no quota of
    // its own here: the portal is asked once the size is known.
    const hooked = Boolean(await hook.externalId(org.id));
    const quota = org.storage_quota_mb * 1048576;
    const room = hooked ? Infinity : quota - (await storageUsed(org.id)) - (inFlight.get(org.id) || 0);
    if (room <= 0 || declared > room) throw appError('quota_exceeded', 'Storage quota reached', { reason: 'storage' });
    let reservation = null;

    const id = newId();
    const key = `${org.id}/${id}`;
    // Uploads in progress live in one directory, so bytes left by a crash
    // are found without walking every organization (pruneOrphans).
    const temp = path.join(tmpDir, id);
    await mkdir(tmpDir, { recursive: true });
    const hash = createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    const reserve = (n) => inFlight.set(org.id, Math.max(0, (inFlight.get(org.id) || 0) + n));
    const meter = new Transform({
      transform(chunk, enc, cb) {
        size += chunk.length;
        reserve(chunk.length);
        if (size > limit) return cb(appError('invalid', 'File too large', { reason: 'size', max: Math.round(limit / 1048576) }));
        if (size > room) return cb(appError('quota_exceeded', 'Storage quota reached', { reason: 'storage' }));
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16)]);
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    // The row is registered before the bytes move into place: every file
    // under its final name has a row, so it is always counted and always
    // reaches the deletion queue. Any failure removes what was created; a
    // crash leaves at most a row without a message (pruned after a day,
    // its key queued) and a temp file (swept by pruneOrphans).
    try {
      await pipeline(req, meter, createWriteStream(temp, { flags: 'wx', mode: 0o640 }));
      if (!size) throw appError('invalid', 'Empty file');
      const magic = MAGIC[mime];
      if (magic && !magic.every((b, i) => head[i] === b)) throw appError('invalid', 'File content does not match its type', { reason: 'type' });
      await avScan(temp);
      const sha256 = hash.digest('hex');
      if (hooked) ({ reservation } = await hook.reserve(org.id, size));
      // Atomic quota check across nodes: the row is only inserted if it
      // still fits; otherwise the upload is refused.
      const fits = hooked ? '(? = ? AND ? > 0)' : `(SELECT COALESCE(SUM(size), 0) FROM attachments WHERE org_id = ?) + ? <= (SELECT storage_quota_mb * 1048576 FROM organizations WHERE id = ?)`;
      const [inserted] = await db.batch([
        [`INSERT INTO attachments (id, org_id, uploader_id, name, mime, size, sha256, storage_key, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${fits}`, [id, org.id, user.id, name, mime, size, sha256, key, nowIso(), ...(hooked ? [org.id, org.id, size] : [org.id, size, org.id])]],
        [
          `INSERT INTO usage_counters (org_id, period, metric, value) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM attachments WHERE id = ?)
           ON CONFLICT(org_id, period, metric) DO UPDATE SET value = value + excluded.value`,
          [org.id, nowIso().slice(0, 7), 'upload_bytes', size, id],
        ],
      ]);
      if (!inserted.changes) throw appError('quota_exceeded', 'Storage quota reached', { reason: 'storage' });
      try {
        await storage.put(key, temp, { size, sha256 });
      } catch (err) {
        await db.run('DELETE FROM attachments WHERE id = ?', [id]).catch(() => {});
        throw err;
      }
    } catch (err) {
      await unlink(temp).catch(() => {});
      throw err;
    } finally {
      reserve(-size);
      // The portal is told the new total (and may drop the reservation), also
      // when the upload failed after it had kept space aside.
      if (hooked) await hook.report(org.id, reservation);
    }
    return { id, name, mime, size };
  }

  // Download: the file's message must be in a conversation the user belongs
  // to (or, before sending, the uploader is the user) and not deleted.
  async function send(org, user, fileId, res, { download = false } = {}) {
    const file = await db.get(
      `SELECT a.* FROM attachments a LEFT JOIN messages m ON m.id = a.message_id
       WHERE a.id = ? AND a.org_id = ? AND (
         (a.message_id IS NULL AND a.uploader_id = ?)
         OR (m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = a.conversation_id AND cm.user_id = ?)))`,
      [fileId, org.id, user.id, user.id]
    );
    if (!file) throw appError('not_found', 'File not found');
    const content = await storage.open(file.storage_key);
    if (!content) throw appError('not_found', 'File not found');
    const inline = !download && INLINE.has(file.mime);
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Length', file.size);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    await pipeline(content, res);
  }

  // Uploads never attached to a message are dropped after a day (their bytes
  // go through the deletion queue like every other removed attachment).
  // Temp files older than a day belong to uploads that died midway.
  async function pruneOrphans() {
    const cutoff = new Date(Date.now() - 86400_000).toISOString();
    await db.run('DELETE FROM attachments WHERE message_id IS NULL AND created_at < ?', [cutoff]);
    for (const name of await readdir(tmpDir).catch(() => [])) {
      const full = path.join(tmpDir, name);
      const info = await stat(full).catch(() => null);
      if (info && info.mtimeMs < Date.now() - 86400_000) await unlink(full).catch(() => {});
    }
  }

  // Deletion queue (file_deletions, filled by a trigger on attachments):
  // remove the bytes, then clear the entry. A removal that failed for another
  // reason than "already gone" stays queued for the next run.
  async function processDeletions() {
    const rows = await db.all('SELECT storage_key FROM file_deletions ORDER BY created_at LIMIT 1000');
    const orgs = new Set();
    for (const { storage_key: key } of rows) {
      if (!(await storage.remove(key))) continue;
      await db.run('DELETE FROM file_deletions WHERE storage_key = ?', [key]);
      orgs.add(String(key).split('/')[0]);
    }
    // Space given back: the portal hears the organizations' new totals.
    for (const orgId of orgs) await hook.report(orgId);
    return rows.length;
  }

  return { upload, send, storageUsed, pruneOrphans, processDeletions, reportStorage: hook.reportAll };
}
