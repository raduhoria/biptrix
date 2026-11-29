import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { client, startApp } from './helpers.js';

const KEY = 'cheie-de-provizionare-de-test-0123456789';

// The portal's side of the hook: it holds the space (here 30 bytes).
function fakePortal() {
  const state = { limit: 30, total: 0, reserved: new Map(), calls: [], down: false };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (state.down) return res.writeHead(500).end();
    if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end();
    const body = JSON.parse(Buffer.concat(chunks).toString());
    state.calls.push(body);
    const held = [...state.reserved.values()].reduce((a, b) => a + b, 0);
    if (body.add !== undefined) {
      if (state.total + held + body.add > state.limit) return res.writeHead(409, { 'Content-Type': 'application/json' }).end('{"error":{"code":"quota_exceeded"}}');
      const id = `r${state.calls.length}`;
      state.reserved.set(id, body.add);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ reservation: id }));
    }
    state.total = body.total;
    state.reserved.delete(body.reservation);
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  return { server, state };
}

describe('space counted by the portal', () => {
  let app;
  let portal;
  let org;
  let c;
  const upload = (text, name = 'a.txt') => c.post(`/api/o/${org.slug}/files`, { body: text, headers: { 'X-File-Name': name, 'Content-Type': 'application/octet-stream' } });
  before(async () => {
    portal = fakePortal();
    await new Promise((resolve) => portal.server.listen(0, '127.0.0.1', resolve));
    app = await startApp({ PROVISION_SECRET: KEY, STORAGE_HOOK_URL: `http://127.0.0.1:${portal.server.address().port}/hook` });
    const made = await fetch(`${app.base}/api/provision/orgs/company-1`, { method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Demo SRL', storageQuotaMb: 0 }) });
    org = (await made.json()).org;
    await app.user(org, { email: 'ana@demo.example' });
    c = client(app.base);
    await c.login('ana@demo.example');
  });
  after(async () => {
    await app.stop();
    await new Promise((resolve) => portal.server.close(resolve));
  });

  test('an upload asks the portal for space, then tells it the total; without space it is refused', async () => {
    const first = await upload('0123456789');
    assert.equal(first.status, 200);
    assert.deepEqual(portal.state.calls, [{ org: 'company-1', add: 10 }, { org: 'company-1', total: 10, reservation: 'r1' }]);
    assert.equal(portal.state.reserved.size, 0);
    await upload('0123456789', 'b.txt');
    assert.equal(portal.state.total, 20);
    // 15 more do not fit in 30: refused by the portal, nothing kept here.
    const big = await upload('0123456789abcde', 'c.txt');
    assert.equal(big.status, 403);
    assert.equal(big.data.error.details.reason, 'storage');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM attachments')).n, 2);
    assert.equal(portal.state.total, 20);
  });

  test('space given back when files are deleted; the portal away: uploads wait, nothing is accepted uncounted', async () => {
    const row = await app.db.get('SELECT id FROM attachments LIMIT 1');
    await app.db.run('DELETE FROM attachments WHERE id = ?', [row.id]);
    await app.services.files.processDeletions();
    assert.equal(portal.state.total, 10);
    portal.state.down = true;
    const res = await upload('abc', 'd.txt');
    assert.equal(res.status, 503);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM attachments')).n, 1);
    portal.state.down = false;
    // A report that was lost is made good by the next round.
    portal.state.total = 999;
    assert.equal(await app.services.files.reportStorage(), 1);
    assert.equal(portal.state.total, 10);
  });

  test('an organization that was not provisioned keeps its own quota and never calls the portal', async () => {
    const own = await app.org('Separate');
    await app.user(own, { email: 'ion@own.example' });
    const d = client(app.base);
    await d.login('ion@own.example');
    const before = portal.state.calls.length;
    assert.equal((await d.post(`/api/o/${own.slug}/files`, { body: 'local', headers: { 'X-File-Name': 'e.txt', 'Content-Type': 'application/octet-stream' } })).status, 200);
    assert.equal(portal.state.calls.length, before);
  });
});
