import { randomBytes } from 'node:crypto';

const list = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);

// loadConfig: reads process.env (already populated by process.loadEnvFile()
// in server.js) into a plain config object with defaults.
// "/chat/" → "/chat"; "" or "/" → "" (served from the root).
export function normalizeBasePath(value) {
  const clean = String(value || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(clean)) throw new Error(`BASE_PATH must look like /chat, not ${value}`);
  return clean;
}

export function loadConfig(env = process.env) {
  const port = Number(env.PORT) || 3000;
  // Served under a path of another site (for example /chat behind a
  // portal's proxy) instead of the root of a host. Every link, redirect,
  // cookie, socket and the installed app's scope then carry it.
  const basePath = normalizeBasePath(env.BASE_PATH);
  const origin = (env.APP_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  return {
    port,
    basePath,
    // Loopback by default; set HOST=0.0.0.0 (or an interface address) to
    // expose the server — normally only nginx should reach it.
    host: env.HOST || '127.0.0.1',
    // The address of the app itself, with the base path: links in e-mails
    // and notifications are `${appUrl}/...`.
    appUrl: basePath && !origin.endsWith(basePath) ? `${origin}${basePath}` : origin,
    trustProxy: env.TRUST_PROXY === '1',
    cookieSecure: env.COOKIE_SECURE === '1',
    // Sessions end this long after their last use (30 days).
    sessionTtlHours: Number(env.SESSION_TTL_HOURS) || 720,
    // How often a ringing call's push notification is sent again (tests: short).
    callReRingMs: Number(env.CALL_RERING_MS) || 6000,
    dev: env.NODE_ENV === 'development',
    // Key for TOTP secrets and OTP HMACs. Unset → generated once into
    // appSecretFile (keep it outside the release directory on servers).
    appSecret: env.APP_SECRET || '',
    appSecretFile: env.APP_SECRET_FILE || './data/.app-secret',
    // Required in ?token= by the first-run /setup page when set.
    setupToken: env.SETUP_TOKEN || '',

    // Run behind another product that owns the accounts (a portal): it
    // creates organizations and members through /api/provision with this
    // key (Authorization: Bearer …; at least 32 characters, unset = off) and
    // signs its users in with one-time links. Sign-in then happens there:
    // /login sends people to externalLoginUrl (with ?next=), except for the
    // platform operator's own sign-in (/login?local=1). The portal's name and
    // address give a way back to it in the app's menu.
    provisionSecret: env.PROVISION_SECRET && env.PROVISION_SECRET.length >= 32 ? env.PROVISION_SECRET : '',
    externalLoginUrl: env.EXTERNAL_LOGIN_URL || '',
    // files: the portal keeps the users' files too (PORTAL_FILES=1): attachments
    // can be saved there and its files linked in messages (routes/provision.js).
    portal: { url: env.PORTAL_URL || '', name: env.PORTAL_NAME || '', files: env.PORTAL_FILES === '1' && Boolean(env.PORTAL_URL) },

    db: {
      driver: env.DB_DRIVER === 'rqlite' ? 'rqlite' : 'sqlite',
      sqlitePath: env.SQLITE_PATH || './data/biptrix.db',
      rqliteUrls: list(env.RQLITE_URL),
      rqliteUser: env.RQLITE_USER || '',
      rqlitePassword: env.RQLITE_PASSWORD || '',
      readConsistency: env.RQLITE_READ_CONSISTENCY || 'weak',
    },
    nodeId: env.NODE_ID || randomBytes(4).toString('hex'),
    cluster: env.CLUSTER === '1' || env.DB_DRIVER === 'rqlite',

    // Space counted by the portal the installation runs behind (core/storage-hook.js).
    storageHookUrl: env.STORAGE_HOOK_URL || '',
    filesDir: env.FILES_DIR || './data/files',
    // Where attachment bytes are kept: under FILES_DIR on this node, or in an
    // S3-compatible bucket shared by every node (core/storage.js). Uploads in
    // progress are always written under FILES_DIR/.tmp first.
    files: {
      backend: env.FILES_BACKEND === 's3' ? 's3' : 'local',
      s3: {
        endpoint: env.S3_ENDPOINT || '',
        region: env.S3_REGION || 'us-east-1',
        bucket: env.S3_BUCKET || '',
        accessKey: env.S3_ACCESS_KEY || '',
        secretKey: env.S3_SECRET_KEY || '',
        prefix: env.S3_PREFIX || '',
        pathStyle: env.S3_PATH_STYLE === '1',
      },
    },
    maxUploadBytes: (Number(env.MAX_UPLOAD_MB) || 25) * 1024 * 1024,
    avScanCmd: env.AV_SCAN_CMD || '',

    // Web Push (VAPID): `node scripts/vapid-keys.js` makes the pair; without
    // it, push notifications are off. The subject is a contact for the push
    // services (mailto: or https:).
    push: {
      publicKey: env.VAPID_PUBLIC_KEY || '',
      privateKey: env.VAPID_PRIVATE_KEY || '',
      subject: env.VAPID_SUBJECT || 'mailto:tech@unicorndev.eu',
    },

    smtp: {
      host: env.SMTP_HOST || '',
      port: Number(env.SMTP_PORT) || 587,
      secure: env.SMTP_SECURE === '1',
      user: env.SMTP_USER || '',
      password: env.SMTP_PASSWORD || '',
      fromEmail: env.SMTP_FROM_EMAIL || '',
      fromName: env.SMTP_FROM_NAME || 'BipTrix',
    },

    media: {
      iceServers: env.ICE_SERVERS ? JSON.parse(env.ICE_SERVERS) : [{ urls: 'stun:stun.cloudflare.com:3478' }],
      cfTurnKeyId: env.CF_TURN_KEY_ID || '',
      cfTurnApiToken: env.CF_TURN_API_TOKEN || '',
      turnUrls: list(env.TURN_URLS),
      turnSecret: env.TURN_SECRET || '',
      meshMax: Number(env.MESH_MAX_PARTICIPANTS) || 6,
      sfuReturnMs: Number(env.MEDIA_SFU_RETURN_MS) || 20_000,
      forceRelay: env.MEDIA_FORCE_RELAY === '1',
      // auto = SFU when Cloudflare SFU credentials are set, mesh otherwise.
      topology: ['mesh', 'sfu'].includes(env.MEDIA_TOPOLOGY) ? env.MEDIA_TOPOLOGY : 'auto',
      sfuAppId: env.CF_SFU_APP_ID || '',
      sfuAppToken: env.CF_SFU_APP_TOKEN || '',
    },
  };
}
