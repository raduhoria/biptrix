import { appError } from './util.js';

// Storage counted somewhere else. An installation that runs behind a portal
// sells one space for everything (mail, files, chat): with STORAGE_HOOK_URL
// set, the space of a provisioned organization is the portal's to give.
//
//   reserve(orgId, bytes)  before an upload is accepted: the portal keeps
//                          that much aside, or refuses (no space left)
//   report(orgId, res)     after anything changed: the organization's total
//                          bytes, and the reservation that can be dropped
//
// Requests are POSTs of JSON to the hook, with the provisioning key:
//   { org: <external id>, add: <bytes> }                → { reservation }
//   { org: <external id>, total: <bytes>, reservation } → {}
// A total is the whole truth each time, so a report that was lost is made
// good by the next one (reportAll runs with the maintenance).
// Organizations that were not provisioned (no external id) keep their own
// quota here, as do all organizations without a hook.
export function createStorageHook({ db, config }) {
  const url = config.storageHookUrl;
  const enabled = Boolean(url && config.provisionSecret);
  const externalId = async (orgId) => (enabled ? (await db.get("SELECT external_id FROM external_ids WHERE kind = 'org' AND local_id = ?", [orgId]))?.external_id || null : null);

  async function post(body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.provisionSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  }

  // → { external, reservation }; external null: this organization's space is counted here.
  async function reserve(orgId, bytes) {
    const external = await externalId(orgId);
    if (!external) return { external: null, reservation: null };
    let answer;
    try {
      answer = await post({ org: external, add: bytes });
    } catch {
      throw appError('unavailable', 'Storage cannot be checked right now', { reason: 'storage_unavailable' });
    }
    if (answer.status === 200) return { external, reservation: answer.data?.reservation || null };
    if (answer.status === 409 || answer.status === 413 || answer.status === 507) throw appError('quota_exceeded', 'Storage quota reached', { reason: 'storage' });
    throw appError('unavailable', 'Storage cannot be checked right now', { reason: 'storage_unavailable' });
  }

  async function report(orgId, reservation = null) {
    const external = await externalId(orgId);
    if (!external) return false;
    const { bytes } = await db.get('SELECT COALESCE(SUM(size), 0) AS bytes FROM attachments WHERE org_id = ?', [orgId]);
    try {
      return (await post({ org: external, total: Number(bytes), reservation })).status === 200;
    } catch {
      return false;
    }
  }

  async function reportAll() {
    if (!enabled) return 0;
    const orgs = await db.all("SELECT local_id FROM external_ids WHERE kind = 'org'");
    for (const { local_id: id } of orgs) await report(id);
    return orgs.length;
  }

  return { enabled, externalId, reserve, report, reportAll };
}
