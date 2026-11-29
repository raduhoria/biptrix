import { timingSafeEqual } from 'node:crypto';
import { createTranslator } from '../core/i18n.js';
import { readJson } from '../core/router.js';
import { appError, nowIso } from '../core/util.js';
import { meetingMail } from './meetings.js';

// /api/provision: the product that owns the accounts (config.provisionSecret
// set) creates organizations and members and signs its users in
// (core/provision.js). Server to server, with the key in Authorization:
// Bearer <key>; without the key configured none of it exists.
//
//   PUT    /api/provision/orgs/:org                        { name, status, plan, maxMembers, storageQuotaMb }
//   DELETE /api/provision/orgs/:org
//   PUT    /api/provision/orgs/:org/members/:user          { email, name, role, status, locale }
//   DELETE /api/provision/orgs/:org/members/:user
//   POST   /api/provision/orgs/:org/members/:user/sign-in  { next, link } → { url }
//   POST   /api/provision/sessions/revoke                  { link } → { ended }
//   POST   /api/provision/orgs/:org/members/:user/meetings { title, start, durationMin, members: [e-mail], guests: [{ email, name }] }
//   PUT    /api/provision/orgs/:org/meetings/:id           { title, start, durationMin, members, guests }
//   DELETE /api/provision/orgs/:org/meetings/:id
//
// A meeting made this way (an online meeting added to a calendar event):
// the member is its host, colleagues among `members` may join it, and each
// guest gets their own link by e-mail from here (the calendar's invitation
// cannot carry one per person).
//
// GET /sso/:token is the one-time link itself, opened by the browser.
export function registerProvisionRoutes(router, { provision, auth, config, meetings, rooms, mailer, users, db, policies, files }) {
  const { sendGuestInvites } = meetingMail({ mailer, config, users });
  const key = Buffer.from(config.provisionSecret || '');

  function requireKey(req, res, next) {
    if (!key.length) throw appError('not_found', 'Not found');
    const given = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (given.length !== key.length || !timingSafeEqual(given, key)) throw appError('unauthorized', 'Wrong provisioning key');
    next();
  }

  router.put('/api/provision/orgs/:org', requireKey, async (req, res) => {
    res.json({ org: await provision.putOrg(req.params.org, await readJson(req)) });
  });

  router.delete('/api/provision/orgs/:org', requireKey, async (req, res) => {
    await provision.deleteOrg(req.params.org);
    res.json({ ok: true });
  });

  router.put('/api/provision/orgs/:org/members/:user', requireKey, async (req, res) => {
    res.json({ member: await provision.putMember(req.params.org, req.params.user, await readJson(req)) });
  });

  router.delete('/api/provision/orgs/:org/members/:user', requireKey, async (req, res) => {
    await provision.deleteMember(req.params.org, req.params.user);
    res.json({ ok: true });
  });

  router.post('/api/provision/orgs/:org/members/:user/sign-in', requireKey, async (req, res) => {
    const body = await readJson(req);
    res.json(await provision.signInLink(req.params.org, req.params.user, { next: body.next, link: body.link }));
  });

  // The attachments a member can see, and one of them, for a portal that
  // shows them among the user's files. Access is decided here, as for the
  // member in the chat itself.
  router.get('/api/provision/orgs/:org/members/:user/files', requireKey, async (req, res) => {
    res.json({ files: await provision.memberFiles(req.params.org, req.params.user, { limit: req.query.limit }) });
  });
  router.get('/api/provision/orgs/:org/members/:user/files/:id', requireKey, async (req, res) => {
    const { org, user } = await provision.memberFor(req.params.org, req.params.user);
    await files.send(org, user, req.params.id, res, { download: true });
  });

  router.post('/api/provision/sessions/revoke', requireKey, async (req, res) => {
    res.json({ ended: await provision.revokeLink((await readJson(req)).link) });
  });

  const meetingJson = (org, m) => ({ id: m.id, title: m.title, start: m.scheduled_at, durationMin: m.duration_min, state: m.state, url: `${config.appUrl}/o/${org.slug}/meet/${m.id}`, path: `${config.basePath || ''}/o/${org.slug}/meet/${m.id}` });

  router.post('/api/provision/orgs/:org/members/:user/meetings', requireKey, async (req, res) => {
    const body = await readJson(req);
    const { org, user, role } = await provision.memberFor(req.params.org, req.params.user);
    const colleagues = [];
    for (const email of Array.isArray(body.members) ? body.members.slice(0, 200) : []) {
      const u = await users.byEmail(email);
      if (u && (await db.get("SELECT 1 AS ok FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [org.id, u.id]))) colleagues.push(u.id);
    }
    const { meeting, guestTokens } = await meetings.create(org, user, role, {
      title: body.title,
      scheduledAt: body.start || '',
      durationMin: body.durationMin,
      userIds: colleagues,
      guests: Array.isArray(body.guests) ? body.guests.slice(0, 200) : [],
    });
    sendGuestInvites(createTranslator(user.locale || 'en'), org, meeting, user, guestTokens);
    res.json({ meeting: meetingJson(org, meeting) });
  });

  async function provisionedMeeting(req) {
    const org = await provision.orgFor(req.params.org);
    const meeting = await meetings.requireMeeting(org, req.params.id);
    return { org, meeting };
  }

  // Moved or renamed in the calendar: the same meeting, same links. People
  // added to the event are added to it (colleagues: access; guests: their
  // own link by e-mail, once each).
  router.put('/api/provision/orgs/:org/meetings/:id', requireKey, async (req, res) => {
    const body = await readJson(req);
    const { org, meeting } = await provisionedMeeting(req);
    if (!meetings.isOpen(meeting)) throw appError('expired', 'Meeting ended');
    const start = body.start ? new Date(body.start) : new Date(meeting.scheduled_at);
    if (Number.isNaN(start.getTime())) throw appError('invalid', 'Invalid start time', { field: 'start' });
    const duration = Math.min(Math.max(Number(body.durationMin) || meeting.duration_min, 5), (await policies.get(org.id)).max_meeting_minutes);
    const title = body.title === undefined ? meeting.title : String(body.title || '').trim().slice(0, 120) || meeting.title;
    const policy = await policies.get(org.id);
    const expires = new Date(Math.max(start.getTime(), Date.now()) + (duration + policy.max_meeting_minutes) * 60_000).toISOString();
    await db.run(
      "UPDATE meetings SET title = ?, scheduled_at = ?, duration_min = ?, expires_at = ?, state = CASE WHEN state = 'scheduled' AND ? <= ? THEN 'open' ELSE state END WHERE id = ?",
      [title, start.toISOString(), duration, expires, start.toISOString(), new Date(Date.now() + 5 * 60_000).toISOString(), meeting.id]
    );
    await db.run('UPDATE meeting_invitations SET expires_at = ? WHERE meeting_id = ? AND revoked_at IS NULL AND user_id IS NOT NULL', [expires, meeting.id]);
    const current = await meetings.byId(meeting.id);
    const host = await users.byId(meeting.host_id);
    const membership = host && (await db.get("SELECT role FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active'", [org.id, host.id]));
    if (host && membership) {
      const ids = [];
      for (const email of Array.isArray(body.members) ? body.members.slice(0, 200) : []) {
        const u = await users.byEmail(email);
        if (u) ids.push(u.id);
      }
      if (ids.length) await meetings.allowMembers(org, current, host, ids, null);
      const tokens = [];
      for (const g of Array.isArray(body.guests) ? body.guests.slice(0, 200) : []) {
        const email = String(g?.email || '').trim().toLowerCase();
        if (!email || (await db.get('SELECT 1 AS ok FROM meeting_invitations WHERE meeting_id = ? AND email = ? AND revoked_at IS NULL', [meeting.id, email]))) continue;
        tokens.push(await meetings.inviteGuest(org, current, host, membership.role, { email, name: g.name || '' }, null));
      }
      if (tokens.length) sendGuestInvites(createTranslator(host.locale || 'en'), org, current, host, tokens);
    }
    res.json({ meeting: meetingJson(org, current) });
  });

  // Cancelled in the calendar: nobody can join any more.
  router.delete('/api/provision/orgs/:org/meetings/:id', requireKey, async (req, res) => {
    const { meeting } = await provisionedMeeting(req);
    await meetings.close(meeting, { id: null, email: 'provisioning' }, 'canceled', null, nowIso());
    rooms.endRoom(meeting.id, 'ended');
    res.json({ ok: true });
  });

  // Back to the portal the app runs behind (its address as configured, a
  // path staying on the host the person is on).
  router.get('/portal', (req, res) => {
    if (!config.portal?.url) throw appError('not_found', 'Not found');
    res.statusCode = 303;
    res.setHeader('Location', config.portal.url);
    res.end();
  });

  // The browser follows the link: a session (bound to the portal's, if it
  // said which), then the page asked for. A used or expired link goes back
  // to the sign-in, which is the portal's.
  router.get('/sso/:token', async (req, res) => {
    if (!key.length) throw appError('not_found', 'Not found');
    const row = await provision.takeSignIn(req.params.token);
    if (!row) return res.redirect('/login');
    await auth.createSession(res, req, row.user_id, { mfaOk: true, link: row.link });
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(row.next || '/');
  });
}
