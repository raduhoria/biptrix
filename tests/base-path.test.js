import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { client, socket, startApp } from './helpers.js';

// Served under a path of another site (BASE_PATH=/chat, behind a portal's
// proxy): every link, redirect, cookie, socket and the installed app carry
// the path; nothing outside it answers.
describe('served under a base path', () => {
  let app;
  let org;
  let root;

  before(async () => {
    app = await startApp({ BASE_PATH: '/chat/' });
    app.config.appUrl = `${app.base}/chat`;
    org = await app.org('Acme');
    await app.user(org, { email: 'ana@acme.ro', role: 'owner' });
    root = `${app.base}/chat`;
  });
  after(() => app.stop());

  test('pages link, load and redirect under the path', async () => {
    const c = client(root);
    const login = await c.get('/login');
    assert.equal(login.status, 200);
    assert.match(login.text, /<meta name="base-path" content="\/chat">/);
    assert.match(login.text, /href="\/chat\/vendor\/bootstrap\/bootstrap\.min\.css"/);
    assert.match(login.text, /action="\/chat\//);
    assert.doesNotMatch(login.text, /(?:href|src|action)="\/(?!chat\/|\/)/);
    // The bare path is the app's root; a page that needs a session goes to the sign-in.
    assert.equal((await c.get('')).location, '/chat/login');
    assert.match((await c.get(`/o/${org.slug}`)).location, /^\/chat\/login\?next=/);
    // Outside the path: not ours.
    assert.equal((await client(app.base).get('/login')).status, 404);
  });

  test('the session cookie is for the path, and the app works behind it', async () => {
    const c = client(root);
    const res = await c.login('ana@acme.ro');
    assert.match(res.location, /^\/chat\//);
    const raw = await fetch(`${root}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: app.base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'email=ana%40acme.ro&password=Parola12345&next=%2F' });
    // Its own name (the portal on the same host has a "sid" of its own), for
    // the path only.
    assert.ok(raw.headers.getSetCookie().some((cookie) => /^btx_sid=[^;]+;.*Path=\/chat(;|$)/.test(cookie)));
    // A portal's cookie of the same host next to it changes nothing.
    c.jar.set('sid', 'cookie-of-the-portal');
    const home = await c.get(`/o/${org.slug}`);
    assert.equal(home.status, 200);
    assert.equal((await c.get(`/api/o/${org.slug}/bootstrap`)).status, 200);
    // The socket is reached under the path too.
    const ws = socket(root, `/ws?org=${org.slug}`, c, { origin: app.base });
    await ws.opened;
    ws.ws.close();
    // Its installed app is the path, not the whole host.
    const manifest = JSON.parse((await c.get('/manifest.webmanifest')).text);
    assert.deepEqual([manifest.start_url, manifest.scope, manifest.icons[0].src], ['/chat/', '/chat/', '/chat/img/icon-192.png']);
  });
});
