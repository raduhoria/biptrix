import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { client, startApp } from './helpers.js';

// Another product owns the accounts: it provisions organizations and
// members by its own ids and signs its users in with one-time links.
const KEY = 'k'.repeat(40);

describe('provisioning by another product', () => {
  let app;
  const call = (method, path, body, key = KEY) =>
    fetch(`${app.base}${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));

  before(async () => {
    app = await startApp({ PROVISION_SECRET: KEY, EXTERNAL_LOGIN_URL: '/api/chat/open', PORTAL_URL: '/', PORTAL_NAME: 'Portal' });
  });
  after(() => app.stop());

  test('the key is required', async () => {
    assert.equal((await call('PUT', '/api/provision/orgs/c1', { name: 'X' }, 'gresit'.repeat(8))).status, 401);
    const off = await startApp();
    const res = await fetch(`${off.base}/api/provision/orgs/c1`, { method: 'PUT', headers: { Authorization: `Bearer ${KEY}` } });
    assert.equal(res.status, 404);
    await off.stop();
  });

  test('organizations and members, created once, updated by the same calls', async () => {
    const first = await call('PUT', '/api/provision/orgs/company-1', { name: 'Demo SRL', maxMembers: 3 });
    assert.equal(first.status, 200);
    const again = await call('PUT', '/api/provision/orgs/company-1', { name: 'Demo SRL nou' });
    assert.equal(again.data.org.id, first.data.org.id);
    assert.equal(again.data.org.name, 'Demo SRL nou');
    assert.equal(again.data.org.maxMembers, 3);

    const ana = await call('PUT', '/api/provision/orgs/company-1/members/user-ana', { email: 'Ana@Demo.example', name: 'Ana Pop', role: 'owner' });
    assert.equal(ana.status, 200);
    assert.equal(ana.data.member.email, 'ana@demo.example');
    const same = await call('PUT', '/api/provision/orgs/company-1/members/user-ana', { email: 'ana@demo.example', name: 'Ana Popescu', role: 'admin' });
    assert.equal(same.data.member.id, ana.data.member.id);
    assert.equal((await app.services.users.byId(ana.data.member.id)).name, 'Ana Popescu');
    // The member limit holds.
    await call('PUT', '/api/provision/orgs/company-1/members/user-2', { email: 'doi@demo.example' });
    await call('PUT', '/api/provision/orgs/company-1/members/user-3', { email: 'trei@demo.example' });
    assert.equal((await call('PUT', '/api/provision/orgs/company-1/members/user-4', { email: 'patru@demo.example' })).data.error.code, 'quota_exceeded');
    assert.equal((await call('PUT', '/api/provision/orgs/company-1/members/user-x', { email: 'nu-e-adresa' })).status, 400);
  });

  test('an account that signs in on its own here is not taken over', async () => {
    await app.user(null, { email: 'are-parola@demo.example' });
    const op = await app.user(null, { email: 'operator@demo.example' });
    await app.db.run("UPDATE users SET platform_role = 'operator', password_hash = NULL WHERE id = ?", [op.id]);
    for (const email of ['are-parola@demo.example', 'operator@demo.example']) {
      const res = await call('PUT', '/api/provision/orgs/company-1/members/user-taken', { email });
      assert.equal(res.status, 409);
      assert.equal(res.data.error.details.reason, 'account_exists');
    }
    assert.equal(await app.db.get("SELECT 1 AS ok FROM external_ids WHERE external_id = 'user-taken'"), undefined);
  });

  test('a one-time sign-in link, bound to the portal session; signing out there ends it here', async () => {
    const { data } = await call('POST', '/api/provision/orgs/company-1/members/user-ana/sign-in', { link: 'portal-session-1' });
    assert.match(data.path, /^\/sso\//);
    const c = client(app.base);
    const opened = await c.get(data.path);
    assert.equal(opened.status, 303);
    assert.match(opened.location, /^\/o\//);
    assert.equal((await c.get(opened.location)).status, 200);
    // Used once.
    assert.equal((await client(app.base).get(data.path)).location, '/login');
    // The portal signs out: the session here ends too.
    assert.equal((await call('POST', '/api/provision/sessions/revoke', { link: 'portal-session-1' })).data.ended, 1);
    assert.equal((await c.get(opened.location)).status, 303);
  });

  test('suspended, removed, and their sign-in sent to the portal', async () => {
    const { data } = await call('POST', '/api/provision/orgs/company-1/members/user-2/sign-in', { next: '/account' });
    const c = client(app.base);
    assert.equal((await c.get(data.path)).location, '/account');
    assert.equal((await c.get('/account')).status, 200);
    await call('PUT', '/api/provision/orgs/company-1/members/user-2', { email: 'doi@demo.example', status: 'suspended' });
    assert.equal((await c.get('/account')).status, 303);
    assert.equal((await call('POST', '/api/provision/orgs/company-1/members/user-2/sign-in', {})).status, 404);
    // Removed from the organization: no more sign-in to it.
    await call('PUT', '/api/provision/orgs/company-1/members/user-2', { email: 'doi@demo.example', status: 'active' });
    await call('DELETE', '/api/provision/orgs/company-1/members/user-2');
    assert.equal((await call('POST', '/api/provision/orgs/company-1/members/user-2/sign-in', {})).status, 404);
    // Sign-in is the portal's; the operator still has /login?local=1.
    const login = await client(app.base).get('/login?next=/o/demo-srl');
    assert.equal(login.location, '/api/chat/open?next=%2Fo%2Fdemo-srl');
    assert.equal((await client(app.base).get('/login?local=1')).status, 200);
    // The app's root sends people to the portal's sign-in too.
    assert.equal((await client(app.base).get('/')).location, '/login');
    // The way back to the portal, untouched by any base path.
    assert.equal((await client(app.base).get('/portal')).location, '/');
  });

  test('an online meeting for a calendar event: created, moved, cancelled; guests get their own link', async () => {
    await call('PUT', '/api/provision/orgs/company-1/members/user-3', { email: 'trei@demo.example', status: 'active' });
    const start = new Date(Date.now() + 86400_000).toISOString();
    const made = await call('POST', '/api/provision/orgs/company-1/members/user-ana/meetings', { title: 'Ofertă', start, durationMin: 45, members: ['trei@demo.example'], guests: [{ email: 'client@extern.ro', name: 'Client' }] });
    assert.equal(made.status, 200);
    const m = made.data.meeting;
    assert.equal(m.state, 'scheduled');
    assert.match(m.path, /^\/o\/[^/]+\/meet\//);
    assert.ok(app.mailer.sent.some((mail) => mail.to === 'client@extern.ro' && /\/join\//.test(mail.text || mail.html || '')));
    const later = new Date(Date.now() + 2 * 86400_000).toISOString();
    const moved = await call('PUT', `/api/provision/orgs/company-1/meetings/${m.id}`, { start: later, title: 'Ofertă (mutată)' });
    assert.deepEqual([moved.data.meeting.start, moved.data.meeting.title], [later, 'Ofertă (mutată)']);
    // People added later: the new guest gets a link, the one already invited not again.
    const before = app.mailer.sent.length;
    await call('PUT', `/api/provision/orgs/company-1/meetings/${m.id}`, { guests: [{ email: 'client@extern.ro' }, { email: 'nou@extern.ro', name: 'Nou' }] });
    assert.deepEqual(app.mailer.sent.slice(before).map((mail) => mail.to), ['nou@extern.ro']);
    assert.equal((await call('DELETE', `/api/provision/orgs/company-1/meetings/${m.id}`)).status, 200);
    assert.equal((await app.services.meetings.byId(m.id)).state, 'canceled');
    assert.equal((await call('PUT', `/api/provision/orgs/company-1/meetings/${m.id}`, { title: 'x' })).status, 410);
  });

  test('a suspended organization signs nobody in; deleting it removes its accounts', async () => {
    await call('PUT', '/api/provision/orgs/company-1', { status: 'suspended' });
    assert.equal((await call('POST', '/api/provision/orgs/company-1/members/user-ana/sign-in', {})).status, 403);
    const anaId = (await app.services.users.byEmail('ana@demo.example')).id;
    assert.equal((await call('DELETE', '/api/provision/orgs/company-1')).status, 200);
    assert.equal(await app.services.users.byId(anaId), undefined);
    assert.equal((await call('PUT', '/api/provision/orgs/company-1/members/user-ana', { email: 'ana@demo.example' })).status, 404);
  });
});

describe('a member\'s attachments, for the portal', () => {
  let app;
  const key = { Authorization: `Bearer ${KEY}` };
  before(async () => {
    app = await startApp({ PROVISION_SECRET: KEY, PORTAL_URL: '/', PORTAL_FILES: '1' });
  });
  after(() => app.stop());

  test('listed and read only by who is in the conversation; gone with the message', async () => {
    const put = (path, body) => fetch(`${app.base}${path}`, { method: 'PUT', headers: { ...key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const { org } = await put('/api/provision/orgs/co', { name: 'Demo SRL' });
    const ana = (await put('/api/provision/orgs/co/members/u-ana', { email: 'ana@demo.example', name: 'Ana' })).member;
    const ion = (await put('/api/provision/orgs/co/members/u-ion', { email: 'ion@demo.example', name: 'Ion' })).member;
    await put('/api/provision/orgs/co/members/u-dan', { email: 'dan@demo.example', name: 'Dan' });
    const anaUser = await app.services.users.byId(ana.id);
    const orgRow = await app.services.orgs.byId(org.id);
    const dm = await app.services.chat.openDm(orgRow, anaUser, 'member', ion.id);
    const upload = await app.services.files.upload(orgRow, anaUser, Object.assign((await import('node:stream')).Readable.from([Buffer.from('raport')]), { headers: { 'x-file-name': 'raport.txt' } }));
    const sent = await app.services.chat.send(orgRow, anaUser, { conversationId: dm.id, body: 'vezi', attachmentIds: [upload.id], clientMessageId: 'client-msg-0001' });

    const list = (user) => fetch(`${app.base}/api/provision/orgs/co/members/${user}/files`, { headers: key }).then((r) => r.json());
    const mine = await list('u-ion');
    assert.deepEqual(mine.files.map((f) => [f.name, f.size, f.conversation, f.uploader]), [['raport.txt', 6, 'Ana', 'Ana']]);
    assert.deepEqual((await list('u-dan')).files, []);
    const content = await fetch(`${app.base}/api/provision/orgs/co/members/u-ion/files/${upload.id}`, { headers: key });
    assert.equal(await content.text(), 'raport');
    assert.equal((await fetch(`${app.base}/api/provision/orgs/co/members/u-dan/files/${upload.id}`, { headers: key })).status, 404);
    assert.equal((await fetch(`${app.base}/api/provision/orgs/co/members/u-ion/files`)).status, 401);

    await app.db.run('UPDATE messages SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), sent.message?.id || sent.id]);
    assert.deepEqual((await list('u-ion')).files, []);
  });
});
