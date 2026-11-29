import { appError, canonicalEmail, isEmail, newToken, nowIso, sha256 } from './util.js';

// Provisioning by another product that owns the accounts (a portal selling
// chat with other services): it creates, updates, suspends and removes
// organizations and their members by its own ids, and signs its users in
// with one-time links, so they never get a second password here.
//
// Every call is idempotent: the same request twice leaves the same state.
// Users created this way have no password; a member suspended there is
// disabled here (all sessions end at once), a member removed there loses
// the membership (as revoking it from the admin page does).

const ACTOR = { id: null, email: 'provisioning' };
const ROLES = ['owner', 'admin', 'member'];
const SSO_TTL_MS = 60_000;

export function createProvision({ db, users, orgs, audit, auth, realtime, config }) {
  const extId = (value) => {
    const s = String(value ?? '');
    if (!/^[A-Za-z0-9._:-]{1,100}$/.test(s)) throw appError('invalid', 'Invalid external id', { field: 'id' });
    return s;
  };
  const localId = async (kind, ext) => (await db.get('SELECT local_id FROM external_ids WHERE kind = ? AND external_id = ?', [kind, ext]))?.local_id || null;
  const mapping = (kind, ext, id) => ['INSERT INTO external_ids (kind, external_id, local_id, created_at) VALUES (?, ?, ?, ?)', [kind, ext, id, nowIso()]];
  const unique = (err) => /UNIQUE|constraint/i.test(err?.message || '');

  async function orgFor(ext) {
    const id = await localId('org', extId(ext));
    const org = id && (await orgs.byId(id));
    if (!org) throw appError('not_found', 'No such organization');
    return org;
  }

  const publicOrg = (o) => ({ id: o.id, slug: o.slug, name: o.name, status: o.status, plan: o.plan, maxMembers: o.max_members, storageQuotaMb: o.storage_quota_mb, url: `${config.appUrl}/o/${o.slug}` });

  // { name, status: active | suspended, plan, maxMembers, storageQuotaMb }
  async function putOrg(ext, input = {}) {
    ext = extId(ext);
    let id = await localId('org', ext);
    if (!id) {
      const created = await orgs.createStatements({ name: input.name, actor: ACTOR });
      try {
        await db.batch([...created.statements, mapping('org', ext, created.id)]);
        id = created.id;
      } catch (err) {
        // Created by a request at the same moment: that one stands.
        if (!unique(err) || !(id = await localId('org', ext))) throw err;
      }
    }
    let org = await orgs.byId(id);
    const name = input.name === undefined ? org.name : String(input.name || '').trim().slice(0, 80);
    if (!name) throw appError('invalid', 'Name required', { field: 'name' });
    if (name !== org.name) await db.run('UPDATE organizations SET name = ?, updated_at = ? WHERE id = ?', [name, nowIso(), id]);
    if (input.status !== undefined) {
      if (!['active', 'suspended'].includes(input.status)) throw appError('invalid', 'Unknown status', { field: 'status' });
      if (input.status !== org.status) {
        await orgs.setStatus(id, input.status, ACTOR);
        realtime.resetOrg(id);
      }
    }
    if (input.plan !== undefined || input.maxMembers !== undefined || input.storageQuotaMb !== undefined) {
      const whole = (v, now) => (v === undefined ? now : Math.max(1, Math.min(1_000_000, Math.floor(Number(v)) || now)));
      await orgs.updateLimits(id, { plan: input.plan === undefined ? org.plan : String(input.plan).slice(0, 40), maxMembers: whole(input.maxMembers, org.max_members), storageQuotaMb: whole(input.storageQuotaMb, org.storage_quota_mb) }, ACTOR);
    }
    org = await orgs.byId(id);
    return publicOrg(org);
  }

  // Everything of the organization goes (its files through the deletion
  // queue), and the accounts made for it that belong nowhere else.
  async function deleteOrg(ext) {
    const org = await orgFor(ext);
    const people = await db.all(
      `SELECT e.local_id AS id FROM external_ids e JOIN memberships m ON m.user_id = e.local_id AND m.org_id = ?
       WHERE e.kind = 'user' AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.user_id = e.local_id AND o.org_id != ?)`,
      [org.id, org.id]
    );
    for (const p of people) realtime.disconnectUser(p.id);
    await db.batch([
      ['DELETE FROM external_ids WHERE kind = ? AND local_id = ?', ['org', org.id]],
      ['DELETE FROM organizations WHERE id = ?', [org.id]],
      ...people.flatMap((p) => [
        ['DELETE FROM external_ids WHERE kind = ? AND local_id = ?', ['user', p.id]],
        ['DELETE FROM users WHERE id = ?', [p.id]],
      ]),
      audit.statement({ actor: ACTOR, action: 'org.delete', resourceType: 'organization', resourceId: org.id, data: { name: org.name } }),
    ]);
  }

  // { email, name, role: owner | admin | member, status: active | suspended, locale }
  async function putMember(orgExt, userExt, input = {}) {
    const org = await orgFor(orgExt);
    userExt = extId(userExt);
    const email = canonicalEmail(input.email);
    if (!isEmail(email)) throw appError('invalid', 'Invalid e-mail', { field: 'email' });
    const role = input.role === undefined ? 'member' : input.role;
    if (!ROLES.includes(role)) throw appError('invalid', 'Unknown role', { field: 'role' });
    const status = input.status === undefined ? 'active' : input.status;
    if (!['active', 'suspended'].includes(status)) throw appError('invalid', 'Unknown status', { field: 'status' });
    const name = String(input.name || '').trim().slice(0, 80) || email.split('@')[0];
    const locale = typeof input.locale === 'string' ? input.locale.slice(0, 10) : null;

    let id = await localId('user', userExt);
    if (!id) {
      // An account with this address already here and never used (made by
      // an invitation not yet accepted) is the same person: linked. One
      // that signs in on its own (a password, two-step sign-in) or the
      // platform operator is not: the portal's sign-in links would open it
      // without either, and deleting the portal's organization would delete it.
      const existing = await users.byEmail(email);
      if (existing) {
        const own = await users.credentials(existing.id);
        if (existing.platform_role === 'operator' || own?.password_hash || own?.totp_secret) throw appError('conflict', 'An account with this e-mail already exists here', { field: 'email', reason: 'account_exists' });
      }
      const created = existing ? null : users.insertStatement({ email, name, locale });
      const userId = existing?.id || created.id;
      try {
        await db.batch([...(created ? [created.statement] : []), mapping('user', userExt, userId)]);
        id = userId;
      } catch (err) {
        if (!unique(err) || !(id = await localId('user', userExt))) throw err;
      }
    }
    const user = await users.byId(id);
    if (user.email !== email && (await users.byEmail(email))) throw appError('conflict', 'E-mail already registered', { field: 'email' });
    const disabled = status === 'suspended';
    await db.run('UPDATE users SET email = ?, name = ?, locale = COALESCE(?, locale), status = ?, updated_at = ? WHERE id = ?', [email, name, locale, disabled ? 'disabled' : 'active', nowIso(), id]);
    if (disabled && user.status === 'active') {
      await auth.destroyUserSessions(id);
      realtime.disconnectUser(id);
    }
    const at = nowIso();
    const [joined] = await db.batch([
      [
        `INSERT INTO memberships (org_id, user_id, role, status, created_at, updated_at)
         SELECT ?, ?, ?, 'active', ?, ? WHERE EXISTS (SELECT 1 FROM memberships WHERE org_id = ? AND user_id = ? AND status = 'active')
           OR (SELECT COUNT(*) FROM memberships WHERE org_id = ? AND status = 'active') < (SELECT max_members FROM organizations WHERE id = ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET role = excluded.role, status = 'active', access_expires_at = NULL, updated_at = excluded.updated_at`,
        [org.id, id, role, at, at, org.id, id, org.id, org.id],
      ],
      audit.statement({ orgId: org.id, actor: ACTOR, action: 'member.provision', resourceType: 'user', resourceId: id, data: { role, status } }),
    ]);
    if (!joined.changes) throw appError('quota_exceeded', 'Member limit reached', { reason: 'members' });
    return { id, email, name, role, status, org: org.slug };
  }

  async function deleteMember(orgExt, userExt) {
    const org = await orgFor(orgExt);
    const id = await localId('user', extId(userExt));
    if (!id) return;
    // The portal decides who stays: its last owner is not kept here.
    await db.run("UPDATE memberships SET role = 'member' WHERE org_id = ? AND user_id = ?", [org.id, id]);
    await orgs.revoke(org, id, { ...ACTOR, orgRole: 'owner' }).catch((err) => {
      if (err.code !== 'not_found') throw err;
    });
    realtime.disconnectUser(id, org.id);
  }

  // A one-time sign-in link for a member, valid a minute. `next`: a path of
  // ours to open after it (the organization's home by default); `link`: the
  // portal's reference of the session it comes from (ends it here too when
  // that one ends, revokeLink).
  async function signInLink(orgExt, userExt, { next = '', link = '' } = {}) {
    const org = await orgFor(orgExt);
    const id = await localId('user', extId(userExt));
    const member = id && (await orgs.membership(org.id, id));
    const user = id && (await users.byId(id));
    if (!member || user?.status !== 'active') throw appError('not_found', 'No such member');
    if (org.status !== 'active') throw appError('forbidden', 'The organization is suspended', { reason: 'suspended' });
    const token = newToken();
    const path = typeof next === 'string' && /^\/(?!\/)[^\\\s]*$/.test(next) ? next : `/o/${org.slug}`;
    await db.run('INSERT INTO sso_tokens (hash, user_id, org_id, next, link, expires_at) VALUES (?, ?, ?, ?, ?, ?)', [sha256(token), id, org.id, path, String(link || '').slice(0, 200) || null, new Date(Date.now() + SSO_TTL_MS).toISOString()]);
    // `path` for a portal that sends the browser on the host it is on.
    return { url: `${config.appUrl}/sso/${token}`, path: `${config.basePath || ''}/sso/${token}`, expiresIn: SSO_TTL_MS / 1000 };
  }

  // The link used: taken once (the delete decides who gets it).
  async function takeSignIn(token) {
    const hash = sha256(String(token || ''));
    const row = await db.get('SELECT * FROM sso_tokens WHERE hash = ?', [hash]);
    if (!row) return null;
    const { changes } = await db.run('DELETE FROM sso_tokens WHERE hash = ?', [hash]);
    if (!changes || row.expires_at < nowIso()) return null;
    return row;
  }

  // A member acting through the portal (a meeting it creates for them).
  async function memberFor(orgExt, userExt) {
    const org = await orgFor(orgExt);
    const id = await localId('user', extId(userExt));
    const membership = id && (await orgs.membership(org.id, id));
    const user = id && (await users.byId(id));
    if (!membership || user?.status !== 'active') throw appError('not_found', 'No such member');
    if (org.status !== 'active') throw appError('forbidden', 'The organization is suspended', { reason: 'suspended' });
    return { org, user, role: membership.role };
  }

  // The attachments a member can see (in conversations they belong to),
  // newest first: what the portal shows among the user's files.
  async function memberFiles(orgExt, userExt, { limit = 500 } = {}) {
    const { org, user } = await memberFor(orgExt, userExt);
    return db.all(
      `SELECT a.id, a.name, a.mime, a.size, a.created_at AS createdAt, a.conversation_id AS conversationId, c.type AS conversationType,
              COALESCE(c.name, (SELECT group_concat(u2.name, ', ') FROM conversation_members m2 JOIN users u2 ON u2.id = m2.user_id
                                WHERE m2.conversation_id = c.id AND m2.user_id != ?)) AS conversation,
              up.name AS uploader
       FROM attachments a
       JOIN messages m ON m.id = a.message_id AND m.deleted_at IS NULL
       JOIN conversations c ON c.id = a.conversation_id
       JOIN conversation_members cm ON cm.conversation_id = a.conversation_id AND cm.user_id = ?
       LEFT JOIN users up ON up.id = a.uploader_id
       WHERE a.org_id = ? ORDER BY a.created_at DESC, a.id LIMIT ?`,
      [user.id, user.id, org.id, Math.min(1000, Math.max(1, Number(limit) || 500))]
    );
  }

  const revokeLink = (link) => auth.destroyLinkedSessions(String(link || '').slice(0, 200));

  const prune = () => db.run('DELETE FROM sso_tokens WHERE expires_at < ?', [nowIso()]);

  return { putOrg, deleteOrg, putMember, deleteMember, signInLink, takeSignIn, revokeLink, prune, orgFor, memberFor, memberFiles };
}
