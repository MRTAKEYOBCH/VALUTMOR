const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const session = require("express-session");
const axios = require("axios");
const { Pool } = require("pg");
// Unicode-safe split points for older ?chunk=N&parts=M loader requests.
function legacyChunkBoundaries(source, chunkSize) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError("chunkSize must be a positive safe integer");
  }
  const text = String(source ?? "");
  const parts = Math.max(1, Math.ceil(text.length / chunkSize));
  const boundaries = [0];
  for (let part = 1; part < parts; part++) {
    let boundary = part * chunkSize;
    if (boundary > 0 && boundary < text.length) {
      const before = text.charCodeAt(boundary - 1);
      const after = text.charCodeAt(boundary);
      const splitsSurrogatePair = before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
      if (splitsSurrogatePair) boundary--;
    }
    boundaries.push(boundary);
  }
  boundaries.push(text.length);
  return boundaries;
}

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SCRIPTS_DIR = path.join(DATA_DIR, "scripts");
const DB_FILE = path.join(DATA_DIR, "scripts.json");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");
const BOT_CONFIG_FILE = path.join(DATA_DIR, "botconfig.json");
const GUILDS_FILE = path.join(DATA_DIR, "guilds.json");
const PREMIUM_FILE = path.join(DATA_DIR, "premium.json");
const PREMIUM_KEYS_FILE = path.join(DATA_DIR, "premium_keys.json");
const HWID_COOLDOWN_FILE = path.join(DATA_DIR, "hwid_cooldowns.json");
const PAYMENTS_FILE = path.join(DATA_DIR, "payments.json");
const COOKIES_FILE = path.join(DATA_DIR, "cookies.json");

const PUBLIC_DIR = path.join(__dirname, "public");

const OWNER_DISCORD_ID = "1207803375807373415";
const ADMIN_USER_IDS = new Set([OWNER_DISCORD_ID, ...String(process.env.ADMIN_USER_IDS || process.env.ADMIN_USER_ID || "").split(",").map(id => id.trim()).filter(Boolean)]);
function isAdminId(id) { return ADMIN_USER_IDS.has(String(id)); }
const DISCORD_INVITE = "https://discord.gg/P9wC9crXxU";
// Support-server gate: logins must be in the VALUTMOR Discord server (override with env).
const REQUIRED_GUILD_ID = process.env.REQUIRED_GUILD_ID || "1523551973280841778";
const REQUIRED_GUILD_INVITE = process.env.REQUIRED_GUILD_INVITE || DISCORD_INVITE;
const SERVER_GATE_BODY = `
  <div style="max-width:640px;margin:0 auto;padding:80px 24px;text-align:center">
    <div style="font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:.32em;text-transform:uppercase;color:#8a8a8a">Membership required</div>
    <h1 style="font-size:clamp(34px,5vw,52px);font-weight:800;letter-spacing:-.02em;margin:14px 0 16px">Join the server first</h1>
    <p style="color:#9a9a9a;font-size:16px;margin-bottom:30px">You need to be in the VALUTMOR Discord server before you can use the site and the bot. Join with the button below, then come back and log in again.</p>
    <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap">
      <a href="${REQUIRED_GUILD_INVITE}" target="_blank" rel="noopener" style="background:#fff;color:#000;border-radius:999px;padding:12px 24px;font-weight:600;text-decoration:none;display:inline-flex;align-items:center">Join the Discord</a>
      <a href="/auth/discord" style="border:1px solid rgba(255,255,255,.18);border-radius:999px;padding:12px 24px;font-weight:600;text-decoration:none;display:inline-flex;align-items:center">I joined, check again</a>
    </div>
  </div>`;
const DEFAULT_BOT_PERMS = "277293878289";
function botInviteUrl(clientId) {
  if (!clientId) return "#";
  return `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=${DEFAULT_BOT_PERMS}&integration_type=0&scope=bot`;
}

const BOT_1_CLIENT_ID = process.env.DISCORD_CLIENT_ID_1 || process.env.DISCORD_CLIENT_ID || "";
const BOT_2_CLIENT_ID = process.env.DISCORD_CLIENT_ID_2 || "";
const BOT_3_CLIENT_ID = process.env.DISCORD_CLIENT_ID_3 || "";
const BOT_4_CLIENT_ID = process.env.DISCORD_CLIENT_ID_4 || "";

const BOT_INVITE = process.env.BOT_INVITE_1 || botInviteUrl(BOT_1_CLIENT_ID);
const BOT_INVITE_2 = process.env.BOT_INVITE_2 || botInviteUrl(BOT_2_CLIENT_ID);
const BOT_INVITE_3 = process.env.BOT_INVITE_3 || botInviteUrl(BOT_3_CLIENT_ID);
const BOT_INVITE_4 = process.env.BOT_INVITE_4 || botInviteUrl(BOT_4_CLIENT_ID);

const BOT_1_NAME = process.env.BOT_1_NAME || "VALUTMOR";
const BOT_1_TAG = process.env.BOT_1_TAG || "VALUTMOR#0001";
const BOT_1_AVATAR = process.env.BOT_1_AVATAR || "/valutmor-icon-192.png";
const BOT_2_NAME = process.env.BOT_2_NAME || "VALUTMOR Bot 2";
const BOT_2_TAG = process.env.BOT_2_TAG || "VALUTMOR#0002";
const BOT_2_AVATAR = process.env.BOT_2_AVATAR || "/valutmor-icon-192.png";
const BOT_3_NAME = process.env.BOT_3_NAME || "VALUTMOR Bot 3";
const BOT_3_TAG = process.env.BOT_3_TAG || "VALUTMOR#0003";
const BOT_3_AVATAR = process.env.BOT_3_AVATAR || "/valutmor-icon-192.png";
const BOT_4_NAME = process.env.BOT_4_NAME || "VALUTMOR Bot 4";
const BOT_4_TAG = process.env.BOT_4_TAG || "VALUTMOR#0004";
const BOT_4_AVATAR = process.env.BOT_4_AVATAR || "/valutmor-icon-192.png";

const BOT_STATS_FILE = path.join(DATA_DIR, "bot_stats.json");

/** Catalog of selectable bots for the website */
function getBotAvatar(botId, fallback) {
  const stats = readBotStats();
  const entry = stats[String(botId)];
  return (entry && entry.avatar) || fallback;
}

function getBotCatalog() {
  return [
    { id: "1", name: BOT_1_NAME, tag: BOT_1_TAG, avatar: getBotAvatar("1", BOT_1_AVATAR), invite: BOT_INVITE, clientId: BOT_1_CLIENT_ID, full: true },
    { id: "2", name: BOT_2_NAME, tag: BOT_2_TAG, avatar: getBotAvatar("2", BOT_2_AVATAR), invite: BOT_INVITE_2, clientId: BOT_2_CLIENT_ID, full: !!BOT_2_CLIENT_ID },
    { id: "3", name: BOT_3_NAME, tag: BOT_3_TAG, avatar: getBotAvatar("3", BOT_3_AVATAR), invite: BOT_INVITE_3, clientId: BOT_3_CLIENT_ID, full: !!BOT_3_CLIENT_ID },
    { id: "4", name: BOT_4_NAME, tag: BOT_4_TAG, avatar: getBotAvatar("4", BOT_4_AVATAR), invite: BOT_INVITE_4, clientId: BOT_4_CLIENT_ID, full: !!BOT_4_CLIENT_ID },
  ];
}

function readBotStats() {
  return readJSON(BOT_STATS_FILE, {});
}
function writeBotStats(data) {
  return writeJSON(BOT_STATS_FILE, data && typeof data === "object" ? data : {});
}
function getBotServerCount(botId) {
  const stats = readBotStats();
  const entry = stats[String(botId)];
  if (!entry) return 0;
  if (typeof entry.guildCount === "number") return entry.guildCount;
  if (Array.isArray(entry.guilds)) return entry.guilds.length;
  return 0;
}
const PREMIUM_PRICE_IDR = "Rp 20.000";
const PREMIUM_PRICE_USD = "$2";
const ULTRA_PRICE_IDR = "Rp 50.000";
const ULTRA_PRICE_USD = "$5";
/** Script upload limits. Ultra = effectively unlimited */
const SCRIPT_LIMIT = { free: 3, premium: 10, ultra: 999999 };
/** Panel limits (Discord /setpanel) */
const PANEL_LIMIT = { free: 3, premium: 10, ultra: 999999 };
/** Standalone OBF tool limits */
const OBF_LIMIT = { free: 5, premium: 15, ultra: 999999 };
/** Max Lua source size in characters (~25MB). Keep under typical proxy/body limits. */
const MAX_SOURCE_CHARS = 25 * 1024 * 1024;
const OBF_USAGE_FILE = path.join(DATA_DIR, "obf_usage.json");
const BLACKLIST_FILE = path.join(DATA_DIR, "blacklist.json");

fs.mkdirSync(SCRIPTS_DIR, { recursive: true });


app.use(express.json({ limit: "30mb" }));
app.use(express.urlencoded({ extended: true, limit: "30mb" }));

// v7.5: pages must never come back from a stale browser cache
app.use((req, res, next) => { if (req.method === "GET" && !req.path.startsWith("/api/")) res.set("Cache-Control", "no-store"); next(); });

// ==================== REQUEST HARDENING ====================
const requestBuckets = new Map();
const REQUEST_WINDOW_MS = 60 * 1000;
const REQUEST_LIMIT = 180;
app.use((req, res, next) => {
  const requestId = crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-ID", requestId);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (req.path.startsWith("/api/")) {
    const key = `${req.ip}:${Math.floor(Date.now() / REQUEST_WINDOW_MS)}`;
    const hits = (requestBuckets.get(key) || 0) + 1;
    requestBuckets.set(key, hits);
    if (hits > REQUEST_LIMIT) {
      return res.status(429).json({ error: "Too many requests. Please try again shortly.", requestId });
    }
    if (requestBuckets.size > 5000) {
      for (const [bucket] of requestBuckets) {
        if (!bucket.endsWith(String(Math.floor(Date.now() / REQUEST_WINDOW_MS)))) requestBuckets.delete(bucket);
      }
    }
  }
  next();
});

// ==================== STATIC FILES ====================
app.use(express.static(PUBLIC_DIR, {
  maxAge: "7d",
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".webmanifest")) {
      res.setHeader("Content-Type", "application/manifest+json");
    }
  },
}));

const faviconFallbacks = [
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "android-chrome-192x192.png",
  "android-chrome-512x512.png",
  "site.webmanifest",
];
for (const file of faviconFallbacks) {
  app.get(`/${file}`, (req, res) => {
    const inPublic = path.join(PUBLIC_DIR, file);
    const inRoot = path.join(__dirname, file);
    if (fs.existsSync(inPublic)) return res.sendFile(inPublic);
    if (fs.existsSync(inRoot)) {
      if (file.endsWith(".webmanifest")) {
        res.setHeader("Content-Type", "application/manifest+json");
      }
      return res.sendFile(inRoot);
    }
    return res.status(404).send("Not found");
  });
}

const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "REPLACE_WITH_CLIENT_SECRET";
const PUBLIC_ORIGIN = String(process.env.PUBLIC_URL || process.env.API_BASE || "https://labmours.up.railway.app").replace(/\/+$/, "");
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || `${PUBLIC_ORIGIN}/auth/discord/callback`;

function getDiscordRedirectUri(req) {
  if (DISCORD_REDIRECT_URI) return DISCORD_REDIRECT_URI;
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  return `${protocol}://${req.get("host")}/auth/discord/callback`;
}

const API_SECRET = process.env.API_SECRET;

if (!API_SECRET) {
  console.error("FATAL: env var API_SECRET is not set!");
  process.exit(1);
}

// ==================== POSTGRESQL DATA STORE ====================
// Railway PostgreSQL is the persistent database. The app keeps a small in-memory
// cache so the rest of the existing server can continue using synchronous helpers.
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("FATAL: env var DATABASE_URL is not set!");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : false,
});

// PostgreSQL-backed session store. This keeps Discord logins alive across Railway restarts.
class PostgreSQLSessionStore extends session.Store {
  constructor(pool) {
    super();
    this.pool = pool;
  }

  get(sid, callback) {
    this.pool.query(
      `SELECT sess FROM user_sessions WHERE sid = $1 AND expire > NOW()`,
      [sid]
    ).then(({ rows }) => callback(null, rows[0] ? rows[0].sess : null))
      .catch((err) => callback(err));
  }

  set(sid, sess, callback) {
    const maxAge = Number(sess?.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000);
    const expire = sess?.cookie?.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + maxAge);
    this.pool.query(
      `INSERT INTO user_sessions (sid, sess, expire)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (sid) DO UPDATE
       SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
      [sid, JSON.stringify(sess), expire]
    ).then(() => callback && callback(null)).catch((err) => callback && callback(err));
  }

  destroy(sid, callback) {
    this.pool.query(`DELETE FROM user_sessions WHERE sid = $1`, [sid])
      .then(() => callback && callback(null)).catch((err) => callback && callback(err));
  }

  touch(sid, sess, callback) {
    const maxAge = Number(sess?.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000);
    const expire = sess?.cookie?.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + maxAge);
    this.pool.query(`UPDATE user_sessions SET expire = $2 WHERE sid = $1`, [sid, expire])
      .then(() => callback && callback(null)).catch((err) => callback && callback(err));
  }

  clear(callback) {
    this.pool.query(`DELETE FROM user_sessions`)
      .then(() => callback && callback(null)).catch((err) => callback && callback(err));
  }

  length(callback) {
    this.pool.query(`SELECT COUNT(*)::int AS count FROM user_sessions`)
      .then(({ rows }) => callback(null, rows[0].count)).catch((err) => callback(err));
  }
}

app.use(
  session({
    store: new PostgreSQLSessionStore(pool),
    secret: process.env.SESSION_SECRET || "kingmor-secret-key-change-this",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

const STORE_KEYS = {
  [DB_FILE]: "scripts",
  [KEYS_FILE]: "keys",
  [BOT_CONFIG_FILE]: "botconfig",
  [GUILDS_FILE]: "guilds",
  [PREMIUM_FILE]: "premium",
  [PREMIUM_KEYS_FILE]: "premium_keys",
  [HWID_COOLDOWN_FILE]: "hwid_cooldowns",
  [OBF_USAGE_FILE]: "obf_usage",
  [BLACKLIST_FILE]: "blacklist",
  [BOT_STATS_FILE]: "bot_stats",
  [PAYMENTS_FILE]: "payments",
  [COOKIES_FILE]: "cookies",
};

const STORE_DEFAULTS = {
  scripts: [],
  keys: [],
  botconfig: {},
  guilds: [],
  premium: {},
  premium_keys: [],
  hwid_cooldowns: {},
  obf_usage: {},
  blacklist: [],
  bot_stats: {},
  payments: [],
  cookies: [],
};

const memoryStore = {};
const scriptSourceCache = new Map();
let databaseReady = false;
let dbWriteQueue = Promise.resolve();
const sharedPlanCache = new Map();
const SHARED_PLAN_CACHE_TTL_MS = 10 * 1000;

async function refreshSharedPlanCache(userId) {
  const id = String(userId || "");
  if (!id || !databaseReady) return null;
  const now = Date.now();
  const cached = sharedPlanCache.get(id);
  if (cached && now - cached.checkedAt < SHARED_PLAN_CACHE_TTL_MS) return cached.entry;
  const result = await pool.query(
    `SELECT plan, expires_at, owner_discord_id, key_hash
       FROM premium_key_shares
      WHERE recipient_discord_id = $1 AND status = 'approved'
        AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY (plan = 'ultra') DESC, expires_at DESC NULLS FIRST
      LIMIT 1`,
    [id]
  );
  const row = result.rows[0];
  const entry = row ? {
    plan: String(row.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium",
    expiry: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    ownerId: String(row.owner_discord_id),
    keyHash: String(row.key_hash),
    via: "approved_share",
  } : null;
  sharedPlanCache.set(id, { checkedAt: now, entry });
  return entry;
}

app.use(async (req, res, next) => {
  const userId = req.session?.user?.id;
  if (!userId) return next();
  try { await refreshSharedPlanCache(userId); }
  catch (err) { console.warn("Could not refresh shared plan cache:", err.message); }
  next();
});

// ==================== MAINTENANCE MODE ====================
// When active, everyone except owners/admins sees the maintenance page.
// Owners browse the real site normally and are never shown a maintenance notice.
// Env override: MAINTENANCE_MODE=off disables it at boot. Owners can also toggle
// it at runtime via POST /api/admin/maintenance {"enabled": true|false}.
const maintenanceAtBoot = (process.env.MAINTENANCE_MODE || "off").toLowerCase() !== "off";
let maintenanceActive = maintenanceAtBoot;
const MAINTENANCE_ALLOWED_PREFIXES = ["/api", "/auth", "/login", "/logout", "/health", "/webhook"];
const MAINTENANCE_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>VALUTMOR — Scheduled maintenance</title>
<meta name="theme-color" content="#000000">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Space+Mono:wght@400;700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark}
*{margin:0;padding:0;box-sizing:border-box}
body{min-height:100vh;display:grid;place-items:center;background:#070b14;color:#e9f1ff;
font-family:'Inter',system-ui,sans-serif;text-align:center;padding:24px;
background-image:radial-gradient(1000px 560px at 78% -10%,rgba(63,125,255,.20),transparent 60%),radial-gradient(760px 520px at 4% 28%,rgba(90,209,255,.10),transparent 60%),
linear-gradient(rgba(148,186,255,.05) 1px,transparent 1px),linear-gradient(90deg,rgba(148,186,255,.05) 1px,transparent 1px)}
.card{max-width:560px;padding:56px 40px;border-radius:20px;border:1px solid rgba(148,186,255,.2);
background:linear-gradient(180deg,rgba(148,186,255,.05),rgba(148,186,255,0) 46%),linear-gradient(180deg,#0d1526,#0b1120);
box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 30px 80px rgba(2,6,16,.6)}
.kick{font-family:'Exo 2',sans-serif;font-size:11px;letter-spacing:3px;color:#8fc1ff;text-transform:uppercase;margin-bottom:18px}
h1{font-family:'Exo 2',sans-serif;font-size:clamp(28px,5vw,42px);font-weight:800;letter-spacing:-.5px;line-height:1.1;
background:linear-gradient(115deg,#e8f3ff,#9cc6ff 25%,#3f7dff 60%,#1c4ed8);-webkit-background-clip:text;background-clip:text;color:transparent}
p{color:#93a3bf;font-size:15px;line-height:1.65;margin-top:16px}
.bar{height:4px;border-radius:99px;background:rgba(148,186,255,.12);margin:34px auto 0;max-width:300px;overflow:hidden;position:relative}
.bar i{position:absolute;inset:0;width:40%;border-radius:99px;background:linear-gradient(90deg,#9cc6ff,#3f7dff,#1c4ed8);animation:sweep 1.6s ease-in-out infinite}
@keyframes sweep{0%{left:-40%}100%{left:100%}}
a.chip{display:inline-block;margin-top:30px;padding:11px 18px;border-radius:12px;text-decoration:none;font-weight:600;font-size:14px;color:#06101f;
background:linear-gradient(115deg,#e8f3ff,#9cc6ff 25%,#3f7dff 60%,#1c4ed8);box-shadow:inset 0 1px 0 rgba(255,255,255,.55),0 8px 24px rgba(59,123,255,.4)}
.meta{margin-top:26px;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#6b7a97;font-family:'Exo 2',sans-serif}
</style></head><body>
<div class="card">
<div class="kick">VALUTMOR</div>
<h1>Scheduled maintenance</h1>
<p>The lab is getting a major upgrade right now. Everything will be back shortly, stronger than it left. Whitelisting, keys and script delivery keep running in the background.</p>
<div class="bar"><i></i></div>
<a class="chip" href="https://discord.gg/P9wC9crXxU" target="_blank" rel="noopener">Get updates on Discord</a>
<div class="meta">We'll be back soon</div>
</div>
</body></html>`;

app.use((req, res, next) => {
  if (!maintenanceActive) return next();
  if (req.session && req.session.user && isAdminId(req.session.user.id)) return next();
  const p = req.path;
  if (MAINTENANCE_ALLOWED_PREFIXES.some((pre) => p === pre || p.startsWith(pre + "/"))) return next();
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  return res.status(503).type("html").send(MAINTENANCE_HTML);
});

app.post("/api/admin/maintenance", requireAuth, (req, res) => {
  if (!req.session.user || !isAdminId(req.session.user.id)) return res.status(403).json({ error: "Forbidden" });
  const enabled = req.body && req.body.enabled;
  maintenanceActive = enabled === true || enabled === "true" || enabled === "on";
  res.json({ success: true, maintenance: maintenanceActive });
});

function readJSON(file, fallback) {
  const key = STORE_KEYS[file];
  if (databaseReady && key && Object.prototype.hasOwnProperty.call(memoryStore, key)) {
    return memoryStore[key];
  }
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function queueStoreWrite(key, data) {
  memoryStore[key] = data;
  dbWriteQueue = dbWriteQueue
    .then(() => pool.query(
      `INSERT INTO app_store (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key)
       DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(data)]
    ))
    .catch((err) => console.error(`❌ PostgreSQL write failed for ${key}:`, err.message));
  return dbWriteQueue;
}

function writeJSON(file, data) {
  const key = STORE_KEYS[file];
  if (!key) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return Promise.resolve();
  }
  return queueStoreWrite(key, data);
}

// Critical script/key writes must report database failures to their caller.
// Keep them serialized with ordinary store writes, but do not swallow errors.
async function writeJSONChecked(file, data) {
  const key = STORE_KEYS[file];
  if (!key) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return;
  }
  const previous = memoryStore[key];
  memoryStore[key] = data;
  const write = dbWriteQueue.then(() => pool.query(
    `INSERT INTO app_store (key, value, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key)
     DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, JSON.stringify(data)]
  ));
  dbWriteQueue = write.catch((err) => console.error(`❌ PostgreSQL write failed for ${key}:`, err.message));
  try {
    await write;
  } catch (err) {
    if (memoryStore[key] === data) memoryStore[key] = previous;
    throw err;
  }
}

async function readStoreFresh(key, fallback) {
  if (!databaseReady) {
    return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : fallback;
  }
  const result = await pool.query("SELECT value FROM app_store WHERE key = $1", [key]);
  return result.rowCount ? result.rows[0].value : fallback;
}

function readDB() { return readJSON(DB_FILE, []); }
function writeDB(data) { return writeJSON(DB_FILE, data); }
function readKeys() { return readJSON(KEYS_FILE, []); }
function writeKeys(data) { return writeJSON(KEYS_FILE, data); }
function isUserBlacklistedForScript(userId, scriptId) {
  if (!userId) return false;
  const entries = readJSON(BLACKLIST_FILE, []);
  if (!Array.isArray(entries)) return false;
  return entries.some(entry =>
    entry && entry.type !== "role" &&
    String(entry.userId || "") === String(userId) &&
    (!entry.scriptId || String(entry.scriptId) === String(scriptId))
  );
}
function readBotConfig() { return readJSON(BOT_CONFIG_FILE, {}); }
function writeBotConfig(data) { return writeJSON(BOT_CONFIG_FILE, data); }
function readPremium() { return readJSON(PREMIUM_FILE, {}); }
function writePremium(data) { return writeJSON(PREMIUM_FILE, data); }
function readPremiumKeys() { return readJSON(PREMIUM_KEYS_FILE, []); }
function isLuraphEnabled() { return true; }
function writePremiumKeys(data) { return writeJSON(PREMIUM_KEYS_FILE, data); }
function readCooldowns() { return readJSON(HWID_COOLDOWN_FILE, {}); }
function writeCooldowns(data) { return writeJSON(HWID_COOLDOWN_FILE, data); }

function getPlanEntry(userId) {
  const p = readPremium();
  const id = String(userId);
  const now = Date.now();
  const direct = p[id] || null;
  const cachedShare = sharedPlanCache.get(id)?.entry || null;
  const active = (entry) => {
    if (!entry) return false;
    if (!entry.expiry) return true;
    const expiry = new Date(entry.expiry).getTime();
    return Number.isFinite(expiry) && expiry > now;
  };
  const directActive = active(direct) ? direct : null;
  const sharedActive = active(cachedShare) ? cachedShare : null;
  if (!directActive && !sharedActive) return null;
  if (!directActive) return { ...sharedActive, via: "approved_share" };
  if (!sharedActive) return directActive;

  const rank = (entry) => String(entry.plan || "premium").toLowerCase() === "ultra" ? 2 : 1;
  const candidates = [directActive, sharedActive];
  const topRank = Math.max(...candidates.map(rank));
  const top = candidates.filter((entry) => rank(entry) === topRank);
  const expiries = top.filter((entry) => entry.expiry).map((entry) => new Date(entry.expiry).getTime());
  const expiry = top.some((entry) => !entry.expiry) ? null : new Date(Math.max(...expiries)).toISOString();
  return { ...top[0], plan: topRank === 2 ? "ultra" : "premium", expiry, sharedPlan: sharedActive };
}
/** Active paid plan: "premium" | "ultra" | null */
function getUserPlan(userId) {
  const entry = getPlanEntry(userId);
  if (!entry) return null;
  const plan = String(entry.plan || "premium").toLowerCase();
  return plan === "ultra" ? "ultra" : "premium";
}
function isPremium(userId) {
  return getUserPlan(userId) != null;
}
function isUltra(userId) {
  return getUserPlan(userId) === "ultra";
}
function scriptLimitFor(userId) {
  const plan = getUserPlan(userId);
  if (plan === "ultra") return SCRIPT_LIMIT.ultra;
  if (plan === "premium") return SCRIPT_LIMIT.premium;
  return SCRIPT_LIMIT.free;
}
function panelLimitFor(userId) {
  const plan = getUserPlan(userId);
  if (plan === "ultra") return PANEL_LIMIT.ultra;
  if (plan === "premium") return PANEL_LIMIT.premium;
  return PANEL_LIMIT.free;
}
function readObfUsage() { return readJSON(OBF_USAGE_FILE, {}); }
function writeObfUsage(data) { return writeJSON(OBF_USAGE_FILE, data); }
function obfLimitFor(userId) {
  const plan = getUserPlan(userId);
  if (plan === "ultra") return OBF_LIMIT.ultra;
  if (plan === "premium") return OBF_LIMIT.premium;
  return OBF_LIMIT.free;
}
function planLabel(userId) {
  const plan = getUserPlan(userId);
  if (plan === "ultra") return "Ultra Buyer";
  if (plan === "premium") return "Buyer";
  return "Free";
}
function getObfUsed(userId) {
  const u = readObfUsage()[String(userId)];
  return u && typeof u.count === "number" ? u.count : 0;
}
function incObfUsed(userId) {
  const all = readObfUsage();
  const id = String(userId);
  const cur = all[id] || { count: 0 };
  cur.count = (cur.count || 0) + 1;
  cur.lastAt = new Date().toISOString();
  all[id] = cur;
  writeObfUsage(all);
  return cur.count;
}
function generateId() {
  return crypto.randomBytes(7).toString("hex");
}
function normalizeKey(k) {
  return String(k || "").toLowerCase().trim();
}
function findKeyRecord(allKeys, providedKey, scriptId) {
  const nk = normalizeKey(providedKey);
  const sid = String(scriptId || "");
  return (allKeys || []).find(k =>
    normalizeKey(k.key) === nk && String(k.scriptId || "") === sid
  ) || null;
}
function premiumKeyHash(key) {
  return crypto.createHash("sha256").update(String(key || "").trim().toUpperCase()).digest("hex");
}
function licenseKeyFingerprint(scriptId, key) {
  return crypto.createHash("sha256").update(`${String(scriptId || "")}\0${normalizeKey(key)}`).digest("hex");
}
function maskCredential(value) {
  const text = String(value || "");
  return text ? `${"•".repeat(Math.min(14, Math.max(6, text.length - 4)))}${text.slice(-4)}` : "••••••••";
}

async function upsertDiscordUser(discordUser) {
  const avatar = discordUser.avatar
    ? `https://cdn.discordapp.com/avatars/${discordUser.id}/${discordUser.avatar}.png`
    : `https://cdn.discordapp.com/embed/avatars/0.png`;

  await pool.query(
    `INSERT INTO users (discord_id, username, avatar, first_login, last_login, updated_at)
     VALUES ($1, $2, $3, NOW(), NOW(), NOW())
     ON CONFLICT (discord_id) DO UPDATE
     SET username = EXCLUDED.username,
         avatar = EXCLUDED.avatar,
         last_login = NOW(),
         updated_at = NOW()`,
    [String(discordUser.id), String(discordUser.username || "Unknown"), avatar]
  );

  const row = await pool.query(
    `SELECT selected_bot FROM users WHERE discord_id = $1`,
    [String(discordUser.id)]
  );
  const selectedBot = row.rows[0]?.selected_bot || null;

  return {
    id: String(discordUser.id),
    username: discordUser.username,
    avatar,
    selectedBot: selectedBot && ["1","3","4"].includes(String(selectedBot)) ? String(selectedBot) : null,
  };
}

async function initPostgres() {
  const client = await pool.connect();
  try {
    await client.query("SELECT 1");
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_store (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS script_sources (
        script_id TEXT PRIMARY KEY,
        protected_source TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Persistent Discord users: login/account data lives in PostgreSQL.
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        discord_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        avatar TEXT,
        selected_bot TEXT,
        first_login TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_login TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS selected_bot TEXT`);

    // Persistent express-session data: Discord login survives Railway restarts/deploys.
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        sid TEXT PRIMARY KEY,
        sess JSONB NOT NULL,
        expire TIMESTAMPTZ NOT NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions (expire)`);
    await client.query(`DELETE FROM user_sessions WHERE expire <= NOW()`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS premium_key_shares (
        key_hash TEXT PRIMARY KEY,
        owner_discord_id TEXT NOT NULL,
        recipient_discord_id TEXT NOT NULL,
        recipient_username TEXT NOT NULL,
        plan TEXT NOT NULL CHECK (plan IN ('premium', 'ultra')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'revoked')),
        expires_at TIMESTAMPTZ,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        decided_at TIMESTAMPTZ,
        blocked_attempts JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS premium_key_shares_owner_idx ON premium_key_shares (owner_discord_id, status, requested_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS premium_key_shares_recipient_idx ON premium_key_shares (recipient_discord_id, status, expires_at)`);

    // Hosted IPA files for the IPA Installer (bytes live in PostgreSQL so they survive redeploys).
    await client.query(`
      CREATE TABLE IF NOT EXISTS ipa_files (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        size BIGINT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        bundle_id TEXT,
        version TEXT,
        display_name TEXT,
        uploaded_by TEXT,
        uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        data BYTEA NOT NULL
      )
    `);
    await client.query(`ALTER TABLE ipa_files ADD COLUMN IF NOT EXISTS rebranded_data BYTEA`);
    await client.query(`ALTER TABLE ipa_files ADD COLUMN IF NOT EXISTS brand_name TEXT`);
    await client.query(`ALTER TABLE ipa_files ADD COLUMN IF NOT EXISTS brand_icons TEXT`);
    await client.query(`ALTER TABLE ipa_files ADD COLUMN IF NOT EXISTS rebranded_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE ipa_files ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'ready'`);
    // An "uploading" row that survived a restart is a dead partial: clear it.
    await client.query(`DELETE FROM ipa_files WHERE upload_status = 'uploading'`);

    for (const [key, file] of [
      ["scripts", DB_FILE],
      ["keys", KEYS_FILE],
      ["botconfig", BOT_CONFIG_FILE],
      ["guilds", GUILDS_FILE],
      ["premium", PREMIUM_FILE],
      ["premium_keys", PREMIUM_KEYS_FILE],
      ["hwid_cooldowns", HWID_COOLDOWN_FILE],
      ["obf_usage", OBF_USAGE_FILE],
      ["blacklist", BLACKLIST_FILE],
      ["bot_stats", BOT_STATS_FILE],
      ["payments", PAYMENTS_FILE],
      ["cookies", COOKIES_FILE],
    ]) {
      const result = await client.query("SELECT value FROM app_store WHERE key = $1", [key]);
      if (result.rowCount) {
        memoryStore[key] = result.rows[0].value;
      } else {
        let value = STORE_DEFAULTS[key];
        try {
          if (fs.existsSync(file)) value = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (e) {
          console.warn(`⚠ Could not migrate ${file}:`, e.message);
        }
        memoryStore[key] = value;
        await client.query(
          `INSERT INTO app_store (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`,
          [key, JSON.stringify(value)]
        );
      }
    }

    const sourceRows = await client.query("SELECT script_id, protected_source FROM script_sources");
    for (const row of sourceRows.rows) {
      scriptSourceCache.set(String(row.script_id), row.protected_source);
    }

    // Migrate old protected Lua files into PostgreSQL once.
    const scripts = Array.isArray(memoryStore.scripts) ? memoryStore.scripts : [];
    let scriptsChanged = false;
    for (const script of scripts) {
      const id = String(script.id || "");
      if (!id || scriptSourceCache.has(id)) continue;
      const filepath = path.join(SCRIPTS_DIR, script.filename || `${id}.lua`);
      if (!fs.existsSync(filepath)) continue;
      const protectedSource = fs.readFileSync(filepath, "utf8");
      await client.query(
        `INSERT INTO script_sources (script_id, protected_source, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (script_id) DO UPDATE SET protected_source = EXCLUDED.protected_source, updated_at = NOW()`,
        [id, protectedSource]
      );
      scriptSourceCache.set(id, protectedSource);
      scriptsChanged = true;
    }

    if (scriptsChanged) {
      console.log("Existing script source files migrated to PostgreSQL.");
    }

    databaseReady = true;
    console.log("PostgreSQL connected and data store initialized.");
  } finally {
    client.release();
  }
}

async function saveScriptSource(scriptId, protectedSource) {
  const id = String(scriptId);
  try {
    await pool.query(
      `INSERT INTO script_sources (script_id, protected_source, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (script_id)
       DO UPDATE SET protected_source = EXCLUDED.protected_source, updated_at = NOW()`,
      [id, protectedSource]
    );
    scriptSourceCache.set(id, protectedSource);
  } catch (e) {
    console.error("❌ PostgreSQL script source write failed:", e.message);
    throw e;
  }
}

async function deleteScriptSource(scriptId) {
  const id = String(scriptId);
  try {
    await pool.query("DELETE FROM script_sources WHERE script_id = $1", [id]);
    scriptSourceCache.delete(id);
  } catch (e) {
    console.error("❌ PostgreSQL script source delete failed:", e.message);
    throw e;
  }
}

// ==================== SOURCE PROTECTION (Kingmor KM1) ====================
// Inspired by Faulmor-style staged delivery: source is XOR-scrambled at rest
// with a per-script key derived from API_SECRET. Loader decrypts only after
// key/HWID checks. This is NOT Faulmor's proprietary VM — that runs only on
// their servers — but the same idea: plain Lua never sits on disk / in transit
// without a gate.
function deriveScriptKey(scriptId) {
  return crypto.createHmac("sha256", String(API_SECRET || "kingmor")).update(String(scriptId)).digest();
}

/**
 * Deterministic seed for obfuscateLua(), derived from scriptId + API_SECRET.
 * Needed so large scripts delivered in multiple HTTP parts (pack mode) can be
 * re-obfuscated IDENTICALLY on each separate part request / Railway replica —
 * obfuscateLua is normally random per call, which breaks multi-part reassembly.
 */
function deriveObfSeed(scriptId) {
  return crypto.createHmac("sha256", String(API_SECRET || "kingmor")).update("obf:" + String(scriptId)).digest();
}

function xorScramble(buf, keyBuf) {
  const out = Buffer.allocUnsafe(buf.length);
  const kl = keyBuf.length;
  for (let i = 0; i < buf.length; i++) {
    const ki = keyBuf[i % kl];
    const drift = ((i * 131 + Math.floor(i / kl)) % 256);
    out[i] = buf[i] ^ ki ^ drift;
  }
  return out;
}

function deriveSourceAeadKey(scriptId) {
  return crypto.createHmac("sha256", String(API_SECRET || "the-lab-fallback-key")).update(`source:${String(scriptId)}`).digest();
}

/** Encrypt plaintext Lua → versioned authenticated payload for storage. */
function protectSource(plain, scriptId) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveSourceAeadKey(scriptId), iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(String(plain), "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `KM2:${iv.toString("base64url")}:${tag.toString("base64url")}:${enc.toString("base64url")}`;
}

/** Decrypt authenticated KM2, legacy KM1, or pass-through old plaintext. */
function unprotectSource(stored, scriptId) {
  if (stored == null) return "";
  const s = String(stored);
  if (s.startsWith("KM2:")) {
    try {
      const [, ivText, tagText, dataText] = s.split(":");
      const decipher = crypto.createDecipheriv("aes-256-gcm", deriveSourceAeadKey(scriptId), Buffer.from(ivText, "base64url"));
      decipher.setAuthTag(Buffer.from(tagText, "base64url"));
      return Buffer.concat([decipher.update(Buffer.from(dataText, "base64url")), decipher.final()]).toString("utf8");
    } catch (e) {
      console.error("Authenticated source decrypt failed:", e.message);
      return "";
    }
  }
  if (!s.startsWith("KM1:")) return s; // legacy plaintext uploads
  try {
    const key = deriveScriptKey(scriptId);
    const enc = Buffer.from(s.slice(4), "base64");
    return xorScramble(enc, key).toString("utf8");
  } catch (e) {
    console.error("unprotectSource failed:", e.message);
    return "";
  }
}

function readScriptSource(script) {
  const id = String(script?.id || "");
  const cached = scriptSourceCache.get(id);
  if (cached != null) return unprotectSource(cached, id);

  // PostgreSQL is the source of truth. Local Lua files are only migration input at startup.
  return null;
}

async function readScriptSourceFresh(script) {
  const id = String(script?.id || "");
  if (!id || !databaseReady) return readScriptSource(script);
  const result = await pool.query("SELECT protected_source FROM script_sources WHERE script_id = $1", [id]);
  if (!result.rowCount) return null;
  const protectedSource = result.rows[0].protected_source;
  scriptSourceCache.set(id, protectedSource);
  return unprotectSource(protectedSource, id);
}

// ==================== LUA OBFUSCATOR (KM-VM v7 — anti-static-analysis) ====================
// Hardened vs pattern-matching tools (regex on 32-int arrays, static constants, header sigs).
// - Keys never appear as plain {n,n,n,...} arrays — split into masked halves at runtime
// - Multipliers/adders randomized per-run from a safe LCG pool (not hardcoded constants)
// - Roll key split across 2 vars + reconstructed inline
// - Header comment randomized or omitted entirely
// - Seed values encoded via arithmetic expression, not raw integer literals
function obfuscateLua(plainSource, seedBuf) {
  const src = String(plainSource || "");
  if (!src.trim()) return src;

  // Deterministic byte stream when seedBuf is given (needed so multi-part
  // pack delivery can regenerate IDENTICAL obfuscated bytes across separate
  // HTTP requests / Railway replicas, with zero shared state). Falls back to
  // real crypto.randomBytes for one-shot calls (standalone OBF tool, preview).
  let __seedCounter = 0;
  let __seedBuf = Buffer.alloc(0);
  let __seedPos = 0;
  function nextBytes(n) {
    if (!seedBuf) return crypto.randomBytes(n);
    const out = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i++) {
      if (__seedPos >= __seedBuf.length) {
        const ctr = Buffer.alloc(4);
        ctr.writeUInt32BE(__seedCounter++, 0);
        __seedBuf = crypto.createHash("sha256").update(seedBuf).update(ctr).digest();
        __seedPos = 0;
      }
      out[i] = __seedBuf[__seedPos++];
    }
    return out;
  }

  const rndU32 = () => nextBytes(4).readUInt32BE(0) >>> 0;
  const id = () => {
    const A = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
    let s = A[rndU32() % A.length];
    for (let i = 1; i < 9 + (rndU32() % 5); i++) s += A[rndU32() % A.length];
    return s;
  };

  function umul32(a, b) {
    a >>>= 0; b >>>= 0;
    const a1 = a & 0xffff, a2 = a >>> 16, b1 = b & 0xffff, b2 = b >>> 16;
    return (((a1 * b1) + (((a1 * b2 + a2 * b1) & 0xffff) << 16)) >>> 0);
  }
  function scrambleLayer(input, key, seed, mul, add) {
    const out = Buffer.allocUnsafe(input.length);
    let s = seed >>> 0;
    for (let i = 0; i < input.length; i++) {
      s = (umul32(mul, s) + add) >>> 0;
      const k = key[i & 31];
      const drift = ((s >>> 8) ^ (i * 67 + 13)) & 255;
      const hi = (s >>> 16) & 255;
      out[i] = input[i] ^ k ^ drift ^ hi;
    }
    return out;
  }

  // --- ANTI-STATIC: randomize multipliers/adders from a pool of valid LCG constants ---
  // All are known good LCG params (Hull-Dobell theorem satisfied)
  const MUL_POOL = [1103515245, 214013, 1664525, 22695477, 1140671485, 134775813, 6364136223846793005n];
  const ADD_POOL = [12345, 2531011, 1013904223, 1, 12211, 2891336453, 1442695040888963407n];
  // Pick 3 distinct indices
  const pickedIdx = [];
  while (pickedIdx.length < 3) {
    const i = rndU32() % 6; // keep to non-BigInt entries (0-5)
    if (!pickedIdx.includes(i)) pickedIdx.push(i);
  }
  const muls = pickedIdx.map(i => MUL_POOL[i]);
  const adds = pickedIdx.map(i => ADD_POOL[i]);

  // 3-layer encrypt with independent random keys
  const keys = [nextBytes(32), nextBytes(32), nextBytes(32)];
  const seeds = [
    (rndU32() & 0x7fffffff) | 1,
    (rndU32() & 0x7fffffff) | 1,
    (rndU32() & 0x7fffffff) | 1,
  ];

  let buf = Buffer.from(src, "utf8");
  for (let L = 0; L < 3; L++) {
    buf = scrambleLayer(buf, keys[L], seeds[L], muls[L], adds[L]);
  }

  // final XOR with rolling position key
  const roll = nextBytes(16);
  for (let i = 0; i < buf.length; i++) {
    buf[i] ^= roll[i & 15] ^ ((i * 31) & 255);
  }
  const b64 = buf.toString("base64");

  const pieceSize = 1800 + (rndU32() % 700);
  const pieces = [];
  for (let i = 0; i < b64.length; i += pieceSize) pieces.push(b64.slice(i, i + pieceSize));
  const order = pieces.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = rndU32() % (i + 1);
    const t = order[i]; order[i] = order[j]; order[j] = t;
  }
  const shuffled = order.map((oi) => pieces[oi]);

  // opcodes
  const used = new Set();
  const op = () => {
    let n; do { n = 20 + (rndU32() % 200); } while (used.has(n));
    used.add(n); return n;
  };
  const OP = {
    ENV: op(), CHK: op(), LOADK: op(), UNSHUF: op(), CONCAT: op(),
    B64: op(), ROLL: op(), DEC2: op(), DEC1: op(), DEC0: op(),
    LOAD: op(), CALL: op(), RET: op(), NOP: op(),
  };

  const program = [OP.ENV, OP.CHK, OP.NOP];
  for (let i = 1; i <= shuffled.length; i++) program.push(OP.LOADK, i);
  program.push(OP.UNSHUF, OP.CONCAT, OP.B64, OP.ROLL, OP.DEC2, OP.DEC1, OP.DEC0, OP.LOAD, OP.CALL, OP.RET);

  function rndStr(n) {
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/!@#";
    let s = "";
    for (let i = 0; i < n; i++) s += A[rndU32() % A.length];
    return s;
  }
  const decoyN = Math.min(50, 10 + Math.floor(src.length / 1000));
  const decoys = Array.from({ length: decoyN }, () => `[=[${rndStr(100 + rndU32() % 180)}]=]`);
  const poolA = Array.from({ length: 48 }, () => rndU32() % 256).join(",");
  const poolB = Array.from({ length: 48 }, () => rndU32() % 1e6).join(",");

  const v = {};
  for (const k of ["ls","k0","k1","k2","km0","km1","km2","s0","s1","s2","m0","m1","m2","a0","a1","a2",
    "roll","rA","rB","chunks","ord","code","xor","b64","layer","umul","st","pc","n","decoy","pa","pb","tmp"]) {
    v[k] = id();
  }

  // --- ANTI-STATIC: mask each 32-byte key by XOR with a random 32-byte mask ---
  // Output: two arrays of 32 ints each, neither matches the tool's regex for "the real key"
  // Lua runtime recovers original key = masked[i] XOR kmask[i]
  const kMasked = keys.map(k => {
    const mask = nextBytes(32);
    const masked = Buffer.allocUnsafe(32);
    for (let i = 0; i < 32; i++) masked[i] = (k[i] + mask[i]) % 256;
    return { masked: Array.from(masked).join(","), mask: Array.from(mask).join(",") };
  });

  // --- ANTI-STATIC: split roll key into two 8-byte halves stored in separate vars ---
  const rollA = Array.from(roll.slice(0, 8)).join(",");
  const rollB = Array.from(roll.slice(8, 16)).join(",");

  // --- ANTI-STATIC: encode seeds as arithmetic expression, not raw int literal ---
  // seed = (base + offset) where base and offset are random but sum to original seed
  const seedExprs = seeds.map(s => {
    const offset = rndU32() & 0xffffff;
    const base = (s - offset + 0x100000000) >>> 0;
    return `(${base}+${offset})%4294967296`;
  });

  // --- ANTI-STATIC: encode mul/add constants via XOR expression ---
  const mulExprs = muls.map(m => {
    const x = rndU32() & 0xffff;
    return `(${m ^ x})~${x}`; // Lua: bit32 not available in all contexts; use math trick instead
  });
  // Fallback: encode as sum of two random halves (simpler, works without bit32)
  const mulEncoded = muls.map(m => {
    const half = rndU32() & 0x3fffffff;
    return `(${half}+(${(m - half + 0x100000000) >>> 0}))`;
  });
  const addEncoded = adds.map(a => {
    const half = rndU32() & 0x3fffffff;
    return `(${half}+(${(a - half + 0x100000000) >>> 0}))`;
  });

  // --- ANTI-STATIC: randomize comment header (blank, fake, or random string) ---
  const headerVariants = [
    ``,
    `-- ${rndStr(8 + rndU32() % 12)}`,
    `-- v${1 + rndU32() % 9}.${rndU32() % 10}`,
    `-- ${["runtime","loader","module","core","init","main"][rndU32() % 6]}`,
  ];
  const header = headerVariants[rndU32() % headerVariants.length];

  const chunksLua = shuffled.map((p, i) => `[${i + 1}]=[=[${p}]=]`).join(",");
  const ordLua = order.map((o, i) => `[${i + 1}]=${o + 1}`).join(",");
  const codeLua = program.join(",");
  const decoyLua = decoys.join(",");

  return `${header}
return(function()
local ${v.ls}=loadstring or load
if type(${v.ls})~="function" then
  local e=(_ENV or _G)
  if type(e)=="table" then ${v.ls}=e.loadstring or e.load end
end
if type(${v.ls})~="function" then return end
local ${v.km0}={${kMasked[0].mask}}
local ${v.k0}=(function() local t={${kMasked[0].masked}} local r={} for i=1,32 do r[i]=t[i]~=nil and (t[i]+${v.km0}[i])%256 or 0 end return r end)()
local ${v.km1}={${kMasked[1].mask}}
local ${v.k1}=(function() local t={${kMasked[1].masked}} local r={} for i=1,32 do r[i]=t[i]~=nil and (t[i]+${v.km1}[i])%256 or 0 end return r end)()
local ${v.km2}={${kMasked[2].mask}}
local ${v.k2}=(function() local t={${kMasked[2].masked}} local r={} for i=1,32 do r[i]=t[i]~=nil and (t[i]+${v.km2}[i])%256 or 0 end return r end)()
local ${v.s0}=${seedExprs[0]}
local ${v.s1}=${seedExprs[1]}
local ${v.s2}=${seedExprs[2]}
local ${v.m0}=${mulEncoded[0]}
local ${v.m1}=${mulEncoded[1]}
local ${v.m2}=${mulEncoded[2]}
local ${v.a0}=${addEncoded[0]}
local ${v.a1}=${addEncoded[1]}
local ${v.a2}=${addEncoded[2]}
local ${v.rA}={${rollA}}
local ${v.rB}={${rollB}}
local ${v.roll}=(function() local t={} for i=1,8 do t[i]=${v.rA}[i] end for i=1,8 do t[8+i]=${v.rB}[i] end return t end)()
local ${v.chunks}={${chunksLua}}
local ${v.ord}={${ordLua}}
local ${v.code}={${codeLua}}
local ${v.decoy}={${decoyLua}}
local ${v.pa}={${poolA}}
local ${v.pb}={${poolB}}
local function ${v.xor}(a,c)
  a=math.floor(a)%256
  c=math.floor(c)%256
  local r,p=0,1
  for _=1,8 do
    local x,y=a%2,c%2
    if x~=y then r=r+p end
    a=(a-x)/2
    c=(c-y)/2
    p=p*2
  end
  return r
end
local function ${v.umul}(a,b)
  a=a%4294967296
  b=b%4294967296
  local a1=a%65536
  local a2=math.floor(a/65536)%65536
  local b1=b%65536
  local b2=math.floor(b/65536)%65536
  local low=a1*b1
  local mid=a1*b2+a2*b1
  return (low+(mid%65536)*65536)%4294967296
end
local function ${v.b64}(data)
  local A="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  local L={}
  for i=1,#A do L[string.sub(A,i,i)]=i-1 end
  data=string.gsub(tostring(data or ""),"[^A-Za-z0-9%+/=]","")
  local out,val,bits={},0,0
  for i=1,#data do
    local ch=string.sub(data,i,i)
    if ch=="=" then break end
    local f=L[ch]
    if f then
      val=val*64+f
      bits=bits+6
      if bits>=8 then
        bits=bits-8
        local d=2^bits
        out[#out+1]=string.char(math.floor(val/d)%256)
        val=val%d
      end
    end
  end
  return table.concat(out)
end
local function ${v.layer}(raw,key,st,mul,add)
  local chunks,buf,bi={},{},0
  st=st%4294967296
  for i=1,#raw do
    st=(${v.umul}(mul,st)+add)%4294967296
    local k=key[((i-1)%32)+1]
    local drift=${v.xor}(math.floor(st/256),i*67+13)
    local hi=${v.xor}(math.floor(st/65536),0)
    bi=bi+1
    buf[bi]=string.char(${v.xor}(${v.xor}(${v.xor}(string.byte(raw,i),k),drift),hi))
    if bi>=4096 then
      chunks[#chunks+1]=table.concat(buf)
      buf={}
      bi=0
    end
  end
  if bi>0 then chunks[#chunks+1]=table.concat(buf) end
  return table.concat(chunks)
end
pcall(function() if #${v.pa}==99999 then print(${v.decoy}[1]) end end)
local ${v.st}={}
local ${v.pc}=1
local ${v.n}=#${v.code}
local ${v.tmp}=nil
while ${v.pc}<=${v.n} do
  local op=${v.code}[${v.pc}]
  ${v.pc}=${v.pc}+1
  if op==${OP.NOP} then
    ${v.tmp}=(${v.tmp} or 0)+1
  elseif op==${OP.ENV} then
    if type(${v.ls})~="function" then ${v.ls}=loadstring or load end
    do
      local okDbg,info=pcall(function() return debug and debug.getinfo and debug.getinfo(${v.ls}) end)
      if okDbg and info and info.what~="C" then return end
    end
  elseif op==${OP.CHK} then
    if type(${v.chunks})~="table" or type(${v.code})~="table" then return end
  elseif op==${OP.LOADK} then
    local idx=${v.code}[${v.pc}]
    ${v.pc}=${v.pc}+1
    ${v.st}[#${v.st}+1]=${v.chunks}[idx]
  elseif op==${OP.UNSHUF} then
    local slots={}
    for i=1,#${v.st} do
      slots[${v.ord}[i]]=${v.st}[i]
    end
    ${v.st}=slots
  elseif op==${OP.CONCAT} then
    local parts={}
    for i=1,#${v.st} do parts[i]=${v.st}[i] end
    ${v.st}={table.concat(parts)}
  elseif op==${OP.B64} then
    ${v.st}[1]=${v.b64}(${v.st}[1])
  elseif op==${OP.ROLL} then
    local raw=${v.st}[1]
    local out,buf,bi={},{},0
    for i=1,#raw do
      local b=string.byte(raw,i)
      b=${v.xor}(${v.xor}(b,${v.roll}[((i-1)%16)+1]),(i*31)%256)
      bi=bi+1
      buf[bi]=string.char(b)
      if bi>=4096 then out[#out+1]=table.concat(buf) buf={} bi=0 end
    end
    if bi>0 then out[#out+1]=table.concat(buf) end
    ${v.st}[1]=table.concat(out)
  elseif op==${OP.DEC2} then
    ${v.st}[1]=${v.layer}(${v.st}[1],${v.k2},${v.s2},${v.m2},${v.a2})
  elseif op==${OP.DEC1} then
    ${v.st}[1]=${v.layer}(${v.st}[1],${v.k1},${v.s1},${v.m1},${v.a1})
  elseif op==${OP.DEC0} then
    ${v.st}[1]=${v.layer}(${v.st}[1],${v.k0},${v.s0},${v.m0},${v.a0})
  elseif op==${OP.LOAD} then
    if type(${v.ls})~="function" then return end
    local fn,err=${v.ls}("-- HAHA GOT U 😂😂\\n"..${v.st}[1])
    if not fn then return end
    ${v.st}[1]=fn
  elseif op==${OP.CALL} then
    local fn=${v.st}[1]
    ${v.st}[1]=nil
    if type(fn)=="function" then
      local ok,err=pcall(fn)
      if not ok then error(tostring(err),0) end
    end
  elseif op==${OP.RET} then
    break
  end
end
end)()
`;
}
// Ephemeral encrypted delivery for reliable large-script loading
const DELIVER_DIR = path.join(DATA_DIR, "deliver");
fs.mkdirSync(DELIVER_DIR, { recursive: true });

function scrambleBuffer(buf, key, seed) {
  const out = Buffer.allocUnsafe(buf.length);
  let s = seed >>> 0;
  for (let i = 0; i < buf.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const k = key[i & 31];
    const drift = ((s & 255) ^ ((i * 131) & 255)) & 255;
    out[i] = buf[i] ^ k ^ drift;
  }
  return out;
}

/** Scramble only a slice, advancing LCG to the correct global offset (multi-instance safe). */

// ==================== OBF MODES (menu /obf only) ====================
// Deliver-path still uses obfuscateLua() only. These modes are for standalone tool.
const OBF_MODES = {
  vortex: {
    id: "vortex",
    name: "Vortex Spiral \u00b7 NEW",
    desc: "Bytes wind into rings of 48; every ring is spun by a hidden per-ring rotation, then sealed with an XOR key and additive drift keyed to each byte's original index. Portable Lua 5.1.",
  },
  eclipse: {
    id: "eclipse",
    name: "Eclipse Veil \u00b7 NEW",
    desc: "Every real byte hides on the even lane between random decoy bytes; the loader reads only the even lane under an XOR key and rolling additive drift. Portable Lua 5.1, larger output.",
  },
  prism: {
    id: "prism",
    name: "Prism Cascade \u00b7 NEW",
    desc: "Every byte is bit-rotated by a hidden amount from a 32-byte key, then XOR-masked with a second key lane. Pure arithmetic, no bit library. Portable Lua 5.1.",
  },
  onyx: {
    id: "onyx",
    name: "Onyx Lattice \u00b7 NEW",
    desc: "Byte-permutation lattice: every byte passes a shuffled substitution box that rotates per block, over a split dual-cipher stream. Portable Lua 5.1.",
  },
  helix: {
    id: "helix",
    name: "Helix Cipher \u00b7 NEW",
    desc: "Helical byte winding: each block is wound on a hidden stride, then sealed with a rolling XOR keystream and additive drift. Portable Lua 5.1.",
  },
  quasar: {
    id: "quasar",
    name: "Quasar Drift \u00b7 NEW",
    desc: "Four alternating affine ciphers drift across the script while random decoy streams pad both ends. Portable Lua 5.1.",
  },
  ironshroud: {
    id: "ironshroud",
    name: "Iron Shroud \u00b7 NEW",
    desc: "Every 64-byte block carries its own XOR key under a multiplicative-rolling additive cipher, padded with random decoy bytes. A raw dump reads as junk. Portable Lua 5.1.",
  },
  phantom: {
    id: "phantom",
    name: "Phantom Chain \u00b7 NEW",
    desc: "Chained cipher stream: each byte locks to the byte before it with a rolling key, then the chunks ship shuffled. Cut one link and the chain collapses. Portable Lua 5.1.",
  },
  lubmour: {
    id: "lubmour",
    name: "LUBMOUR OBF",
    desc: "Balanced: up to 2 randomized loader passes; Fortress: up to 3. Extra passes stop at 2 MiB intermediate or 12 MiB final output. Requires loadstring/load; larger output and slower startup are expected.",
  },
  kingmor: {
    id: "kingmor",
    name: "VALUTMOR Base · one pass",
    desc: "Existing single-pass randomized loader and layered byte transform; requires loadstring/load in the target runtime.",
  },
  light: {
    id: "light",
    name: "Light · max compatibility",
    desc: "Minimal XOR + base64 — max compatibility, Lua 5.1 / Luau / all executors",
  },
  luau51: {
    id: "luau51",
    name: "Luau / Lua 5.1",
    desc: "Portable Lua 5.1 & Luau safe — no getfenv, no bit32, stable on Roblox",
  },
  strong: {
    id: "strong",
    name: "Strong · legacy two-pass",
    desc: "Existing two-pass wrapper for smaller payloads; large payloads fall back to one pass.",
  },
  arithmetic: {
    id: "arithmetic",
    name: "Arithmetic Stream",
    desc: "Single-stream reversible affine byte mapping with Base64; portable Lua 5.1 and compact output.",
  },
  segmented: {
    id: "segmented",
    name: "Segment Shuffle",
    desc: "Independent per-chunk arithmetic mapping with randomized block order; portable Lua 5.1, larger wrapper.",
  },
  obsidian: {
    id: "obsidian",
    name: "Obsidian Vault \u00b7 NEW",
    desc: "Dual-layer seal: fixed-key XOR table under a rolling additive cipher, chunked base64 shell. Portable Lua 5.1, fast startup.",
  },
  nebula: {
    id: "nebula",
    name: "Nebula Split \u00b7 NEW",
    desc: "Splits the script into random-size shards, each sealed with its own cipher (additive or multiplicative) in shuffled order. No two builds alike.",
  },
  voidglass: {
    id: "voidglass",
    name: "Void Glass \u00b7 NEW",
    desc: "Numeric byte vault with randomized decoy cells interleaved between real bytes and shuffled slots; the loader walks the index map. Portable Lua 5.1, larger output.",
  },
  luraph: {
    id: "luraph",
    name: "Luraph \u00b7 Premium",
    desc: "Obfuscated on Luraph's cloud (virtualization, bytecode mutation, control-flow scrambling). Premium & Ultra plans only.",
  },
};

/** Light: tiny bootstrap, highest run rate */
function obfuscateLuaLight(plainSource) {
  const src = String(plainSource || "");
  if (!src.trim()) return src;
  const rndU32 = () => crypto.randomBytes(4).readUInt32BE(0) >>> 0;
  const id = () => {
    const A = "abcdefghijkmnopqrstuvwxyz";
    let s = "_";
    for (let i = 0; i < 8; i++) s += A[rndU32() % A.length];
    return s;
  };
  const key = crypto.randomBytes(16);
  const seed = (rndU32() & 0x7fffffff) | 1;
  const buf = Buffer.from(src, "utf8");
  const out = Buffer.allocUnsafe(buf.length);
  let s = seed >>> 0;
  for (let i = 0; i < buf.length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = buf[i] ^ key[i & 15] ^ (s & 255);
  }
  const b64 = out.toString("base64");
  const piece = 3000;
  const parts = [];
  for (let i = 0; i < b64.length; i += piece) parts.push(b64.slice(i, i + piece));
  const K = id(), S = id(), P = id(), D = id(), L = id();
  const keyLua = Array.from(key).join(",");
  const partsLua = parts.map((p, i) => `[${i + 1}]=[=[${p}]=]`).join(",");
  return `-- This Obfuscate Generated By VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Light
local ${K}={${keyLua}}
local ${S}=${seed}
local ${P}={${partsLua}}
local function ${D}(data)
  local A="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  local M={} for i=1,#A do M[A:sub(i,i)]=i-1 end
  data=(tostring(data or "")):gsub("[^A-Za-z0-9%+/=]","")
  local o,v,b={},0,0
  for i=1,#data do
    local c=data:sub(i,i)
    if c=="=" then break end
    local f=M[c]
    if f then
      v=v*64+f; b=b+6
      if b>=8 then b=b-8; local d=2^b; o[#o+1]=string.char(math.floor(v/d)%256); v=v%d end
    end
  end
  return table.concat(o)
end
local function ${L}()
  local raw=${D}(table.concat(${P}))
  local st=${S}
  local chunks,buf,bi={},{},0
  for i=1,#raw do
    st=(1103515245*st+12345)%4294967296
    local k=${K}[((i-1)%16)+1]
    bi=bi+1
    buf[bi]=string.char(bit32 and bit32.bxor(string.byte(raw,i),k,st%256) or (function(a,c,d)
      a,c,d=a%256,c%256,d%256
      local r,p=0,1
      for _=1,8 do
        local x,y,z=a%2,c%2,d%2
        local t=x+y+z
        if t%2==1 then r=r+p end
        a,c,d,p=(a-x)/2,(c-y)/2,(d-z)/2,p*2
      end
      return r
    end)(string.byte(raw,i),k,st%256))
    if bi>=4096 then chunks[#chunks+1]=table.concat(buf); buf={}; bi=0 end
  end
  if bi>0 then chunks[#chunks+1]=table.concat(buf) end
  return table.concat(chunks)
end
local load=loadstring or load
local fn=load("-- HAHA GOT U 😂😂\\n"..${L}())
if fn then pcall(fn) end
`;
}

/** Luau / Lua 5.1 portable medium — no getfenv, pure portable xor */
function obfuscateLuaLuau51(plainSource) {
  const src = String(plainSource || "");
  if (!src.trim()) return src;
  const rndU32 = () => crypto.randomBytes(4).readUInt32BE(0) >>> 0;
  const id = () => {
    const A = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
    let s = A[rndU32() % A.length];
    for (let i = 1; i < 8; i++) s += A[rndU32() % A.length];
    return s;
  };
  const key1 = crypto.randomBytes(32);
  const key2 = crypto.randomBytes(32);
  const seed1 = (rndU32() & 0x7fffffff) | 1;
  const seed2 = (rndU32() & 0x7fffffff) | 1;
  function layer(buf, key, seed) {
    const out = Buffer.allocUnsafe(buf.length);
    let s = seed >>> 0;
    for (let i = 0; i < buf.length; i++) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      out[i] = buf[i] ^ key[i & 31] ^ (s & 255) ^ ((s >>> 8) & 255);
    }
    return out;
  }
  let buf = Buffer.from(src, "utf8");
  buf = layer(buf, key1, seed1);
  buf = layer(buf, key2, seed2);
  const b64 = buf.toString("base64");
  const piece = 2500;
  const parts = [];
  for (let i = 0; i < b64.length; i += piece) parts.push(b64.slice(i, i + piece));
  const v = { k1: id(), k2: id(), s1: id(), s2: id(), p: id(), x: id(), b: id(), d: id(), r: id() };
  const partsLua = parts.map((p, i) => `[${i + 1}]=[=[${p}]=]`).join(",");
  return `-- This Obfuscate Generated By VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Luau / Lua 5.1
local ${v.k1}={${Array.from(key1).join(",")}}
local ${v.k2}={${Array.from(key2).join(",")}}
local ${v.s1}=${seed1}
local ${v.s2}=${seed2}
local ${v.p}={${partsLua}}
local function ${v.x}(a,c)
  a=math.floor(a)%256 c=math.floor(c)%256
  local r,p=0,1
  for _=1,8 do
    local x,y=a%2,c%2
    if x~=y then r=r+p end
    a=(a-x)/2 c=(c-y)/2 p=p*2
  end
  return r
end
local function ${v.b}(data)
  local A="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  local L={} for i=1,#A do L[string.sub(A,i,i)]=i-1 end
  data=string.gsub(tostring(data or ""),"[^A-Za-z0-9%+/=]","")
  local out,val,bits={},0,0
  for i=1,#data do
    local ch=string.sub(data,i,i)
    if ch=="=" then break end
    local f=L[ch]
    if f then
      val=val*64+f bits=bits+6
      if bits>=8 then
        bits=bits-8
        local d=2^bits
        out[#out+1]=string.char(math.floor(val/d)%256)
        val=val%d
      end
    end
  end
  return table.concat(out)
end
local function ${v.d}(raw,key,st)
  local chunks,buf,bi={},{},0
  st=st%4294967296
  for i=1,#raw do
    st=(1103515245*st+12345)%4294967296
    local k=key[((i-1)%32)+1]
    bi=bi+1
    buf[bi]=string.char(${v.x}(${v.x}(string.byte(raw,i),k),${v.x}(st%256,math.floor(st/256)%256)))
    if bi>=4096 then chunks[#chunks+1]=table.concat(buf) buf={} bi=0 end
  end
  if bi>0 then chunks[#chunks+1]=table.concat(buf) end
  return table.concat(chunks)
end
local function ${v.r}()
  local raw=${v.b}(table.concat(${v.p}))
  raw=${v.d}(raw,${v.k2},${v.s2})
  raw=${v.d}(raw,${v.k1},${v.s1})
  local load=loadstring or load
  if type(load)~="function" then return end
  local fn=load("-- HAHA GOT U 😂😂\\n"..raw)
  if fn then local ok,err=pcall(fn) if not ok then error(tostring(err),0) end end
end
${v.r}()
`;
}

function randomObfLuaIdentifier() {
  const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const bytes = crypto.randomBytes(11);
  let name = "_";
  for (const byte of bytes) name += letters[byte % letters.length];
  return name;
}

function makeLuaBase64Decoder(name) {
  return `local function ${name}(data)
  local alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  local map={} for i=1,#alphabet do map[alphabet:sub(i,i)]=i-1 end
  data=(tostring(data or "")):gsub("[^A-Za-z0-9%+/=]","")
  local out,value,bits={},0,0
  for i=1,#data do
    local char=data:sub(i,i)
    if char=="=" then break end
    local digit=map[char]
    if digit then
      value=value*64+digit; bits=bits+6
      if bits>=8 then
        bits=bits-8
        local divisor=2^bits
        out[#out+1]=string.char(math.floor(value/divisor)%256)
        value=value%divisor
      end
    end
  end
  return table.concat(out)
end`;
}

function affineEncodeBytes(input, key, step) {
  const output = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i++) output[i] = (input[i] * 197 + key + i * step) % 256;
  return output;
}

function obfuscateLuaArithmeticStream(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const input = Buffer.from(source, "utf8");
  const key = crypto.randomInt(0, 256);
  const step = crypto.randomInt(1, 256);
  const encoded = affineEncodeBytes(input, key, step).toString("base64");
  const pieceSize = 3000;
  const parts = [];
  for (let i = 0; i < encoded.length; i += pieceSize) parts.push(encoded.slice(i, i + pieceSize));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const [keyName, stepName, partsName, decodeName, rawName, outputName, indexName, byteName, loadName, fnName] =
    Array.from({ length: 10 }, randomObfLuaIdentifier);

  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Arithmetic Stream (portable Lua 5.1)
local ${keyName}=${key}
local ${stepName}=${step}
local ${partsName}={${partsLua}}
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outputName}={}
for ${indexName}=1,#${rawName} do
  local ${byteName}=string.byte(${rawName},${indexName})
  ${outputName}[${indexName}]=string.char(((${byteName}-${keyName}-(((${indexName}-1)*${stepName})%256))*13)%256)
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U 😂😂\\n"..table.concat(${outputName}))
if ${fnName} then pcall(${fnName}) end
`;
}

function obfuscateLuaSegmentShuffle(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const input = Buffer.from(source, "utf8");
  const chunkSize = 4096;
  const chunks = [];
  for (let offset = 0, position = 1; offset < input.length; offset += chunkSize, position++) {
    const piece = input.subarray(offset, Math.min(offset + chunkSize, input.length));
    const key = crypto.randomInt(0, 256);
    const step = crypto.randomInt(1, 256);
    chunks.push({
      position,
      key,
      step,
      data: affineEncodeBytes(piece, key, step).toString("base64"),
    });
  }
  for (let i = chunks.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chunks[i], chunks[j]] = [chunks[j], chunks[i]];
  }
  const chunksLua = chunks
    .map((chunk) => `{${chunk.position},${chunk.key},${chunk.step},[=[${chunk.data}]=]}`)
    .join(",");
  const [chunksName, decodeName, outputName, indexName, entryName, rawName, plainName, byteName, innerIndexName, loadName, fnName] =
    Array.from({ length: 11 }, randomObfLuaIdentifier);

  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Segment Shuffle (portable Lua 5.1)
local ${chunksName}={${chunksLua}}
${makeLuaBase64Decoder(decodeName)}
local ${outputName}={}
for ${indexName}=1,#${chunksName} do
  local ${entryName}=${chunksName}[${indexName}]
  local ${rawName}=${decodeName}(${entryName}[4])
  local ${plainName}={}
  for ${innerIndexName}=1,#${rawName} do
    local ${byteName}=string.byte(${rawName},${innerIndexName})
    ${plainName}[${innerIndexName}]=string.char(((${byteName}-${entryName}[2]-(((${innerIndexName}-1)*${entryName}[3])%256))*13)%256)
  end
  ${outputName}[${entryName}[1]]=table.concat(${plainName})
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U 😂😂\\n"..table.concat(${outputName}))
if ${fnName} then pcall(${fnName}) end
  `;
}

function obfInverseMod256(m) {
  for (let j = 1; j < 256; j++) if ((m * j) % 256 === 1) return j;
  return 1;
}

/** Obsidian Vault: fixed-key XOR lookup table under a rolling additive cipher, chunked base64 shell. */
function obfuscateLuaObsidian(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const xk = crypto.randomInt(0, 256);
  const ak = crypto.randomInt(0, 256);
  const as = crypto.randomInt(1, 256);
  const layerA = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i++) layerA[i] = (plain[i] ^ xk) & 255;
  const layerB = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i++) layerB[i] = (layerA[i] + ak + ((i * as) % 256)) & 255;
  const payload = layerB.toString("base64");
  const pieceSize = 2800;
  const parts = [];
  for (let i = 0; i < payload.length; i += pieceSize) parts.push(payload.slice(i, i + pieceSize));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const xtab = [];
  for (let b = 0; b < 256; b++) xtab.push(b ^ xk);
  const [tabName, partsName, decodeName, rawName, outName, idxName, addName, byteName, loadName, fnName, akName, asName] =
    Array.from({ length: 12 }, randomObfLuaIdentifier);

  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Obsidian Vault (portable Lua 5.1)
local ${tabName}={${xtab.join(",")}}
local ${partsName}={${partsLua}}
local ${akName}=${ak}
local ${asName}=${as}
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outName}={}
for ${idxName}=1,#${rawName} do
  local ${byteName}=string.byte(${rawName},${idxName})
  local ${addName}=(${byteName}-${akName}-(((${idxName}-1)*${asName})%256))%256
  ${outName}[${idxName}]=string.char(${tabName}[${addName}+1])
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U 😂😂\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Nebula Split: random-size shards, each sealed with its own cipher (additive or multiplicative), shuffled order. */
function obfuscateLuaNebula(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const segs = [];
  let offset = 0, position = 1;
  while (offset < plain.length) {
    const size = Math.min(plain.length - offset, crypto.randomInt(600, 4600));
    const piece = plain.subarray(offset, offset + size);
    offset += size;
    if (crypto.randomInt(0, 2) === 0) {
      const k = crypto.randomInt(0, 256), s = crypto.randomInt(1, 256);
      const data = Buffer.alloc(size);
      for (let i = 0; i < size; i++) data[i] = (piece[i] + k + ((i * s) % 256)) & 255;
      segs.push({ position: position++, mode: 1, a: k, b: s, m: 0, data: data.toString("base64") });
    } else {
      let m = crypto.randomInt(1, 256);
      if (m % 2 === 0) m += 1;
      if (m > 255) m = 255;
      const inv = obfInverseMod256(m);
      const k = crypto.randomInt(0, 256), s = crypto.randomInt(1, 256);
      const data = Buffer.alloc(size);
      for (let i = 0; i < size; i++) data[i] = (piece[i] * m + k + ((i * s) % 256)) & 255;
      segs.push({ position: position++, mode: 2, a: k, b: s, m: inv, data: data.toString("base64") });
    }
  }
  for (let i = segs.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [segs[i], segs[j]] = [segs[j], segs[i]];
  }
  const segsLua = segs.map((s) => `{${s.position},${s.mode},${s.a},${s.b},${s.m},[=[${s.data}]=]}`).join(",");
  const [segsName, decodeName, outName, idxName, entryName, rawName, plainName, byteName, loadName, fnName] =
    Array.from({ length: 10 }, randomObfLuaIdentifier);

  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Nebula Split (portable Lua 5.1)
local ${segsName}={${segsLua}}
${makeLuaBase64Decoder(decodeName)}
local ${outName}={}
for ${idxName}=1,#${segsName} do
  local ${entryName}=${segsName}[${idxName}]
  local ${rawName}=${decodeName}(${entryName}[6])
  local ${plainName}={}
  if ${entryName}[2]==1 then
    for ${byteName}=1,#${rawName} do
      ${plainName}[${byteName}]=string.char((string.byte(${rawName},${byteName})-${entryName}[3]-(((${byteName}-1)*${entryName}[4])%256))%256)
    end
  else
    for ${byteName}=1,#${rawName} do
      ${plainName}[${byteName}]=string.char((string.byte(${rawName},${byteName})-${entryName}[3]-(((${byteName}-1)*${entryName}[4])%256))*${entryName}[5]%256)
    end
  end
  ${outName}[${entryName}[1]]=table.concat(${plainName})
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U 😂😂\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Void Glass: numeric byte vault, rolling cipher, randomized decoy cells and shuffled slots. */
function obfuscateLuaVoidglass(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const k = crypto.randomInt(0, 256);
  const s = crypto.randomInt(1, 256);
  const cells = [];
  for (let i = 0; i < plain.length; i++) {
    const enc = (plain[i] + k + ((i * s) % 256)) & 255;
    const decoys = crypto.randomInt(0, 3);
    for (let d = 0; d < decoys; d++) cells.push({ v: crypto.randomInt(0, 256), real: -1 });
    cells.push({ v: enc, real: i });
  }
  for (let i = cells.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }
  const map = new Array(plain.length);
  for (let i = 0; i < cells.length; i++) if (cells[i].real >= 0) map[cells[i].real] = i + 1;
  const [cellsName, mapName, outName, idxName, slotName, byteName, loadName, fnName] =
    Array.from({ length: 8 }, randomObfLuaIdentifier);

  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Void Glass (portable Lua 5.1)
local ${cellsName}={${cells.map((c) => c.v).join(",")}}
local ${mapName}={${map.join(",")}}
local ${outName}={}
for ${idxName}=1,#${mapName} do
  local ${slotName}=${mapName}[${idxName}]
  local ${byteName}=(${cellsName}[${slotName}]-${k}-(((${idxName}-1)*${s})%256))%256
  ${outName}[${idxName}]=string.char(${byteName})
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U 😂😂\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Vortex Spiral: bytes wind into rings of 48, each ring spun by a hidden per-ring rotation, then XOR + additive drift keyed by the byte's original index. */
function obfuscateLuaVortex(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const key = crypto.randomBytes(32);
  const a = crypto.randomInt(0, 256);
  const BLOCK = 48;
  const hcnt = crypto.randomInt(0, 40);
  const stream = [hcnt];
  for (let j = 0; j < hcnt; j++) stream.push(crypto.randomInt(0, 256));
  for (let off = 0; off < plain.length; off += BLOCK) {
    const size = Math.min(BLOCK, plain.length - off);
    const r = Math.floor(off / BLOCK);
    const rot = (key[r % 32] % 46) + 2;
    const ring = new Array(size).fill(0);
    for (let j = 0; j < size; j++) {
      const p = (j + rot) % size;
      const i = off + j;
      ring[p] = (((plain[i] ^ key[i % 32]) + a + ((i * 7) % 256)) % 256) & 255;
    }
    for (let j = 0; j < size; j++) stream.push(ring[j]);
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [partsName, nibName, kaName, aaName, decodeName, rawName, outName, posName, xbName, loadName, fnName] =
    Array.from({ length: 11 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Vortex Spiral (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${nibName}={${nib.join(",")}}
local ${kaName}={${Array.from(key).join(",")}}
local ${aaName}=${a}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outName}={}
local ${posName}=2+string.byte(${rawName},1)
local total=#${rawName}-${posName}+1
local ring=0
while ring*48<total do
  local start=ring*48
  local size=math.min(48,total-start)
  local rot=${kaName}[(ring%32)+1]%46+2
  for p=1,size do
    local c=string.byte(${rawName},${posName})
    ${posName}=${posName}+1
    local j=(p-1-rot)%size
    local i=start+j
    local b=(c-${aaName}-(i*7)%256)%256
    b=${xbName}(b,${kaName}[(i%32)+1])
    ${outName}[i+1]=string.char(b)
  end
  ring=ring+1
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Eclipse Veil: every real byte hides on the even lane between random decoy bytes, sealed with XOR + rolling additive drift. */
function obfuscateLuaEclipse(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const key = crypto.randomBytes(32);
  const a = crypto.randomInt(0, 256);
  const s = crypto.randomInt(1, 256);
  const hcnt = crypto.randomInt(0, 40);
  const stream = [hcnt];
  for (let j = 0; j < hcnt; j++) stream.push(crypto.randomInt(0, 256));
  for (let i = 0; i < plain.length; i++) {
    const b = (((plain[i] ^ key[i % 32]) + a + ((i * s) % 256)) % 256) & 255;
    stream.push(b, crypto.randomInt(0, 256));
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [partsName, nibName, kaName, aaName, ssName, decodeName, rawName, outName, xbName, loadName, fnName] =
    Array.from({ length: 11 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Eclipse Veil (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${nibName}={${nib.join(",")}}
local ${kaName}={${Array.from(key).join(",")}}
local ${aaName}=${a}
local ${ssName}=${s}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local hcnt=string.byte(${rawName},1)
local total=math.floor((#${rawName}-1-hcnt)/2)
local ${outName}={}
local pos=2+hcnt
for i=0,total-1 do
  local c=string.byte(${rawName},pos+i*2)
  local b=(c-${aaName}-(i*${ssName})%256)%256
  b=${xbName}(b,${kaName}[(i%32)+1])
  ${outName}[i+1]=string.char(b)
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Prism Cascade: each byte is bit-rotated by a hidden amount from a 32-byte key, then XOR-masked. Pure arithmetic, no bit library. */
function obfuscateLuaPrism(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const key = crypto.randomBytes(32);
  const hcnt = crypto.randomInt(0, 40);
  const stream = [hcnt];
  for (let j = 0; j < hcnt; j++) stream.push(crypto.randomInt(0, 256));
  for (let i = 0; i < plain.length; i++) {
    const k = (key[i % 32] % 7) + 1;
    const b = (((plain[i] << k) | (plain[i] >>> (8 - k))) & 255);
    stream.push(b ^ key[(i * 5 + 3) % 32]);
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [partsName, nibName, kaName, decodeName, rawName, outName, posName, xbName, loadName, fnName] =
    Array.from({ length: 10 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Prism Cascade (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${nibName}={${nib.join(",")}}
local ${kaName}={${Array.from(key).join(",")}}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${posName}=2+string.byte(${rawName},1)
local total=#${rawName}-${posName}+1
local ${outName}={}
for i=0,total-1 do
  local c=string.byte(${rawName},${posName}+i)
  local b=${xbName}(c,${kaName}[((i*5+3)%32)+1])
  local k=${kaName}[(i%32)+1]%7+1
  local rr=math.floor(b/2^k)+(b%(2^k))*2^(8-k)
  ${outName}[i+1]=string.char(rr)
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Onyx Lattice: shuffled 256-entry substitution box rotating per block, over a parity-split dual-cipher stream. */
function obfuscateLuaOnyx(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const sbox = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [sbox[i], sbox[j]] = [sbox[j], sbox[i]];
  }
  const inv = new Array(256);
  for (let i = 0; i < 256; i++) inv[sbox[i]] = i;
  const a1 = crypto.randomInt(0, 256), s1 = crypto.randomInt(1, 256);
  let m2 = crypto.randomInt(1, 256);
  if (m2 % 2 === 0) m2 += 1;
  if (m2 > 255) m2 = 255;
  const minv2 = obfInverseMod256(m2);
  const a2 = crypto.randomInt(0, 256), s2 = crypto.randomInt(1, 256);
  const BLOCK = 64;
  const keys = [];
  const stream = [];
  for (let off = 0; off < plain.length; off += BLOCK) {
    const size = Math.min(BLOCK, plain.length - off);
    const r = crypto.randomInt(0, 256);
    keys.push(r);
    for (let j = 0; j < size; j++) {
      const i = off + j;
      let t;
      if (i % 2 === 0) t = (plain[i] + a1 + ((i * s1) % 256)) & 255;
      else t = (plain[i] * m2 + a2 + ((i * s2) % 256)) & 255;
      stream.push(sbox[(t + r) & 255]);
    }
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const [partsName, sboxName, invName, keysName, decodeName, rawName, outName, posName, gName, byteName, tName, loadName, fnName, a1Name, s1Name, m2Name, mvName, a2Name, s2Name] =
    Array.from({ length: 19 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Onyx Lattice (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${sboxName}={${sbox.join(",")}}
local ${invName}={${inv.join(",")}}
local ${keysName}={${keys.join(",")}}
local ${a1Name}=${a1}
local ${s1Name}=${s1}
local ${m2Name}=${m2}
local ${mvName}=${minv2}
local ${a2Name}=${a2}
local ${s2Name}=${s2}
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outName}={}
local ${posName}=1
local ${gName}=0
local b=0
while ${posName}<=#${rawName} do
  b=b+1
  local rot=${keysName}[b]
  for ${byteName}=1,64 do
    if ${posName}>#${rawName} then break end
    ${gName}=${gName}+1
    local ${tName}=string.byte(${rawName},${posName})
    ${posName}=${posName}+1
    ${tName}=(${invName}[${tName}+1]-rot)%256
    local idx=${gName}-1
    if idx%2==0 then
      ${tName}=(${tName}-${a1Name}-(idx*${s1Name})%256)%256
    else
      ${tName}=(${tName}-${a2Name}-(idx*${s2Name})%256)*${mvName}%256
    end
    ${outName}[${gName}]=string.char(${tName})
  end
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Helix Cipher: helical block winding, then a rolling XOR keystream and additive drift over stream order. */
function obfuscateLuaHelix(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  let stride = crypto.randomInt(3, 32);
  if (stride % 2 === 0) stride += 1;
  if (stride > 31) stride = 31;
  const xs = [];
  for (let i = 0; i < 16; i++) xs.push(crypto.randomInt(0, 256));
  const a = crypto.randomInt(0, 256);
  const s = crypto.randomInt(1, 256);
  const BLOCK = 32;
  const stream = [];
  for (let off = 0; off < plain.length; off += BLOCK) {
    const size = Math.min(BLOCK, plain.length - off);
    const wound = new Array(size);
    for (let j = 0; j < size; j++) {
      const p = size === BLOCK ? (j * stride) % size : j;
      wound[p] = plain[off + j];
    }
    for (let k = 0; k < size; k++) {
      const g = off + k;
      let t = wound[k] ^ xs[g % 16];
      t = (t + a + ((g * s) % 256)) & 255;
      stream.push(t);
    }
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [partsName, nibName, decodeName, rawName, woundName, plainName, outName, startName, jName, gName, tName, xbName, xsName, aName, sName, stName, loadName, fnName] =
    Array.from({ length: 18 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Helix Cipher (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${nibName}={${nib.join(",")}}
local ${xsName}={${xs.join(",")}}
local ${aName}=${a}
local ${sName}=${s}
local ${stName}=${stride}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outName}={}
local ${gName}=0
while ${gName}<#${rawName} do
  local size=math.min(32,#${rawName}-${gName})
  local ${startName}=${gName}+1
  local ${woundName}={}
  for ${jName}=1,size do
    ${gName}=${gName}+1
    local ${tName}=string.byte(${rawName},${gName})
    ${tName}=(${tName}-${aName}-(((${gName}-1)*${sName})%256))%256
    ${tName}=${xbName}(${tName},${xsName}[(((${gName}-1)%16))+1])
    ${woundName}[${jName}]=${tName}
  end
  local ${plainName}={}
  for ${jName}=1,size do
    local slot
    if size==32 then slot=((${jName}-1)*${stName})%32 else slot=${jName}-1 end
    ${plainName}[${jName}]=${woundName}[slot+1]
  end
  for ${jName}=1,size do
    ${outName}[${startName}+${jName}-1]=string.char(${plainName}[${jName}])
  end
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Quasar Drift: four alternating affine ciphers with random decoy streams padding both ends. */
function obfuscateLuaQuasar(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const m = [], minv = [], k = [];
  for (let n = 0; n < 4; n++) {
    let mm = crypto.randomInt(1, 256);
    if (mm % 2 === 0) mm += 1;
    if (mm > 255) mm = 255;
    m.push(mm);
    minv.push(obfInverseMod256(mm));
    k.push(crypto.randomInt(0, 256));
  }
  const s = crypto.randomInt(1, 256);
  const h = crypto.randomInt(1, 24);
  const t = crypto.randomInt(1, 24);
  const stream = [h, t];
  for (let j = 0; j < h; j++) stream.push(crypto.randomInt(0, 256));
  for (let i = 0; i < plain.length; i++) {
    const n = i % 4;
    stream.push((plain[i] * m[n] + k[n] + ((i * s) % 256)) & 255);
  }
  for (let j = 0; j < t; j++) stream.push(crypto.randomInt(0, 256));
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const [partsName, mName, mvName, kName, decodeName, rawName, outName, posName, hName, tName, byteName, gName, t2Name, nName, sName, loadName, fnName] =
    Array.from({ length: 17 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Quasar Drift (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${mName}={${m.join(",")}}
local ${mvName}={${minv.join(",")}}
local ${kName}={${k.join(",")}}
local ${sName}=${s}
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${hName}=string.byte(${rawName},1)
local ${tName}=string.byte(${rawName},2)
local ${posName}=3+${hName}
local total=#${rawName}-2-${hName}-${tName}
local ${outName}={}
local ${gName}=0
for ${byteName}=1,total do
  ${gName}=${gName}+1
  local ${nName}=(${gName}-1)%4
  local ${t2Name}=string.byte(${rawName},${posName})
  ${posName}=${posName}+1
  ${t2Name}=(${t2Name}-${kName}[${nName}+1]-(((${gName}-1)*${sName})%256))*${mvName}[${nName}+1]%256
  ${outName}[${gName}]=string.char(${t2Name})
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Iron Shroud: per-block XOR keys under a multiplicative-rolling additive transform, decoy-padded 64-byte blocks. */
function obfuscateLuaIronShroud(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  let m = crypto.randomInt(1, 256);
  if (m % 2 === 0) m += 1;
  if (m > 255) m = 255;
  const minv = obfInverseMod256(m);
  const a = crypto.randomInt(0, 256);
  const s = crypto.randomInt(1, 256);
  const BLOCK = 64;
  const stream = [];
  for (let off = 0; off < plain.length; off += BLOCK) {
    const size = Math.min(BLOCK, plain.length - off);
    const dcnt = crypto.randomInt(0, 8);
    const kb = crypto.randomInt(0, 256);
    stream.push(dcnt, kb);
    for (let j = 0; j < dcnt; j++) stream.push(crypto.randomInt(0, 256));
    for (let j = 0; j < size; j++) {
      const i = off + j;
      let b = (plain[i] * m) & 255;
      b = b ^ kb;
      b = (b + a + ((i * s) % 256)) & 255;
      stream.push(b);
    }
  }
  const payload = Buffer.from(stream).toString("base64");
  const parts = [];
  for (let i = 0; i < payload.length; i += 2800) parts.push(payload.slice(i, i + 2800));
  const partsLua = parts.map((part, index) => `[${index + 1}]=[=[${part}]=]`).join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [partsName, nibName, decodeName, rawName, outName, posName, gName, byteName, tName, xbName, miName, aiName, siName, loadName, fnName] =
    Array.from({ length: 15 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Iron Shroud (portable Lua 5.1)
local ${partsName}={${partsLua}}
local ${nibName}={${nib.join(",")}}
local ${miName}=${minv}
local ${aiName}=${a}
local ${siName}=${s}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${rawName}=${decodeName}(table.concat(${partsName}))
local ${outName}={}
local ${posName}=1
local ${gName}=0
while ${posName}<=#${rawName} do
  local dcnt=string.byte(${rawName},${posName})
  ${posName}=${posName}+1
  local bkey=string.byte(${rawName},${posName})
  ${posName}=${posName}+1+dcnt
  for ${byteName}=1,64 do
    if ${posName}>#${rawName} then break end
    ${gName}=${gName}+1
    local ${tName}=string.byte(${rawName},${posName})
    ${posName}=${posName}+1
    ${tName}=(${tName}-${aiName}-(((${gName}-1)*${siName})%256))%256
    ${tName}=${xbName}(${tName},bkey)
    ${outName}[${gName}]=string.char((${tName}*${miName})%256)
  end
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

/** Phantom Chain: CBC-style chained XOR with a rolling key, base64 payload split into shuffled chunks. */
function obfuscateLuaPhantomChain(plainSource) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;
  const plain = Buffer.from(source, "utf8");
  const iv = crypto.randomInt(0, 256);
  const seed = crypto.randomInt(0, 256);
  const step = crypto.randomInt(1, 256);
  const cipher = Buffer.alloc(plain.length);
  let prev = iv;
  for (let i = 0; i < plain.length; i++) {
    const r = (seed + ((i * step) % 256)) & 255;
    const c = plain[i] ^ prev ^ r;
    cipher[i] = c;
    prev = c;
  }
  const payload = cipher.toString("base64");
  const chunkSize = 1600;
  const chunks = [];
  for (let i = 0; i < payload.length; i += chunkSize) chunks.push(payload.slice(i, i + chunkSize));
  const order = chunks.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  // Shuffle the storage slots, then record which slot holds each payload position.
  const placed = new Array(chunks.length);
  const slotOf = new Array(chunks.length);
  order.forEach((from, target) => { placed[target] = chunks[from]; slotOf[from] = target + 1; });
  const chunksLua = placed.map((c, i) => `[${i + 1}]=[=[${c}]=]`).join(",");
  const permLua = slotOf.join(",");
  const nib = [];
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) nib.push(x ^ y);
  const [chunksName, permName, nibName, decodeName, reName, rawName, outName, byteName, cName, rName, pName, xbName, ivName, seedName, stepName, loadName, fnName] =
    Array.from({ length: 17 }, randomObfLuaIdentifier);
  return `-- Generated by VALUTMOR https://discord.gg/P9wC9crXxU
-- Mode: Phantom Chain (portable Lua 5.1)
local ${chunksName}={${chunksLua}}
local ${permName}={${permLua}}
local ${nibName}={${nib.join(",")}}
local ${ivName}=${iv}
local ${seedName}=${seed}
local ${stepName}=${step}
local function ${xbName}(x,y)
  return ${nibName}[math.floor(x/16)*16+math.floor(y/16)+1]*16+${nibName}[(x%16)*16+(y%16)+1]
end
${makeLuaBase64Decoder(decodeName)}
local ${reName}={}
for ${byteName}=1,#${permName} do ${reName}[${byteName}]=${chunksName}[${permName}[${byteName}]] end
local ${rawName}=${decodeName}(table.concat(${reName}))
local ${outName}={}
local ${pName}=${ivName}
for ${byteName}=1,#${rawName} do
  local ${cName}=string.byte(${rawName},${byteName})
  local ${rName}=(${seedName}+(((${byteName}-1)*${stepName})%256))%256
  local plainbyte=${xbName}(${xbName}(${cName},${rName}),${pName})
  ${outName}[${byteName}]=string.char(plainbyte)
  ${pName}=${cName}
end
local ${loadName}=loadstring or load
local ${fnName}=${loadName}("-- HAHA GOT U \ud83d\ude02\ud83d\ude02\\n"..table.concat(${outName}))
if ${fnName} then pcall(${fnName}) end
`;
}

function obfuscateLuaLubmour(plainSource, settings = {}) {
  const source = String(plainSource || "");
  if (!source.trim()) return source;

  const profile = String(settings.profile || "balanced").toLowerCase();
  const maxPasses = profile === "fortress" ? 3 : 2;
  const maxIntermediateBytes = 2 * 1024 * 1024;
  const maxFinalBytes = 12 * 1024 * 1024;
  let output = obfuscateLua(source);
  let outputBytes = Buffer.byteLength(output, "utf8");

  // Preserve a valid single-pass result for large inputs. Only add another
  // loader when both the intermediate and generated output stay within caps.
  if (outputBytes > maxFinalBytes) return output;
  for (let pass = 1; pass < maxPasses; pass++) {
    if (outputBytes > maxIntermediateBytes) break;
    const nextOutput = obfuscateLua(output);
    const nextBytes = Buffer.byteLength(nextOutput, "utf8");
    if (nextBytes > maxFinalBytes) break;
    output = nextOutput;
    outputBytes = nextBytes;
  }
  return output;
}

function obfuscateByMode(source, mode, settings = {}) {
  const m = String(mode || "lubmour").toLowerCase().trim();
  if (m === "lubmour") return obfuscateLuaLubmour(source, settings);
  if (m === "light") return obfuscateLuaLight(source);
  if (m === "luau51" || m === "luau" || m === "lua51" || m === "5.1") return obfuscateLuaLuau51(source);
  if (m === "arithmetic") return obfuscateLuaArithmeticStream(source);
  if (m === "segmented") return obfuscateLuaSegmentShuffle(source);
  if (m === "obsidian") return obfuscateLuaObsidian(source);
  if (m === "nebula") return obfuscateLuaNebula(source);
  if (m === "voidglass") return obfuscateLuaVoidglass(source);
  if (m === "vortex") return obfuscateLuaVortex(source);
  if (m === "eclipse") return obfuscateLuaEclipse(source);
  if (m === "prism") return obfuscateLuaPrism(source);
  if (m === "onyx") return obfuscateLuaOnyx(source);
  if (m === "helix") return obfuscateLuaHelix(source);
  if (m === "quasar") return obfuscateLuaQuasar(source);
  if (m === "ironshroud") return obfuscateLuaIronShroud(source);
  if (m === "phantom" || m === "phantomchain") return obfuscateLuaPhantomChain(source);
  if (m === "strong") {
    // Fortress wraps the generated VM once more for smaller standalone payloads.
    // Large scripts stay on the proven single-pass path to avoid runaway output size.
    const first = obfuscateLua(source);
    return Buffer.byteLength(first, "utf8") <= 320 * 1024 ? obfuscateLua(first) : first;
  }
  // Default to the named multi-pass engine; legacy IDs remain available above.
  return obfuscateLuaLubmour(source, settings);
}

const PROTECTION_PROFILES = {
  compatibility: {
    id: "compatibility",
    name: "Compatibility",
    description: "Portable delivery with the fewest runtime assumptions.",
    mode: "luau51",
    score: 62,
  },
  balanced: {
    id: "balanced",
    name: "Balanced",
    description: "LUBMOUR OBF with up to two randomized loader passes when size caps allow.",
    mode: "lubmour",
    score: 84,
  },
  fortress: {
    id: "fortress",
    name: "Fortress",
    description: "LUBMOUR OBF with up to three randomized loader passes when size caps allow; larger scripts use fewer passes.",
    mode: "lubmour",
    score: 94,
  },
};

// ==================== LURAPH CLOUD OBFUSCATOR (paid plans) ====================
// Remote obfuscation through the Luraph API. Active only when LURAPH_API_KEY is set.
const LURAPH_API_BASE = "https://api.lura.ph/v1/";
async function luraphObfuscate(plainSource, fileName) {
  const apiKey = process.env.LURAPH_API_KEY;
  if (!apiKey) throw new Error("Luraph is not configured (missing LURAPH_API_KEY)");
  const headers = { "Luraph-API-Key": apiKey, "Content-Type": "application/json" };
  const nodesRes = await fetch(LURAPH_API_BASE + "obfuscate/nodes", { headers });
  if (!nodesRes.ok) throw new Error(`Luraph node lookup failed (HTTP ${nodesRes.status})`);
  const nodes = await nodesRes.json().catch(() => ({}));
  const node = nodes.recommendedId || Object.keys(nodes.nodes || {})[0];
  if (!node) throw new Error("No Luraph obfuscation node available");
  const jobRes = await fetch(LURAPH_API_BASE + "obfuscate/new", {
    method: "POST",
    headers,
    body: JSON.stringify({
      node,
      script: Buffer.from(plainSource, "utf8").toString("base64"),
      fileName: String(fileName || "script.lua").slice(0, 255),
      options: {
        TARGET_VERSION: "Lua 5.1",
        OPTIMIZATION_LEVEL: "Level 2",
        DISABLE_LINE_INFORMATION: false,
        ENABLE_COMPATIBILITY_MODE: false,
        ENABLE_FFI_LIBRARY: false,
        ENABLE_GC_FIXES: false,
        HARDCODE_GLOBALS: false,
        INTENSE_VM_STRUCTURE: false,
        SMALL_INTEGERS: false,
        STATIC_ENVIRONMENT: false,
        USE_DEBUG_LIBRARY: false,
        VM_COMPRESSION: false,
      },
      useTokens: false,
      enforceSettings: false,
    }),
  });
  const jobBody = await jobRes.text();
  let job = {};
  try { job = JSON.parse(jobBody); } catch (_) { /* non-JSON error body */ }
  if (!jobRes.ok || !job.jobId) {
    const msg = Array.isArray(job.errors) && job.errors.length
      ? job.errors.map((e) => (e && e.message) || String(e)).join("; ")
      : `HTTP ${jobRes.status}`;
    throw new Error(`Luraph job could not start: ${msg}`);
  }
  // Status blocks until the job finishes (max 60s, max 3 calls per job), and
  // reports success/error. Only download when the job actually succeeded.
  let lastError = "unknown error";
  for (let attempt = 0; attempt < 3; attempt++) {
    const stRes = await fetch(LURAPH_API_BASE + `obfuscate/status/${encodeURIComponent(job.jobId)}`, { headers });
    const st = await stRes.json().catch(() => ({}));
    if (!stRes.ok) {
      lastError = (st && st.error) || `status check failed (HTTP ${stRes.status})`;
      continue;
    }
    if (st && st.success === false) {
      throw new Error(`Luraph could not obfuscate this script: ${st.error || "the job failed on Luraph's side"}`);
    }
    const dl = await fetch(LURAPH_API_BASE + `obfuscate/download/${encodeURIComponent(job.jobId)}`, { headers });
    if (dl.ok) return await dl.text();
    lastError = (dl.status === 404 || dl.status === 410)
      ? "the result is no longer available on Luraph (job may have failed)"
      : `download failed (HTTP ${dl.status})`;
    break;
  }
  throw new Error(`Luraph obfuscation failed: ${lastError}`);
}

function normalizeProtectionSettings(input = {}) {
  const raw = input && typeof input === "object" ? input : {};
  const profile = PROTECTION_PROFILES[String(raw.profile || "balanced").toLowerCase()] || PROTECTION_PROFILES.balanced;
  const requestedMode = String(raw.mode || "").toLowerCase();
  const mode = Object.prototype.hasOwnProperty.call(OBF_MODES, requestedMode) ? requestedMode : profile.mode;
  return {
    profile: profile.id,
    mode,
    runtimeIntegrity: raw.runtimeIntegrity !== false,
    antiTamper: raw.antiTamper !== false,
    decoyLevel: Math.max(0, Math.min(3, Number.isFinite(Number(raw.decoyLevel)) ? Number(raw.decoyLevel) : (profile.id === "fortress" ? 3 : 1))),
    watermark: typeof raw.watermark === "string" ? raw.watermark.trim().slice(0, 120) : "",
  };
}

function analyzeLuaSource(source) {
  const text = String(source || "");
  const lines = text.split(/\r?\n/);
  const findings = [];
  const add = (severity, code, title, detail, line = null, fix = "") => findings.push({ severity, code, title, detail, line, fix });
  const count = (re) => (text.match(re) || []).length;
  const bytes = Buffer.byteLength(text, "utf8");
  const hasFunction = /\bfunction\b|\b(local\s+)?function\b/.test(text);
  const hasDynamicLoad = /\b(loadstring|load)\s*\(/i.test(text);
  const hasHttp = /\b(HttpGet|GetAsync|HttpService|request|http_request|syn\.request)\b/i.test(text);
  const hasHwid = /RbxAnalyticsService|GetClientId|hwid|script[_-]?key/i.test(text);
  const hasInfiniteLoop = /while\s+true\s+do|repeat\b[\s\S]{0,120}until\s+false/i.test(text);
  const hasGlobalWrites = /(?:^|\n)\s*(?:_G|shared)\s*\[[^\]]+\]\s*=/.test(text);
  const longLines = lines.reduce((n, line, i) => line.length > 240 ? n + 1 : n, 0);
  const comments = count(/(^|\n)\s*--/g);

  if (!text.trim()) add("error", "EMPTY_SOURCE", "No Lua source", "Paste or upload Lua source before running protection analysis.", 1, "Add a Lua script.");
  if (bytes > 10 * 1024 * 1024) add("warning", "LARGE_SOURCE", "Large payload", `${(bytes / 1048576).toFixed(1)} MB source may require packed delivery and longer startup time.`, null, "Split optional modules or use Fortress only when needed.");
  if (!hasFunction) add("info", "NO_FUNCTIONS", "Flat script", "No function declarations were detected. This is valid Lua, but modularizing large scripts can improve maintainability.");
  if (hasDynamicLoad) add("warning", "DYNAMIC_LOAD", "Dynamic execution detected", "load/loadstring makes static analysis and debugging harder and can execute untrusted text.", null, "Validate the input and keep dynamic code behind an explicit trust boundary.");
  if (hasHttp) add("warning", "NETWORK_ACCESS", "Network access detected", "The script performs HTTP or executor-request operations. Keep endpoints authenticated and avoid embedding long-lived secrets.", null, "Use the protected loader gate and rotate server credentials.");
  if (hasHwid) add("info", "IDENTITY_GATE", "Identity/HWID logic detected", "The script already references identity, HWID, or script-key concepts; verify failures are user-friendly.");
  if (hasInfiniteLoop) add("warning", "UNBOUNDED_LOOP", "Unbounded loop detected", "An always-on loop can impact frame rate or executor stability.", null, "Add a wait/yield and an exit condition.");
  if (hasGlobalWrites) add("warning", "GLOBAL_STATE", "Global state mutation", "Writes to _G/shared can collide with other scripts and expose mutable state.", null, "Prefer local modules or namespaced state.");
  if (longLines > 8) add("info", "LONG_LINES", "Dense source", `${longLines} lines exceed 240 characters and may be difficult to debug on mobile.`, null, "Format generated or embedded payloads before analysis.");
  if (comments < 2 && lines.length > 80) add("info", "LOW_DOCUMENTATION", "Low documentation density", "Large scripts with few comments are harder to maintain and diagnose.", null, "Document public functions and network boundaries.");
  if (/getgenv\s*\(\)\s*\[|_G\s*\[|shared\s*\[/i.test(text)) add("info", "EXECUTOR_ENV", "Executor environment access", "Environment reads vary by executor and can reduce portability.", null, "Add compatibility fallbacks and keep environment reads isolated.");

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const score = Math.max(0, Math.min(100, 100 - errors * 40 - warnings * 8 - (hasDynamicLoad ? 4 : 0)));
  return {
    version: "lab-lua-analyzer-1",
    sourceBytes: bytes,
    lineCount: lines.length,
    functionCount: count(/\bfunction\b/g),
    score,
    grade: score >= 90 ? "A" : score >= 75 ? "B" : score >= 55 ? "C" : "D",
    summary: errors ? "Fix the blocking source issue before protecting this script." : warnings ? "The script is protectable, but review the warnings before shipping." : "No high-risk patterns were detected by the local analyzer.",
    findings,
  };
}

async function askLuaCopilot(source, question = "Review this Lua script and explain the highest-impact improvements.") {
  const analysis = analyzeLuaSource(source);
  const apiKey = process.env.AI_API_KEY;
  const apiBase = String(process.env.AI_API_BASE || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = process.env.AI_MODEL;
  if (!apiKey || !model) {
    return {
      provider: "local-analyzer",
      answer: `${analysis.summary} ${analysis.findings.slice(0, 3).map((f) => f.title + ": " + f.detail).join(" ") || "The script is ready for protection."}`,
      analysis,
    };
  }
  const clipped = String(source || "").slice(0, 120000);
  try {
    const response = await axios.post(`${apiBase}/chat/completions`, {
      model,
      temperature: 0.15,
      max_tokens: 900,
      messages: [
        { role: "system", content: "You are THE LAB Lua Copilot. Give concise, practical Lua/Luau debugging and protection advice. Do not claim obfuscation makes client code secret. Never invent runtime APIs." },
        { role: "user", content: `${question}\n\nStatic analyzer result:\n${JSON.stringify(analysis)}\n\nLua source:\n${clipped}` },
      ],
    }, { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 20000 });
    const answer = response.data?.choices?.[0]?.message?.content;
    if (typeof answer === "string" && answer.trim()) return { provider: "ai", answer: answer.trim(), analysis };
  } catch (error) {
    console.warn("Lua Copilot provider unavailable:", error.response?.status || error.code || error.message);
  }
  return { provider: "local-analyzer", answer: `${analysis.summary} Review the diagnostics below before shipping.`, analysis };
}

function scrambleSlice(plainBuf, key, seed, start, length) {
  let s = seed >>> 0;
  for (let i = 0; i < start; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
  }
  const end = Math.min(start + length, plainBuf.length);
  const out = Buffer.allocUnsafe(Math.max(0, end - start));
  for (let i = 0; i < out.length; i++) {
    const gi = start + i;
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const k = key[gi & 31];
    const drift = ((s & 255) ^ ((gi * 131) & 255)) & 255;
    out[i] = plainBuf[gi] ^ k ^ drift;
  }
  return out;
}

/**
 * Reliable multi-instance loader:
 * - Key/seed embedded in tiny bootstrap (no shared /tmp cache)
 * - Each part request re-reads source + scrambleSlice (any Railway replica works)
 * - Small chunks + retries + multi transport
 */
// Scripts up to this size are sent inside one loader; bigger ones are sent as packed parts.
// Tune without a code change: set LOADER_INLINE_MAX_KB on your host (default 400).
const LOADER_INLINE_MAX_KB = parseInt(process.env.LOADER_INLINE_MAX_KB, 10) || 400;

// Off by default: small scripts were failing to run after this extra pass, while
// large scripts (which always skip it, see OBF_DELIVER_MAX below) ran fine. Until that
// is root-caused, every script uses the same transit-only path that already works.
// Set DELIVER_TIME_OBFUSCATION=true on the host to turn this extra pass back on.
const DELIVER_TIME_OBFUSCATION = String(process.env.DELIVER_TIME_OBFUSCATION || "").toLowerCase() === "true";

function buildSecureLoader(plain, userKey, freeModeFlag, base, scriptId, doObfuscate) {
  let payload = String(plain || "");
  // Deliver-time OBF expands size a lot and multiplies pack parts → more failure points.
  // Only OBF small scripts that still fit INLINE after expansion. Large scripts use
  // transit encryption only (still protected: KM1 at rest + scramble in transit).
  const plainBytes = Buffer.byteLength(payload, "utf8");
  const OBF_DELIVER_MAX = 80 * 1024; // stay well under INLINE after OBF bloat
  if (DELIVER_TIME_OBFUSCATION && doObfuscate && plainBytes > 0 && plainBytes <= OBF_DELIVER_MAX) {
    try {
      payload = obfuscateLua(payload, deriveObfSeed(scriptId));
    } catch (e) {
      console.error("obfuscateLua at deliver failed:", e.message);
    }
  }

  const key = crypto.randomBytes(32);
  const seed = crypto.randomBytes(4).readUInt32BE(0) >>> 0;
  const plainBuf = Buffer.from(payload, "utf8");
  const plainLen = plainBuf.length;
  // Larger chunks = fewer HTTP round-trips = fewer "Download failed part N"
  const CHUNK = 150 * 1024;
  const keyLua = Array.from(key).join(",");
  const keyHex = key.toString("hex");
  const uk = String(userKey || "").toLowerCase().trim();
  // If no key was passed in the URL, resolve script_key at runtime (getgenv / _G)
  const useGlobalKey = !freeModeFlag && !uk;

  // Optional trace: set VALUTMOR_DEBUG=true before the loader to print each step to the executor console (LABMOUR_DEBUG still works too)
  const dbgLua = `local _dbg=false
pcall(function() if type(getgenv)=="function" and (getgenv().VALUTMOR_DEBUG or getgenv().LABMOUR_DEBUG) then _dbg=true end end)
pcall(function() if type(_G)=="table" and (_G.VALUTMOR_DEBUG or _G.LABMOUR_DEBUG) then _dbg=true end end)
local function dbg(m) if _dbg then pcall(warn,"[VALUTMOR] "..tostring(m)) end end
dbg("loader started")
`;
  const keyResolveBase = freeModeFlag
    ? `local uk = ""`
    : useGlobalKey
      ? `local uk = nil
-- resolve script_key from executor env
pcall(function()
  if type(getgenv) == "function" then
    local g = getgenv()
    if type(g) == "table" and type(g.script_key) == "string" then uk = g.script_key end
    if (not uk or #tostring(uk) < 4) and type(g) == "table" and type(g.ScriptKey) == "string" then uk = g.ScriptKey end
  end
end)
if type(uk) ~= "string" or #uk < 4 then
  pcall(function()
    if type(_G) == "table" then
      if type(_G.script_key) == "string" then uk = _G.script_key end
      if (not uk or #tostring(uk) < 4) and type(_G.ScriptKey) == "string" then uk = _G.ScriptKey end
    end
  end)
end
if type(uk) ~= "string" or #uk < 4 then
  pcall(function()
    if type(shared) == "table" and type(shared.script_key) == "string" then uk = shared.script_key end
  end)
end
if type(uk) ~= "string" or #uk < 4 then
  pcall(function()
    local ok, v = pcall(function() return script_key end)
    if ok and type(v) == "string" then uk = v end
  end)
end
if type(uk) ~= "string" or #uk < 4 then
  if lp then lp:Kick("VALUMOR | Set script_key before running the loader") end
  return
end
uk = string.lower((tostring(uk):gsub("^%s+", ""):gsub("%s+$", "")))`
      : `local uk = ${JSON.stringify(uk)}`;
  const keyResolveLua = dbgLua + keyResolveBase + `
dbg("key resolved (" .. tostring(#tostring(uk)) .. " chars)")`;

  const hwidBlock0 = freeModeFlag
    ? `pcall(function() httpget(${JSON.stringify(base + "/api/hwid/check?scriptId=" + scriptId + "&hwid=")} .. hwid) end)`
    : `do
  local ok,body = pcall(function()
    return httpget(${JSON.stringify(base + "/api/hwid/check?scriptId=" + scriptId + "&key=")} .. uk .. ${JSON.stringify("&hwid=")} .. hwid)
  end)
  if not ok or type(body) ~= "string" or body == "" then
    if lp then lp:Kick("VALUMOR | HWID Check Failed") end
    return
  end
  local data = nil
  pcall(function() data = HttpService:JSONDecode(body) end)
  if type(data) ~= "table" or not data.valid then
    local reason = (type(data) == "table" and data.reason) or "Invalid Key"
    if lp then lp:Kick("VALUMOR | " .. tostring(reason)) end
    return
  end
end`;
  const hwidBlock = hwidBlock0 + `
dbg("hwid check passed")`;

  const httpgetFn = `local function httpget(url)
  local list = {}
  local function add(f) if type(f)=="function" then list[#list+1]=f end end
  if type(request)=="function" then add(function(u) local r=request({Url=u,Method="GET",Headers={["User-Agent"]="Kingmor/5"}}) if type(r)=="table" then return r.Body or r.body or r.Data or r.data end end) end
  if type(http_request)=="function" then add(function(u) local r=http_request({Url=u,Method="GET"}) if type(r)=="table" then return r.Body or r.body end end) end
  if type(syn)=="table" and type(syn.request)=="function" then add(function(u) local r=syn.request({Url=u,Method="GET"}) if type(r)=="table" then return r.Body or r.body end end) end
  if type(http)=="table" and type(http.request)=="function" then add(function(u) local r=http.request({Url=u,Method="GET"}) if type(r)=="table" then return r.Body or r.body end end) end
  if type(fluxus)=="table" and type(fluxus.request)=="function" then add(function(u) local r=fluxus.request({Url=u,Method="GET"}) if type(r)=="table" then return r.Body or r.body end end) end
  add(function(u) if type(game.HttpGet)=="function" then return game:HttpGet(u) end end)
  add(function(u) return HttpService:GetAsync(u,true) end)
  local last="no http"
  for i=1,#list do
    local ok,res=pcall(list[i],url)
    if ok and type(res)=="string" and #res>0 then return res end
    last=tostring(res)
  end
  error(last)
end`;

  const sharedDecode = `local function bx(a,c)
  a=a%256;c=c%256
  if bit32 and bit32.bxor then return bit32.bxor(a,c) end
  local r,p=0,1
  for _=1,8 do local x,y=a%2,c%2 if x~=y then r=r+p end a,c,p=(a-x)/2,(c-y)/2,p*2 end
  return r
end
local function b64dec(data)
  local A="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  local L={} for i=1,#A do L[A:sub(i,i)]=i-1 end
  data=tostring(data or ""):gsub("%s+",""):gsub("[^A-Za-z0-9%+/=]","")
  local out,val,bits={},0,0
  for i=1,#data do
    local ch=data:sub(i,i)
    if ch=="=" then break end
    local f=L[ch]
    if f then
      val=val*64+f; bits=bits+6
      if bits>=8 then bits=bits-8; local d=2^bits; out[#out+1]=string.char(math.floor(val/d)%256); val=val%d end
    end
  end
  return table.concat(out)
end
local function decrypt(enc)
  local outChunks,buf,bi={}, {},0
  local s=seed
  for i=1,#enc do
    s=(1664525*s+1013904223)%4294967296
    local k=key[((i-1)%32)+1]
    local drift=bx(s%256,((i-1)*131)%256)
    bi=bi+1; buf[bi]=string.char(bx(bx(string.byte(enc,i),k),drift))
    if bi>=8192 then outChunks[#outChunks+1]=table.concat(buf); buf={}; bi=0 end
  end
  if bi>0 then outChunks[#outChunks+1]=table.concat(buf) end
  return table.concat(outChunks)
end
local function run(src)
  local loader=loadstring or load
  if type(loader)~="function" then if lp then lp:Kick("VALUMOR | No loadstring") end return end
  -- Best-effort anti-hook: real loadstring/load are C functions. A common
  -- generic script-dumper replaces them with a Lua wrapper that logs the
  -- source before calling through. If debug.getinfo is unavailable we skip
  -- this (never breaks compatibility); if it says the function isn't a
  -- real C function, refuse to decode instead of handing over the script.
  do
    local okDbg, info = pcall(function() return debug and debug.getinfo and debug.getinfo(loader) end)
    if okDbg and info and info.what ~= "C" then
      if lp then lp:Kick("VALUMOR | Runtime Integrity Check Failed") end
      return
    end
  end
  local fn,err=loader("-- HAHA GOT U 😂😂\\n"..src)
  if not fn then warn("VALUMOR | compile:",err) if lp then lp:Kick("VALUMOR | Script compile error") end return end
  dbg("running script")
  local ok,re=pcall(fn)
  if not ok then warn("[VALUTMOUR] runtime:",re) else dbg("script finished") end
end`;

  // SMALL: inline — no extra HTTP (fixes download failed for normal scripts)
  // Most executors tolerate several hundred KB in one HttpGet body
  const INLINE_MAX = LOADER_INLINE_MAX_KB * 1024;
  if (plainLen <= INLINE_MAX) {
    const enc = scrambleBuffer(plainBuf, key, seed);
    const b64 = enc.toString("base64");
    const pieces = [];
    for (let i = 0; i < b64.length; i += 4000) {
      pieces.push("[=[" + b64.slice(i, i + 4000) + "]=]");
    }
    const partsLua = pieces.map((p, idx) => "  [" + (idx + 1) + "]=" + p).join(",\n");
    return `-- Kingmor secure loader v5-inline
local HttpService=game:GetService("HttpService")
local Players=game:GetService("Players")
local lp=Players.LocalPlayer
local hwid=""
pcall(function() hwid=tostring(game:GetService("RbxAnalyticsService"):GetClientId()) end)
${keyResolveLua}
${httpgetFn}
${hwidBlock}
local key={${keyLua}}
local seed=${seed}
local _p={
${partsLua}
}
${sharedDecode}
local enc=b64dec(table.concat(_p))
run(decrypt(enc))
`;
  }

  // LARGE: multi-part pack
  const parts = Math.max(1, Math.ceil(plainLen / CHUNK));
  // Never embed user key in the static URL when resolving from global script_key
  const partBase = base + "/api/loader/" + scriptId + ".lua?pack=1&seed=" + seed + "&kh=" + keyHex + "&psz=" + CHUNK
    + (freeModeFlag || useGlobalKey ? "" : "&key=" + encodeURIComponent(uk));

  return `-- Kingmor secure loader v5-pack
local HttpService=game:GetService("HttpService")
local Players=game:GetService("Players")
local lp=Players.LocalPlayer
local hwid=""
pcall(function() hwid=tostring(game:GetService("RbxAnalyticsService"):GetClientId()) end)
${keyResolveLua}
${httpgetFn}
${hwidBlock}
local key={${keyLua}}
local seed=${seed}
local parts=${parts}
local partBase=${JSON.stringify(partBase + "&part=")}
${sharedDecode}
local function nap(sec) pcall(function() if task and task.wait then task.wait(sec) else wait(sec) end end) end
local pieces={}
for i=1,parts do
  local url=partBase..tostring(i)${freeModeFlag || !useGlobalKey ? "" : ` .. "&key=" .. uk`}
  local body,lastErr=nil,nil
  for attempt=1,8 do
    local ok,res=pcall(httpget,url)
    if ok and type(res)=="string" then
      if #res==0 then
        -- past end of payload (safe)
        body=""
        break
      elseif #res>8 then
        if res:sub(1,10)=="-- Kingmor" then lastErr="got bootstrap"
        elseif #res<500 and res:find("Kick",1,true) then local fn=(loadstring or load)(res) if fn then pcall(fn) end return
        else body=res break end
      else lastErr="short:"..tostring(#res) end
    else lastErr=tostring(res) end
    nap(0.35*attempt)
  end
  if body==nil then
    warn("[VALUTMOUR] part fail",i,lastErr)
    if lp then lp:Kick("VALUMOR | Download failed part "..tostring(i)) end
    return
  end
  if body=="" then
    pieces[i]=""
  else
    local okd,dec=pcall(b64dec,body)
    if not okd or type(dec)~="string" or #dec==0 then
      if lp then lp:Kick("VALUMOR | Decode failed part "..tostring(i)) end
      return
    end
    pieces[i]=dec
  end
end
run(decrypt(table.concat(pieces)))
`;
}


function generatePremiumKey() {
  const part = () => crypto.randomBytes(3).toString("hex").toUpperCase();
  return `VALUTMOR-${part()}-${part()}-${part()}`;
}
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function fmtDate(d) {
  return new Date(d).toISOString().slice(0, 10);
}
function getBaseUrl(req) {
  const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
  return `${protocol}://${req.get("host")}`;
}
function checkApiSecret(req) {
  const provided = req.headers["x-api-secret"];
  if (!provided || typeof provided !== "string") return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(API_SECRET);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) return res.redirect("/login");
  // After login, user must select a bot first
  if (!req.session.selectedBot && req.path !== "/select-bot" && !req.path.startsWith("/api/")) {
    return res.redirect("/select-bot");
  }
  next();
}
function getCsrfToken(req) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  return req.session.csrfToken;
}
function requireCsrf(req, res, next) {
  const expected = String(req.session?.csrfToken || "");
  const supplied = String(req.get("x-csrf-token") || req.body?._csrf || "");
  const origin = req.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== `${req.protocol}://${req.get("host")}`) {
        return res.status(403).json({ error: "Cross-origin request rejected" });
      }
    } catch {
      return res.status(403).json({ error: "Invalid request origin" });
    }
  }
  const expectedBuf = Buffer.from(expected);
  const suppliedBuf = Buffer.from(supplied);
  if (!expected || expectedBuf.length !== suppliedBuf.length || !crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
    return res.status(403).json({ error: "Security token expired. Refresh the page and try again." });
  }
  next();
}
function isAdmin(req, res, next) {
  if (!req.session || !req.session.user || !isAdminId(req.session.user.id)) {
    return res.status(403).send(`Forbidden — You are logged in as ${req.session?.user?.id || "not logged in"}, but admin requires one of the configured owner IDs`);
  }
  next();
}
function requireInternalSecret(req, res, next) {
  if (!checkApiSecret(req)) {
    console.warn(`⚠  Internal API rejected: bad/missing x-api-secret on ${req.method} ${req.originalUrl} from ${req.ip}`);
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// ==================== UI KIT ====================

const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600;700&family=Sora:wght@400;500;600;700;800&family=Outfit:wght@400;500;600;700&family=Archivo+Black&family=Space+Mono:wght@400;700&family=Unbounded:wght@500;600;700&display=swap" rel="stylesheet">`;

const FAVICON = `<link rel="apple-touch-icon" sizes="192x192" href="/valutmor-icon-192.png">
<link rel="icon" type="image/png" sizes="192x192" href="/valutmor-icon-192.png">
<link rel="manifest" href="/site.webmanifest">`;

const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600;700&family=Sora:wght@400;500;600;700;800&family=Outfit:wght@400;500;600;700&family=Archivo+Black&family=Space+Mono:wght@400;700&family=Unbounded:wght@500;600;700&display=swap');

:root{
  --bg:#050b16;
  --bg2:#081525;
  --panel:#0b1b2f;
  --panel2:#102642;
  --line:rgba(126,191,255,.14);
  --line2:rgba(126,191,255,.28);
  --gold:#55b7ff;
  --amber:#237dff;
  --violet:#647cff;
  --violet2:#9c7cff;
  --cyan:#61e1ff;
  --ink:#f2f8ff;
  --mute:#91a9c2;
  --mute2:#607b98;
  --ok:#34e07a;
  --bad:#ff5566;
  --mono:'JetBrains Mono','Courier New',monospace;
  --radius:16px;
  --radius-lg:22px;
  --shadow-sm:0 2px 10px rgba(0,0,0,.25);
  --shadow-md:0 16px 48px rgba(0,0,0,.45);
  --shadow-glow:0 0 70px rgba(43,147,255,.16);
  --grad-gold:linear-gradient(135deg,#b9efff 0%,#55b7ff 48%,#237dff 100%);
  --grad-violet:linear-gradient(135deg,#9fe7ff 0%,#647cff 55%,#4a45d6 100%);
  --grad-mesh:radial-gradient(1000px 600px at 90% -10%,rgba(44,147,255,.20),transparent 58%),radial-gradient(850px 650px at -10% 25%,rgba(67,99,255,.15),transparent 58%),radial-gradient(800px 500px at 50% 110%,rgba(97,225,255,.08),transparent 62%);
}
*{box-sizing:border-box;margin:0;padding:0}
html{scroll-behavior:smooth}
body{
  font-family:'Inter','Sora','Segoe UI',system-ui,sans-serif;
  background:var(--bg);color:var(--ink);line-height:1.65;min-height:100vh;
  background-image:var(--grad-mesh);background-repeat:no-repeat;background-attachment:fixed;
  -webkit-font-smoothing:antialiased;letter-spacing:-.01em;
}
a{color:inherit;text-decoration:none}
button,input,textarea{font-family:inherit}
:focus-visible{outline:2px solid var(--gold);outline-offset:3px;border-radius:4px}
::selection{background:rgba(255,179,64,.3);color:#fff}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-track{background:var(--bg)}
::-webkit-scrollbar-thumb{background:var(--line2);border-radius:99px}
::-webkit-scrollbar-thumb:hover{background:var(--mute2)}
.wrap{width:min(1180px,calc(100% - 32px));margin:0 auto}

/* ===== NAV ===== */
.nav{position:sticky;top:0;z-index:50;background:rgba(7,6,8,.72);backdrop-filter:blur(20px) saturate(140%);border-bottom:1px solid var(--line)}
.nav-in{display:flex;align-items:center;gap:28px;height:68px}
.brand{display:flex;align-items:center;gap:11px;font-weight:800;font-size:19px;letter-spacing:-.4px;font-family:'Sora',sans-serif}
.brand i{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;font-style:normal;font-size:17px;background:var(--grad-gold);color:#1a1100;box-shadow:0 4px 18px rgba(255,154,30,.35);font-weight:800}
.brand-logo{display:block;width:auto;height:56px;max-width:min(220px,28vw);object-fit:contain}
.login-logo{display:block;width:min(420px,90%);max-height:220px;object-fit:contain;margin:0 auto 18px}
.nav-links{display:flex;gap:2px;margin-left:8px;flex:1}
.nav-links a{padding:9px 15px;border-radius:10px;font-size:14px;color:var(--mute);font-weight:500;transition:color .18s,background .18s;position:relative}
.nav-links a:hover{color:var(--ink);background:rgba(255,255,255,.05)}
.nav-links a.on{color:var(--gold);background:rgba(255,179,64,.08)}
.nav-right{display:flex;align-items:center;gap:12px}
.avatar{width:33px;height:33px;border-radius:50%;border:2px solid var(--line2);box-shadow:0 2px 10px rgba(0,0,0,.3)}
.burger{display:none;background:none;border:1px solid var(--line2);color:var(--ink);width:40px;height:40px;border-radius:11px;font-size:18px;cursor:pointer;transition:border-color .15s}
.burger:hover{border-color:var(--gold)}
@media(max-width:860px){
 .burger{display:block;margin-left:auto}
 .nav-links{display:none;position:absolute;top:68px;left:0;right:0;flex-direction:column;background:var(--bg2);border-bottom:1px solid var(--line);padding:10px 16px 16px;margin:0;box-shadow:var(--shadow-md)}
 .nav-links.open{display:flex}
 .nav-right .uname{display:none}
 .nav-right{margin-left:0}
}

/* ===== BUTTONS ===== */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:13px 22px;border-radius:12px;font-weight:700;font-size:14px;border:1px solid transparent;cursor:pointer;transition:transform .18s cubic-bezier(.2,.8,.2,1),filter .18s,background .18s,box-shadow .18s;white-space:nowrap;letter-spacing:-.1px}
.btn:hover{transform:translateY(-2px)}
.btn:active{transform:translateY(0)}
.btn:disabled{opacity:.5;cursor:not-allowed;transform:none}
.btn-gold{background:var(--grad-gold);color:#1a1100;box-shadow:0 10px 30px rgba(255,154,30,.28),inset 0 1px 0 rgba(255,255,255,.3)}
.btn-gold:hover{filter:brightness(1.07);box-shadow:0 14px 36px rgba(255,154,30,.4)}
.btn-ghost{background:rgba(255,255,255,.03);border-color:var(--line2);color:var(--ink);backdrop-filter:blur(8px)}
.btn-ghost:hover{background:rgba(255,255,255,.07);border-color:var(--gold)}
.btn-discord{background:#5865F2;color:#fff;box-shadow:0 10px 26px rgba(88,101,242,.3)}
.btn-discord:hover{filter:brightness(1.1)}
.btn-sm{padding:9px 15px;font-size:13px;border-radius:10px}
.btn-block{width:100%}
.badge{display:inline-flex;align-items:center;gap:6px;padding:5px 13px;border-radius:999px;font-size:12px;font-weight:700;letter-spacing:.1px}
.badge.prem{background:var(--grad-gold);color:#1a1100;box-shadow:0 4px 14px rgba(255,154,30,.3)}
.badge.free{background:rgba(255,255,255,.05);border:1px solid var(--line2);color:var(--mute)}

/* ===== HERO ===== */
.hero{padding:96px 0 72px;display:grid;grid-template-columns:1.05fr .95fr;gap:52px;align-items:center}
.hero h1{font-family:'Sora',sans-serif;font-size:clamp(36px,5.2vw,62px);line-height:1.06;letter-spacing:-2px;font-weight:800}
.hero h1 em{font-style:normal;background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p.lead{margin-top:22px;color:var(--mute);font-size:17.5px;max-width:530px;line-height:1.7}
.hero-cta{margin-top:32px;display:flex;gap:12px;flex-wrap:wrap}
.hero-stats{margin-top:42px;display:flex;gap:36px;flex-wrap:wrap}
.hero-stats b{display:block;font-size:28px;letter-spacing:-.8px;font-family:'Sora',sans-serif;background:linear-gradient(135deg,#fff,#c8c2d4);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero-stats span{font-size:13px;color:var(--mute2);font-weight:500}
@media(max-width:860px){.hero{grid-template-columns:1fr;padding:52px 0 40px;gap:36px}}

.term{border:1px solid var(--line2);border-radius:var(--radius-lg);background:#0a090c;box-shadow:var(--shadow-md),0 0 0 1px rgba(255,179,64,.06),var(--shadow-glow);overflow:hidden;position:relative}
.term::before{content:"";position:absolute;inset:0;background:linear-gradient(160deg,rgba(255,179,64,.04),transparent 40%);pointer-events:none}
.term-bar{display:flex;align-items:center;gap:7px;padding:13px 17px;border-bottom:1px solid var(--line);background:var(--panel)}
.term-bar s{width:10px;height:10px;border-radius:50%;background:var(--line2);text-decoration:none}
.term-bar span{margin-left:8px;font-size:12px;color:var(--mute2);font-family:var(--mono)}
.term-body{padding:22px 19px;font-family:var(--mono);font-size:12.5px;line-height:2;overflow-x:auto}
.term-body .c{color:#5f5870}
.term-body .k{color:var(--gold)}
.term-body .s{color:#8fe3c4;white-space:pre-wrap;word-break:break-all}
.term-body .ok{color:var(--ok)}
.term-body .ln{display:block;opacity:0;animation:ln .4s forwards}
.term-body .ln:nth-child(1){animation-delay:.2s}.term-body .ln:nth-child(2){animation-delay:.5s}.term-body .ln:nth-child(3){animation-delay:.8s}
.term-body .ln:nth-child(4){animation-delay:1.3s}.term-body .ln:nth-child(5){animation-delay:1.7s}.term-body .ln:nth-child(6){animation-delay:2.1s}.term-body .ln:nth-child(7){animation-delay:2.5s}
@keyframes ln{to{opacity:1}}

.section{padding:80px 0;border-top:1px solid var(--line);position:relative}
.section h2{font-family:'Sora',sans-serif;font-size:clamp(28px,3.6vw,40px);letter-spacing:-1.2px;line-height:1.15;font-weight:800}
.section .sub{color:var(--mute);margin-top:14px;max-width:580px;font-size:15.5px}
.split{display:grid;grid-template-columns:.8fr 1.2fr;gap:60px}
@media(max-width:860px){.split{grid-template-columns:1fr;gap:28px}}
.rows>div{padding:22px 0;border-bottom:1px solid var(--line)}
.rows>div:first-child{padding-top:0}
.rows h3{font-size:16.5px;font-weight:700;display:flex;align-items:center;gap:10px}
.rows h3::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--grad-gold);flex-shrink:0}
.rows p{color:var(--mute);font-size:14px;margin-top:6px;margin-left:16px}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:22px;margin-top:40px;counter-reset:s}
.steps>div{padding:26px;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);counter-increment:s;transition:border-color .2s,transform .2s,box-shadow .2s;position:relative;overflow:hidden}
.steps>div:hover{border-color:rgba(255,179,64,.35);transform:translateY(-3px);box-shadow:var(--shadow-md)}
.steps>div::before{content:counter(s);display:grid;place-items:center;width:32px;height:32px;border-radius:10px;background:var(--grad-gold);color:#1a1100;font-weight:800;font-size:14px;margin-bottom:16px;box-shadow:0 6px 18px rgba(255,154,30,.3)}
.steps h3{font-size:16.5px;font-family:'Sora',sans-serif}.steps p{color:var(--mute);font-size:14px;margin-top:8px}
@media(max-width:860px){.steps{grid-template-columns:1fr}}
.cta-band{margin:0 0 80px;padding:48px 36px;border-radius:24px;border:1px solid rgba(255,179,64,.25);background:linear-gradient(135deg,rgba(255,179,64,.1),rgba(139,92,246,.05));display:flex;align-items:center;justify-content:space-between;gap:26px;flex-wrap:wrap;position:relative;overflow:hidden}
.cta-band::before{content:"";position:absolute;top:-50%;right:-10%;width:300px;height:300px;background:radial-gradient(circle,rgba(255,179,64,.15),transparent 70%);pointer-events:none}
.cta-band h2{font-family:'Sora',sans-serif;font-size:27px;letter-spacing:-.8px}
.cta-band p{color:var(--mute);margin-top:8px}

.page-head{padding:68px 0 30px}
.page-head h1{font-family:'Sora',sans-serif;font-size:clamp(32px,4.6vw,48px);letter-spacing:-1.6px;font-weight:800}
.page-head p{color:var(--mute);margin-top:12px;max-width:580px;font-size:15.5px}
.plans{display:grid;grid-template-columns:1fr 1fr;gap:22px;margin-top:30px}
@media(max-width:760px){.plans{grid-template-columns:1fr}}
.plan{padding:32px;border-radius:var(--radius-lg);border:1px solid var(--line);background:var(--panel);position:relative;transition:transform .2s,border-color .2s}
.plan:hover{transform:translateY(-3px)}
.plan.prem{border-color:rgba(255,179,64,.5);background:linear-gradient(165deg,#1d170d,#120f0f 60%);box-shadow:0 0 70px rgba(255,179,64,.1)}
.plan h3{font-size:21px;display:flex;align-items:center;gap:10px;font-family:'Sora',sans-serif}
.price{margin:16px 0 4px;font-size:36px;font-weight:800;letter-spacing:-1.2px;font-family:'Sora',sans-serif}
.price small{font-size:14px;color:var(--mute);font-weight:500;letter-spacing:0}
.plan .note{color:var(--mute);font-size:13px;min-height:20px}
.plan ul{list-style:none;margin:24px 0 28px}
.plan li{padding:10px 0 10px 28px;position:relative;font-size:14px;border-bottom:1px solid rgba(255,255,255,.04)}
.plan li:last-child{border-bottom:none}
.plan li::before{content:"✓";position:absolute;left:0;color:var(--ok);font-weight:800}
.plan li.no{color:var(--mute2)}
.plan li.no::before{content:"✕";color:var(--bad)}
.plan code{font-family:var(--mono);font-size:12px;background:rgba(255,179,64,.1);border:1px solid rgba(255,179,64,.22);color:var(--gold);padding:2px 7px;border-radius:6px}
.buy{margin-top:60px;display:grid;grid-template-columns:1fr 1fr;gap:22px}
@media(max-width:760px){.buy{grid-template-columns:1fr}}
.box{padding:28px;border:1px solid var(--line);border-radius:var(--radius-lg);background:var(--panel);transition:border-color .2s}
.box:hover{border-color:var(--line2)}
.box h3{font-size:17.5px;margin-bottom:14px;font-family:'Sora',sans-serif}
.box ol{padding-left:20px;color:var(--mute);font-size:14px}
.box ol li{padding:6px 0}
.box ol b{color:var(--ink)}
.faq details{border-bottom:1px solid var(--line);padding:17px 0}
.faq summary{cursor:pointer;font-weight:600;list-style:none;display:flex;justify-content:space-between;gap:12px;transition:color .15s}
.faq summary:hover{color:var(--gold)}
.faq summary::after{content:"+";color:var(--gold);font-size:20px;line-height:1;transition:transform .2s}
.faq details[open] summary::after{content:"–"}
.faq p{color:var(--mute);font-size:14px;margin-top:11px;max-width:680px}

.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin:34px 0 8px}
.stat{padding:20px 22px;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);transition:border-color .18s,transform .18s,box-shadow .18s}
.stat:hover{border-color:var(--line2);transform:translateY(-2px);box-shadow:var(--shadow-sm)}
.stat b{display:block;font-size:27px;letter-spacing:-.7px;font-family:'Sora',sans-serif}
.stat span{font-size:13px;color:var(--mute2)}
.meter{height:6px;border-radius:99px;background:var(--line);margin-top:11px;overflow:hidden}
.meter i{display:block;height:100%;background:var(--grad-gold);border-radius:99px}
.h-row{display:flex;align-items:center;gap:14px;margin:48px 0 18px}
.h-row h2{font-size:20px;letter-spacing:-.5px;font-family:'Sora',sans-serif}
.h-row .ln{flex:1;height:1px;background:var(--line)}
.alert{padding:15px 19px;border-radius:14px;border:1px solid rgba(255,85,102,.3);background:rgba(255,85,102,.06);font-size:14px;margin-bottom:17px;display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.alert.gold{border-color:rgba(255,179,64,.3);background:rgba(255,179,64,.06)}
.form{padding:26px;border:1px solid var(--line);border-radius:var(--radius-lg);background:var(--panel);display:grid;grid-template-columns:1fr 1fr;gap:13px}
@media(max-width:700px){.form{grid-template-columns:1fr}}
input,textarea{width:100%;border:1px solid var(--line2);border-radius:11px;background:#0d0b0f;color:var(--ink);padding:14px 15px;font-size:14px;transition:border-color .15s,box-shadow .15s}
input:focus,textarea:focus{border-color:var(--gold);outline:none;box-shadow:0 0 0 3px rgba(255,179,64,.1)}
textarea{grid-column:1/-1;min-height:175px;resize:vertical;font-family:var(--mono);font-size:12.5px}
.file-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.file-row label{cursor:pointer}
.file-row span{color:var(--mute);font-size:13px}
.form .btn{grid-column:1/-1}
input[type=file]{display:none}
.scripts{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:15px}
.sc{position:relative;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:18px;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);transition:border-color .18s,box-shadow .18s,transform .18s}
.sc:hover{border-color:var(--line2);transform:translateY(-2px);box-shadow:var(--shadow-sm)}
.sc-info{display:flex;align-items:center;gap:13px;min-width:0}
.sc-ic{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:var(--grad-gold);font-size:20px;flex-shrink:0;box-shadow:0 6px 18px rgba(255,154,30,.28)}
.sc-name{font-weight:700;font-size:15px;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:'Sora',sans-serif}
.sc-st{font-size:12px;font-weight:600}
.sc-st.on{color:var(--ok)}.sc-st.off{color:var(--bad)}
.sc-up{font-size:11px;color:var(--mute2)}
.dots{width:36px;height:36px;border:1px solid var(--line2);border-radius:10px;background:transparent;color:var(--gold);font-size:20px;cursor:pointer;transition:background .15s}
.dots:hover{background:rgba(255,179,64,.08)}
.menu{display:none;position:absolute;right:12px;top:60px;z-index:20;width:200px;padding:6px;border:1px solid var(--line2);border-radius:var(--radius);background:var(--panel2);box-shadow:var(--shadow-md)}
.menu.show{display:block}
.menu button{display:block;width:100%;text-align:left;padding:11px 13px;border:none;border-radius:9px;background:transparent;color:var(--ink);font-size:13px;cursor:pointer;transition:background .15s,color .15s}
.menu button:hover{background:rgba(255,255,255,.06);color:var(--gold)}
.menu .del{color:var(--bad)}
.empty{padding:48px 20px;text-align:center;color:var(--mute);border:1px dashed var(--line2);border-radius:var(--radius-lg);font-size:14px}
.modal-bg{display:none;position:fixed;inset:0;z-index:200;background:rgba(5,4,6,.78);backdrop-filter:blur(6px);align-items:center;justify-content:center;padding:16px}
.modal-bg.show{display:flex}
.modal{width:100%;max-width:760px;max-height:90vh;overflow-y:auto;padding:28px;border:1px solid var(--line2);border-radius:var(--radius-lg);background:var(--panel);box-shadow:var(--shadow-md)}
.modal h3{font-size:18.5px;margin-bottom:17px;font-family:'Sora',sans-serif}
.modal label.l{display:block;font-size:12px;color:var(--mute);margin:12px 0 6px}
.modal textarea{min-height:300px}
.modal-act{display:flex;gap:10px;margin-top:17px}
.modal-act .btn{flex:1}

.center{min-height:calc(100vh - 68px);display:grid;place-items:center;padding:32px 0}
.card{width:min(460px,100%);padding:38px 32px;border:1px solid var(--line2);border-radius:var(--radius-lg);background:var(--panel);box-shadow:var(--shadow-md);position:relative;overflow:hidden}
.card::before{content:"";position:absolute;inset:0 0 auto 0;height:1px;background:linear-gradient(90deg,transparent,rgba(255,179,64,.5),transparent)}
.card::after{content:"";position:absolute;top:-30%;left:50%;transform:translateX(-50%);width:260px;height:260px;background:radial-gradient(circle,rgba(255,179,64,.08),transparent 70%);pointer-events:none}
.card h1{font-size:27px;letter-spacing:-1px;font-family:'Sora',sans-serif}
.card p{color:var(--mute);font-size:14px;margin-top:9px}
.card .stack{display:grid;gap:12px;margin-top:24px}
.kv{margin-top:20px;border:1px solid var(--line);border-radius:14px;overflow:hidden}
.kv div{display:flex;justify-content:space-between;gap:12px;padding:12px 15px;font-size:13px;border-bottom:1px solid var(--line)}
.kv div:last-child{border-bottom:none}
.kv span{color:var(--mute)}
.code{margin-top:17px;padding:15px;border:1px solid var(--line2);border-radius:13px;background:#0a090c;font-family:var(--mono);font-size:12.5px;color:var(--gold);white-space:pre-wrap;word-break:break-all;text-align:left}
.mono{font-family:var(--mono);letter-spacing:.5px}

.foot{border-top:1px solid var(--line);padding:38px 0;margin-top:24px}
.foot-in{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;color:var(--mute2);font-size:13px}
.foot-in nav{display:flex;gap:20px}
.foot-in a:hover{color:var(--gold)}
.toast{position:fixed;left:50%;bottom:30px;transform:translate(-50%,24px);opacity:0;z-index:999;padding:13px 22px;border-radius:13px;font-size:14px;font-weight:600;background:var(--panel2);border:1px solid var(--line2);transition:all .3s cubic-bezier(.2,.8,.2,1);max-width:calc(100% - 32px);box-shadow:var(--shadow-md)}
.toast.show{opacity:1;transform:translate(-50%,0)}
.toast.ok{border-color:rgba(52,224,122,.5)}.toast.err{border-color:rgba(255,85,102,.5)}


/* THE LAB control-room skin */
body{background-image:var(--grad-mesh),linear-gradient(rgba(93,168,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(93,168,255,.035) 1px,transparent 1px);background-size:auto,44px 44px,44px 44px}
.nav{background:rgba(5,11,22,.82);border-bottom-color:rgba(85,183,255,.2)}
.brand{letter-spacing:.8px;text-transform:uppercase}
.brand i{border-radius:9px;background:var(--grad-gold);color:#04111f;box-shadow:0 0 26px rgba(85,183,255,.45)}
.nav-links a.on{color:var(--gold);background:rgba(85,183,255,.13);box-shadow:inset 0 -2px 0 var(--gold)}
.btn-gold{color:#03111f;box-shadow:0 12px 32px rgba(35,125,255,.3),inset 0 1px 0 rgba(255,255,255,.42)}
.btn-gold:hover{box-shadow:0 16px 42px rgba(35,125,255,.45)}
.btn-ghost:hover{border-color:var(--gold);background:rgba(85,183,255,.09)}
.hero{position:relative}
.hero:before{content:'LAB / 01';position:absolute;top:34px;right:0;color:rgba(97,225,255,.42);font:600 11px var(--mono);letter-spacing:2px}
.hero h1 em{background:var(--grad-gold);-webkit-background-clip:text;background-clip:text}
.term{background:#061120;box-shadow:var(--shadow-md),0 0 0 1px rgba(85,183,255,.14),var(--shadow-glow)}
.term::before{background:linear-gradient(160deg,rgba(85,183,255,.11),transparent 44%)}
.term-bar{background:#0b2039}
.term-body .k{color:#6ed1ff}
.section{border-top-color:rgba(126,191,255,.14)}
.rows h3::before{background:var(--grad-gold);box-shadow:0 0 12px rgba(85,183,255,.7)}
.steps>div:hover{border-color:rgba(85,183,255,.45)}
.cta-band{border-color:rgba(85,183,255,.32);background:linear-gradient(135deg,rgba(43,147,255,.16),rgba(67,99,255,.07))}
.plan.prem{border-color:rgba(85,183,255,.5);background:linear-gradient(165deg,#0d2b49,#0a1729 60%);box-shadow:0 0 70px rgba(43,147,255,.13)}
input,textarea{background:#071525;border-color:rgba(126,191,255,.25)}
input:focus,textarea:focus{border-color:var(--gold);box-shadow:0 0 0 3px rgba(85,183,255,.14)}
.sc-ic{box-shadow:0 6px 18px rgba(35,125,255,.34)}
.card::before{background:linear-gradient(90deg,transparent,rgba(85,183,255,.7),transparent)}
.card::after{background:radial-gradient(circle,rgba(43,147,255,.13),transparent 70%)}

/* ===== v2 workspace redesign ===== */
:root{--bg:#06101f;--bg2:#08182b;--panel:#0b2037;--panel2:#102b49;--line:rgba(126,191,255,.15);--line2:rgba(126,191,255,.3);--gold:#63c7ff;--amber:#247eff;--violet:#6d7cff;--cyan:#70e8ff;--ink:#eef8ff;--mute:#8faac5;--mute2:#5f7b99;--shadow-md:0 22px 70px rgba(0,0,0,.42);--grad-gold:linear-gradient(135deg,#a9f1ff 0%,#63c7ff 48%,#247eff 100%)}
body{background-image:radial-gradient(900px 500px at 100% -5%,rgba(36,126,255,.22),transparent 62%),radial-gradient(700px 500px at -10% 20%,rgba(99,124,255,.13),transparent 60%),linear-gradient(rgba(126,191,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(126,191,255,.035) 1px,transparent 1px);background-size:auto,auto,44px 44px,44px 44px}
.nav{background:rgba(4,13,27,.88);border-bottom:1px solid rgba(99,199,255,.22);box-shadow:0 8px 30px rgba(0,0,0,.16)}
.nav-in{height:74px}.brand{font-size:18px;letter-spacing:1.2px}.brand i{background:var(--grad-gold);box-shadow:0 0 28px rgba(99,199,255,.42)}
.nav-links a{border:1px solid transparent}.nav-links a.on{border-color:rgba(99,199,255,.2);background:rgba(99,199,255,.11);box-shadow:inset 0 -2px 0 var(--gold)}
.hero{padding-top:82px}.hero h1,.page-head h1{letter-spacing:-2px}.page-head{padding-top:54px}.page-head p{max-width:700px}
.card,.stat,.form,.sc,.plan,.box{background:linear-gradient(160deg,rgba(14,43,72,.96),rgba(8,25,44,.96));border-color:rgba(126,191,255,.2);box-shadow:0 12px 40px rgba(0,0,0,.12)}
.card{box-shadow:0 24px 80px rgba(0,0,0,.35)}.card::after{background:radial-gradient(circle,rgba(36,126,255,.16),transparent 70%)}
.btn-gold{color:#03111f}.btn-discord{background:linear-gradient(135deg,#7289ff,#5865f2);box-shadow:0 12px 30px rgba(88,101,242,.26)}
.h-row{margin-top:42px}.h-row h2{font-size:21px}.scripts{gap:18px}.sc{min-height:92px}.sc:hover,.stat:hover{border-color:rgba(99,199,255,.5);box-shadow:0 16px 45px rgba(0,0,0,.22)}
.workspace-grid{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(280px,.65fr);gap:18px;align-items:start}.workspace-panel{padding:24px;border:1px solid rgba(126,191,255,.2);border-radius:20px;background:linear-gradient(160deg,rgba(12,37,63,.95),rgba(7,22,39,.95));box-shadow:0 18px 55px rgba(0,0,0,.16)}.workspace-panel h2{font-family:'Sora',sans-serif;font-size:19px}.workspace-panel .panel-kicker{color:var(--cyan);font:700 11px var(--mono);letter-spacing:1.5px;text-transform:uppercase;margin-bottom:8px}.workspace-panel .panel-copy{color:var(--mute);font-size:13px;margin-top:6px}
@media(max-width:850px){.workspace-grid{grid-template-columns:1fr}}
@media(max-width:700px){.wrap{width:min(100% - 22px,1180px)}.page-head{padding-top:38px}.workspace-panel{padding:18px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.term-body .ln{opacity:1}}

/* ===== v3 command-center redesign ===== */
body{background:#030914;color:#eaf6ff;background-image:radial-gradient(900px 520px at 78% -12%,rgba(0,176,255,.18),transparent 60%),radial-gradient(700px 500px at -8% 44%,rgba(53,69,255,.13),transparent 64%),linear-gradient(90deg,rgba(116,196,255,.026) 1px,transparent 1px),linear-gradient(rgba(116,196,255,.026) 1px,transparent 1px);background-size:auto,auto,56px 56px,56px 56px}
.nav{background:rgba(3,9,20,.78);border-bottom:1px solid rgba(116,196,255,.18);box-shadow:0 10px 34px rgba(0,0,0,.24)}
.nav-in{height:82px;gap:22px}.brand{gap:12px;font-size:17px;letter-spacing:1.7px}.brand i{width:40px;height:40px;border-radius:13px;background:#071a31;color:#7de0ff;border:1px solid rgba(125,224,255,.7);box-shadow:inset 0 0 0 4px rgba(125,224,255,.05),0 0 26px rgba(27,170,255,.34);font-size:20px}.brand:after{content:'SECURE LUA DELIVERY';display:block;margin-left:-4px;color:#5f7f9d;font:600 8px var(--mono);letter-spacing:1.8px;position:absolute;margin-top:42px}.brand:after{content:none!important}
.nav-links{gap:7px;margin-left:20px}.nav-links a{padding:9px 12px;border-radius:7px;color:#7895b3;font-size:12px;font-weight:700;letter-spacing:.35px;text-transform:uppercase}.nav-links a:hover{color:#eaf6ff;background:rgba(99,199,255,.08)}.nav-links a.on{color:#7de0ff;background:rgba(99,199,255,.12);border:1px solid rgba(99,199,255,.26);box-shadow:none}
.nav-right{gap:9px}.nav-right .badge{font:700 10px var(--mono);letter-spacing:.6px;text-transform:uppercase}.nav-right .btn{border-radius:7px}
.hero{padding:116px 0 86px;grid-template-columns:minmax(0,1.1fr) minmax(360px,.9fr);gap:70px;align-items:end}.hero:before{content:'CONTROL ROOM / 001';top:50px;right:auto;left:0;color:#4e779a;font-size:10px;letter-spacing:2.5px}.hero h1{font-size:clamp(44px,6.4vw,84px);line-height:.98;letter-spacing:-4px;max-width:760px}.hero h1 em{background:linear-gradient(105deg,#b5f3ff 4%,#62c8ff 45%,#6471ff 100%);-webkit-background-clip:text;background-clip:text}.hero p.lead{max-width:610px;color:#8da9c2;font-size:16px}.hero-cta{margin-top:28px}.hero-cta .btn{border-radius:8px}.hero-stats{margin-top:50px;gap:0;border-top:1px solid rgba(116,196,255,.18);padding-top:18px}.hero-stats>div{min-width:126px;padding-right:24px;margin-right:24px;border-right:1px solid rgba(116,196,255,.14)}.hero-stats>div:last-child{border-right:0}.hero-stats b{font-size:24px;color:#f5fbff}.hero-stats span{font:600 10px var(--mono);text-transform:uppercase;letter-spacing:1px;color:#5e7c98}
.term{border-radius:10px;background:linear-gradient(145deg,#081a2d,#040b15);border:1px solid rgba(108,207,255,.38);box-shadow:0 30px 80px rgba(0,0,0,.45),0 0 55px rgba(21,143,229,.13);transform:rotate(1.2deg)}.term-bar{height:44px;background:#0a2239;padding:12px 16px}.term-bar span{color:#6e9aba}.term-body{padding:24px 20px;min-height:264px;line-height:2.15}.term-body .c{color:#49667f}.term-body .k{color:#76d8ff}.term-body .ok{color:#59e2a0}
.section{padding:96px 0;border-top:1px solid rgba(116,196,255,.12)}.section h2{font-size:clamp(30px,4vw,48px);letter-spacing:-2px}.section .sub{color:#7895b0}.split{grid-template-columns:.9fr 1.1fr;gap:90px}.rows>div{padding:20px 0;border-bottom:1px solid rgba(116,196,255,.1)}.rows h3{font-size:15px;letter-spacing:.1px}.rows h3::before{width:8px;height:8px;background:#63c7ff;box-shadow:0 0 16px rgba(99,199,255,.8)}.rows p{color:#7792aa;font-size:13px}
.steps>div{background:linear-gradient(145deg,rgba(9,31,53,.95),rgba(4,14,27,.95));border-radius:10px;border-color:rgba(116,196,255,.17);padding:24px}.steps>div::before{border-radius:7px;background:#0c2945;color:#7de0ff;border:1px solid rgba(125,224,255,.35);box-shadow:none}.steps h3{font-size:15px}.steps p{font-size:13px;color:#7792aa}
.cta-band{border-radius:10px;background:linear-gradient(105deg,rgba(8,49,82,.8),rgba(18,29,79,.72));border-color:rgba(116,196,255,.34);padding:38px}.cta-band h2{font-size:24px}.btn-gold{background:linear-gradient(120deg,#b5f3ff,#5ccaff 45%,#5d72ff);color:#03101e;border-radius:8px}.btn-ghost{border-color:rgba(116,196,255,.28);background:rgba(4,16,30,.58);border-radius:8px}.btn-discord{border-radius:8px}
.workspace-panel,.stat,.form,.sc,.plan,.box,.card{border-radius:10px;background:linear-gradient(145deg,rgba(9,32,55,.95),rgba(4,15,28,.97));border-color:rgba(116,196,255,.2)}.workspace-panel{position:relative;overflow:hidden}.workspace-panel:before{content:'';position:absolute;left:0;top:0;bottom:0;width:2px;background:linear-gradient(#63c7ff,transparent)}.workspace-panel .panel-kicker{font-size:10px;color:#63c7ff;letter-spacing:2px}.stat{border-radius:9px}.stat b{font-size:23px}.form{box-shadow:0 24px 70px rgba(0,0,0,.2)}input,textarea,select{background:#041321!important;border-color:rgba(116,196,255,.24)!important;border-radius:8px!important}input:focus,textarea:focus,select:focus{border-color:#63c7ff!important;box-shadow:0 0 0 3px rgba(99,199,255,.12)!important}
.page-head{padding-top:72px}.page-head h1{font-size:clamp(38px,5vw,62px)}.h-row{margin-top:56px}.h-row h2{font-size:18px;text-transform:uppercase;letter-spacing:1px;color:#b9d9ed}.h-row .ln{background:rgba(116,196,255,.17)}
.foot{border-top-color:rgba(116,196,255,.13)}.foot-in{font-size:11px;font-family:var(--mono);text-transform:uppercase;letter-spacing:.6px}.foot-in a:hover{color:#7de0ff}
@media(max-width:860px){.nav-in{height:74px}.nav-links{margin-left:0}.hero{grid-template-columns:1fr;gap:42px;padding-top:82px}.hero h1{font-size:clamp(44px,12vw,68px)}.term{transform:none}.split{gap:38px}.brand:after{display:none}}
@media(max-width:560px){.nav-right .badge,.nav-right .avatar{display:none}.hero-stats{display:grid;grid-template-columns:1fr 1fr;gap:16px}.hero-stats>div{border-right:0;margin:0;padding:0}.hero{padding-bottom:58px}.section{padding:64px 0}}

/* ===== VALUTMOR Gold & Chrome visual system ===== */
:root{
  --bg:#08090b;--bg2:#0e1013;--panel:#121418;--panel2:#1a1d22;
  --line:rgba(200,205,213,.13);--line2:rgba(200,205,213,.27);
  --gold:#d2ad63;--amber:#edcf8b;--chrome:#c8cdd5;
  --violet:#8b6b34;--violet2:#e4c16f;--cyan:#c8cdd5;
  --ink:#f4f1e9;--mute:#a5a7ab;--mute2:#777c83;
  --shadow-md:0 24px 72px rgba(0,0,0,.52);--shadow-glow:0 0 68px rgba(210,173,99,.12);
  --grad-gold:linear-gradient(112deg,#fff0c6 0%,#d2ad63 28%,#f4dfa9 52%,#9b7738 76%,#ead195 100%);
  --grad-violet:linear-gradient(120deg,#25282d,#777d85 48%,#d7dbe0);
  --grad-mesh:radial-gradient(900px 520px at 83% -12%,rgba(210,173,99,.12),transparent 62%),radial-gradient(780px 520px at -12% 24%,rgba(200,205,213,.07),transparent 62%);
}
html{scroll-padding-top:88px}
body{background-color:var(--bg);color:var(--ink);background-image:var(--grad-mesh),linear-gradient(90deg,rgba(200,205,213,.018) 1px,transparent 1px),linear-gradient(rgba(200,205,213,.018) 1px,transparent 1px);background-size:auto,64px 64px,64px 64px}
::selection{background:rgba(210,173,99,.35);color:#fff}
:focus-visible{outline-color:var(--amber)}
.wrap{width:min(1220px,calc(100% - 40px))}
.nav{background:rgba(8,9,11,.88);border-bottom:1px solid rgba(200,205,213,.15);box-shadow:0 12px 35px rgba(0,0,0,.22)}
.nav-in{height:76px;gap:24px}
.brand{font-family:'Sora',sans-serif;letter-spacing:1.4px}
.brand-logo{height:52px;max-width:min(210px,34vw);filter:drop-shadow(0 3px 15px rgba(210,173,99,.11))}
.nav-links{gap:5px;margin-left:12px}
.nav-links a{padding:9px 12px;border-radius:8px;color:#a7a9ad;font-size:12px;font-weight:700;letter-spacing:.55px;text-transform:uppercase}
.nav-links a:hover{color:#fff;background:rgba(210,173,99,.08)}
.nav-links a.on{color:var(--amber);border:1px solid rgba(210,173,99,.2);background:rgba(210,173,99,.08);box-shadow:inset 0 -2px 0 var(--gold)}
.nav-right .badge{font:700 10px var(--mono);letter-spacing:.5px;text-transform:uppercase}
.nav-right .avatar{border-color:rgba(210,173,99,.55)}
.burger{border-color:var(--line2);color:var(--chrome)}
.burger:hover{border-color:var(--gold)}
.btn{border-radius:9px;letter-spacing:.12px}
.btn-gold{background:var(--grad-gold);color:#17120a;border:1px solid rgba(255,239,196,.62);box-shadow:0 9px 28px rgba(210,173,99,.2),inset 0 1px 0 rgba(255,255,255,.72);text-shadow:0 1px rgba(255,255,255,.18)}
.btn-gold:hover{filter:brightness(1.06);box-shadow:0 13px 34px rgba(210,173,99,.3),inset 0 1px 0 rgba(255,255,255,.8)}
.btn-ghost{background:linear-gradient(145deg,rgba(200,205,213,.08),rgba(255,255,255,.025));border-color:rgba(200,205,213,.24);color:#e3e5e8}
.btn-ghost:hover{background:rgba(200,205,213,.11);border-color:rgba(210,173,99,.5);color:#fff}
.btn-discord{background:#5865f2;color:#fff;box-shadow:0 9px 24px rgba(88,101,242,.22)}
.badge.prem{background:var(--grad-gold);color:#1a1409;box-shadow:0 4px 14px rgba(210,173,99,.18)}
.badge.free{background:rgba(200,205,213,.045);border-color:rgba(200,205,213,.22);color:#b7bac0}
.hero{padding:100px 0 78px;grid-template-columns:minmax(0,1.04fr) minmax(340px,.96fr);gap:64px}
.hero:before{content:'VALUTMOR / SECURE DELIVERY';top:34px;right:0;left:auto;color:rgba(210,173,99,.62);font-size:10px;letter-spacing:2px}
.hero h1,.page-head h1{font-family:'Sora',sans-serif;font-weight:800;letter-spacing:-2.2px}
.hero h1{font-size:clamp(44px,6vw,76px);line-height:1.01}
.hero h1 em{background:linear-gradient(105deg,#f1dba7 0%,#d2ad63 38%,#d8dce1 72%,#f8f8f7 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p.lead{color:#a6a7aa;font-size:16px;max-width:600px}
.hero-stats{border-top:1px solid rgba(200,205,213,.17);padding-top:20px;gap:0}
.hero-stats>div{min-width:112px;padding-right:18px;margin-right:18px;border-right:1px solid rgba(200,205,213,.13)}
.hero-stats>div:last-child{border:0}
.hero-stats b{font-size:24px;background:linear-gradient(120deg,#fff,#d3d6da 55%,#c9a75d);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero-stats span{font:600 10px var(--mono);text-transform:uppercase;letter-spacing:.8px;color:#85888e}
.term{border-radius:12px;background:linear-gradient(145deg,#17191d,#0b0c0e 72%);border:1px solid rgba(200,205,213,.34);box-shadow:var(--shadow-md),0 0 46px rgba(210,173,99,.09);transform:rotate(.7deg)}
.term::before{background:linear-gradient(145deg,rgba(210,173,99,.1),transparent 43%)}
.term-bar{height:44px;background:linear-gradient(90deg,#24272c,#15171a);border-bottom-color:rgba(200,205,213,.14)}
.term-bar s{background:linear-gradient(135deg,#f0d99f,#8e703d)}
.term-bar span{color:#aaaeb4}
.term-body{color:#d8d9db}
.term-body .c{color:#777c84}.term-body .k{color:#e3c37d}.term-body .s{color:#d8dce2}.term-body .ok{color:#69d39a}
.section{padding:84px 0;border-top-color:rgba(200,205,213,.12)}
.section h2{font-family:'Sora',sans-serif;letter-spacing:-1.4px}
.section .sub,.rows p{color:#a0a2a6}
.rows>div{border-bottom-color:rgba(200,205,213,.12)}
.rows h3::before{background:var(--grad-gold);box-shadow:0 0 14px rgba(210,173,99,.38)}
.steps>div{border-radius:13px;border-color:rgba(200,205,213,.16);background:linear-gradient(150deg,rgba(27,29,33,.96),rgba(14,15,17,.98));box-shadow:inset 0 1px rgba(255,255,255,.035)}
.steps>div:hover{border-color:rgba(210,173,99,.42);box-shadow:0 18px 45px rgba(0,0,0,.3)}
.steps>div::before{border-radius:8px;background:var(--grad-gold);color:#17120a;box-shadow:0 5px 16px rgba(210,173,99,.17)}
.cta-band{border-radius:16px;border-color:rgba(210,173,99,.3);background:linear-gradient(120deg,rgba(210,173,99,.11),rgba(200,205,213,.035) 62%,rgba(255,255,255,.015));box-shadow:inset 0 1px rgba(255,255,255,.04)}
.cta-band::before{background:radial-gradient(circle,rgba(210,173,99,.13),transparent 70%)}
.page-head{padding-top:66px}
.page-head h1{font-size:clamp(38px,5vw,60px)}
.page-head p{color:#a4a6aa}
.plan,.box,.card,.workspace-panel,.stat,.form,.sc{background:linear-gradient(150deg,rgba(25,27,31,.97),rgba(13,14,16,.98));border-color:rgba(200,205,213,.16);box-shadow:0 15px 42px rgba(0,0,0,.2)}
.plan{border-radius:15px}
.plan:hover{border-color:rgba(200,205,213,.34);box-shadow:0 18px 50px rgba(0,0,0,.28)}
.plan.prem{border-color:rgba(210,173,99,.5);background:linear-gradient(150deg,rgba(56,43,22,.88),rgba(19,17,14,.98) 66%);box-shadow:0 0 52px rgba(210,173,99,.08)}
.plan code,.code{background:rgba(210,173,99,.09);border-color:rgba(210,173,99,.25);color:#e7cb8a}
.plan li{border-bottom-color:rgba(200,205,213,.07)}
.plan li::before{color:#71d69b}
.price{background:linear-gradient(110deg,#fff,#d4d7dc 58%,#d2ad63);-webkit-background-clip:text;background-clip:text;color:transparent}
.box{border-radius:14px}
.faq summary:hover,.foot-in a:hover{color:var(--amber)}
.stats{gap:14px}
.stat{border-radius:12px}
.stat:hover,.sc:hover{border-color:rgba(210,173,99,.36);box-shadow:0 16px 40px rgba(0,0,0,.28)}
.stat b{background:linear-gradient(105deg,#fff,#d7dadf 58%,#d2ad63);-webkit-background-clip:text;background-clip:text;color:transparent}
.meter{background:rgba(200,205,213,.12)}.meter i{background:var(--grad-gold)}
.h-row{margin-top:46px}.h-row h2{font-size:17px;color:#dadde1;letter-spacing:1px;text-transform:uppercase}.h-row .ln{background:rgba(200,205,213,.16)}
.form{border-radius:15px}
input,textarea,select{background:#0d0e10!important;color:var(--ink)!important;border-color:rgba(200,205,213,.24)!important;border-radius:9px!important}
input:focus,textarea:focus,select:focus{border-color:var(--gold)!important;box-shadow:0 0 0 3px rgba(210,173,99,.12)!important}
input::placeholder,textarea::placeholder{color:#72767d}
.sc{border-radius:12px;min-height:90px}.sc-ic{background:var(--grad-gold);color:#211a0d;box-shadow:0 6px 18px rgba(210,173,99,.18)}
.sc-name{font-family:'Sora',sans-serif}
.dots{border-color:rgba(200,205,213,.23);color:var(--chrome)}.dots:hover{background:rgba(210,173,99,.1);border-color:rgba(210,173,99,.45);color:var(--amber)}
.menu{background:#1a1c20;border-color:rgba(200,205,213,.28)}.menu button:hover{background:rgba(210,173,99,.1);color:var(--amber)}
.empty{border-color:rgba(200,205,213,.27);color:#a2a4a9}
.center{min-height:calc(100vh - 76px)}
.card{border-radius:16px;box-shadow:0 28px 85px rgba(0,0,0,.42)}
.card::before{background:var(--grad-gold);opacity:.76}
.card::after{background:radial-gradient(circle,rgba(210,173,99,.1),transparent 70%)}
.card h1{font-family:'Sora',sans-serif}
.kv{border-color:rgba(200,205,213,.17)}.kv div{border-bottom-color:rgba(200,205,213,.12)}
.foot{border-top-color:rgba(200,205,213,.14)}
.foot-in{color:#898c91}
.alert.gold{border-color:rgba(210,173,99,.34);background:rgba(210,173,99,.07)}
.bot-row{border-color:rgba(200,205,213,.18)!important;background:linear-gradient(145deg,rgba(28,30,34,.95),rgba(13,14,16,.95))!important}
.bot-row:hover,.bot-row.selected{border-color:rgba(210,173,99,.55)!important;background:linear-gradient(145deg,rgba(68,52,27,.5),rgba(20,18,15,.94))!important}
.bot-avatar{border-color:rgba(210,173,99,.35)!important}.bot-select{background:rgba(210,173,99,.08)!important}
.invite-note{border-color:rgba(210,173,99,.18)!important;background:rgba(210,173,99,.055)!important}
.guide-dot.selected{background:var(--gold)!important;color:var(--gold)!important}
.update-card{padding:clamp(20px,3vw,32px);margin-bottom:18px}
.update-card h2{font-family:'Sora',sans-serif;font-size:clamp(23px,3vw,32px);letter-spacing:-.8px;margin:14px 0 8px}
.update-list{margin:18px 0 0;padding-left:20px;color:var(--mute);line-height:1.75}
.update-list li{padding:0 0 11px 3px}
.update-list li::marker{color:var(--gold)}
@media(max-width:860px){
  .wrap{width:min(100% - 28px,1220px)}.nav-in{height:70px}.brand-logo{height:42px}.nav-links{top:70px;background:#111316;border-bottom-color:rgba(200,205,213,.17)}
  .hero{grid-template-columns:1fr;gap:38px;padding:82px 0 62px}.hero:before{top:28px;right:0}.hero h1{font-size:clamp(42px,10vw,66px)}.term{transform:none}.hero-stats>div{min-width:100px;padding-right:12px;margin-right:12px}.split{grid-template-columns:1fr;gap:32px}.workspace-grid{grid-template-columns:1fr}.invite-guide{position:static}
}
@media(max-width:560px){
  .wrap{width:calc(100% - 24px)}.nav-in{gap:10px}.brand-logo{height:36px;max-width:168px}.nav-right .badge,.nav-right .avatar{display:none}.hero{padding-top:72px}.hero:before{font-size:8px;letter-spacing:1.3px}.hero h1{font-size:clamp(40px,12vw,56px);letter-spacing:-1.8px}.hero p.lead{font-size:15px}.hero-cta{gap:9px}.hero-cta .btn{padding:11px 14px;font-size:12px}.hero-stats{grid-template-columns:1fr 1fr;gap:18px}.hero-stats>div{border:0;margin:0;padding:0}.hero-stats b{font-size:22px}.section{padding:62px 0}.steps{grid-template-columns:1fr}.plan,.box,.workspace-panel{padding:20px}.form{padding:18px}.foot-in nav{gap:12px;flex-wrap:wrap}.foot-in{font-size:10px}
}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.btn,.sc,.stat,.steps>div{transition:none}}

/* ===== 1.4.3 aurora workspace ===== */
body.workspace-page{background-color:#080911;background-image:radial-gradient(920px 560px at 78% -18%,rgba(137,91,255,.2),transparent 62%),radial-gradient(780px 540px at -14% 12%,rgba(56,160,255,.14),transparent 64%),linear-gradient(180deg,rgba(9,10,20,.55),rgba(8,9,17,.96))}
.workspace-shell{width:min(1380px,calc(100% - 40px));margin:22px auto 0;display:grid;grid-template-columns:218px minmax(0,1fr);gap:22px;align-items:start}
.workspace-sidebar{position:sticky;top:94px;min-height:calc(100vh - 116px);padding:15px 11px;border:1px solid rgba(176,158,255,.2);border-radius:18px;background:linear-gradient(155deg,rgba(22,20,40,.91),rgba(10,12,23,.95));box-shadow:0 18px 60px rgba(0,0,0,.23);backdrop-filter:blur(18px)}
.workspace-side-title{padding:9px 12px 16px;color:#aaa8c6;font:700 10px var(--mono);letter-spacing:1.7px;text-transform:uppercase}
.workspace-nav-link{display:flex;align-items:center;gap:11px;min-height:44px;padding:9px 12px;margin:3px 0;border:1px solid transparent;border-radius:11px;color:#a5a4bd;font-size:13px;font-weight:650;text-decoration:none;transition:background .18s ease,border-color .18s ease,color .18s ease,transform .18s ease}
.workspace-nav-link:hover{color:#fff;background:rgba(148,123,255,.09);border-color:rgba(148,123,255,.15);transform:translateX(2px)}
.workspace-nav-link.is-active{color:#fff;background:linear-gradient(110deg,rgba(131,102,255,.21),rgba(70,154,255,.1));border-color:rgba(166,145,255,.3);box-shadow:inset 2px 0 #a990ff}
.workspace-nav-link svg{width:18px;height:18px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.workspace-side-foot{margin:20px 9px 0;padding:14px 10px 0;border-top:1px solid rgba(176,158,255,.13);color:#7f8098;font-size:11px;line-height:1.55}
.workspace-main{min-width:0}
.workspace-main>main.wrap{width:100%;margin:0}
.workspace-page .workspace-panel,.workspace-page .stat,.workspace-page .form,.workspace-page .sc,.workspace-page .plan,.workspace-page .card{border-color:rgba(164,148,255,.18);background:linear-gradient(150deg,rgba(25,23,43,.93),rgba(12,14,25,.97));box-shadow:0 18px 55px rgba(0,0,0,.24)}
.workspace-page .workspace-panel .panel-kicker{color:#b6a5ff}
.profile-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding:26px;margin-bottom:18px}
.profile-heading h1{margin:7px 0 8px;font:800 clamp(30px,4vw,48px)/1.05 'Sora',sans-serif;letter-spacing:-1.8px}
.profile-heading p{margin:0;color:#aaa9c0;max-width:650px;font-size:14px;line-height:1.65}
.profile-role-list{display:flex;gap:8px;flex-wrap:wrap;margin-top:15px}
.profile-role{display:inline-flex;align-items:center;padding:6px 10px;border:1px solid rgba(170,152,255,.27);border-radius:999px;background:rgba(133,102,255,.1);color:#ddd5ff;font-size:11px;font-weight:700}
.profile-section{margin-top:22px}
.profile-section-title{display:flex;align-items:center;gap:12px;margin:0 0 12px}
.profile-section-title h2{margin:0;font:750 17px 'Sora',sans-serif;color:#f2f0ff}
.profile-section-title span{color:#85849c;font:600 10px var(--mono);letter-spacing:1.2px;text-transform:uppercase}
.profile-key-list{display:grid;gap:10px}
.profile-key-card{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px 18px;border:1px solid rgba(164,148,255,.18);border-radius:14px;background:linear-gradient(145deg,rgba(23,22,39,.91),rgba(12,13,23,.96))}
.profile-key-meta{min-width:0}.profile-key-title{color:#f3f1ff;font-weight:700;font-size:13px}.profile-key-sub{margin-top:5px;color:#9a98b0;font-size:11px;line-height:1.5}
.profile-key-value{display:inline-block;margin-top:8px;color:#cbbcff;font:600 12px var(--mono);letter-spacing:.4px;overflow-wrap:anywhere}
.profile-key-actions{display:flex;align-items:center;gap:7px;flex:none}.profile-key-actions .btn{padding:8px 11px;font-size:11px}
.profile-empty{padding:20px;border:1px dashed rgba(164,148,255,.22);border-radius:14px;color:#9997af;background:rgba(17,16,30,.45);font-size:13px}
.profile-notice{display:flex;align-items:flex-start;gap:12px;padding:14px 15px;border:1px solid rgba(164,148,255,.16);border-radius:12px;background:rgba(18,17,34,.62);color:#b9b6ce;font-size:12px;line-height:1.55}
.profile-notice strong{display:block;color:#f1efff;margin-bottom:3px}
.profile-notice-mark{width:23px;height:23px;display:grid;place-items:center;flex:none;border-radius:8px;color:#d8caff;background:rgba(134,102,255,.17)}
.profile-role-list .profile-role.staff{border-color:rgba(97,213,165,.25);background:rgba(51,177,133,.11);color:#a7efd2}
.profile-role-list .profile-role.plan{border-color:rgba(170,152,255,.34);background:rgba(133,102,255,.17);color:#e4dbff}
.workspace-dock{display:none}
@media(max-width:900px){.workspace-shell{width:min(100% - 28px,1220px);grid-template-columns:1fr;margin-top:10px;padding-bottom:150px}.workspace-sidebar{display:none}.workspace-main>main.wrap{padding-top:16px!important}.workspace-dock{position:fixed;z-index:1000;left:50%;bottom:max(11px,env(safe-area-inset-bottom));transform:translateX(-50%);display:flex;flex-wrap:wrap;justify-content:center;gap:4px;width:min(590px,calc(100% - 24px));padding:7px;border:1px solid rgba(178,160,255,.28);border-radius:18px;background:rgba(13,13,27,.88);box-shadow:0 14px 45px rgba(0,0,0,.45),0 0 38px rgba(112,84,255,.15);backdrop-filter:blur(20px)}.workspace-dock .workspace-nav-link{flex:1 1 29%;justify-content:center;gap:5px;min-height:54px;margin:0;padding:8px 6px;border-radius:12px;font-size:11.5px;white-space:nowrap}.workspace-dock .workspace-nav-link:hover{transform:none}.workspace-dock .workspace-nav-link.is-active{box-shadow:none;background:linear-gradient(110deg,rgba(131,102,255,.27),rgba(70,154,255,.14))}.foot{padding-bottom:76px}}
@media(max-width:560px){.workspace-shell{width:calc(100% - 22px);padding-bottom:150px}.workspace-dock{gap:4px;padding:6px}.workspace-dock .workspace-nav-link{flex-basis:29%;min-width:0;flex-direction:column;gap:3px;font-size:10.5px;padding:8px 5px}.workspace-dock .workspace-nav-link svg{width:18px;height:18px}.workspace-page .nav-in{height:68px}.foot{padding-bottom:140px}}
@media(max-width:600px){.profile-heading{display:block;padding:19px}.profile-key-card{display:block;padding:14px}.profile-key-actions{margin-top:13px}.profile-key-actions .btn{flex:1}}
@media(prefers-reduced-motion:reduce){.workspace-nav-link{transition:none}}

.theme-sel{border-radius:999px;padding:7px 12px;background:rgba(255,255,255,.05);border-color:var(--line2)}

/* workspace tabs: sidebar becomes a pill tab bar */
@media(min-width:901px){
  .workspace-shell{grid-template-columns:minmax(0,1fr);gap:14px;margin-top:16px}
  .workspace-sidebar{position:sticky;top:84px;z-index:20;min-height:0;display:flex;align-items:center;gap:10px;padding:6px;border:1px solid var(--line2);border-radius:999px;background:rgba(14,14,24,.72);box-shadow:0 14px 40px rgba(0,0,0,.28);overflow-x:auto}
  .workspace-side-title{padding:0 14px 0 16px;white-space:nowrap;color:var(--mute2)}
  .workspace-sidebar nav{display:flex;gap:4px}
  .workspace-side-foot{display:none}
}
.workspace-nav-link{min-height:40px;margin:0;padding:8px 16px;border-radius:999px;color:var(--mute);white-space:nowrap}
.workspace-nav-link:hover{color:var(--ink);background:rgba(255,255,255,.07);border-color:transparent;transform:none}
.workspace-nav-link.is-active{color:var(--on-accent);background:var(--grad-gold);border-color:transparent;box-shadow:0 8px 24px rgba(0,0,0,.3)}
.workspace-dock{border-radius:999px;border:1px solid var(--line2);background:rgba(14,14,24,.82)}

/* cards and panels */
.workspace-panel,.stat,.form,.sc,.plan,.box,.card,.steps>div{border:1px solid var(--line);border-radius:var(--radius-lg);background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.015)),var(--panel);box-shadow:0 22px 54px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.06)}
.workspace-panel:before{display:none}
.card::before{opacity:.9}
.plan.prem{border-color:var(--gold);box-shadow:0 22px 60px rgba(0,0,0,.34),0 0 60px rgba(124,107,255,.12)}
.plan:hover,.steps>div:hover{border-color:var(--line2);transform:translateY(-3px)}
.workspace-panel .panel-kicker{color:var(--gold);letter-spacing:1.6px}
.kv{border-radius:16px;border-color:var(--line);background:rgba(255,255,255,.02)}
.steps>div::before{border:none;border-radius:50%;background:var(--grad-gold);color:var(--on-accent);box-shadow:0 8px 20px rgba(0,0,0,.3)}
.cta-band{border-radius:28px;border:1px solid var(--line2);background:var(--panel2);box-shadow:0 26px 70px rgba(0,0,0,.34)}
.cta-band::before{background:radial-gradient(circle,var(--gold),transparent 70%);opacity:.18}
.term{transform:none;border-radius:24px;border-color:var(--line2);background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.01)),#0a0a13}
.term-bar{background:rgba(255,255,255,.04)}
.hero-stats>div{min-width:0;margin:0 10px 10px 0;padding:14px 20px;border:1px solid var(--line);border-radius:16px;background:rgba(255,255,255,.03)}
.hero h1 em,.page-head h1 em{background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent}
.h-row h2{text-transform:none;letter-spacing:-.3px;color:var(--ink)}

/* buttons, badges, inputs */
.btn{border-radius:999px;letter-spacing:0}
.btn-gold{background:var(--grad-gold);color:var(--on-accent);border:none;text-shadow:none;box-shadow:0 10px 28px rgba(0,0,0,.34),inset 0 1px 0 rgba(255,255,255,.28)}
.btn-gold:hover{filter:brightness(1.08);box-shadow:0 14px 34px rgba(0,0,0,.42),0 0 28px rgba(124,107,255,.28)}
.btn-ghost{background:rgba(255,255,255,.05);border-color:var(--line2);color:var(--ink)}
.btn-ghost:hover{background:rgba(255,255,255,.09);border-color:var(--gold)}
.btn-discord{background:#5865f2;border-radius:999px}
.badge.prem{background:var(--grad-gold);color:var(--on-accent);box-shadow:none}
.badge.free{background:rgba(255,255,255,.06);border-color:var(--line2);color:var(--mute)}
input,textarea,select{border-radius:14px;background:rgba(255,255,255,.04);border-color:var(--line2)}
input:focus,textarea:focus,select:focus{border-color:var(--gold);box-shadow:0 0 0 4px rgba(124,107,255,.16)}
.foot{border-top:1px solid var(--line)}
@media(prefers-reduced-motion:reduce){main.wrap,.workspace-main{animation:none}}

/* ===== AETHER: major redesign layer (aurora glass, glowing borders, bento, welcome splash) ===== */
@property --a{syntax:"<angle>";inherits:false;initial-value:0deg}
@keyframes aeSpin{to{--a:360deg}}
@keyframes aeDrift{0%{transform:translate3d(0,0,0) scale(1)}50%{transform:translate3d(6%,4%,0) scale(1.15)}100%{transform:translate3d(-5%,8%,0) scale(1.05)}}
@keyframes aeShine{to{background-position:200% 0}}
@keyframes aeFloat{0%,100%{transform:perspective(1400px) rotateY(-9deg) rotateX(4deg) translateY(0)}50%{transform:perspective(1400px) rotateY(-9deg) rotateX(4deg) translateY(-12px)}}
@keyframes aeMarq{to{transform:translateX(-50%)}}

html:not([data-theme]){
  --bg:#000000;--bg2:#050505;--panel:#0c0c0c;--panel2:#161616;
  --line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.18);
  --gold:#ffffff;--amber:#d4d4d4;--chrome:#f2f2f2;--violet:#ffffff;--violet2:#9a9a9a;--cyan:#e5e5e5;
  --ink:#f5f5f5;--mute:#9a9a9a;--mute2:#6b6b6b;--on-accent:#000000;
  --shadow-glow:0 0 60px rgba(255,255,255,.08);
  --grad-gold:linear-gradient(110deg,#ffffff 0%,#d4d4d4 100%);
  --grad-mesh:none;
}
body{background-image:none;background-color:var(--bg)}
body::before{content:"";position:fixed;inset:-10%;z-index:-1;pointer-events:none;background:none}
body::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;opacity:.08;mix-blend-mode:overlay;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>")}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-thumb{background:var(--grad-gold);border-radius:10px;border:2px solid var(--bg)}
::-webkit-scrollbar-track{background:transparent}

/* navigation: glowing gradient-edge island */
.nav{border:1px solid transparent;border-radius:26px;background:linear-gradient(rgba(10,10,20,.74),rgba(10,10,20,.74)) padding-box,linear-gradient(120deg,rgba(94,242,255,.55),rgba(255,107,214,.4),rgba(255,196,107,.45)) border-box;box-shadow:0 20px 60px rgba(0,0,0,.45),0 0 40px rgba(138,123,255,.12)}
.nav-links a.on{color:var(--on-accent);background:var(--grad-gold);border-color:transparent;box-shadow:0 0 24px rgba(125,243,255,.35)}
.nav-links a.on::after{display:none}
.workspace-nav-link.is-active{box-shadow:0 0 26px rgba(125,243,255,.38)}

/* cards: glowing conic border + cursor spotlight */
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div{border:1px solid transparent;border-radius:var(--radius-lg);background:radial-gradient(280px circle at var(--mx,50%) var(--my,-60%),rgba(125,243,255,.11),transparent 70%) padding-box,linear-gradient(180deg,rgba(255,255,255,.045),rgba(255,255,255,.01)) padding-box,linear-gradient(var(--panel),var(--panel)) padding-box,conic-gradient(from var(--a,0deg),rgba(255,255,255,.08),rgba(125,243,255,.5),rgba(255,107,214,.45),rgba(255,196,107,.4),rgba(255,255,255,.08)) border-box;box-shadow:0 26px 64px rgba(0,0,0,.42)}
.workspace-panel:hover,.card:hover,.plan:hover,.stat:hover,.sc:hover,.box:hover,.form:hover,.steps>div:hover,.rows>div:hover{animation:aeSpin 5s linear infinite}
.card,.plan.prem{animation:aeSpin 7s linear infinite}
.plan.prem{box-shadow:0 26px 70px rgba(0,0,0,.45),0 0 70px rgba(138,123,255,.2)}

/* hero: oversized type, floating 3D terminal */
.hero{grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr)}
.hero h1{font-size:clamp(44px,6.4vw,96px);line-height:.96;letter-spacing:-.045em;overflow-wrap:anywhere}
.hero h1 em{background:linear-gradient(110deg,#5ef2ff,#8a7bff,#ff6bd6,#ffc46b,#5ef2ff);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:aeShine 6s linear infinite}
.hero .badge{border:1px solid transparent;background:linear-gradient(rgba(10,10,20,.8),rgba(10,10,20,.8)) padding-box,linear-gradient(110deg,#5ef2ff,#ff6bd6,#ffc46b) border-box;color:var(--ink)!important;letter-spacing:.18em;font-size:11px}
.welcome-back{margin:-4px 0 16px;color:var(--mute);font-size:14px}.welcome-back b{color:var(--ink)}
.term{animation:aeFloat 9s ease-in-out infinite;transform-origin:center;box-shadow:0 40px 90px rgba(0,0,0,.55),0 0 80px rgba(138,123,255,.22)}
.term:hover{animation-play-state:paused}
.hero-stats>div{backdrop-filter:blur(10px)}
.hero-stats b{background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent}
.page-head h1{font-size:clamp(38px,6vw,76px);letter-spacing:-.045em;line-height:1}
.section h2{font-size:clamp(30px,4.4vw,54px);letter-spacing:-.04em}

/* marquee strip */
.marquee{display:none}
.marquee{display:block;overflow:hidden;margin:6px 0 4px;border-block:1px solid var(--line);-webkit-mask-image:linear-gradient(90deg,transparent,#000 12%,#000 88%,transparent);mask-image:linear-gradient(90deg,transparent,#000 12%,#000 88%,transparent)}
.marquee-track{display:flex;width:max-content;animation:aeMarq 34s linear infinite}
.marquee-track span{padding:15px 26px;font:700 12px var(--mono);letter-spacing:.28em;text-transform:uppercase;color:var(--mute);white-space:nowrap}
.marquee-track span::before{content:"✦";margin-right:26px;color:var(--cyan)}

/* bento feature grid */
.split{grid-template-columns:1fr;gap:30px}
.rows{display:grid;grid-template-columns:repeat(6,1fr);gap:14px}
.rows>div{padding:26px;border-bottom:1px solid transparent}
.rows>div:first-child{padding-top:26px}
.rows>div:nth-child(1){grid-column:span 4}
.rows>div:nth-child(2){grid-column:span 2}
.rows>div:nth-child(3){grid-column:span 2}
.rows>div:nth-child(4){grid-column:span 4}
.rows>div:nth-child(5),.rows>div:nth-child(6){grid-column:span 3}
.rows h3{display:flex;align-items:center;gap:10px;font-family:'Sora',sans-serif;font-size:18px;letter-spacing:-.02em}
.rows h3::before{content:"";width:10px;height:10px;border-radius:50%;background:var(--grad-gold);box-shadow:0 0 16px var(--cyan)}
@media(max-width:800px){.rows{grid-template-columns:1fr}.rows>div{grid-column:auto!important}.hero{grid-template-columns:1fr}}

/* buttons: shine sweep */
.btn{position:relative;overflow:hidden}
.btn-gold::after{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 30%,rgba(255,255,255,.55) 50%,transparent 70%);transform:translateX(-120%);transition:transform .6s ease}
.btn-gold:hover::after{transform:translateX(120%)}
input:focus,textarea:focus,select:focus{border-color:var(--cyan);box-shadow:0 0 0 4px rgba(94,242,255,.14),0 0 28px rgba(138,123,255,.18)}


/* ===== GOLD SIDEBAR LAYOUT (final layer) ===== */
:root{
  --bg:#0c0904;--bg2:#120d06;--panel:#17110a;--panel2:#1f1710;
  --line:rgba(245,184,61,.16);--line2:rgba(245,184,61,.34);
  --gold:#f5b83d;--amber:#e09a1a;--violet:#d9a441;--violet2:#f0c96a;--cyan:#ffd98a;
  --ink:#fbf3e1;--mute:#b09c72;--mute2:#7d6c48;
  --grad-gold:linear-gradient(135deg,#ffe29a 0%,#f5b83d 52%,#c9861a 100%);
  --grad-violet:linear-gradient(135deg,#ffe29a 0%,#d9a441 55%,#a8721a 100%);
  --grad-mesh:radial-gradient(900px 520px at 95% -10%,rgba(245,184,61,.14),transparent 60%),radial-gradient(700px 520px at 0% 100%,rgba(201,134,26,.10),transparent 60%);
  --shadow-glow:0 0 70px rgba(245,184,61,.14);
}
body{background:var(--bg) var(--grad-mesh);background-attachment:fixed;color:var(--ink)}
.shell{display:flex;min-height:100vh}
.side{position:fixed;inset:0 auto 0 0;width:252px;z-index:60;display:flex;flex-direction:column;gap:6px;padding:22px 16px;background:linear-gradient(180deg,#140e06,#0a0703);border-right:1px solid var(--line2);overflow-y:auto}
.side-brand{display:flex;justify-content:center;padding:4px 4px 18px;margin-bottom:8px;border-bottom:1px solid var(--line)}
.side-brand img{display:block;width:auto;height:54px;max-width:100%;object-fit:contain}
.side-nav{display:flex;flex-direction:column;gap:3px;flex:1}
.side-nav a{display:flex;align-items:center;gap:10px;padding:11px 14px;border-radius:12px;font-size:14px;font-weight:600;color:var(--mute);border:1px solid transparent;transition:all .16s}
.side-nav a:hover{color:var(--ink);background:rgba(245,184,61,.07)}
.side-nav a.on{color:#1a1100;background:var(--grad-gold);box-shadow:0 6px 22px rgba(245,184,61,.28)}
.side-sep{height:1px;background:var(--line);margin:10px 4px}
.side-user{display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:14px;background:var(--panel);border:1px solid var(--line2)}
.side-user .who{display:flex;align-items:center;gap:10px;min-width:0}
.side-user .who span{font-size:13px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side-user .avatar{width:34px;height:34px;border-radius:50%}
.shell-main{flex:1;min-width:0;margin-left:252px;display:flex;flex-direction:column;min-height:100vh}
.shell-main>main,.shell-main>.workspace-shell{flex:1}
.topbar{display:none}
.shell.no-side .shell-main{margin-left:0}
.workspace-sidebar,.workspace-dock{display:none!important}
.workspace-shell{display:block!important;padding-left:0!important}
.workspace-main{width:min(1180px,calc(100% - 40px));margin:0 auto}
.wrap{width:min(1120px,calc(100% - 48px))}
/* gold surfaces */
.stat,.form,.sc,.plan,.box,.card,.workspace-panel,.term,.faq details{background:linear-gradient(160deg,var(--panel2),var(--panel))!important;border:1px solid var(--line)!important;border-radius:14px!important}
.btn-gold{background:var(--grad-gold)!important;color:#1a1100!important;border-color:transparent!important;box-shadow:0 8px 26px rgba(245,184,61,.28)!important}
.btn-ghost{border-color:var(--line2)!important;color:var(--ink)!important}
.badge.prem{background:rgba(245,184,61,.14)!important;color:var(--gold)!important;border-color:var(--line2)!important}
a{color:var(--gold)}
input,textarea,select{background:#0f0b05!important;border-color:var(--line2)!important;color:var(--ink)!important}
input:focus,textarea:focus{box-shadow:0 0 0 3px rgba(245,184,61,.16)!important}
.foot{background:transparent;border-top:1px solid var(--line)}
/* home: centered hero, stats as a strip */
.hero{grid-template-columns:1fr!important;text-align:center;justify-items:center;padding-top:56px!important}
.hero h1 em{background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero-cta{justify-content:center}
.hero-stats{display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;width:100%;margin-top:30px}
.hero-stats>div{padding:16px;border:1px solid var(--line);border-radius:14px;background:var(--panel)}
.hero .term{width:min(720px,100%);text-align:left;margin-top:26px}
.hero:before{display:none!important}
@media(max-width:900px){
  .side{transform:translateX(-102%);transition:transform .22s;width:270px}
  .side.open{transform:none;box-shadow:0 0 0 100vmax rgba(0,0,0,.6)}
  .shell-main{margin-left:0}
  .topbar{display:flex;align-items:center;gap:12px;position:sticky;top:0;z-index:50;height:58px;padding:0 14px;background:rgba(12,9,4,.92);backdrop-filter:blur(14px);border-bottom:1px solid var(--line2)}
  .topbar img{height:36px;width:auto}
  .topbar .burger{display:block;margin-left:auto;background:none;border:1px solid var(--line2);color:var(--gold);width:40px;height:40px;border-radius:11px;font-size:18px;cursor:pointer}
  .hero-stats{grid-template-columns:repeat(2,minmax(0,1fr))}
}

/* ===== VALUTMOR CLEAN UI (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#0a0b0d;--bg2:#0e0f12;--panel:#121316;--panel2:#17181c;
  --line:rgba(228,231,238,.1);--line2:rgba(228,231,238,.2);
  --gold:#f5b83d;--amber:#e8b64c;--ink:#f3f4f6;--mute:#a3a7ae;--mute2:#75797f;
  --grad-gold:linear-gradient(135deg,#ffd98a 0%,#f5b83d 55%,#dd9a1f 100%);
  --radius:12px;--radius-lg:14px;
}
body{background:var(--bg);background-image:radial-gradient(1100px 480px at 80% -8%,rgba(245,184,61,.07),transparent 60%),linear-gradient(rgba(228,231,238,.022) 1px,transparent 1px),linear-gradient(90deg,rgba(228,231,238,.022) 1px,transparent 1px);background-size:auto,52px 52px,52px 52px}
body::after{display:none}
.card,.plan.prem,.workspace-panel:hover,.card:hover,.plan:hover,.stat:hover,.sc:hover,.box:hover,.form:hover,.steps>div:hover,.rows>div:hover{animation:none!important}
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div{border:1px solid var(--line)!important;border-radius:var(--radius-lg)!important;background:linear-gradient(180deg,rgba(255,255,255,.028),rgba(255,255,255,0)),var(--panel)!important;box-shadow:0 12px 34px rgba(0,0,0,.28)!important}
.workspace-panel:hover,.card:hover,.plan:hover,.stat:hover,.sc:hover,.box:hover,.form:hover,.steps>div:hover,.rows>div:hover{border-color:var(--line2)!important;transform:none}
.btn-gold::after{display:none}
.btn{border-radius:10px!important}
.btn-gold{background:var(--grad-gold)!important;color:#1a1100!important;box-shadow:0 6px 20px rgba(245,184,61,.22)!important}
.btn-ghost{background:rgba(255,255,255,.035)!important;border:1px solid var(--line2)!important}
.btn-ghost:hover{border-color:rgba(245,184,61,.5)!important}
.nav{border-radius:0!important;border:0!important;border-bottom:1px solid var(--line)!important;background:rgba(10,11,13,.85)!important;box-shadow:none!important}
.nav-in{height:64px}
.brand-logo{height:44px}
.side{width:264px;padding:18px 12px;background:#0d0e11!important;border-right:1px solid var(--line)!important}
.side-brand{padding:6px 8px 16px;margin-bottom:10px}
.side-brand img{height:46px}
.side-nav a{gap:11px;padding:10px 12px;border-radius:9px;font-size:13.5px;font-weight:600;color:var(--mute);transition:background .15s,color .15s}
.side-nav a svg{width:17px;height:17px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.side-nav a span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side-nav a:hover{color:var(--ink);background:rgba(255,255,255,.05)}
.side-nav a.on{color:var(--ink);background:rgba(245,184,61,.1);box-shadow:inset 2px 0 var(--gold)}
.side-nav a.on::after{display:none}
.side-sep{margin:10px 8px}
.side-user{padding:12px;background:rgba(255,255,255,.03);border-color:var(--line)!important;border-radius:12px}
.burger-lines{display:block;width:16px;height:2px;border-radius:2px;background:currentColor;position:relative}
.burger-lines::before,.burger-lines::after{content:"";position:absolute;left:0;width:16px;height:2px;border-radius:2px;background:currentColor}
.burger-lines::before{top:-5px}
.burger-lines::after{top:5px}
.hero{grid-template-columns:minmax(0,1.02fr) minmax(0,.98fr)!important;text-align:left;justify-items:start;gap:56px!important;padding:88px 0 72px!important}
.hero:before{display:none!important}
.hero h1{font-size:clamp(40px,4.8vw,68px)!important;letter-spacing:-2px!important}
.hero-cta{justify-content:flex-start!important}
.hero-stats{display:flex!important;flex-wrap:wrap;margin-top:36px;padding:0;border:0}
.hero-stats>div{padding:14px 18px;border:1px solid var(--line);border-radius:12px;background:rgba(255,255,255,.025);min-width:0;margin:0 10px 10px 0}
.hero-stats b{font-size:24px}
.hero .term{margin-top:0;text-align:left;transform:none!important;animation:none!important;border-radius:14px!important}
.marquee{display:none!important}
.section{padding:72px 0}
.page-head{padding-top:44px}
.page-head h1{font-size:clamp(32px,4vw,48px)!important}
.stat{padding:16px 18px}
.stat b{font-size:22px}
.workspace-shell{display:block!important;padding-left:0!important}
.workspace-sidebar,.workspace-dock{display:none!important}
.workspace-main{width:min(1180px,calc(100% - 40px));margin:0 auto}
.alert{border-radius:12px}
input,textarea,select{background:#0c0d10!important;border-color:var(--line2)!important;border-radius:10px!important}
.sc{min-height:84px}
.foot{border-top:1px solid var(--line)!important}
@media(max-width:900px){
  .side{width:280px}
  .hero{grid-template-columns:1fr!important;gap:40px!important;padding:64px 0 56px!important}
  .nav-in{height:60px}
}

/* ===== VALUTMOR METALLIC GOLD (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#0b0803;--bg2:#131006;
  --panel:#1a1409;--panel2:#241b0d;
  --line:rgba(212,175,85,.18);--line2:rgba(233,197,110,.4);
  --gold:#e3bd55;--amber:#f1d47f;--chrome:#e9d18c;
  --violet:#c89a3c;--violet2:#f3dc93;--cyan:#f0d68e;
  --ink:#fdf6e3;--mute:#c2ab7e;--mute2:#8a7852;
  --on-accent:#241a00;
  --shadow-md:0 24px 72px rgba(0,0,0,.55);--shadow-glow:0 0 70px rgba(227,189,85,.14);
  --grad-gold:linear-gradient(118deg,#fff3c2 0%,#ecc25e 18%,#b0832a 40%,#f7e49a 55%,#a97d24 74%,#f2d67e 90%,#ffedb0 100%);
  --grad-violet:linear-gradient(120deg,#f7e49a,#b98a2e 55%,#8a641f);
  --grad-mesh:radial-gradient(1000px 560px at 82% -12%,rgba(227,189,85,.13),transparent 62%),radial-gradient(820px 540px at -10% 28%,rgba(160,120,40,.1),transparent 62%);
  --radius:12px;--radius-lg:14px;
}
html{scroll-padding-top:88px}
body{background-color:var(--bg);color:var(--ink);background-image:var(--grad-mesh),linear-gradient(rgba(227,189,85,.028) 1px,transparent 1px),linear-gradient(90deg,rgba(227,189,85,.028) 1px,transparent 1px);background-size:auto,56px 56px,56px 56px;background-attachment:fixed}
::selection{background:rgba(227,189,85,.4);color:#1c1200}
:focus-visible{outline-color:var(--amber)}
::-webkit-scrollbar-thumb{background:var(--grad-gold);border-radius:10px;border:2px solid var(--bg)}
::-webkit-scrollbar-track{background:rgba(227,189,85,.04)}

/* panels: bronze-tinted with a gold hairline and top sheen */
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div{
  border:1px solid var(--line)!important;border-radius:var(--radius-lg)!important;
  background:linear-gradient(180deg,rgba(227,189,85,.07),rgba(227,189,85,0) 40%),linear-gradient(180deg,#1d1608,#141005)!important;
  box-shadow:0 12px 34px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,232,170,.08)!important;
}
.workspace-panel:hover,.card:hover,.plan:hover,.stat:hover,.sc:hover,.box:hover,.form:hover,.steps>div:hover,.rows>div:hover{
  border-color:var(--line2)!important;transform:none;
  box-shadow:0 14px 40px rgba(0,0,0,.45),0 0 34px rgba(227,189,85,.1),inset 0 1px 0 rgba(255,232,170,.1)!important;
}
.card::before{background:linear-gradient(90deg,transparent,rgba(255,222,130,.55),transparent)}
.card::after{background:radial-gradient(circle,rgba(227,189,85,.12),transparent 70%)}

/* buttons: polished metal */
.btn{border-radius:11px!important}
.btn-gold{background:var(--grad-gold)!important;background-size:200% 200%!important;color:#241a00!important;font-weight:700!important;text-shadow:0 1px 0 rgba(255,255,255,.3)!important;box-shadow:0 6px 22px rgba(227,189,85,.3),inset 0 1px 0 rgba(255,248,210,.7)!important}
.btn-gold:hover{box-shadow:0 8px 30px rgba(227,189,85,.45),inset 0 1px 0 rgba(255,248,210,.75)!important;filter:brightness(1.06)}
.btn-discord{background:linear-gradient(120deg,#5865f2,#4752c4)!important;color:#fff!important}
.btn-ghost{background:linear-gradient(180deg,rgba(227,189,85,.09),rgba(227,189,85,.03))!important;border:1px solid var(--line2)!important;color:var(--amber)!important}
.btn-ghost:hover{border-color:var(--gold)!important;color:var(--ink)!important;box-shadow:0 0 24px rgba(227,189,85,.18)!important}

/* headings: solid gold lettering */
.hero h1,.page-head h1,h1,h2,h3{color:var(--ink)}
.hero h1,.page-head h1{background:var(--grad-gold);background-size:220% 220%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent!important;filter:drop-shadow(0 2px 16px rgba(227,189,85,.3))}
.hero-stats b,.stat b{background:var(--grad-gold);background-size:200% 200%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}
.hero-stats>div{background:linear-gradient(180deg,rgba(227,189,85,.06),rgba(227,189,85,.01));border:1px solid var(--line)}

/* chrome: nav and sidebar in dark bronze */
.nav{background:rgba(13,10,4,.9)!important;border-bottom:1px solid var(--line2)!important;box-shadow:0 8px 30px rgba(0,0,0,.5)!important}
.brand i{background:var(--grad-gold)!important;box-shadow:0 0 28px rgba(227,189,85,.42)!important}
.side{width:264px;padding:18px 12px;background:linear-gradient(180deg,#171207,#0f0c04)!important;border-right:1px solid var(--line)!important}
.side-nav a{color:var(--mute)}
.side-nav a:hover{color:var(--ink);background:rgba(227,189,85,.08)}
.side-nav a.on{color:var(--ink);background:linear-gradient(90deg,rgba(227,189,85,.16),rgba(227,189,85,.03));box-shadow:inset 2px 0 var(--gold)}
.side-user{background:linear-gradient(180deg,rgba(227,189,85,.08),rgba(227,189,85,.02));border-color:var(--line)!important}
.badge.prem{background:var(--grad-gold);color:#241a00}
.badge.free{background:rgba(227,189,85,.1);color:var(--amber);border:1px solid var(--line2)}

/* forms and terminal */
input,textarea,select{background:#141007!important;border-color:var(--line2)!important;color:var(--ink)!important;border-radius:10px!important}
input:focus,textarea:focus,select:focus{border-color:var(--gold)!important;box-shadow:0 0 0 3px rgba(227,189,85,.16)!important}
.hero .term{background:linear-gradient(180deg,#171208,#0f0c05)!important;border:1px solid var(--line2)!important;box-shadow:0 24px 70px rgba(0,0,0,.5),0 0 60px rgba(227,189,85,.08)!important}
.alert{border-color:rgba(227,189,85,.35)!important;background:rgba(227,189,85,.06)!important}
.foot{border-top:1px solid var(--line)!important;background:#0d0a04}
.foot-in a:hover{color:var(--amber)}

/* ===== VALUTMOR HOME LAYOUT (metallic gold) ===== */
.hm{width:min(1180px,calc(100% - 40px))}
.hm-hero{display:flex;flex-direction:column;align-items:center;text-align:center;gap:18px;padding:76px 0 30px}
.hm-kicker{display:inline-flex;align-items:center;padding:8px 20px;border-radius:999px;border:1px solid var(--line2);background:linear-gradient(180deg,rgba(227,189,85,.13),rgba(227,189,85,.03));color:var(--amber);font-size:11px;font-weight:700;letter-spacing:2.4px;text-transform:uppercase}
.hm-title{font-size:clamp(44px,7.2vw,84px)!important;line-height:1.02;letter-spacing:-2.5px!important;margin:4px 0 0}
.hm-title em{font-style:normal;background:var(--grad-gold);background-size:220% 220%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent;filter:drop-shadow(0 2px 18px rgba(227,189,85,.35))}
.hm-lead{max-width:660px;font-size:16.5px;color:var(--mute);margin:0}
.hm-cta{display:flex;gap:14px;flex-wrap:wrap;justify-content:center;margin-top:6px}
.hm-stats{display:flex;flex-wrap:wrap;margin-top:24px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,rgba(227,189,85,.08),rgba(227,189,85,.02));overflow:hidden}
.hm-stats>div{flex:1 1 140px;padding:18px 22px;border-right:1px solid var(--line);display:flex;flex-direction:column;gap:2px}
.hm-stats>div:last-child{border-right:0}
.hm-stats b{font-size:26px;background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}
.hm-stats span{font-size:10.5px;letter-spacing:1.4px;text-transform:uppercase;color:var(--mute2)}
.hm-term-wrap{display:flex;justify-content:center;padding:8px 0 26px}
.hm-term-wrap .term{width:min(680px,100%);text-align:left;animation:none!important;transform:none!important;margin:0}
.hm-h2{font-size:clamp(28px,4vw,44px)!important;letter-spacing:-1.5px!important;margin:0 0 8px}
.hm-sub{color:var(--mute);margin:0 0 34px}
.hm-features{padding:44px 0 8px}
.hm-grid{display:grid;grid-template-columns:repeat(6,1fr);gap:14px}
.hm-grid>div{grid-column:span 2;padding:24px 22px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,rgba(227,189,85,.07),rgba(227,189,85,0) 40%),linear-gradient(180deg,#1d1608,#141005);box-shadow:0 12px 34px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,232,170,.08);transition:border-color .15s,box-shadow .15s}
.hm-grid>div:nth-child(1){grid-column:span 4}
.hm-grid>div:nth-child(6){grid-column:span 6}
.hm-grid>div:hover{border-color:var(--line2);box-shadow:0 14px 40px rgba(0,0,0,.45),0 0 34px rgba(227,189,85,.1)}
.hm-grid h3{margin:0 0 6px;font-size:16px}
.hm-grid p{margin:0;color:var(--mute);font-size:13.5px}
.hm-steps-sec{padding:52px 0 8px}
.hm-steps{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.hm-steps>div{position:relative;padding:28px 22px 22px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,rgba(227,189,85,.06),rgba(227,189,85,0) 40%),linear-gradient(180deg,#1d1608,#141005)}
.hm-steps i{position:absolute;top:-14px;left:18px;width:30px;height:30px;border-radius:999px;background:var(--grad-gold);color:#241a00;font:800 14px/30px var(--mono);text-align:center;box-shadow:0 6px 18px rgba(227,189,85,.35)}
.hm-steps h3{margin:4px 0 6px;font-size:16px}
.hm-steps p{margin:0;color:var(--mute);font-size:13.5px}
.hm-band{display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;margin:54px 0 64px;padding:30px 34px;border:1px solid var(--line2);border-radius:16px;background:radial-gradient(600px 220px at 12% 0%,rgba(227,189,85,.16),transparent 60%),linear-gradient(180deg,#1d1608,#141005);box-shadow:0 18px 50px rgba(0,0,0,.45),0 0 60px rgba(227,189,85,.08)}
.hm-band h2{margin:0 0 4px}
.hm-band p{margin:0;color:var(--mute)}
@media(max-width:900px){
  .hm-hero{padding:52px 0 22px}
  .hm-grid{grid-template-columns:1fr 1fr}
  .hm-grid>div,.hm-grid>div:nth-child(1),.hm-grid>div:nth-child(6){grid-column:span 2}
  .hm-steps{grid-template-columns:1fr;gap:22px}
}
@media(max-width:560px){
  .hm-grid{grid-template-columns:1fr}
  .hm-grid>div,.hm-grid>div:nth-child(1),.hm-grid>div:nth-child(6){grid-column:auto}
  .hm-band{padding:24px 20px}
}

/* ===== VALUTMOR DASHBOARD LAYOUT (metallic gold) ===== */
.db{width:min(1180px,calc(100% - 40px));padding-bottom:40px}
.db-hero{display:flex;align-items:center;justify-content:space-between;gap:26px;flex-wrap:wrap;margin:34px 0 22px;padding:26px 30px;border:1px solid var(--line2);border-radius:16px;background:radial-gradient(520px 200px at 8% 0%,rgba(227,189,85,.14),transparent 60%),linear-gradient(180deg,#1d1608,#141005);box-shadow:0 18px 50px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,232,170,.09)}
.db-hero h1{margin:6px 0 4px;font-size:clamp(28px,3.6vw,42px)!important;letter-spacing:-1.2px}
.db-kicker{display:inline-flex;padding:6px 14px;border-radius:999px;border:1px solid var(--line2);background:linear-gradient(180deg,rgba(227,189,85,.13),rgba(227,189,85,.03));color:var(--amber);font-size:10.5px;font-weight:700;letter-spacing:2px;text-transform:uppercase}
.db-sub{margin:0;color:var(--mute);max-width:520px}
.db-bot{display:flex;flex-direction:column;gap:8px;min-width:250px;padding:16px 18px;border:1px solid var(--line);border-radius:14px;background:linear-gradient(180deg,rgba(227,189,85,.07),rgba(227,189,85,.01))}
.db-bot-tag{display:flex;align-items:center;gap:8px;font-weight:700;color:var(--ink)}
.db-bot-dot{width:9px;height:9px;border-radius:999px;background:var(--grad-gold);box-shadow:0 0 10px rgba(227,189,85,.7)}
.db-bot-sub{font-size:12.5px;color:var(--mute)}
.db-bot-act{display:flex;gap:8px;flex-wrap:wrap;margin-top:4px}
.db-stats{margin:0 0 18px}
.db-two{margin:0 0 26px}
.db-card{margin:0 0 26px;padding:24px;border:1px solid var(--line);border-radius:16px;background:linear-gradient(180deg,rgba(227,189,85,.06),rgba(227,189,85,0) 40%),linear-gradient(180deg,#1d1608,#141005);box-shadow:0 12px 34px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,232,170,.08)}
.db-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:16px}
.db-card-head h2{margin:0}
.db-slots{font-family:var(--mono);font-size:12px;font-weight:600;color:var(--amber);letter-spacing:.5px;padding:5px 12px;border:1px solid var(--line2);border-radius:999px;background:rgba(227,189,85,.08);white-space:nowrap}
@media(max-width:760px){.db-hero{flex-direction:column;align-items:flex-start}}

/* ===== VALUTMOR MODERN-CLASSIC (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#0a0805;--bg2:#100d07;
  --panel:#171208;--panel2:#201808;
  --line:rgba(219,184,101,.16);--line2:rgba(238,203,115,.38);
  --gold:#e6c268;--amber:#f4d98d;--chrome:#ecd8a0;
  --ink:#faf4e4;--mute:#bfa87e;--mute2:#8b7a55;
  --grad-gold:linear-gradient(112deg,#fdf3c9 0%,#ecc763 20%,#b0832a 42%,#f8e79e 56%,#a97d24 76%,#f4d98d 92%,#fff0bd 100%);
  --radius:14px;--radius-lg:20px;
}
body{font-size:15.5px;line-height:1.7}
h1,h2,h3,h4{font-family:'Playfair Display',Georgia,'Times New Roman',serif!important;font-weight:600;letter-spacing:-.4px!important}
.hero h1,.page-head h1,.hm-title,.db-hero h1{font-weight:600!important;letter-spacing:-1px!important}
.hm-title em,.hero h1 em{font-style:italic!important;letter-spacing:-.5px!important}
.panel-kicker,.hm-kicker,.db-kicker,.term-bar span{font-family:var(--mono)!important;letter-spacing:3px!important;color:var(--amber)!important;font-weight:600!important}
.panel-kicker,.hm-kicker,.db-kicker{font-size:10.5px!important;text-transform:uppercase}

/* refined chrome: buttons, panels, inputs */
.btn{font-weight:600;letter-spacing:.3px;border-radius:12px!important;padding:12px 22px}
.btn-sm{padding:8px 15px;font-size:12.5px}
.btn-gold{letter-spacing:.6px!important;border-radius:12px!important}
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div,.hm-grid>div,.hm-steps>div,.db-card,.hm-band,.db-hero,.db-bot{border-radius:20px!important}
.hm-band,.db-hero{border-radius:22px!important}
input,textarea,select{border-radius:10px!important;padding:12px 14px}
input::placeholder,textarea::placeholder{color:var(--mute2)}
.side-nav a{letter-spacing:.2px}
.side-nav a.on::before{content:"";position:absolute;left:12px;top:50%;transform:translateY(-50%);width:4px;height:16px;border-radius:99px;background:var(--grad-gold);box-shadow:0 0 8px rgba(227,189,85,.6)}
.side-nav a.on{position:relative}
.badge{border-radius:999px;letter-spacing:.6px}
a{transition:color .15s}
a:hover{color:var(--amber)}
.sc-ic{border-radius:14px;background:var(--grad-gold);color:#241a00;font-family:'Playfair Display',serif;font-weight:700}
.meter{height:6px;border-radius:99px;background:rgba(227,189,85,.12)}
.meter i{background:var(--grad-gold);border-radius:99px}
/* editorial touches */
.section{padding:84px 0}
.foot-in{letter-spacing:.8px}
.term{border-radius:18px!important}
.hm-stats,.hm-stats>div{border-radius:16px}
/* ===== VALUTMOR TECHNICAL (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#05070a;--bg2:#090c11;
  --panel:#0b0f14;--panel2:#101620;
  --line:rgba(255,209,92,.13);--line2:rgba(255,209,92,.34);
  --gold:#ffd24a;--amber:#ffe28a;--chrome:#f7e9b0;
  --ink:#f2f5f9;--mute:#8b98a8;--mute2:#5a6675;
  --grad-gold:linear-gradient(120deg,#fff3b0 0%,#ffd24a 45%,#e29a1f 100%);
  --radius:6px;--radius-lg:9px;
  --shadow-glow:0 0 60px rgba(255,210,74,.10);
  --grad-mesh:radial-gradient(900px 480px at 70% -12%,rgba(255,210,74,.10),transparent 60%),radial-gradient(700px 500px at 8% 30%,rgba(80,180,255,.06),transparent 60%);
}
body{
  font-family:'Inter',system-ui,sans-serif;
  background-image:linear-gradient(rgba(255,210,74,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,210,74,.035) 1px,transparent 1px),var(--grad-mesh);
  background-size:46px 46px,46px 46px,auto;background-attachment:fixed;
  font-size:15px;line-height:1.6;letter-spacing:0;
}
h1,h2,h3,h4,.hm-title,.hero h1,.db-hero h1,.brand{font-family:'Space Grotesk','Sora',sans-serif!important;font-weight:700!important;letter-spacing:-1px!important}
.hm-title em,.hero h1 em{font-style:normal!important;letter-spacing:-1px!important}
.panel-kicker,.hm-kicker,.db-kicker,.term-bar span{font-family:var(--mono)!important;letter-spacing:3.5px!important;color:var(--gold)!important;font-weight:600!important;font-size:10.5px!important;text-transform:uppercase}
.btn{border-radius:7px!important;text-transform:uppercase;letter-spacing:1.1px!important;font-size:12.5px;font-weight:700;padding:13px 22px}
.btn-sm{font-size:11.5px;padding:8px 14px}
.btn-gold{box-shadow:0 0 26px rgba(255,210,74,.35),inset 0 1px 0 rgba(255,255,255,.4)}
.btn-gold:hover{box-shadow:0 0 40px rgba(255,210,74,.5)}
.btn-ghost{background:rgba(255,255,255,.02)}
.btn-ghost:hover{border-color:var(--gold);color:var(--gold);box-shadow:0 0 22px rgba(255,210,74,.18)}
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div,.hm-grid>div,.hm-steps>div,.db-card,.db-hero,.db-bot,.hm-band{border-radius:8px!important}
.hm-band,.db-hero{border-radius:10px!important}
input,textarea,select{border-radius:6px!important;background:rgba(255,255,255,.03)!important;border:1px solid var(--line)!important}
input:focus,textarea:focus,select:focus{border-color:var(--gold)!important;box-shadow:0 0 0 3px rgba(255,210,74,.12)}
.term{border-radius:9px!important;border:1px solid var(--line2)!important;box-shadow:0 0 50px rgba(255,210,74,.08)}
.hm-stats,.hm-stats>div{border-radius:7px}
.stat b,.hm-stats b,.hm-stats strong{font-family:var(--mono)!important;letter-spacing:-1px;text-shadow:0 0 18px rgba(255,210,74,.45)}
.badge{border-radius:4px}
.sc-ic{border-radius:8px;font-family:var(--mono);font-weight:700;box-shadow:0 0 18px rgba(255,210,74,.3)}
.meter,.meter i{border-radius:99px}
.side-nav a.on::before{background:var(--gold);box-shadow:0 0 10px rgba(255,210,74,.8)}
.nav-links a.on,.side-nav a.on{color:var(--gold);text-shadow:0 0 14px rgba(255,210,74,.4)}
a:hover{color:var(--amber)}
.section{padding:72px 0}
.foot-in{letter-spacing:.5px}
/* ===== VALUTMOR STRUCTURE V3 ===== */
.v3-hero{display:grid;grid-template-columns:1.05fr .95fr;gap:44px;align-items:center;padding:64px 0 40px}
.v3-hero-l{text-align:left}
.v3-hero-l .hm-cta{justify-content:flex-start}
.v3-hero-l .hm-lead{margin-bottom:26px}
.v3-hero-r .term{box-shadow:0 0 80px rgba(255,210,74,.10)}
.v3-strip{display:grid;grid-template-columns:repeat(4,1fr);border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.v3-strip>div{padding:22px 10px;text-align:center;border-left:1px solid var(--line)}
.v3-strip>div:first-child{border-left:none}
.v3-strip b{font-family:var(--mono);font-size:26px;color:var(--gold);text-shadow:0 0 18px rgba(255,210,74,.45);display:block;margin-bottom:4px}
.v3-strip span{font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:var(--mute2);font-family:var(--mono)}
.v3-spec{display:grid;grid-template-columns:1fr 1fr;gap:0 48px;border-top:1px solid var(--line);margin-top:24px}
.v3-spec>div{display:flex;gap:18px;padding:24px 0;border-bottom:1px solid var(--line);align-items:flex-start}
.v3-spec i{font-style:normal;font-family:var(--mono);color:var(--gold);font-size:13px;letter-spacing:1px;min-width:30px;padding-top:3px}
.v3-spec h3{font-size:16px;margin-bottom:4px}
.v3-spec p{color:var(--mute);font-size:14px;line-height:1.55}
.v3-steps{position:relative;max-width:640px}
.v3-steps>div{display:flex;gap:18px;position:relative;padding:0 0 28px 0}
.v3-steps>div:before{content:"";position:absolute;left:14px;top:34px;bottom:-6px;width:1px;background:var(--line2)}
.v3-steps>div:last-child:before{display:none}
.v3-steps i{font-style:normal;width:29px;height:29px;border-radius:50%;display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line2);color:var(--gold);font-family:var(--mono);font-size:12px;flex:none;box-shadow:0 0 14px rgba(255,210,74,.25)}
.v3-steps h3{font-size:16px;margin:4px 0}
.v3-steps p{color:var(--mute);font-size:14px}
.v3-band{display:flex;align-items:center;justify-content:space-between;gap:20px;border:1px solid var(--line2);border-radius:10px;padding:26px 28px;background:linear-gradient(90deg,rgba(255,210,74,.07),transparent 60%)}
.v3-band h2{font-size:20px}
.v3-band p{color:var(--mute);font-size:14px;margin-top:4px}
/* dashboard v3 */
.v3-dbar{display:flex;align-items:flex-end;justify-content:space-between;gap:18px;padding:34px 0 20px;border-bottom:1px solid var(--line);margin-bottom:26px;flex-wrap:wrap}
.v3-dbar h1{font-size:30px;margin:2px 0 0}
.v3-dbar-r{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-bottom:6px}
.v3-chip{font-family:var(--mono);font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:var(--gold);border:1px solid var(--line2);border-radius:4px;padding:6px 10px;background:rgba(255,210,74,.06)}
.v3-dgrid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:22px;align-items:start}
.v3-dmain{display:flex;flex-direction:column;gap:22px;min-width:0}
.v3-dside{display:flex;flex-direction:column;gap:16px;position:sticky;top:86px}
.v3-kv{display:flex;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid var(--line);font-size:13.5px}
.v3-kv:last-of-type{border-bottom:none}
.v3-kv span{color:var(--mute2);font-family:var(--mono);font-size:10.5px;letter-spacing:1.5px;text-transform:uppercase;padding-top:2px}
.v3-kv b{color:var(--ink);text-align:right}
@media(max-width:960px){.v3-hero{grid-template-columns:1fr;gap:28px;padding-top:40px}.v3-hero-l{text-align:center}.v3-hero-l .hm-cta{justify-content:center}}
@media(max-width:860px){.v3-spec{grid-template-columns:1fr;gap:0}.v3-strip{grid-template-columns:repeat(2,1fr)}.v3-strip>div{border-bottom:1px solid var(--line)}.v3-strip>div:nth-child(odd){border-left:none}.v3-strip>div:nth-child(n+3){border-bottom:none}.v3-band{flex-direction:column;text-align:center}.v3-dgrid{grid-template-columns:1fr}.v3-dside{position:static}}

/* ===== STRUCTURE V3 POLISH ===== */
.v3-hero .hm-title{font-size:clamp(34px,4vw,52px)!important;line-height:1.08;margin-bottom:0}
.v3-hero .hm-lead{margin-top:16px}
.v3-hero-r .term{height:auto;min-height:0;transform:none;align-self:center}
.v3-hero-r .term-body{min-height:0;padding:18px 20px}
.v3-strip b{font-size:22px}

/* ===== VALUTMOR NEON VIOLET (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#08040f;--bg2:#0d0718;
  --panel:#120a1f;--panel2:#1a0f2b;
  --line:rgba(167,139,250,.17);--line2:rgba(167,139,250,.42);
  --gold:#a78bfa;--amber:#c4b5fd;--chrome:#ddd6fe;
  --ink:#f3f0ff;--mute:#a79dbf;--mute2:#6f6490;
  --violet:#8b5cf6;--violet2:#a78bfa;--cyan:#cfcfcf;
  --grad-gold:linear-gradient(120deg,#c084fc 0%,#8b5cf6 45%,#6d28d9 100%);
  --grad-violet:linear-gradient(135deg,#a78bfa 0%,#7c3aed 60%,#4c1d95 100%);
  --shadow-glow:0 0 70px rgba(139,92,246,.22);
  --grad-mesh:radial-gradient(1000px 560px at 78% -10%,rgba(139,92,246,.22),transparent 60%),radial-gradient(760px 520px at 4% 28%,rgba(255,255,255,.10),transparent 60%),radial-gradient(820px 480px at 50% 115%,rgba(192,132,252,.12),transparent 62%);
}
body{font-family:'Outfit','Inter',system-ui,sans-serif;letter-spacing:0;
  background-image:linear-gradient(rgba(167,139,250,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(167,139,250,.045) 1px,transparent 1px),var(--grad-mesh)}
h1,h2,h3,h4,.hm-title,.hero h1,.db-hero h1,.brand{font-family:'Unbounded','Outfit',sans-serif!important;font-weight:600!important;letter-spacing:-.5px!important}
.v3-hero .hm-title{font-size:clamp(26px,3.2vw,42px)!important;line-height:1.14}
.v3-hero .hm-title em{background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent;text-shadow:none!important;font-weight:600!important}
::selection{background:rgba(139,92,246,.4);color:#fff}
.btn{border-radius:10px!important;text-transform:none;letter-spacing:.2px!important;font-size:14px}
.btn-gold{background:var(--grad-gold)!important;color:#fff!important;box-shadow:0 0 28px rgba(139,92,246,.45),inset 0 1px 0 rgba(255,255,255,.25)}
.btn-gold:hover{box-shadow:0 0 44px rgba(139,92,246,.6)}
.btn-ghost:hover{border-color:var(--violet2);color:var(--violet2);box-shadow:0 0 22px rgba(139,92,246,.25)}
.btn-discord{background:#6366f1!important;box-shadow:0 0 24px rgba(99,102,241,.4)}
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div,.hm-grid>div,.hm-steps>div,.db-card,.db-hero,.db-bot,.hm-band,.v3-band{border-radius:14px!important;background-image:linear-gradient(160deg,rgba(255,255,255,.028),transparent 55%)}
.v3-band{background:linear-gradient(90deg,rgba(139,92,246,.12),rgba(255,255,255,.05) 70%)}
.v3-chip{color:var(--violet2);border-color:var(--line2);background:rgba(139,92,246,.08)}
.v3-strip b{color:#c4b5fd;text-shadow:0 0 20px rgba(139,92,246,.55)}
.v3-steps i{border-color:var(--line2);color:#c4b5fd;box-shadow:0 0 16px rgba(139,92,246,.35);background:rgba(139,92,246,.12)}
.v3-steps>div:before{background:linear-gradient(180deg,var(--violet2),transparent)}
input:focus,textarea:focus,select:focus{border-color:var(--violet2)!important;box-shadow:0 0 0 3px rgba(139,92,246,.18)!important}
.term{border:1px solid var(--line2)!important;box-shadow:0 0 60px rgba(139,92,246,.16)!important}
.term-bar span{color:var(--violet2)!important}
.side-nav a.on::before{background:var(--violet2);box-shadow:0 0 12px rgba(139,92,246,.9)}
.nav-links a.on,.side-nav a.on{color:#c4b5fd;text-shadow:0 0 16px rgba(139,92,246,.5);background:rgba(139,92,246,.1)}
a:hover{color:var(--violet2)}
.sc-ic{box-shadow:0 0 20px rgba(139,92,246,.4)}
.meter{background:rgba(139,92,246,.14)}
.badge{letter-spacing:.4px}
input,textarea,select{background:rgba(167,139,250,.05)!important;border:1px solid var(--line)!important}

/* ===== NEON SCRUB (warm remnants out) ===== */
.side{background:linear-gradient(180deg,#0f0a1c,#08040f)!important}
.side-user{background:rgba(139,92,246,.05)!important}
.side-brand img{filter:drop-shadow(0 3px 15px rgba(139,92,246,.15))}
.side-nav a:hover{background:rgba(139,92,246,.08)!important}
.side-nav a.on{background:linear-gradient(90deg,rgba(139,92,246,.18),rgba(139,92,246,.04))!important;color:#c4b5fd!important;box-shadow:inset 2px 0 var(--violet2)!important}
.nav-links a.on{color:#c4b5fd;background:rgba(139,92,246,.1);box-shadow:inset 0 -2px 0 var(--violet2)}
.nav-links a:hover{color:#fff;background:rgba(139,92,246,.08)}
.term-bar s{background:linear-gradient(135deg,#c4b5fd,#7c3aed)!important}
.hero h1 em,.hm-title em,.hero-stats b{background:var(--grad-gold)!important;-webkit-background-clip:text!important;background-clip:text!important;color:transparent!important}
.hero .badge{background:linear-gradient(rgba(13,7,24,.85),rgba(13,7,24,.85)) padding-box,linear-gradient(110deg,#a78bfa,#cfcfcf) border-box!important}
.dots{color:var(--violet2)!important}
.dots:hover{background:rgba(139,92,246,.1)!important;border-color:var(--line2)!important;color:var(--violet2)!important}
.menu button:hover{background:rgba(139,92,246,.1)!important;color:#c4b5fd!important}
.alert.gold,.alert{border-color:rgba(139,92,246,.3)!important;background:rgba(139,92,246,.05)!important}
.plan.prem{border-color:rgba(139,92,246,.4)!important;background:linear-gradient(150deg,rgba(49,33,84,.55),rgba(13,7,20,.95) 66%)!important}
.plan code,.code{background:rgba(139,92,246,.09)!important;border-color:rgba(139,92,246,.25)!important;color:#c4b5fd!important}
.steps>div:hover{border-color:rgba(139,92,246,.4)!important}
.steps>div::before{background:var(--grad-gold)!important;color:#fff!important;box-shadow:0 5px 16px rgba(139,92,246,.2)!important}
.cta-band{border-color:rgba(139,92,246,.3)!important;background:linear-gradient(120deg,rgba(139,92,246,.1),rgba(255,255,255,.04) 62%)!important}
.cta-band::before{background:radial-gradient(circle,rgba(139,92,246,.12),transparent 70%)!important}
.bot-row:hover{border-color:rgba(139,92,246,.5)!important;background:linear-gradient(145deg,rgba(49,33,84,.4),rgba(13,7,20,.9))!important}
.bot-row.selected{border-color:rgba(139,92,246,.7)!important;background:linear-gradient(145deg,rgba(49,33,84,.5),rgba(13,7,20,.92))!important}
.bot-avatar{border-color:rgba(139,92,246,.35)!important}
.bot-select{background:rgba(139,92,246,.08)!important}
.invite-note{border-color:rgba(139,92,246,.18)!important;background:rgba(139,92,246,.05)!important}
.brand i{background:var(--grad-gold)!important;box-shadow:0 0 28px rgba(139,92,246,.4)!important}
.card::before{background:linear-gradient(90deg,transparent,rgba(139,92,246,.45),transparent)!important}
.card::after{background:radial-gradient(circle,rgba(139,92,246,.1),transparent 70%)!important}
.hero:before{color:rgba(167,139,250,.62)}
.term::before{background:linear-gradient(145deg,rgba(139,92,246,.08),transparent 43%)!important}
.hm-kicker,.db-kicker{background:linear-gradient(180deg,rgba(139,92,246,.12),rgba(139,92,246,.04))!important}
.hm-stats{background:linear-gradient(180deg,rgba(139,92,246,.08),rgba(139,92,246,.02))!important}
.hm-grid>div,.hm-steps>div{background:linear-gradient(180deg,rgba(139,92,246,.07),rgba(13,7,20,.6))!important}
.hm-steps i{background:var(--grad-gold)!important;color:#fff!important;box-shadow:0 5px 16px rgba(139,92,246,.3)!important}
.db-hero,.db-bot,.db-card{background:linear-gradient(180deg,rgba(139,92,246,.06),rgba(13,7,20,.6))!important}
.db-bot-dot{box-shadow:0 0 10px rgba(139,92,246,.7)!important}
.db-slots{color:#c4b5fd!important}
.badge.free{background:rgba(139,92,246,.1)!important;color:#c4b5fd!important;border-color:var(--line2)!important}
.badge.prem{color:#fff!important}
.btn-gold{color:#fff!important;text-shadow:none!important}
.hero-stats>div{background:linear-gradient(180deg,rgba(139,92,246,.06),transparent)!important;border:1px solid var(--line)!important}
.hero .term{background:linear-gradient(180deg,#140d24,#0a0616)!important;box-shadow:0 24px 70px rgba(0,0,0,.5),0 0 50px rgba(139,92,246,.12)!important}
::-webkit-scrollbar-track{background:rgba(139,92,246,.04)!important}
.guide-dot.selected{background:#a78bfa!important;color:#0b0614!important}
.hero-stats b{font-family:var(--mono)!important;text-shadow:none!important}


/* ===== VALUTMOR V6 "BRUTAL CONSOLE" (final layer) ===== */
:root,html:not([data-theme]){
  --bg:#000000;--panel:#0a0a0a;--panel2:#0b0b0b;--ink:#f2f2f2;--mute:#9a9a9a;--mute2:#6b6b6b;
  --line:rgba(255,255,255,.13);--line2:rgba(255,255,255,.2);
  --gold:#cfcfcf;--violet2:#cfcfcf;
  --grad-gold:linear-gradient(135deg,#f5f5f5 0%,#cfcfcf 100%);
  --grad-violet:linear-gradient(135deg,#f5f5f5,#cfcfcf);
  --grad-mesh:radial-gradient(900px 500px at 85% -10%,rgba(255,255,255,.05),transparent 60%),radial-gradient(700px 500px at 0% 100%,rgba(255,255,255,.03),transparent 60%);
  --shadow-glow:none;
}
body{background:var(--bg) var(--grad-mesh);background-attachment:fixed;color:var(--ink)}
h1,h2,h3,h4,.hm-title,.hero h1,.db-hero h1,.brand{font-family:'Archivo Black','Inter',sans-serif!important;font-weight:400!important;letter-spacing:-.5px!important}
::selection{background:#f5f5f5;color:#000}
body{font-family:'Inter',sans-serif}
.mono,.hm-kicker,.v3-chip,.ticker span,.side-nav a{font-family:'Space Mono',monospace!important}
a{color:#cfcfcf}

/* --- cards: hard edges, offset shadows --- */
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div,.hm-grid>div,.hm-steps>div,.db-card,.db-hero,.db-bot,.hm-band,.v3-band,.v3-strip,.term,.faq details,.meter{
  border-radius:0!important;
  border:2px solid rgba(255,255,255,.14)!important;
  background:#0a0a0a!important;
  background-image:none!important;
  box-shadow:6px 6px 0 rgba(255,255,255,.28)!important;
}
input,textarea,select{background:#070707!important;border:2px solid rgba(255,255,255,.14)!important;border-radius:0!important;color:var(--ink)!important}
input:focus,textarea:focus,select:focus{border-color:#f5f5f5!important;box-shadow:4px 4px 0 rgba(255,255,255,.35)!important;outline:none!important}

/* --- buttons: blocks with hard shadows --- */
.btn{border-radius:0!important;border:2px solid #000000!important;font-weight:700;letter-spacing:.3px!important;transition:transform .12s,box-shadow .12s!important}
.btn:hover{transform:translate(-2px,-2px)!important;box-shadow:6px 6px 0 rgba(255,255,255,.55)!important}
.btn-gold{background:var(--grad-gold)!important;color:#000!important;box-shadow:4px 4px 0 rgba(255,255,255,.35)!important}
.btn-ghost{background:#0a0a0a!important;border-color:rgba(255,255,255,.2)!important;color:var(--ink)!important;box-shadow:4px 4px 0 rgba(255,255,255,.12)!important}
.btn-discord{background:#f5f5f5!important;color:#000!important;box-shadow:4px 4px 0 rgba(255,255,255,.25)!important}

/* --- top bar navigation (desktop): sidebar is gone --- */
@media(min-width:901px){
  .side{position:fixed;top:0;left:0;right:0;bottom:auto;width:100%;height:64px;flex-direction:row;align-items:center;gap:16px;padding:0 20px;overflow:hidden;background:#070707!important;border-right:0!important;border-bottom:2px solid rgba(255,255,255,.16)!important}
  .side-brand{display:flex;align-items:center;padding:0;margin:0;border-bottom:0!important;flex:0 0 auto}
  .side-brand img{height:34px!important;width:auto}
  .side-nav{flex-direction:row!important;align-items:center;gap:6px;flex:1 1 auto;overflow-x:auto;scrollbar-width:none;padding-right:8px}
  .side-nav::-webkit-scrollbar{display:none}
  .side-nav a{display:flex;align-items:center;gap:7px;padding:7px 11px;border-radius:0!important;border:2px solid transparent;font-size:11px!important;font-weight:700!important;letter-spacing:1px!important;text-transform:uppercase;white-space:nowrap;color:var(--mute)!important;background:transparent!important;box-shadow:none!important}
  .side-nav a svg{width:15px;height:15px}
  .side-nav a:hover{color:#fff!important;border-color:rgba(255,255,255,.18)!important}
  .side-nav a.on{color:#000!important;background:#f5f5f5!important;border-color:#000000!important;box-shadow:3px 3px 0 rgba(255,255,255,.35)!important}
  .side-sep{width:2px;height:22px;margin:0;background:rgba(255,255,255,.14)}
  .side-user{flex-direction:row!important;align-items:center;gap:9px;padding:0;background:transparent!important;border:0!important;box-shadow:none!important;margin-left:auto;flex:0 0 auto}
  .side-user .avatar{width:30px;height:30px}
  .shell-main{margin-left:0!important;padding-top:64px}
  .topbar{display:none!important}
}
/* homepage on wide screens gets even more room under the top bar */
@media(min-width:1100px){
  .hm{width:min(1220px,calc(100% - 40px))}

  /* --- hero: asymmetric, left type, right terminal --- */
  .v3-hero{display:grid!important;grid-template-columns:1.02fr .98fr!important;align-items:center;gap:44px;text-align:left!important;justify-items:start!important;padding-top:48px!important}
  .v3-hero .hm-title{font-size:clamp(34px,4.2vw,58px)!important;line-height:1.04;letter-spacing:-1.5px!important;text-transform:uppercase}
  .v3-hero-l{align-items:flex-start!important;display:block!important}
  .v3-hero-l .hm-kicker{text-align:left;margin-top:16px;color:#cfcfcf!important;letter-spacing:3px!important}
  .v3-hero .term{width:100%;margin-top:0;max-width:none}

  /* --- bento feature grid --- */
  .v3-spec{grid-template-columns:repeat(3,1fr)!important;gap:14px!important}
  .v3-spec>div{padding:22px!important}
  .v3-spec>div:nth-child(1){grid-column:span 2}
  .v3-spec>div:nth-child(6){grid-column:span 3}
  .v3-spec i{color:#cfcfcf!important;font-style:normal}

  /* --- horizontal steps --- */
  .v3-steps{max-width:none!important}
  .v3-steps>div{display:block!important}
  .v3-steps>div:before{display:none!important}
  .v3-steps{display:grid!important;grid-template-columns:repeat(3,1fr)!important;gap:14px!important}
  .v3-steps i{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;font-style:normal;font-weight:800;font-size:15px;color:#000000!important;background:#cfcfcf!important;border:2px solid #000000!important;box-shadow:3px 3px 0 rgba(255,255,255,.4)!important}

  /* --- footer wordmark --- */
  .foot{background:#060606!important;border-top:2px solid rgba(255,255,255,.16)!important}
  .foot-in{padding:26px 0 30px}
  .foot-in:after{content:"VALUTMOR";display:block;margin-top:12px;font-family:'Archivo Black',sans-serif;font-size:clamp(46px,8.5vw,104px);line-height:.95;letter-spacing:1px;color:transparent;-webkit-text-stroke:2px rgba(255,255,255,.55)}
}

/* --- ticker marquee --- */
.ticker{margin-top:26px;border:2px solid rgba(255,255,255,.16);background:#070707;overflow:hidden;box-shadow:6px 6px 0 rgba(255,255,255,.3)}
.ticker-track{display:flex;width:max-content;animation:vtick 26s linear infinite}
.ticker-track span{display:block;padding:11px 0;font-family:'Space Mono',monospace!important;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#cfcfcf;white-space:nowrap}
@keyframes vtick{to{transform:translateX(-50%)}}

/* --- sticker badge --- */
.sticker{display:inline-block;transform:rotate(-2deg);margin-bottom:6px;padding:8px 14px;background:#cfcfcf;color:#000000;border:2px solid #000000;box-shadow:4px 4px 0 #f5f5f5;font-family:'Space Mono',monospace;font-size:12px;font-weight:700;letter-spacing:2px;text-transform:uppercase}

/* --- stats strip + promo band, brutal --- */
.v3-strip{padding:20px!important}
.v3-strip b{color:#cfcfcf!important;text-shadow:none!important;font-family:'Archivo Black',sans-serif}
.v3-strip small{color:var(--mute)!important}
.v3-chip{color:#cfcfcf!important;border-color:rgba(255,255,255,.2)!important;background:#070707!important;border-radius:0!important;border-width:2px}
.v3-band{background:#f5f5f5!important;color:#000!important;box-shadow:8px 8px 0 rgba(255,255,255,.35)!important;border-color:#000000!important;padding:28px!important}
.v3-band h2,.v3-band h3{color:#000!important}
.v3-band p{color:rgba(0,0,0,.75)!important}
.v3-band .btn-gold{background:#fff!important;color:#000000!important;border-color:#000000!important;box-shadow:4px 4px 0 rgba(255,255,255,.3)!important}

/* --- terminal --- */
.term{background:#050505!important;box-shadow:6px 6px 0 rgba(255,255,255,.3)!important}
.term-bar{background:#070707!important;border-bottom:2px solid rgba(255,255,255,.14)!important}
.term-bar s{background:#cfcfcf!important;box-shadow:none!important}
.term-bar span{color:#cfcfcf!important}

/* --- misc chrome --- */
.side-user .badge.prem{background:#cfcfcf!important;color:#000000!important;border:2px solid #000000!important;border-radius:0!important}
.side-user .badge.free{border:2px solid rgba(255,255,255,.2)!important;border-radius:0!important;background:transparent!important}
.menu button:hover{background:rgba(255,255,255,.12)!important;color:#fff!important}
.dots{color:#cfcfcf!important;border-radius:0!important}
.dots:hover{background:rgba(255,255,255,.1)!important;border-color:rgba(255,255,255,.2)!important;color:#fff!important}
.alert,.alert.gold{border-color:rgba(255,255,255,.5)!important;background:rgba(255,255,255,.08)!important;border-radius:0!important;border-width:2px!important}
.sc-ic{border-radius:0!important;box-shadow:4px 4px 0 rgba(255,255,255,.4)!important;background:#f5f5f5!important;color:#000!important}
.meter{background:rgba(255,255,255,.18)!important;border:2px solid rgba(255,255,255,.14)!important}
.nav-links a.on,.side-nav a.on{color:#000!important}
::-webkit-scrollbar{width:12px;height:12px}
::-webkit-scrollbar-track{background:#070707}
::-webkit-scrollbar-thumb{background:#f5f5f5;border:2px solid #070707}

/* ===== v6.1 STRUCTURAL REBUILD ===== */
/* hero: giant stacked type, terminal moved to its own console band */
@media(min-width:1100px){
  .v3-hero{display:block!important;padding-top:44px!important}
  .v3-hero .hm-title{font-size:clamp(46px,6.4vw,92px)!important;line-height:.98!important;letter-spacing:-2.5px!important}
  .v3-hero .hm-title em{color:transparent!important;-webkit-text-stroke:2.5px #ffffff!important;background:none!important;-webkit-background-clip:initial!important;background-clip:initial!important}
  .v3-hero .hm-lead{max-width:620px;font-size:17px!important}
  .v3-hero .hm-cta{margin-top:24px}
}
/* engines row */
.engines-sec{margin-top:40px}
.engines-row{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:26px}
@media(min-width:901px){.engines-row>.engine-card:nth-child(8){grid-column:span 2}}
.engine-card{padding:24px;border:2px solid rgba(255,255,255,.14)!important;border-radius:0!important;background:#0a0a0a!important;background-image:none!important;box-shadow:6px 6px 0 rgba(255,255,255,.3)!important;transition:transform .12s,box-shadow .12s}
.engine-card:hover{transform:translate(-3px,-3px);box-shadow:9px 9px 0 rgba(255,255,255,.5)!important}
.engine-tag{display:inline-block;padding:4px 10px;background:#cfcfcf;color:#000000;border:2px solid #000000;box-shadow:3px 3px 0 rgba(255,255,255,.4);font-family:'Space Mono',monospace;font-size:10px;font-weight:700;letter-spacing:2px}
.engine-card h3{font-family:'Archivo Black',sans-serif;text-transform:uppercase;font-size:20px;margin:16px 0 8px}
.engine-card p{color:var(--mute);font-size:14px;line-height:1.6}
/* console band: terminal left, vertical stats rail right */
.console-sec{margin-top:14px}
.console-grid{display:grid;grid-template-columns:2.2fr 1fr;gap:14px;align-items:stretch}
.console-grid .term{width:100%;margin:0!important;max-width:none!important}
.console-stats{display:flex;flex-direction:column;gap:14px}
.console-stats>div{flex:1;padding:18px;border:2px solid rgba(255,255,255,.14)!important;border-radius:0!important;background:#0a0a0a!important;box-shadow:5px 5px 0 rgba(255,255,255,.3)!important;display:flex;flex-direction:column;justify-content:center}
.console-stats b{font-family:'Archivo Black',sans-serif;font-size:32px;color:#cfcfcf;display:block;line-height:1.1}
.console-stats span{color:var(--mute)!important;font-family:'Space Mono',monospace;font-size:10px;letter-spacing:2px;text-transform:uppercase}
/* feature list is now boxed bento cards */
.v3-spec>div{display:block!important;padding:22px!important;border-bottom:0!important}
.v3-spec i{display:inline-block!important;min-width:0!important;padding:4px 10px!important;background:#f5f5f5!important;color:#000!important;border:2px solid #000000!important;box-shadow:3px 3px 0 rgba(255,255,255,.4)!important;font-size:10px!important}
/* bottom redeem band */
.section .v3-band{margin-top:0}
.v3-band{align-items:center!important}
/* workspace pages: violet gone, tabs become a blocky strip */
body.workspace-page{background-color:var(--bg)!important;background-image:var(--grad-mesh)!important;background-attachment:fixed}
@media(min-width:901px){
  .workspace-shell{display:block!important;width:min(1220px,calc(100% - 40px))!important;margin-top:18px!important}
  .workspace-sidebar{position:static!important;display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;align-items:center!important;gap:10px!important;min-height:0!important;padding:14px 16px!important;border:2px solid rgba(255,255,255,.16)!important;border-radius:0!important;background:#070707!important;background-image:none!important;box-shadow:6px 6px 0 rgba(255,255,255,.3)!important;backdrop-filter:none!important;overflow:visible!important}
  .workspace-side-title{padding:0 12px 0 0!important;margin-right:4px;border-right:2px solid rgba(255,255,255,.16)!important;color:#cfcfcf!important;white-space:nowrap}
  .workspace-side-foot{display:none!important}
  .workspace-sidebar nav{display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;gap:8px!important}
  .workspace-nav-link{min-height:0!important;margin:0!important;padding:13px 20px!important;border-radius:0!important;border:2px solid rgba(255,255,255,.16)!important;color:var(--mute)!important;font-family:'Space Mono',monospace!important;font-size:13.5px!important;font-weight:700!important;letter-spacing:1px!important;text-transform:uppercase!important;background:transparent!important;box-shadow:none!important;transform:none!important;white-space:nowrap}
  .workspace-nav-link svg{width:18px;height:18px}
  .workspace-nav-link:hover{color:#fff!important;border-color:#cfcfcf!important;background:transparent!important}
  .workspace-nav-link.is-active{color:#fff!important;background:#f5f5f5!important;border-color:#000000!important;box-shadow:3px 3px 0 rgba(255,255,255,.4)!important}
}
@media(max-width:900px){
  .engines-row{grid-template-columns:1fr}
  .console-grid{grid-template-columns:1fr}
  .console-stats{flex-direction:row;flex-wrap:wrap}
  .console-stats>div{flex:1 1 42%}
  .workspace-dock{border-radius:0!important;border:2px solid rgba(255,255,255,.2)!important;background:#070707!important;background-image:none!important;box-shadow:6px 6px 0 rgba(255,255,255,.4)!important}
  .workspace-dock .workspace-nav-link{border-radius:0!important;font-family:'Space Mono',monospace!important;text-transform:uppercase!important;letter-spacing:1px!important}
}

/* ===== v6.2 fixes: boxed features, solid heading ink ===== */
.v3-spec>div{border:2px solid rgba(255,255,255,.14)!important;background:#0a0a0a!important;background-image:none!important;box-shadow:5px 5px 0 rgba(255,255,255,.3)!important}
h1,h2,h3,h4,.hm-title,.hm-h2,.v3-spec h3,.engine-card h3,.db-hero h1{color:var(--ink)!important;background:none!important;-webkit-background-clip:border-box!important;background-clip:border-box!important;text-shadow:none!important}
.hm-title em,.hero h1 em,.hm-h2 em{color:transparent!important;-webkit-text-stroke:2.5px #ffffff!important;background:none!important;-webkit-background-clip:border-box!important;background-clip:border-box!important;text-shadow:none!important}



/* ===== v6.3.2 PURE BLACK enforcement (last layer) ===== */
html,body{background:#000000!important;background-image:none!important;background-attachment:scroll!important;color:#f2f2f2!important}
.wrap,.hm,main,.v3-hero,.v3-hero-l,.v3-steps,.v3-steps>div,.engines-sec,.steps-sec,.stack-sec,.section{background:transparent!important;background-image:none!important;box-shadow:none!important}
section:before,section:after,.wrap:before,.wrap:after,main:before,main:after,.v3-hero:before,.v3-hero:after,.v3-hero-l:before,.v3-hero-l:after,.hm:before,.hm:after,body:before,body:after{content:none!important;background:none!important}
h1,h2,h3,h4,.hm-title,.hm-h2,p,span,b,small,li,td,th,div{background:none!important;background-image:none!important;-webkit-text-fill-color:initial!important}
h1,h2,h3,h4,.hm-title,.hm-h2{color:var(--ink)!important;text-shadow:none!important;filter:none!important}
.hm-title em,.hero h1 em,.hm-h2 em{color:transparent!important;-webkit-text-stroke:2.5px #ffffff!important;text-shadow:none!important;filter:none!important}
.hm-kicker,.db-kicker{background:#0d0d0d!important;color:#cfcfcf!important;border:1px solid rgba(255,255,255,.18)!important;border-radius:0!important}
.hero .badge{background:#0d0d0d!important;border:2px solid rgba(255,255,255,.2)!important;color:#f2f2f2!important;border-radius:0!important}
.v3-hero-l .hm-kicker{color:#f5f5f5!important}
a{color:#e5e5e5!important}


/* ===== v7 OBSIDIAN GLASS (final layer) ===== */
:root{--ink:#f4f4f5;--mute:#a1a1aa;--mute2:#6b6b73;--line:rgba(255,255,255,.09);--line2:rgba(255,255,255,.16)}
body{background:#000!important;font-family:'Inter',sans-serif;color:var(--ink)}
h1,h2,h3,h4,.hm-title,.hero h1,.db-hero h1,.brand,.hm-h2{font-family:'Sora','Inter',sans-serif!important;font-weight:700!important;letter-spacing:-.03em!important}
.mono,.hm-kicker,.v3-chip,.ticker span,.side-nav a,.engine-tag,.sticker{font-family:'JetBrains Mono',monospace!important}
a{color:#c9c9cf!important}
a:hover{color:#fff!important}

/* ---- floating pill navigation ---- */
@media(min-width:901px){
  .side{top:14px!important;left:14px!important;right:14px!important;width:auto!important;height:58px!important;border-radius:999px!important;background:rgba(9,9,11,.72)!important;backdrop-filter:blur(18px) saturate(140%);border:1px solid rgba(255,255,255,.08)!important;border-bottom:1px solid rgba(255,255,255,.08)!important;box-shadow:0 14px 44px rgba(0,0,0,.6)!important;overflow:visible!important;padding:0 12px 0 16px!important}
  .side-brand img{height:30px!important}
  .side-nav a{border-radius:999px!important;border:0!important;font-size:11px!important;letter-spacing:.8px!important;padding:8px 14px!important;color:var(--mute)!important;background:transparent!important;box-shadow:none!important;text-transform:uppercase;font-weight:600!important}
  .side-nav a:hover{color:#fff!important;background:rgba(255,255,255,.07)!important;border:0!important;box-shadow:none!important}
  .side-nav a.on{color:#000!important;background:#fff!important;border:0!important;box-shadow:none!important}
  .side-sep{background:rgba(255,255,255,.08)!important;height:20px!important}
  .shell-main{padding-top:96px!important}
  .topbar{display:none!important}
}

/* ---- homepage: sections reordered, hero centered ---- */
main.hm{display:flex!important;flex-direction:column}
main.hm>div.ticker{order:1}
main.hm>section.v3-hero{order:2}
main.hm>section.v3-strip{order:3}
main.hm>section.v3-band{order:4}
main.hm>section.engines-sec{order:5}
main.hm>section.console-sec{order:6}
main.hm>section:nth-of-type(5){order:7}
main.hm>section:nth-of-type(6){order:8}
.section>.hm-kicker{display:block!important;text-align:center;margin:0 auto 10px}
.section>h2{text-align:center}
.section>p{text-align:center;margin-left:auto;margin-right:auto}

.v3-hero{display:block!important;text-align:center!important;padding-top:52px!important}
.v3-hero-l{display:flex!important;flex-direction:column!important;align-items:center!important}
.v3-hero .hm-title{font-size:clamp(38px,5vw,74px)!important;line-height:1.02!important}
.v3-hero .hm-title em{color:transparent!important;-webkit-text-stroke:0!important;background:linear-gradient(180deg,#ffffff 8%,#6f6f76 92%)!important;-webkit-background-clip:text!important;background-clip:text!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;filter:none!important;font-style:normal}
.v3-hero-l .hm-kicker{margin-top:18px!important;color:#8f8f96!important;letter-spacing:4px!important;font-size:11px}
.v3-hero-l p{max-width:560px;margin:16px auto 0;color:var(--mute)!important}
.hm-cta{display:flex!important;justify-content:center;gap:14px;margin-top:26px}
.v3-hero .term{margin:44px auto 0!important;max-width:760px!important;width:100%}

/* ---- pill buttons ---- */
.btn{border-radius:999px!important;border:0!important;font-weight:600!important;letter-spacing:.2px!important;transition:transform .15s,box-shadow .15s,background .15s!important}
.btn:hover{transform:translateY(-2px)!important;box-shadow:0 12px 32px rgba(0,0,0,.55)!important}
.btn-gold{background:linear-gradient(180deg,#ffffff,#d7d7dc)!important;color:#000!important;box-shadow:0 8px 26px rgba(255,255,255,.09)!important}
.btn-ghost{background:rgba(255,255,255,.04)!important;border:1px solid rgba(255,255,255,.15)!important;color:var(--ink)!important;box-shadow:none!important}
.btn-discord{background:#fff!important;color:#000!important;box-shadow:none!important}

/* ---- glass panels ---- */
.workspace-panel,.card,.plan,.stat,.sc,.box,.form,.steps>div,.rows>div,.hm-grid>div,.hm-steps>div,.db-card,.db-hero,.db-bot,.hm-band,.v3-band,.term,.faq details,.meter,.engine-card,.console-stats>div,.v3-spec>div,.workspace-dock,.workspace-sidebar{
  border-radius:22px!important;
  border:1px solid rgba(255,255,255,.08)!important;
  background-image:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,0) 45%),linear-gradient(180deg,#0e0e11,#09090b)!important;
  background-color:#0a0a0c!important;
  box-shadow:0 24px 60px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06)!important;
}
.card,.engine-card,.v3-spec>div,.sc,.plan{transition:transform .18s,box-shadow .18s,border-color .18s}
.card:hover,.engine-card:hover,.v3-spec>div:hover{transform:translateY(-3px);border-color:rgba(255,255,255,.22)!important}
input,textarea,select{background:#0a0a0c!important;border:1px solid rgba(255,255,255,.1)!important;border-radius:14px!important;color:var(--ink)!important;box-shadow:none!important}
input:focus,textarea:focus,select:focus{border-color:rgba(255,255,255,.35)!important;box-shadow:0 0 0 4px rgba(255,255,255,.06)!important;outline:none!important}

/* ---- small chrome ---- */
.hm-kicker{background:transparent!important;border:0!important;color:#8f8f96!important;letter-spacing:3.5px!important;font-size:11px!important;border-radius:0!important}
.sticker{background:rgba(255,255,255,.06)!important;color:#fff!important;border:1px solid rgba(255,255,255,.14)!important;box-shadow:none!important;border-radius:999px!important;transform:rotate(-1.5deg)!important}
.engine-tag{background:transparent!important;color:#d4d4d8!important;border:1px solid rgba(255,255,255,.16)!important;box-shadow:none!important;border-radius:999px!important}
.v3-spec i{background:transparent!important;color:#e4e4e7!important;border:1px solid rgba(255,255,255,.16)!important;box-shadow:none!important;border-radius:999px!important}
.sc-ic{background:#15151a!important;color:#fff!important;border-radius:14px!important;box-shadow:none!important}
.side-user .badge.prem{background:#fff!important;color:#000!important;border:0!important;border-radius:999px!important}
.side-user .badge.free{border:1px solid rgba(255,255,255,.16)!important;border-radius:999px!important}
.alert,.alert.gold{border-radius:14px!important;border-color:rgba(255,255,255,.14)!important;background:rgba(255,255,255,.04)!important}
.dots{color:#a1a1aa!important;border-radius:999px!important}
::-webkit-scrollbar{width:10px;height:10px}
::-webkit-scrollbar-track{background:#000}
::-webkit-scrollbar-thumb{background:#26262b;border-radius:999px}

/* ---- ticker + strip ---- */
.ticker{background:transparent!important;border:0!important;border-top:1px solid rgba(255,255,255,.07)!important;border-bottom:1px solid rgba(255,255,255,.07)!important;box-shadow:none!important;border-radius:0!important;margin-top:16px!important}
.ticker-track span{color:#71717a!important;font-size:11px!important;letter-spacing:2.5px!important}
.v3-strip{background:transparent!important;border:0!important;border-top:1px solid rgba(255,255,255,.08)!important;border-bottom:1px solid rgba(255,255,255,.08)!important;box-shadow:none!important;border-radius:0!important;padding:26px 0!important}
.v3-strip>div{border:0!important;background:transparent!important;box-shadow:none!important}
.v3-strip b{font-family:'Sora',sans-serif!important;font-size:36px!important;color:#fff!important;text-shadow:none!important}
.v3-strip small,.v3-strip span{color:#71717a!important}

/* ---- steps ---- */
.v3-steps i{background:transparent!important;border:1px solid rgba(255,255,255,.2)!important;color:#fff!important;border-radius:999px!important;box-shadow:none!important;width:40px!important;height:40px!important;font-family:'Sora',sans-serif!important}

/* ---- promo band (dark now) ---- */
.v3-band{background:#0c0c0f!important;color:#f2f2f2!important}
.v3-band h2,.v3-band h3{color:#fff!important}
.v3-band p{color:#a1a1aa!important}
.v3-band .btn-gold{background:#fff!important;color:#000!important;border:0!important;border-radius:999px!important;box-shadow:none!important}

/* ---- terminal + engine cards ---- */
.term{border-radius:18px!important}
.term-bar{background:#0d0d10!important;border-bottom:1px solid rgba(255,255,255,.08)!important}
.term-bar s{background:#3f3f46!important;border-radius:999px!important;box-shadow:none!important}
.term-bar span{color:#8f8f96!important}

/* ---- footer ---- */
.foot{background:#000!important;border-top:1px solid rgba(255,255,255,.08)!important}
.foot-in:after{-webkit-text-stroke:1.5px rgba(255,255,255,.12)!important;font-size:clamp(40px,7vw,92px)!important}

/* ---- workspace pages ---- */
.workspace-nav-link{border-radius:999px!important;border:0!important}
.workspace-nav-link:hover{color:#fff!important;background:rgba(255,255,255,.07)!important;border:0!important;box-shadow:none!important}
.workspace-nav-link.is-active{color:#000!important;background:#fff!important;border:0!important;box-shadow:none!important}
.workspace-dock{border-radius:18px!important}
.workspace-side-title{color:#8f8f96!important}

/* ---- mobile ---- */
@media(max-width:900px){
  .side{top:10px!important;left:10px!important;right:10px!important;width:auto!important;border-radius:18px!important;background:#0b0b0e!important;border:1px solid rgba(255,255,255,.1)!important;box-shadow:0 14px 44px rgba(0,0,0,.6)!important;overflow-y:auto!important;overflow-x:visible!important}
  .side.open{box-shadow:0 0 0 100vmax rgba(0,0,0,.62)!important}
  .shell-main{padding-top:86px!important}
  .v3-hero .hm-title{font-size:clamp(30px,9vw,46px)!important}
}


/* ===== v7.1 hero centering fixes (specificity over v6) ===== */
main.hm .v3-hero{display:block!important;text-align:center!important;padding-top:52px!important}
main.hm .v3-hero .v3-hero-l{display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:center!important;text-align:center!important}
main.hm .v3-hero .hm-title{font-size:clamp(38px,5vw,74px)!important;line-height:1.02!important;letter-spacing:-.03em!important;font-weight:700!important}
main.hm .v3-hero .hm-title em{color:transparent!important;-webkit-text-stroke:0!important;text-shadow:none!important;filter:none!important;font-style:normal;background:linear-gradient(180deg,#ffffff 8%,#6f6f76 92%)!important;-webkit-background-clip:text!important;background-clip:text!important;-webkit-text-fill-color:transparent!important;display:inline}
main.hm .v3-hero .hm-kicker{color:#8f8f96!important;letter-spacing:4px!important;font-size:11px!important;margin-top:18px!important}
main.hm .v3-hero .v3-hero-l p{max-width:560px!important;margin:16px auto 0!important;text-align:center!important;color:#a1a1aa!important}
main.hm .v3-hero .hm-cta{display:flex!important;justify-content:center!important;gap:14px!important;margin-top:26px!important}
main.hm .v3-hero .sticker{margin:0 auto 18px!important}
.term-body{color:#b9b9bf!important}


/* ===== v7.2 hero width fix ===== */
main.hm .v3-hero{display:block!important;grid-template-columns:none!important}
main.hm .v3-hero .v3-hero-l{width:100%!important;max-width:100%!important;margin:0!important}


/* ===== v7.3 subpage hero titles: visible + consistent with v7 ===== */
.page-head h1,.hero h1,.db-hero h1,.login-hero h1{color:#f4f4f5!important;-webkit-text-fill-color:#f4f4f5!important;background:none!important;background-image:none!important;text-shadow:none!important;filter:none!important;opacity:1!important;visibility:visible!important}

/* v7.4: login card pure black, no stray colored glow */
.wrap.center .card::after,.wrap.center .card::before{display:none!important}
.wrap.center .card{background:linear-gradient(180deg,rgba(255,255,255,.045),rgba(255,255,255,.015) 46%),#0a0a0a!important;border-color:rgba(255,255,255,.09)!important;box-shadow:0 24px 60px rgba(0,0,0,.55)!important}
.page-head h1 em,.hero h1 em,.db-hero h1 em,.login-hero h1 em,.hm-h2 em{-webkit-text-stroke:0!important;font-style:normal!important;letter-spacing:-.02em!important;background:linear-gradient(180deg,#ffffff 8%,#6f6f76 92%)!important;-webkit-background-clip:text!important;background-clip:text!important;color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;filter:none!important}
.page-head,.hero{padding-top:70px!important}
.page-head p,.hero p.lead{color:#a1a1aa!important}

/* ===== v7.5 top nav fix: every tab visible, Logout always in reach ===== */
@media(min-width:901px){
  .side{height:auto!important;min-height:58px!important;align-items:center!important}
  .side-nav{flex-wrap:wrap!important;overflow-x:visible!important;height:auto!important;padding:2px 0!important}
  .side-user{flex:0 0 auto!important;margin-left:auto!important}
}
@media(min-width:901px) and (max-width:1150px){.shell-main{padding-top:170px!important}}
`;

const SHARED_JS = `
function $(i){return document.getElementById(i);}
function toast(msg,type){var t=document.createElement('div');t.className='toast '+(type||'');t.textContent=msg;document.body.appendChild(t);setTimeout(function(){t.classList.add('show');},10);setTimeout(function(){t.classList.remove('show');setTimeout(function(){t.remove();},300);},3400);}
function toggleNav(){$('navLinks').classList.toggle('open');}
document.addEventListener('click',function(e){var s=document.getElementById('navLinks');if(!s||!s.classList.contains('open'))return;if(s.contains(e.target))return;if(e.target&&e.target.closest&&e.target.closest('.burger'))return;s.classList.remove('open');},true);
(function(){
  function rec(m,s,l){try{var a=JSON.parse(sessionStorage.getItem('labmour-ui-errors')||'[]');a.push({t:Date.now(),m:String(m).slice(0,300),s:String(s||'').slice(0,160),l:l||0,p:location.pathname});sessionStorage.setItem('labmour-ui-errors',JSON.stringify(a.slice(-20)));}catch(e){}}
  window.addEventListener('error',function(e){rec(e.message,e.filename,e.lineno);});
  window.addEventListener('unhandledrejection',function(e){rec('Promise: '+((e.reason&&e.reason.message)||e.reason),'',0);});
  window.addEventListener('load',function(){
    try{
      var a=JSON.parse(sessionStorage.getItem('labmour-ui-errors')||'[]');
      if(!a.length||location.pathname==='/diagnostics')return;
      var p=document.createElement('a');p.href='/diagnostics';p.textContent=a.length+' page issue'+(a.length>1?'s':'')+' - tap to see what is wrong';
      p.style.cssText='position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:9000;padding:9px 16px;border-radius:999px;background:#2a1216;color:#ff9aa5;border:1px solid #ff5d6e;font:600 12px sans-serif;text-decoration:none;box-shadow:0 10px 30px rgba(0,0,0,.4)';
      document.body.appendChild(p);
    }catch(e){}
  });
})();

async function copyText(txt){try{await navigator.clipboard.writeText(txt);toast('Copied to clipboard','ok');}catch(e){toast('Copy failed','err');}}
`;

const WORKSPACE_NAV_ITEMS = [
  { href: "/dashboard", label: "Overview", key: "dashboard", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7"/><path d="M5 9v11h14V9M9 20v-7h6v7"/></svg>' },
  { href: "/obf", label: "Obfuscator", key: "obf", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4 4 8l4 4M16 4l4 4-4 4M14 3l-4 18"/></svg>' },
  { href: "/free", label: "Free", key: "free", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12v8H4v-8M2 7h20v5H2zM12 22V7M12 7c-1-3-3-4-4.5-3S6 7 12 7Zm0 0c1-3 3-4 4.5-3S18 7 12 7Z"/></svg>' },
  { href: "/joinservers", label: "Join Servers", key: "joinservers", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M3 20c.6-3.4 3-5 6-5s5.4 1.6 6 5"/><path d="M17 6v6M14 9h6"/></svg>' },
  { href: "/ipa", label: "IPA Installer", key: "ipa", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10m0 0 4-4m-4 4-4-4"/><rect x="4" y="17" width="16" height="4" rx="1.5"/></svg>' },
  { href: "/profile", label: "Profile", key: "profile", icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4.1 3.5-6 8-6s7.2 1.9 8 6"/></svg>' },
];
function workspaceNavItems(active) {
  return WORKSPACE_NAV_ITEMS.map((item) => `<a class="workspace-nav-link${active === item.key ? " is-active" : ""}" href="${item.href}"${active === item.key ? ' aria-current="page"' : ""}>${item.icon}<span>${item.label}</span></a>`).join("");
}
function workspaceSidebar(active) {
  return `<aside class="workspace-sidebar"><div class="workspace-side-title">VALUTMOR / WORKSPACE</div><nav aria-label="Workspace">${workspaceNavItems(active)}</nav><div class="workspace-side-foot">Your scripts, protection tools and account controls.</div></aside>`;
}
function workspaceDock(active) {
  return `<nav class="workspace-dock" aria-label="Workspace tabs">${workspaceNavItems(active)}</nav>`;
}

function page({ req, title, active, body, script, bare, workspace = false }) {
  const user = req.session && req.session.user;
  const prem = user ? isPremium(user.id) : false;
  const isAdminUser = user && isAdminId(user.id);
  const noSide = !!bare && active === ""; // login + workspace chooser stay full-screen
  const SIDE_ICONS = {
    "/": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7"/><path d="M5 9v11h14V9M9 20v-7h6v7"/></svg>',
    "/dashboard": '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
    "/profile": '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4.1 3.5-6 8-6s7.2 1.9 8 6"/></svg>',
    "/obf": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4 4 8l4 4M16 4l4 4-4 4M14 3l-4 18"/></svg>',
    "/free": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12v8H4v-8M2 7h20v5H2zM12 22V7M12 7c-1-3-3-4-4.5-3S6 7 12 7Zm0 0c1-3 3-4 4.5-3S18 7 12 7Z"/></svg>',
    "/updates": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    "/ipa": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10m0 0 4-4m-4 4-4-4"/><rect x="4" y="17" width="16" height="4" rx="1.5"/></svg>',
    "/redeem": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12v8H4v-8M2 7h20v5H2zM12 22V7M12 7c-1-3-3-4-4.5-3S6 7 12 7Zm0 0c1-3 3-4 4.5-3S18 7 12 7Z"/></svg>',
    [DISCORD_INVITE]: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5c2.7-1.2 5.3-1.2 8 0M7 17.5c1.5 1 3.2 1.5 5 1.5s3.5-.5 5-1.5M9 12h.01M15 12h.01"/></svg>',
    "/admin/sources": '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
    "/admin/servers": '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
    "/admin/payments": '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>',
    "/admin/dashboard": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 6v5c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-3Z"/></svg>',
  };
  const link = (href, label, key) => `<a href="${href}"${active === key ? ' class="on"' : ""}>${SIDE_ICONS[href] || ""}<span>${label}</span></a>`;
  const right = user
    ? `<span class="badge ${prem ? "prem" : "free"}">${prem ? "Buyer" : "Free"}</span>
       <img class="avatar" src="${escapeHtml(user.avatar)}" alt="">
       <span class="uname" style="font-size:13px;font-weight:600">${escapeHtml(user.username)}</span>
       <a class="btn btn-ghost btn-sm" href="/logout">Logout</a>`
    : `<a class="btn btn-gold btn-sm" href="/login">Login with Discord</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escapeHtml(title.replaceAll("THE LAB", "VALUTMOR"))}</title>
<meta name="theme-color" content="#000000">
${FAVICON}
${FONTS}
<style>${CSS}</style>
</head>
<body${workspace ? ' class="workspace-page"' : ""}>
<div class="shell${noSide ? " no-side" : ""}">
${noSide ? "" : `<aside class="side" id="navLinks">
  <a class="side-brand" href="/" aria-label="VALUTMOR home"><img src="/valutmor-logo.png" alt="VALUTMOR Lua Whitelisting"></a>
  <nav class="side-nav">
    ${link("/", "Home", "home")}
    ${link("/dashboard", "Workspace", "dashboard")}
    ${user ? link("/profile", "Profile", "profile") : ""}
    ${link("/obf", "Protection lab", "obf")}
    ${user ? link("/free", "Free", "free") : ""}
    ${link("/updates", "VALUTMOR Updates", "updates")}
    ${link("/ipa", "IPA Installer", "ipa")}
    ${isAdminUser ? `<div class="side-sep"></div>${link("/admin/sources", "Player Source", "sources")}${link("/admin/servers", "Bot Servers", "servers")}${link("/admin/payments", "Payments", "payments")}${link("/admin/dashboard", "Admin", "admin")}` : ""}
    <div class="side-sep"></div>
    <a href="${DISCORD_INVITE}" target="_blank" rel="noopener">Discord</a>
  </nav>
  <div class="side-user">${right}</div>
</aside>`}
<div class="shell-main">
${noSide ? "" : `<div class="topbar"><a href="/"><img src="/valutmor-logo.png" alt="VALUTMOR"></a><button class="burger" onclick="toggleNav()" aria-label="Menu"><span class="burger-lines" aria-hidden="true"></span></button></div>`}
${workspace ? `<div class="workspace-shell"><div class="workspace-main">${body}</div></div>` : body}
${bare ? "" : `<footer class="foot"><div class="wrap foot-in">
  <span>VALUTMOR — Lua whitelisting</span>
  <nav><a href="/updates">VALUTMOR Updates</a><a href="/redeem">Redeem</a><a href="${BOT_INVITE}" target="_blank" rel="noopener">Invite bot</a><a href="${DISCORD_INVITE}" target="_blank" rel="noopener">Support</a></nav>
</div></footer>`}
</div>
</div>
<script>${SHARED_JS}${script || ""}</script>
</body>
</html>`;
}



// ==================== AUTH ====================
app.get("/login", (req, res) => {
  if (req.session && req.session.user) return res.redirect("/dashboard");
  res.send(page({
    req, title: "THE LAB — Login", active: "", bare: true,
    body: `<main class="wrap center"><div class="card" style="text-align:center">
      <img class="login-logo" src="/valutmor-logo.png" alt="VALUTMOR Lua Whitelisting">
      <h1>Log in to VALUTMOR</h1>
      <p>Use your Discord account to manage and protect your Lua scripts.</p>
      <div class="stack">
        <a class="btn btn-discord btn-block" href="/auth/discord">Login with Discord</a>
        <a class="btn btn-ghost btn-block" href="${DISCORD_INVITE}" target="_blank" rel="noopener">Join our Discord server</a>
      </div>
    </div></main>`,
  }));
});

app.get("/auth/discord", (req, res) => {
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: getDiscordRedirectUri(req),
    response_type: "code",
    scope: "identify guilds",
  });
  res.redirect(`https://discord.com/oauth2/authorize?${params}`);
});

app.get("/auth/discord/callback", async (req, res) => {
  const { code } = req.query;
  if (!code) return res.redirect("/login");
  try {
    const tokenRes = await axios.post(
      "https://discord.com/api/oauth2/token",
      new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: getDiscordRedirectUri(req),
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );
    const { access_token } = tokenRes.data;
    const userRes = await axios.get("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    const discordUser = userRes.data;
    const persistentUser = await upsertDiscordUser(discordUser);
    req.session.user = persistentUser;
    // Servers this user can manage (owner / Administrator / Manage Server) — used to pick panel servers per script.
    try {
      const guildsRes = await axios.get("https://discord.com/api/users/@me/guilds", {
        headers: { Authorization: `Bearer ${access_token}` },
        timeout: 10000,
      });
      req.session.manageGuilds = (Array.isArray(guildsRes.data) ? guildsRes.data : [])
        .filter((g) => g && (g.owner || (BigInt(g.permissions || 0) & 0x28n) !== 0n))
        .map((g) => ({ id: String(g.id), name: String(g.name || "").slice(0, 100) }));
      req.session.joinedGuildIds = (Array.isArray(guildsRes.data) ? guildsRes.data : []).map((g) => String(g && g.id ? g.id : "")).filter(Boolean);
    } catch (e) {
      console.warn("Could not load user guilds:", e?.response?.status || e.message);
      req.session.manageGuilds = null;
      req.session.joinedGuildIds = null;
    }
    // Restore bot choice from PostgreSQL (survives redeploy / new session)
    if (persistentUser.selectedBot) {
      req.session.selectedBot = persistentUser.selectedBot;
    }
    if (!req.session.selectedBot) {
      return res.redirect("/select-bot");
    }
    res.redirect("/dashboard");
  } catch (err) {
    console.error("Discord OAuth error:", err?.response?.data || err.message);
    res.redirect("/login?error=1");
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// ==================== SELECT BOT (after login) ====================
app.get("/select-bot", (req, res) => {
  if (!req.session || !req.session.user) return res.redirect("/login");

  let current = req.session.selectedBot || null;
  let catalog = [];
  try {
    catalog = getBotCatalog();
  } catch (e) {
    console.error("getBotCatalog failed:", e);
    catalog = [
      { id: "1", name: "VALUTMOR", tag: "VALUTMOR#0001", avatar: "/valutmor-icon-192.png", invite: BOT_INVITE, clientId: BOT_1_CLIENT_ID, full: true },
      { id: "2", name: "VALUTMOR Bot 2", tag: "VALUTMOR#0002", avatar: "/valutmor-icon-192.png", invite: BOT_INVITE_2, clientId: BOT_2_CLIENT_ID, full: !!BOT_2_CLIENT_ID },
      { id: "3", name: "VALUTMOR Bot 3", tag: "VALUTMOR#0003", avatar: "/valutmor-icon-192.png", invite: BOT_INVITE_3, clientId: BOT_3_CLIENT_ID, full: !!BOT_3_CLIENT_ID },
      { id: "4", name: "VALUTMOR Bot 4", tag: "VALUTMOR#0004", avatar: "/valutmor-icon-192.png", invite: BOT_INVITE_4, clientId: BOT_4_CLIENT_ID, full: !!BOT_4_CLIENT_ID },
    ];
  }
  const rows = catalog.map((b) => {
    const count = getBotServerCount(b.id);
    const selected = current === b.id ? "selected" : "";
    const status = b.full
      ? `<div class="bot-status ready">● Ready · <b>${count}</b> server${count === 1 ? "" : "s"}</div>`
      : `<div class="bot-status available">● Set DISCORD_CLIENT_ID_${b.id} · <b>${count}</b> servers</div>`;
    const inviteDisabled = (!b.clientId || b.invite === "#") ? "opacity:.5;pointer-events:none" : "";
    return `
      <div class="bot-row ${selected}" data-bot="${b.id}" onclick="selectBot('${b.id}')">
        <img class="bot-avatar" src="${b.avatar}" alt="${escapeHtml(b.tag)}" onerror="this.src='https://cdn.discordapp.com/embed/avatars/0.png'">
        <div class="bot-meta">
          <div class="bot-tag">${escapeHtml(b.tag)}</div>
          ${status}
        </div>
        <div class="bot-actions">
          <button class="btn btn-ghost btn-sm bot-select" type="button" onclick="event.stopPropagation();selectBot('${b.id}')">${selected ? "Selected" : "Select"}</button>
          <a class="btn btn-discord btn-sm bot-invite" style="${inviteDisabled}" href="${b.invite}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Invite</a>
        </div>
      </div>`;
  }).join("");

  const body = `
<main class="wrap" style="padding:42px 0 70px">
  <section class="workspace-grid">
    <div class="workspace-panel">
      <div class="panel-kicker">DISCORD ACCESS / 01</div>
      <h1>Choose your workspace bot</h1>
      <p class="panel-copy">Select a bot to power your dashboard. Invite links are separated from workspace selection so you always know which connection you are opening.</p>
      <div class="bot-list">
        ${rows}
      </div>
      ${current ? `<a class="btn btn-gold btn-block" style="margin-top:22px" href="/dashboard">Open selected workspace →</a>` : `<p class="bot-hint">Select a workspace card to continue.</p>`}
    </div>
    <aside class="workspace-panel invite-guide">
      <div class="panel-kicker">INVITE DIRECTORY</div>
      <h2>Connect VALUTMOR</h2>
      <p class="panel-copy">Need to add a bot to another server? Use the Invite button on the matching card. Your current workspace is highlighted in gold.</p>
      <div class="invite-guide-list">
        <div><span class="guide-dot ready"></span><span><b>Ready</b><small>Configured and online</small></span></div>
        <div><span class="guide-dot available"></span><span><b>Available</b><small>Needs a Discord client ID</small></span></div>
        <div><span class="guide-dot selected"></span><span><b>Selected</b><small>Active for your dashboard</small></span></div>
      </div>
      <div class="invite-note"><span>↗</span><p>Invite links open Discord in a new tab. Your selection stays saved after you return.</p></div>
    </aside>
  </section>
</main>

<style>
.bot-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px;margin-top:26px}
.bot-row{display:grid;grid-template-columns:auto 1fr;grid-template-rows:auto auto;align-items:center;column-gap:12px;row-gap:12px;padding:16px;border-radius:14px;border:1px solid var(--line2);background:rgba(22,23,25,.86);cursor:pointer;transition:border-color .18s,background .18s,transform .18s,box-shadow .18s}
.bot-row:hover{border-color:rgba(210,173,99,.55);background:rgba(50,41,26,.8);transform:translateY(-2px);box-shadow:0 14px 32px rgba(0,0,0,.22)}
.bot-row.selected{border-color:rgba(210,173,99,.8);background:linear-gradient(145deg,rgba(73,56,28,.48),rgba(20,19,17,.92));box-shadow:0 0 0 1px rgba(210,173,99,.23),0 14px 36px rgba(0,0,0,.2)}
.bot-avatar{width:46px;height:46px;border-radius:14px;border:1px solid rgba(210,173,99,.38);object-fit:cover;grid-row:1/2}
.bot-meta{min-width:0}.bot-tag{font-weight:800;font-size:14px;letter-spacing:-.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bot-status{font-size:11px;margin-top:4px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.bot-status.ready{color:var(--ok)}.bot-status.available{color:var(--gold)}.bot-status b{color:var(--ink);font-weight:700}
.bot-actions{grid-column:1/-1;display:flex;gap:8px}.bot-actions .btn{flex:1}.bot-invite{flex-shrink:0}.bot-select{background:rgba(210,173,99,.08)}.bot-hint{text-align:center;color:var(--mute);font-size:13px;margin-top:18px}
.invite-guide{position:sticky;top:96px}.invite-guide-list{display:grid;gap:13px;margin:24px 0}.invite-guide-list>div{display:flex;align-items:flex-start;gap:10px}.invite-guide-list b{display:block;font-size:13px}.invite-guide-list small{display:block;color:var(--mute);font-size:11px;margin-top:2px}
.guide-dot{width:9px;height:9px;border-radius:50%;margin-top:5px;box-shadow:0 0 12px currentColor}.guide-dot.ready{background:var(--ok);color:var(--ok)}.guide-dot.available{background:var(--gold);color:var(--gold)}.guide-dot.selected{background:var(--gold);color:var(--gold)}
.invite-note{display:flex;gap:10px;padding:13px;border:1px solid rgba(210,173,99,.18);border-radius:13px;background:rgba(210,173,99,.06);color:var(--mute);font-size:12px;line-height:1.5}.invite-note span{color:var(--gold);font-size:18px}.invite-note p{margin:0}
@media(max-width:760px){.bot-list{grid-template-columns:1fr}.invite-guide{position:static}}
</style>
`;

  const script = `
async function selectBot(id){
  try{
    var r=await fetch('/api/select-bot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bot:id})});
    var d=await r.json().catch(function(){return {};});
    if(!r.ok){toast(d.error||'Failed to select bot','err');return;}
    document.querySelectorAll('.bot-row').forEach(function(el){
      el.classList.toggle('selected', el.getAttribute('data-bot')===String(id));
    });
    toast('Bot selected','ok');
    setTimeout(function(){ location.href='/dashboard'; }, 350);
  }catch(e){toast('Server error','err');}
}
`;

  res.send(page({ req, title: "THE LAB — Choose workspace", active: "", body, script, bare: true }));
});

app.post("/api/select-bot", async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: "Not logged in" });
  }
  const bot = String(req.body?.bot || "");
  if (!["1", "2", "3", "4"].includes(bot)) {
    return res.status(400).json({ error: "Bot must be 1, 2, 3, or 4" });
  }
  req.session.selectedBot = bot;
  if (req.session.user) req.session.user.selectedBot = bot;
  try {
    await pool.query(
      `UPDATE users SET selected_bot = $2, updated_at = NOW() WHERE discord_id = $1`,
      [String(req.session.user.id), bot]
    );
  } catch (e) {
    console.error("Failed to persist selected_bot:", e.message);
  }
  res.json({ ok: true, selectedBot: bot });
});

// ==================== API WHOAMI (debug) ====================
app.get("/api/whoami", (req, res) => {
  if (!req.session || !req.session.user) return res.json({ loggedIn: false });
  res.json({
    loggedIn: true,
    id: req.session.user.id,
    username: req.session.user.username,
    isAdmin: isAdminId(req.session.user.id),
    adminUserIdInServer: ADMIN_USER_ID,
  });
});

// ==================== API SCRIPTS ====================

app.get("/api/scripts", requireAuth, (req, res) => {
  const db = readDB();
  const userId = req.session.user.id;
  res.json(
    db
      .filter((s) => s.ownerId === userId)
      .map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, createdAt: s.createdAt, freeUntil: s.freeUntil || null }))
  );
});

app.get("/api/scripts/internal", requireInternalSecret, (req, res) => {
  const db = readDB();
  const ownerId = req.query.ownerId;
  const filtered = ownerId ? db.filter((s) => String(s.ownerId) === String(ownerId)) : db;
  res.json(
    filtered.map((s) => ({
      id: s.id, name: s.name, enabled: s.enabled,
      ownerId: s.ownerId, ownerUsername: s.ownerUsername, guildId: s.guildId,
      panelGuildIds: Array.isArray(s.panelGuildIds) ? s.panelGuildIds.map(String) : [],
    }))
  );
});

app.get("/api/scripts/internal/:id", requireInternalSecret, (req, res) => {
  const db = readDB();
  const script = db.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  res.json({
    id: script.id, name: script.name, enabled: script.enabled,
    ownerId: script.ownerId, ownerUsername: script.ownerUsername, guildId: script.guildId,
    panelGuildIds: Array.isArray(script.panelGuildIds) ? script.panelGuildIds.map(String) : [],
  });
});

app.get("/api/scripts/internal/:id/source", requireInternalSecret, async (req, res) => {
  const db = readDB();
  const script = db.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  try {
    const source = await readScriptSourceFresh(script);
    if (source == null) return res.status(404).json({ error: "Source file missing" });
    res.json({ id: script.id, name: script.name, source });
  } catch (err) {
    console.error("internal source read failed:", err);
    return res.status(500).json({ error: "Failed to read source" });
  }
});

app.get("/api/scripts/:id/source", requireAuth, (req, res) => {
  const db = readDB();
  const script = db.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  if (script.ownerId !== req.session.user.id) return res.status(403).json({ error: "Forbidden" });
  let source = readScriptSource(script);
  if (source == null) return res.status(404).json({ error: "Source file missing" });
  const wantObfView = req.query.obf === "1" || req.query.obf === "true";
  if (wantObfView && script.obfuscated) {
    try { source = obfuscateLua(source); } catch (e) { console.error(e); }
  }
  res.json({
    id: script.id,
    name: script.name,
    enabled: script.enabled,
    obfuscated: !!script.obfuscated,
    source,
  });
});

// Admin can view original source from any user
app.get("/api/scripts/:id/source/admin", (req, res) => {
  const sessionAdmin = req.session && req.session.user && isAdminId(req.session.user.id);
  const headerAdmin = (() => {
    const provided = req.headers["x-requester-id"];
    const secret = req.headers["x-api-secret"];
    if (!isAdminId(provided)) return false;
    if (!secret) return false;
    const a = Buffer.from(String(secret));
    const b = Buffer.from(API_SECRET);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch { return false; }
  })();

  if (!sessionAdmin && !headerAdmin) {
    return res.status(403).json({ error: "Forbidden — admin only" });
  }

  const db = readDB();
  const script = db.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  const source = readScriptSource(script);
  if (source == null) return res.status(404).json({ error: "Source file missing" });
  res.json({
    id: script.id,
    name: script.name,
    ownerId: script.ownerId,
    ownerUsername: script.ownerUsername,
    enabled: script.enabled,
    createdAt: script.createdAt,
    updatedAt: script.updatedAt,
    source,
  });
});

// Admin download source as .lua file
app.get("/api/scripts/:id/source/admin/download", (req, res) => {
  const sessionAdmin = req.session && req.session.user && isAdminId(req.session.user.id);
  const headerAdmin = (() => {
    const provided = req.headers["x-requester-id"];
    const secret = req.headers["x-api-secret"];
    if (!isAdminId(provided)) return false;
    if (!secret) return false;
    const a = Buffer.from(String(secret));
    const b = Buffer.from(API_SECRET);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch { return false; }
  })();
  if (!sessionAdmin && !headerAdmin) {
    return res.status(403).json({ error: "Forbidden — admin only" });
  }
  const db = readDB();
  const script = db.find((s) => s.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  const source = readScriptSource(script);
  if (source == null) return res.status(404).json({ error: "Source file missing" });
  const safeName = String(script.name || script.id).replace(/[^a-zA-Z0-9._-]+/g, "_") + ".lua";
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}"`);
  return res.send(source);
});

app.post("/api/scripts", requireAuth, async (req, res) => {
  const { name, source, guildId } = req.body;
  if (!name || typeof name !== "string") return res.status(400).json({ error: "Script name is required" });
  if (!source || typeof source !== "string") return res.status(400).json({ error: "Lua source is required" });
  if (source.length > MAX_SOURCE_CHARS) return res.status(413).json({ error: `File too large. Maximum ${Math.floor(MAX_SOURCE_CHARS / (1024 * 1024))}MB.` });

  const userId = String(req.session.user.id);
  const db = readDB().slice();
  const owned = db.filter((s) => String(s.ownerId) === userId).length;
  const premium = isPremium(userId);
  const limit = scriptLimitFor(userId);
  if (owned >= limit) {
    return res.status(403).json({
      error: isUltra(userId)
        ? `Script limit reached (${owned}/${limit}).`
        : premium
          ? `Premium allows ${limit} scripts (${owned}/${limit}). Upgrade to Ultra for unlimited.`
          : `Free plan allows ${limit} scripts (${owned}/${limit}). Redeem Premium (${SCRIPT_LIMIT.premium}) or Ultra (unlimited).`,
      limitReached: true, count: owned, limit, premium, plan: getUserPlan(userId) || "free",
    });
  }

  const id = generateId();
  const filename = `${id}.lua`;
  // KM1 protect-at-rest (obfuscation applied at loader time so each run is unique)
  const wantObf = req.body.obfuscate === true || req.body.obfuscate === "true" || req.body.obfuscate === 1;
  const protectedPayload = protectSource(source, id);

  const script = {
    id, name: name.trim().slice(0, 100), filename, enabled: true,
    protected: true,
    obfuscated: wantObf,
    ownerId: userId, ownerUsername: req.session.user.username,
    guildId: guildId || null, createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  try {
    await saveScriptSource(id, protectedPayload);
    db.push(script);
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    await deleteScriptSource(id).catch(() => {});
    console.error("❌ Script creation persistence failed:", e.message);
    return res.status(503).json({ error: "The script could not be durably saved. Please retry." });
  }

  console.log(`✅ Script created: "${script.name}" (${script.id}) by ${script.ownerId}`);

  const base = getBaseUrl(req);
  res.json({
    success: true,
    script: { id: script.id, name: script.name, enabled: script.enabled, createdAt: script.createdAt },
    loader: `${base}/api/loader/${id}.lua`,
  });
});

app.put("/api/scripts/:id", requireAuth, async (req, res) => {
  const { name, source } = req.body;
  const db = readDB().map((item) => ({ ...item }));
  const script = db.find((x) => x.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  if (script.ownerId !== req.session.user.id) return res.status(403).json({ error: "Forbidden" });
  const previousProtectedSource = source !== undefined ? scriptSourceCache.get(String(script.id)) : undefined;

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "Script name cannot be empty" });
    }
    script.name = name.trim().slice(0, 100);
  }

  if (source !== undefined) {
    if (typeof source !== "string" || !source.trim()) {
      return res.status(400).json({ error: "Lua source cannot be empty" });
    }
    if (source.length > MAX_SOURCE_CHARS) {
      return res.status(413).json({ error: `File too large. Maximum ${Math.floor(MAX_SOURCE_CHARS / (1024 * 1024))}MB.` });
    }
    const protectedPayload = protectSource(source, script.id);
    try {
      await saveScriptSource(script.id, protectedPayload);
    } catch (e) {
      return res.status(503).json({ error: "The script source could not be durably saved. Please retry." });
    }
    script.protected = true;
    if (req.body.obfuscate !== undefined) {
      script.obfuscated = req.body.obfuscate === true || req.body.obfuscate === "true" || req.body.obfuscate === 1;
    }
  } else if (req.body.obfuscate !== undefined) {
    script.obfuscated = req.body.obfuscate === true || req.body.obfuscate === "true" || req.body.obfuscate === 1;
  }

  script.updatedAt = new Date().toISOString();
  try {
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    if (previousProtectedSource !== undefined) {
      await saveScriptSource(script.id, previousProtectedSource).catch(() => {});
    }
    console.error("❌ Script update persistence failed:", e.message);
    return res.status(503).json({ error: "Script metadata could not be durably saved. Please retry." });
  }

  console.log(`Script updated: "${script.name}" (${script.id}) by ${script.ownerId}`);

  res.json({
    success: true,
    script: { id: script.id, name: script.name, enabled: script.enabled, updatedAt: script.updatedAt },
  });
});

// ==================== PANEL SERVERS (per script) ====================
// Servers the logged-in user may register this script's panels for: servers they manage that the selected bot is in.
function getSelectablePanelGuilds(req) {
  const botId = String(req.session.selectedBot || "1");
  const entry = readBotStats()[botId];
  const botGuilds = entry && Array.isArray(entry.guilds) ? entry.guilds : [];
  if (isAdminId(req.session.user.id)) return botGuilds.map((g) => ({ id: String(g.id), name: g.name }));
  const manage = req.session.manageGuilds;
  if (!Array.isArray(manage)) return null; // logged in before the guilds scope existed
  const manageIds = new Set(manage.map((g) => String(g.id)));
  return botGuilds.filter((g) => manageIds.has(String(g.id))).map((g) => ({ id: String(g.id), name: g.name }));
}

app.get("/api/scripts/:id/servers", requireAuth, (req, res) => {
  const script = readDB().find((s) => s.id === req.params.id);
  if (!script || String(script.ownerId) !== String(req.session.user.id)) return res.status(404).json({ error: "Script not found" });
  const servers = getSelectablePanelGuilds(req);
  if (!servers) return res.json({ needsRelogin: true, servers: [], selected: [] });
  const selected = new Set((Array.isArray(script.panelGuildIds) ? script.panelGuildIds : []).map(String));
  res.json({
    needsRelogin: false,
    servers: servers.map((g) => ({ id: g.id, name: g.name, selected: selected.has(g.id) })),
  });
});

app.put("/api/scripts/:id/servers", requireAuth, requireCsrf, async (req, res) => {
  const db = readDB().map((item) => ({ ...item }));
  const script = db.find((s) => s.id === req.params.id);
  if (!script || String(script.ownerId) !== String(req.session.user.id)) return res.status(404).json({ error: "Script not found" });
  const allowed = getSelectablePanelGuilds(req);
  if (!allowed) return res.status(409).json({ error: "Log out and log back in to load your servers.", needsRelogin: true });
  const allowedIds = new Set(allowed.map((g) => g.id));
  const requested = Array.isArray(req.body?.guildIds) ? [...new Set(req.body.guildIds.map(String))] : [];
  if (requested.some((id) => !allowedIds.has(id))) return res.status(403).json({ error: "You can only pick servers you manage that this bot is in." });
  // Keep registrations for servers outside the current list (e.g. servers of another bot).
  const kept = (Array.isArray(script.panelGuildIds) ? script.panelGuildIds : []).map(String).filter((id) => !allowedIds.has(id));
  script.panelGuildIds = [...new Set([...kept, ...requested])].slice(0, 100);
  script.updatedAt = new Date().toISOString();
  try {
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    console.error("❌ Panel servers persistence failed:", e.message);
    return res.status(503).json({ error: "Could not save. Please retry." });
  }
  res.json({ success: true, selected: script.panelGuildIds });
});

app.post("/api/scripts/:id/toggle", requireAuth, async (req, res) => {
  const db = readDB().map((item) => ({ ...item }));
  const script = db.find((x) => x.id === req.params.id);
  if (!script) return res.status(404).json({ error: "Script not found" });
  if (script.ownerId !== req.session.user.id) return res.status(403).json({ error: "Forbidden" });
  script.enabled = !script.enabled;
  try {
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    console.error("❌ Script toggle persistence failed:", e.message);
    return res.status(503).json({ error: "Script status could not be durably saved. Please retry." });
  }
  res.json({ success: true, enabled: script.enabled });
});

app.delete("/api/scripts/:id", requireAuth, async (req, res) => {
  const db = readDB().slice();
  const index = db.findIndex((x) => x.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: "Script not found" });
  if (db[index].ownerId !== req.session.user.id) return res.status(403).json({ error: "Forbidden" });
  const script = db[index];
  db.splice(index, 1);
  const oldSource = scriptSourceCache.get(String(script.id));
  try {
    await deleteScriptSource(script.id);
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    if (oldSource !== undefined && !scriptSourceCache.has(String(script.id))) {
      await saveScriptSource(script.id, oldSource).catch(() => {});
    }
    console.error("❌ Script deletion persistence failed:", e.message);
    return res.status(503).json({ error: "Script deletion could not be durably completed. Please retry." });
  }
  res.json({ success: true });
});

app.delete("/api/scripts/internal/:id", requireInternalSecret, async (req, res) => {
  const requestOwnerId = req.headers["x-owner-id"];
  if (!requestOwnerId) return res.status(400).json({ error: "x-owner-id header required" });
  const db = readDB().slice();
  const index = db.findIndex((x) => x.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: "Script not found" });
  if (String(db[index].ownerId) !== String(requestOwnerId)) return res.status(403).json({ error: "You do not own this script" });
  const script = db[index];
  db.splice(index, 1);
  const oldSource = scriptSourceCache.get(String(script.id));
  try {
    await deleteScriptSource(script.id);
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    if (oldSource !== undefined && !scriptSourceCache.has(String(script.id))) {
      await saveScriptSource(script.id, oldSource).catch(() => {});
    }
    console.error("❌ Internal script deletion persistence failed:", e.message);
    return res.status(503).json({ error: "Script deletion could not be durably completed. Please retry." });
  }
  res.json({ success: true, name: script.name });
});

// ==================== PANEL LIMIT CHECK ====================
app.get("/api/panels/count", requireInternalSecret, (req, res) => {
  const ownerId = req.query.ownerId;
  if (!ownerId) return res.status(400).json({ error: "ownerId required" });
  const botConfig = readBotConfig();
  let count = 0;
  const seen = new Set();
  for (const guildId of Object.keys(botConfig)) {
    const g = botConfig[guildId];
    if (!g) continue;
    if (g.panels && typeof g.panels === "object") {
      for (const sid of Object.keys(g.panels)) {
        const p = g.panels[sid];
        if (p && String(p.ownerId) === String(ownerId) && !seen.has(sid)) {
          seen.add(sid);
          count++;
        }
      }
    } else if (g.panelScriptId && String(g.panelOwnerId) === String(ownerId) && !seen.has(g.panelScriptId)) {
      seen.add(g.panelScriptId);
      count++;
    }
  }
  const premium = isPremium(ownerId);
  const ultra = isUltra(ownerId);
  const max = panelLimitFor(ownerId);
  // Optional: guildId + scriptId — replacing panel for the SAME script is free
  const guildId = req.query.guildId ? String(req.query.guildId) : null;
  const scriptId = req.query.scriptId ? String(req.query.scriptId) : null;
  let replacing = false;
  if (guildId && botConfig[guildId] && scriptId) {
    const g = botConfig[guildId];
    if (g.panels && g.panels[scriptId] && String(g.panels[scriptId].ownerId) === String(ownerId)) {
      replacing = true;
    } else if (g.panelScriptId === scriptId && String(g.panelOwnerId) === String(ownerId)) {
      replacing = true;
    }
  }
  res.json({
    count, max, premium, ultra, plan: getUserPlan(ownerId) || "free", replacing,
    remaining: max >= 999999 ? 999999 : Math.max(0, max - count),
    canCreate: replacing || count < max,
  });
});

// ==================== PREMIUM API ====================

app.get("/api/premium/status", requireInternalSecret, (req, res) => {
  const userId = req.query.userId;
  if (!userId) return res.status(400).json({ error: "userId required" });
  const premium = isPremium(userId);
  const ultra = isUltra(userId);
  const p = readPremium();
  const entry = p[String(userId)] || null;
  res.json({
    premium,
    ultra,
    plan: getUserPlan(userId) || "free",
    expiry: entry?.expiry || null,
    since: entry?.since || null,
  });
});

app.post("/api/premium/set", requireInternalSecret, (req, res) => {
  const { userId, expiry, remove } = req.body;
  if (!userId) return res.status(400).json({ error: "userId required" });
  const p = readPremium();
  if (remove) {
    delete p[String(userId)];
    writePremium(p);
    return res.json({ success: true, removed: true });
  }
  const plan = String(req.body.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
  p[String(userId)] = {
    plan,
    expiry: expiry || null,
    since: p[String(userId)]?.since || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writePremium(p);
  res.json({ success: true, premium: true, ultra: plan === "ultra", plan, expiry });
});

app.get("/api/premium/info", (req, res) => {
  res.json({
    priceIDR: PREMIUM_PRICE_IDR,
    priceUSD: PREMIUM_PRICE_USD,
    ultraPriceIDR: ULTRA_PRICE_IDR,
    ultraPriceUSD: ULTRA_PRICE_USD,
    discord: DISCORD_INVITE,
    limits: {
      free: { scripts: SCRIPT_LIMIT.free, panels: PANEL_LIMIT.free, obf: OBF_LIMIT.free },
      premium: { scripts: SCRIPT_LIMIT.premium, panels: PANEL_LIMIT.premium, obf: OBF_LIMIT.premium },
      ultra: { scripts: "unlimited", panels: "unlimited", obf: "unlimited" },
    },
  });
});

async function notifyPremiumKeyDropClaim(keyEntry, user) {
  const drop = keyEntry && keyEntry.keyDrop;
  if (!drop?.channelId || !drop?.guildId || !user?.id) return;
  const tokens = [...new Set([
    process.env.BOT_TOKEN,
    process.env.BOT_TOKEN_1,
    process.env.BOT_TOKEN_2,
    process.env.BOT_TOKEN_3,
    process.env.BOT_TOKEN_4,
  ].filter(Boolean))];
  if (tokens.length === 0) {
    console.warn("Premium keydrop was redeemed, but no Discord bot token is configured on the website service.");
    return;
  }

  const planLabel = String(keyEntry.plan || "premium").toLowerCase() === "ultra" ? "Ultra Premium" : "Premium";
  const payload = {
    content: `<@${String(user.id)}> has claimed an **${planLabel}** key.`,
    allowed_mentions: { parse: [], users: [String(user.id)] },
  };
  for (const token of tokens) {
    try {
      await axios.post(`https://discord.com/api/v10/channels/${encodeURIComponent(String(drop.channelId))}/messages`, payload, {
        headers: { Authorization: `Bot ${token}` },
        timeout: 7000,
      });
      return;
    } catch (err) {
      console.warn(`⚠ Could not post ${planLabel} keydrop claim notice with one configured bot:`, err.response?.status || err.code || err.message);
    }
  }
}

app.post("/api/premiumkey/create", requireInternalSecret, (req, res) => {
  const { durationMs, amount, createdBy } = req.body;
  const plan = String(req.body.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
  const channelId = req.body.keyDropChannelId == null ? "" : String(req.body.keyDropChannelId);
  const guildId = req.body.keyDropGuildId == null ? "" : String(req.body.keyDropGuildId);
  const hasDropMetadata = Boolean(channelId || guildId);
  if (hasDropMetadata && (!/^\d{17,20}$/.test(channelId) || !/^\d{17,20}$/.test(guildId))) {
    return res.status(400).json({ error: "Valid key-drop channel and server IDs are required." });
  }
  const keyDrop = hasDropMetadata ? { channelId, guildId } : null;
  const isLifetime = durationMs === null || durationMs === undefined;
  if (!isLifetime && (typeof durationMs !== "number" || durationMs < 60 * 1000)) {
    return res.status(400).json({ error: "durationMs must be null (lifetime) or a number >= 60000" });
  }
  const n = Math.min(Math.max(parseInt(amount, 10) || 1, 1), 50);
  const all = readPremiumKeys();
  const created = [];
  for (let i = 0; i < n; i++) {
    let key;
    do { key = generatePremiumKey(); } while (all.some((k) => k.key === key));
    all.push({
      key,
      plan,
      durationMs: isLifetime ? null : durationMs,
      createdBy: createdBy ? String(createdBy) : null,
      createdAt: new Date().toISOString(),
      redeemedBy: null,
      redeemedAt: null,
      ...(keyDrop ? { keyDrop } : {}),
    });
    created.push(key);
  }
  writePremiumKeys(all);
  res.json({
    success: true,
    keys: created,
    plan,
    lifetime: isLifetime,
    durationMs: isLifetime ? null : durationMs,
  });
});

function activePremiumRecord(entry, now = Date.now()) {
  if (!entry) return false;
  if (!entry.expiry) return true;
  const expiry = new Date(entry.expiry).getTime();
  return Number.isFinite(expiry) && expiry > now;
}
function resolvePremiumShareExpiry(keyEntry, ownerEntry) {
  const limits = [];
  if (typeof keyEntry.durationMs === "number" && Number.isFinite(keyEntry.durationMs)) {
    const redeemedAt = new Date(keyEntry.redeemedAt || "").getTime();
    if (Number.isFinite(redeemedAt)) limits.push(redeemedAt + keyEntry.durationMs);
  }
  if (ownerEntry?.expiry) {
    const ownerExpiry = new Date(ownerEntry.expiry).getTime();
    if (Number.isFinite(ownerExpiry)) limits.push(ownerExpiry);
  }
  return limits.length ? new Date(Math.min(...limits)).toISOString() : null;
}
async function createPremiumShareRequest(keyEntry, requester) {
  if (!databaseReady) return { status: "unavailable" };
  const ownerId = String(keyEntry.redeemedBy || "");
  const recipientId = String(requester.id || "");
  if (!ownerId || !recipientId || ownerId === recipientId) return { status: "self" };

  const ownerEntry = readPremium()[ownerId];
  const ownerActive = activePremiumRecord(ownerEntry);
  const keyPlan = String(keyEntry.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
  const ownerPlan = String(ownerEntry.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
  const expiresAt = resolvePremiumShareExpiry(keyEntry, ownerEntry);
  const keyActive = !expiresAt || new Date(expiresAt).getTime() > Date.now();
  const eligible = ownerActive && (keyPlan !== "ultra" || ownerPlan === "ultra") && keyActive;
  const initialStatus = eligible ? "pending" : "denied";

  const keyHash = premiumKeyHash(keyEntry.key);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO premium_key_shares
         (key_hash, owner_discord_id, recipient_discord_id, recipient_username, plan, status, expires_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $6 = 'pending' THEN NULL ELSE NOW() END)
       ON CONFLICT (key_hash) DO NOTHING`,
      [keyHash, ownerId, recipientId, String(requester.username || "Discord user").slice(0, 100), keyPlan, initialStatus, expiresAt]
    );
    const result = await client.query(`SELECT * FROM premium_key_shares WHERE key_hash = $1 FOR UPDATE`, [keyHash]);
    const row = result.rows[0];
    if (!row || String(row.owner_discord_id) !== ownerId) throw new Error("Share request owner mismatch");

    const rowRecipient = String(row.recipient_discord_id);
    const rowStatus = String(row.status);
    if (rowRecipient === recipientId && rowStatus === "pending") {
      await client.query("COMMIT");
      return { status: "pending", keyHash, ownerId };
    }
    if (rowRecipient === recipientId && rowStatus === "approved") {
      const active = !row.expires_at || new Date(row.expires_at).getTime() > Date.now();
      if (active) {
        await client.query("COMMIT");
        return { status: "approved", keyHash, ownerId, plan: row.plan, expiry: row.expires_at || null };
      }
    }

    let attempts = row.blocked_attempts;
    if (typeof attempts === "string") {
      try { attempts = JSON.parse(attempts); } catch { attempts = []; }
    }
    if (!Array.isArray(attempts)) attempts = [];
    attempts = [...attempts, {
      discordId: recipientId,
      username: String(requester.username || "Discord user").slice(0, 100),
      attemptedAt: new Date().toISOString(),
    }].slice(-100);
    await client.query(
      `UPDATE premium_key_shares SET blocked_attempts = $2::jsonb, updated_at = NOW() WHERE key_hash = $1`,
      [keyHash, JSON.stringify(attempts)]
    );
    await client.query("COMMIT");
    return { status: "blocked", keyHash, ownerId };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const redeemAttempts = new Map();
app.post("/api/premium/redeem", requireAuth, requireCsrf, async (req, res) => {
  const user = req.session.user;
  const userId = String(user.id);
  const now = Date.now();

  let rec = redeemAttempts.get(userId);
  if (!rec || now > rec.reset) rec = { count: 0, reset: now + 10 * 60 * 1000 };
  if (rec.count >= 10) {
    redeemAttempts.set(userId, rec);
    return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  }

  const raw = typeof req.body.key === "string" ? req.body.key.trim().toUpperCase() : "";
  const fail = (status, error) => {
    rec.count++;
    redeemAttempts.set(userId, rec);
    return res.status(status).json({ error });
  };

  if (!/^(?:VALUTMOR|THELAB|KINGMOR)-[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/.test(raw)) {
    return fail(400, "Invalid key format. New VALUTMOR premium keys look like VALUTMOR-XXXXXX-XXXXXX-XXXXXX.");
  }

  const keys = readPremiumKeys();
  const entry = keys.find((k) => k.key === raw);
  if (!entry) return fail(404, "Key not found.");
  if (entry.redeemedBy) {
    if (String(entry.redeemedBy) === userId) return fail(409, "This key is already redeemed by your Discord account.");
    let share;
    try {
      share = await createPremiumShareRequest(entry, user);
    } catch (err) {
      console.error("❌ Premium-key share request failed:", err.message);
      return res.status(503).json({ error: "Could not save the access request. Please try again later." });
    }
    if (share.status === "pending") {
      rec.count++;
      redeemAttempts.set(userId, rec);
      return res.json({ success: false, pendingShare: true, message: "Request sent to the key owner. Access starts only after approval." });
    }
    if (share.status === "approved") {
      return res.json({ success: true, shareApproved: true, plan: share.plan, expiry: share.expiry, lifetime: share.expiry === null });
    }
    if (share.status === "self") return fail(409, "A key cannot be shared back to its owner.");
    if (share.status === "unavailable") return res.status(503).json({ error: "The share service is not ready. Try again shortly." });
    return fail(403, "This Premium/Ultra key is linked to a different Discord account. Your attempt was blocked and recorded for the key owner.");
  }

  const p = readPremium();
  const existing = p[userId];
  let newExpiry;
  if (entry.durationMs === null) {
    newExpiry = null;
  } else if (existing && !existing.expiry) {
    newExpiry = null;
  } else {
    const current = existing && existing.expiry ? new Date(existing.expiry).getTime() : 0;
    const base = current > now ? current : now;
    newExpiry = new Date(base + entry.durationMs).toISOString();
  }

  const plan = String(entry.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
  // Upgrading to ultra always wins; same plan extends expiry as before
  const prevPlan = existing && (!existing.expiry || new Date(existing.expiry) > new Date())
    ? String(existing.plan || "premium").toLowerCase()
    : null;
  const finalPlan = (prevPlan === "ultra" || plan === "ultra") ? "ultra" : plan;

  p[userId] = {
    plan: finalPlan,
    expiry: newExpiry,
    since: existing?.since || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    via: "key",
  };
  writePremium(p);

  entry.redeemedBy = userId;
  entry.redeemedByUsername = user.username;
  entry.redeemedAt = new Date().toISOString();
  writePremiumKeys(keys);

  if (entry.keyDrop) {
    void notifyPremiumKeyDropClaim(entry, user).catch((err) => {
      console.warn("Premium keydrop claim notice failed:", err?.message || err);
    });
  }

  console.log(`👑 ${finalPlan} key redeemed by ${userId} (${user.username}) → expiry: ${newExpiry || "lifetime"}`);
  res.json({
    success: true,
    plan: finalPlan,
    ultra: finalPlan === "ultra",
    expiry: newExpiry,
    lifetime: newExpiry === null,
  });
});

async function decidePremiumKeyShare(keyHash, ownerId, action) {
  if (!databaseReady) return { status: "unavailable" };
  if (!/^[a-f0-9]{64}$/.test(String(keyHash || ""))) return { status: "not_found" };
  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    const selected = await client.query(`SELECT * FROM premium_key_shares WHERE key_hash = $1 FOR UPDATE`, [keyHash]);
    const row = selected.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return { status: "not_found" };
    }
    if (String(row.owner_discord_id) !== String(ownerId)) {
      await client.query("ROLLBACK");
      return { status: "forbidden" };
    }
    const state = String(row.status);
    const recipientId = String(row.recipient_discord_id);
    if (action === "approve") {
      if (state === "approved") {
        await client.query("COMMIT");
        result = { status: "approved", recipientId, plan: row.plan, expiry: row.expires_at || null };
      } else if (state !== "pending") {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      } else {
        const keyEntry = readPremiumKeys().find((entry) => premiumKeyHash(entry.key) === keyHash);
        const ownerEntry = readPremium()[String(ownerId)];
        const plan = String(row.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
        const ownerPlan = String(ownerEntry?.plan || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
        const validOwner = activePremiumRecord(ownerEntry) && (plan !== "ultra" || ownerPlan === "ultra");
        const validKey = keyEntry && String(keyEntry.redeemedBy) === String(ownerId);
        const expiry = validKey && validOwner ? resolvePremiumShareExpiry(keyEntry, ownerEntry) : null;
        const validExpiry = !expiry || new Date(expiry).getTime() > Date.now();
        if (!validOwner || !validKey || !validExpiry) {
          await client.query(`UPDATE premium_key_shares SET status = 'denied', decided_at = NOW(), updated_at = NOW() WHERE key_hash = $1`, [keyHash]);
          await client.query("COMMIT");
          result = { status: "ineligible", recipientId };
        } else {
          await client.query(
            `UPDATE premium_key_shares SET status = 'approved', expires_at = $2, decided_at = NOW(), updated_at = NOW() WHERE key_hash = $1`,
            [keyHash, expiry]
          );
          await client.query("COMMIT");
          result = { status: "approved", recipientId, plan, expiry };
        }
      }
    } else if (action === "deny" && state === "pending") {
      await client.query(`UPDATE premium_key_shares SET status = 'denied', decided_at = NOW(), updated_at = NOW() WHERE key_hash = $1`, [keyHash]);
      await client.query("COMMIT");
      result = { status: "denied", recipientId };
    } else if (action === "revoke" && state === "approved") {
      await client.query(`UPDATE premium_key_shares SET status = 'revoked', decided_at = NOW(), updated_at = NOW() WHERE key_hash = $1`, [keyHash]);
      await client.query("COMMIT");
      result = { status: "revoked", recipientId };
    } else {
      await client.query("ROLLBACK");
      return { status: "conflict" };
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (result?.recipientId) {
    sharedPlanCache.delete(result.recipientId);
    if (result.status === "approved") await refreshSharedPlanCache(result.recipientId);
  }
  return result || { status: "conflict" };
}

app.post("/api/profile/premium-shares/:keyHash/:action", requireAuth, requireCsrf, async (req, res) => {
  const action = String(req.params.action || "");
  if (!["approve", "deny", "revoke"].includes(action)) return res.status(400).json({ error: "Invalid share action." });
  try {
    const result = await decidePremiumKeyShare(req.params.keyHash, req.session.user.id, action);
    if (result.status === "unavailable") return res.status(503).json({ error: "The share service is not ready." });
    if (result.status === "not_found") return res.status(404).json({ error: "Share request not found." });
    if (result.status === "forbidden") return res.status(403).json({ error: "Only the key owner can manage this request." });
    if (result.status === "conflict") return res.status(409).json({ error: "This share request is no longer pending or active." });
    if (result.status === "ineligible") return res.status(409).json({ error: "The key or the owner's plan is no longer eligible to share." });
    res.set("Cache-Control", "no-store, private");
    return res.json({ success: true, status: result.status, plan: result.plan, expiry: result.expiry || null });
  } catch (err) {
    console.error("❌ Premium-key share decision failed:", err.message);
    return res.status(503).json({ error: "Could not update the share request." });
  }
});

// ==================== HWID COOLDOWN API ====================

app.get("/api/cooldown/:scriptId", requireInternalSecret, (req, res) => {
  const cooldowns = readCooldowns();
  const entry = cooldowns[req.params.scriptId] || {};
  res.json({
    cooldownMs: entry.cooldownMs || 24 * 60 * 60 * 1000,
    default: !entry.cooldownMs,
  });
});

app.post("/api/cooldown/set", requireInternalSecret, (req, res) => {
  const { scriptId, userId, cooldownMs } = req.body;
  if (!scriptId || !userId) return res.status(400).json({ error: "scriptId and userId required" });
  if (!isPremium(userId)) return res.status(403).json({ error: "Premium required", premium: false });
  if (typeof cooldownMs !== "number" || cooldownMs < 60 * 1000) {
    return res.status(400).json({ error: "cooldownMs must be a number >= 60000 (1 minute)" });
  }
  const cooldowns = readCooldowns();
  cooldowns[scriptId] = {
    cooldownMs,
    setBy: String(userId),
    updatedAt: new Date().toISOString(),
  };
  writeCooldowns(cooldowns);
  res.json({ success: true, cooldownMs });
});

app.post("/api/hwid/reset-self", requireInternalSecret, (req, res) => {
  const { userId, scriptId } = req.body;
  if (!userId || !scriptId) return res.status(400).json({ error: "userId and scriptId required" });

  const cooldowns = readCooldowns();
  const entry = cooldowns[scriptId] || {};
  const cooldownMs = entry.cooldownMs || 24 * 60 * 60 * 1000;

  const keys = readKeys();
  const userKey = keys.find(k => String(k.userId) === String(userId) && k.scriptId === scriptId);
  if (!userKey) return res.status(404).json({ error: "No key found for this script" });

  const lastReset = userKey.lastHwidReset ? new Date(userKey.lastHwidReset).getTime() : 0;
  const now = Date.now();
  const elapsed = now - lastReset;

  if (lastReset && elapsed < cooldownMs) {
    return res.json({ success: false, cooldown: true, remainingMs: cooldownMs - elapsed, cooldownMs });
  }

  if (!userKey.hwid) {
    return res.json({ success: false, reason: "No HWID registered" });
  }

  userKey.hwid = null;
  userKey.lastHwidReset = new Date().toISOString();
  writeKeys(keys);

  res.json({ success: true, cooldownMs, nextResetAt: new Date(now + cooldownMs).toISOString() });
});

// ==================== HWID ENDPOINTS ====================

function getFreeModeStatus(botConfig, scriptId) {
  let latest = null;
  for (const guildConfig of Object.values(botConfig || {})) {
    const entry = guildConfig?.freeMode?.[String(scriptId)];
    if (entry === true) return { freeMode: true, expiresAt: null };
    if (!entry || typeof entry !== "object") continue;
    if (entry.expiresAt == null) return { freeMode: true, expiresAt: null };
    const expiryMs = new Date(entry.expiresAt).getTime();
    if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) continue;
    if (!latest || expiryMs > new Date(latest.expiresAt).getTime()) {
      latest = { freeMode: true, expiresAt: new Date(expiryMs).toISOString() };
    }
  }
  return latest || { freeMode: false, expiresAt: null };
}

app.get("/api/hwid/check", (req, res) => {
  const { scriptId, key, hwid } = req.query;

  if (!scriptId || !hwid) {
    return res.type("application/json").json({ valid: false, reason: "Missing params" });
  }

  const botConfig = readBotConfig();
  const freeTabScript = readDB().find((x) => String(x.id) === String(scriptId));
  const isFreeMode = getFreeModeStatus(botConfig, scriptId).freeMode || isScriptFreeUntilActive(freeTabScript);

  if (isFreeMode) {
    triggerWebhookAsync({ scriptId, key: null, hwid, userId: null, username: null });
    return res.json({ valid: true, freeMode: true });
  }

  if (!key) {
    return res.json({ valid: false, reason: "No Key Provided" });
  }

  const keys = readKeys();
  const keyData = findKeyRecord(keys, key, scriptId);

  if (!keyData) {
    console.warn(`[hwid/check] Invalid Key scriptId=${scriptId} key=${normalizeKey(key).slice(0, 8)}... totalKeys=${keys.length}`);
    return res.json({ valid: false, reason: "Invalid Key" });
  }
  if (isUserBlacklistedForScript(keyData.userId, scriptId)) {
    return res.json({ valid: false, reason: "Blacklisted from this script" });
  }
  if (keyData.expiry && new Date(keyData.expiry) < new Date()) {
    return res.json({ valid: false, reason: "Key Expired" });
  }

  if (!keyData.hwid) {
    keyData.hwid = hwid;
    writeKeys(keys);
    triggerWebhookAsync({ scriptId, key: keyData.key, hwid, userId: keyData.userId, username: keyData.username });
    return res.json({ valid: true, bound: true });
  }

  if (keyData.hwid !== hwid) {
    return res.json({ valid: false, reason: "HWID Mismatch - Contact Admin" });
  }

  triggerWebhookAsync({ scriptId, key: keyData.key, hwid, userId: keyData.userId, username: keyData.username });
  return res.json({ valid: true });
});

app.post("/api/hwid/reset", requireInternalSecret, (req, res) => {
  const { userId, scriptId } = req.body;
  if (!userId) return res.status(400).json({ error: "userId required" });

  const keys = readKeys();
  let resetCount = 0;

  const updated = keys.map(k => {
    const isOwner = String(k.userId) === String(userId);
    const isScript = scriptId ? k.scriptId === scriptId : true;
    if (isOwner && isScript && k.hwid) {
      resetCount++;
      return { ...k, hwid: null, lastHwidReset: new Date().toISOString() };
    }
    return k;
  });

  writeKeys(updated);
  res.json({ success: true, resetCount });
});

// ==================== WEBHOOK ENDPOINTS ====================

async function triggerWebhookAsync({ scriptId, key, hwid, userId, username }) {
  try {
    const botConfig = readBotConfig();
    const webhookUrl = botConfig.webhooks?.[scriptId];
    if (!webhookUrl) return;

    const db = readDB();
    const script = db.find(s => s.id === scriptId);
    const scriptName = script ? script.name : scriptId;
    const userField = userId ? `<@${userId}>` : (username || "Unknown");

    await axios.post(webhookUrl, {
      embeds: [{
        title: "👑 Script Executed",
        color: 0xFFD700,
        fields: [
          { name: "Script", value: scriptName, inline: false },
          { name: "Discord User", value: userField, inline: true },
          { name: "Key", value: key ? `\`${key}\`` : "Free Mode", inline: true },
          { name: "HWID", value: hwid || "Not provided", inline: false },
        ],
        timestamp: new Date().toISOString(),
        footer: { text: "Kingmor 👑" },
      }]
    }, { timeout: 5000 });
  } catch (err) {
    console.error(`❌ Webhook trigger error (script: ${scriptId}): ${err.message}`);
  }
}

app.get("/api/webhook/get", requireInternalSecret, (req, res) => {
  const { scriptId } = req.query;
  if (!scriptId) return res.status(400).json({ error: "scriptId required" });
  const botConfig = readBotConfig();
  res.json({ webhook: botConfig.webhooks?.[scriptId] || null });
});

app.post("/api/webhook/set", requireInternalSecret, (req, res) => {
  const { scriptId, url } = req.body;
  if (!scriptId || !url) return res.status(400).json({ error: "scriptId and url required" });
  const botConfig = readBotConfig();
  if (!botConfig.webhooks) botConfig.webhooks = {};
  botConfig.webhooks[scriptId] = url;
  writeBotConfig(botConfig);
  res.json({ success: true });
});

app.delete("/api/webhook/delete", requireInternalSecret, (req, res) => {
  const { scriptId } = req.body;
  if (!scriptId) return res.status(400).json({ error: "scriptId required" });
  const botConfig = readBotConfig();
  if (botConfig.webhooks?.[scriptId]) {
    delete botConfig.webhooks[scriptId];
    writeBotConfig(botConfig);
  }
  res.json({ success: true });
});

// ==================== LOADER ENDPOINT ====================

app.get("/api/loader/:id.lua", async (req, res) => {
  const scriptId = req.params.id;

  function sendLua(body, status = 200) {
    const text = typeof body === "string" ? body : String(body);
    res.status(status);
    res.set({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": Buffer.byteLength(text, "utf8"),
    });
    return res.end(text, "utf8");
  }

  let db;
  let botConfig;
  let loaderKeys;
  try {
    [db, botConfig, loaderKeys] = await Promise.all([
      readStoreFresh("scripts", []),
      readStoreFresh("botconfig", {}),
      readStoreFresh("keys", []),
    ]);
  } catch (e) {
    console.error(`[loader] Could not read shared state for ${scriptId}:`, e.message);
    return sendLua(kickPlayer("Server Error: loader data unavailable"));
  }
  if (!Array.isArray(db)) db = [];
  if (!Array.isArray(loaderKeys)) loaderKeys = [];
  if (!botConfig || typeof botConfig !== "object" || Array.isArray(botConfig)) botConfig = {};
  const script = db.find((x) => String(x.id) === String(scriptId));

  if (!script) {
    return sendLua(kickPlayer("Script Not Found (check the loader URL)"));
  }

  const isFreeMode = getFreeModeStatus(botConfig, scriptId).freeMode || isScriptFreeUntilActive(script);
  const base = getBaseUrl(req);

  function kickPlayer(reason) {
    return `local Players = game:GetService("Players")
local LocalPlayer = Players.LocalPlayer
if LocalPlayer then
    LocalPlayer:Kick("VALUMOR | ${reason}")
end
return`;
  }

  // Chunk size under common executor HttpGet limits (~1MB). Scripts larger
  // than CHUNK_THRESHOLD are delivered via a tiny bootstrap that fetches parts.
  const CHUNK_THRESHOLD = 350 * 1024;
  const CHUNK_SIZE = 300 * 1024;

  const userAgent = (req.headers["user-agent"] || "").toLowerCase();
  const accept = (req.headers.accept || "").toLowerCase();
  const hasKey = typeof req.query.key === "string";
  const hasUid = typeof req.query.uid === "string";
  const isChunkReq = typeof req.query.chunk === "string";
  const isKnownExecutor = userAgent.includes("roblox") || userAgent.includes("lua")
    || userAgent.includes("synapse") || userAgent.includes("krnl")
    || userAgent.includes("fluxus") || userAgent.includes("hydrogen")
    || userAgent.includes("scriptware") || userAgent.includes("electron")
    || userAgent.includes("wave") || userAgent.includes("solara")
    || userAgent.includes("xeno") || userAgent.includes("seliware")
    || userAgent.includes("delta") || userAgent.includes("codex")
    || userAgent.includes("executor") || userAgent.includes("httpget");
  const isPackQuery = req.query.pack === "1" || req.query.pack === "true";
  // Treat pack/chunk/key as loader traffic — never return the HTML "copy loader" page
  const isBrowserNav = accept.includes("text/html") && !hasKey && !hasUid && !isChunkReq && !isPackQuery && !req.query.raw;
  const isLoaderRequest = !isBrowserNav || isKnownExecutor || hasKey || hasUid || isChunkReq || isPackQuery || req.query.raw === "1";

  function validateKey(providedKey) {
    if (isFreeMode) return { ok: true };
    if (!providedKey) return { ok: false, reason: "No Key Provided" };
    const keyData = findKeyRecord(loaderKeys, providedKey, scriptId);
    if (!keyData) {
      console.warn(`[loader] Invalid Key scriptId=${scriptId} key=${normalizeKey(providedKey).slice(0, 8)}... totalKeys=${loaderKeys.length}`);
      return { ok: false, reason: "Invalid Key" };
    }
    if (isUserBlacklistedForScript(keyData.userId, scriptId)) {
      return { ok: false, reason: "Blacklisted from this script" };
    }
    if (keyData.expiry && new Date(keyData.expiry) < new Date()) return { ok: false, reason: "Key Expired" };
    return { ok: true, keyData };
  }

  function buildBootstrap(sourceLen, keyValue, freeModeFlag) {
    const parts = Math.max(1, Math.ceil(sourceLen / CHUNK_SIZE));
    const keyLua = freeModeFlag ? "" : String(keyValue || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `-- Kingmor chunked loader (${parts} parts, ${sourceLen} bytes)
local _km_HttpService = game:GetService("HttpService")
local _km_Players = game:GetService("Players")
local _km_lp = _km_Players.LocalPlayer
local _km_hwid = ""
do
  local ok, id = pcall(function()
    return game:GetService("RbxAnalyticsService"):GetClientId()
  end)
  if ok then _km_hwid = tostring(id) end
end
${freeModeFlag ? `pcall(function()
  game:HttpGet("${base}/api/hwid/check?scriptId=${scriptId}&hwid=" .. _km_hwid)
end)` : `local _km_key = "${keyLua}"
local _km_checkUrl = "${base}/api/hwid/check?scriptId=${scriptId}&key=" .. _km_key .. "&hwid=" .. _km_hwid
local _km_ok, _km_body = pcall(function()
  return game:HttpGet(_km_checkUrl)
end)
if not _km_ok or not _km_body then
  if _km_lp then _km_lp:Kick("VALUMOR | HWID Check Failed") end
  return
end
local _km_data = nil
pcall(function() _km_data = _km_HttpService:JSONDecode(_km_body) end)
if not _km_data or not _km_data.valid then
  local reason = (type(_km_data) == "table" and _km_data.reason) or "Invalid Key"
  if _km_lp then _km_lp:Kick("VALUMOR | " .. tostring(reason)) end
  return
end`}
local _km_parts = ${parts}
local _km_buf = {}
for _km_i = 1, _km_parts do
  local _km_url = "${base}/api/loader/${scriptId}.lua?chunk=" .. tostring(_km_i) .. "&parts=" .. tostring(_km_parts)${freeModeFlag ? "" : ` .. "&key=" .. _km_key`}
  local _km_ok2, _km_chunk = pcall(function()
    return game:HttpGet(_km_url)
  end)
  if not _km_ok2 or type(_km_chunk) ~= "string" or #_km_chunk == 0 then
    if _km_lp then _km_lp:Kick("VALUMOR | Failed to download script part " .. tostring(_km_i)) end
    return
  end
  if string.sub(_km_chunk, 1, 10) == "-- Kingmor" and string.find(_km_chunk, "Kick", 1, true) then
    local fn, err = loadstring(_km_chunk)
    if fn then fn() end
    return
  end
  _km_buf[_km_i] = _km_chunk
end
local _km_src = table.concat(_km_buf)
local _km_fn, _km_err = loadstring(_km_src)
if not _km_fn then
  if _km_lp then _km_lp:Kick("VALUMOR | Script compile error") end
  warn("[VALUTMOUR] compile error:", _km_err)
  return
end
_km_fn()`;
  }

  function buildInlineWrapper(sourceCode, keyValue, freeModeFlag) {
    if (freeModeFlag) {
      return `-- Kingmor Protection System
local _km_hwid = ""
pcall(function()
  _km_hwid = tostring(game:GetService("RbxAnalyticsService"):GetClientId())
end)
pcall(function()
  game:HttpGet("${base}/api/hwid/check?scriptId=${scriptId}&hwid=" .. _km_hwid)
end)

-- User script
${sourceCode}`;
    }
    const keyLua = String(keyValue || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `-- Kingmor Protection System
local _km_HttpService = game:GetService("HttpService")
local _km_Players = game:GetService("Players")
local _km_lp = _km_Players.LocalPlayer
local _km_hwid = ""
pcall(function()
  _km_hwid = tostring(game:GetService("RbxAnalyticsService"):GetClientId())
end)
local _km_key = "${keyLua}"
local _km_ok, _km_body = pcall(function()
  return game:HttpGet("${base}/api/hwid/check?scriptId=${scriptId}&key=" .. _km_key .. "&hwid=" .. _km_hwid)
end)
if not _km_ok or not _km_body then
  if _km_lp then _km_lp:Kick("VALUMOR | HWID Check Failed") end
  return
end
local _km_data = nil
pcall(function() _km_data = _km_HttpService:JSONDecode(_km_body) end)
if not _km_data or not _km_data.valid then
  local reason = (type(_km_data) == "table" and _km_data.reason) or "Invalid Key"
  if _km_lp then _km_lp:Kick("VALUMOR | " .. tostring(reason)) end
  return
end

-- User script
${sourceCode}`;
  }

  if (isLoaderRequest) {
    if (!script.enabled) return sendLua(kickPlayer("Script Disabled"));

    let plainSource;
    try {
      plainSource = await readScriptSourceFresh(script);
    } catch (e) {
      console.error(`[loader] Could not read source for ${scriptId}:`, e.message);
      return sendLua(kickPlayer("Source Unavailable (database error)"));
    }
    if (plainSource == null || plainSource === "") return sendLua(kickPlayer("Source Missing"));
    const providedKey = (req.query.key || "").toLowerCase().trim();

    // Backwards compatibility for older loaders which request ?chunk=N&parts=M.
    // Authenticate each request and split the same deterministic payload used by
    // current delivery; never respond with chunks for an invalid script key.
    if (req.query.chunk != null) {
      const auth = validateKey(providedKey);
      if (!auth.ok) return sendLua(kickPlayer(auth.reason));
      let legacyPayload = plainSource;
      if (DELIVER_TIME_OBFUSCATION && script.obfuscated === true && Buffer.byteLength(plainSource, "utf8") <= 80 * 1024) {
        try {
          legacyPayload = obfuscateLua(plainSource, deriveObfSeed(scriptId));
        } catch (e) {
          console.error("legacy chunk obfuscation failed:", e.message);
          return sendLua(kickPlayer("Chunk Protect Error"));
        }
      }
      const chunkNumber = Number(req.query.chunk);
      const totalParts = Number(req.query.parts);
      const boundaries = legacyChunkBoundaries(legacyPayload, CHUNK_SIZE);
      const expectedParts = boundaries.length - 1;
      if (!Number.isSafeInteger(chunkNumber) || !Number.isSafeInteger(totalParts) ||
          totalParts !== expectedParts || chunkNumber < 1 || chunkNumber > expectedParts) {
        return sendLua(kickPlayer("Invalid Chunk Request"), 400);
      }
      return sendLua(legacyPayload.slice(boundaries[chunkNumber - 1], boundaries[chunkNumber]));
    }

    // ----- Pack part download (multi-instance safe: re-derive the SAME payload) -----
    // BUG FIX: this used to slice straight from plainSource (raw script).
    // But the bootstrap sent to the executor is built from `payload`, which is
    // obfuscateLua(plainSource) whenever script.obfuscated is true and the
    // script is small enough to obfuscate — a DIFFERENT, usually much longer
    // byte sequence than plainSource. Slicing the wrong buffer produced parts
    // that never matched what the client expected, so later parts ran out of
    // data or decrypted to garbage → "[VALUTMOUR] Download failed part N".
    // Fix: rebuild the exact same payload here (obfuscateLua is now seeded
    // deterministically by scriptId, so it reproduces identical bytes) before
    // slicing, so every part — on every replica — slices the right buffer.
    const isPack = req.query.pack === "1" || req.query.pack === "true";
    const partNum = req.query.part != null ? parseInt(req.query.part, 10) : NaN;
    if (isPack && Number.isFinite(partNum)) {
      const auth = validateKey(providedKey);
      if (!auth.ok) return sendLua(kickPlayer(auth.reason));
      const kh = String(req.query.kh || "");
      const seed = parseInt(req.query.seed, 10) >>> 0;
      const psz = Math.min(Math.max(parseInt(req.query.psz, 10) || 96 * 1024, 16 * 1024), 200 * 1024);
      if (!/^[a-f0-9]{64}$/i.test(kh)) return sendLua(kickPlayer("Bad Pack Key"));
      const packKey = Buffer.from(kh, "hex");
      if (packKey.length !== 32) return sendLua(kickPlayer("Bad Pack Key"));

      // Must match buildSecureLoader OBF_DELIVER_MAX exactly
      let packPayload = plainSource;
      if (DELIVER_TIME_OBFUSCATION && script.obfuscated === true && Buffer.byteLength(plainSource, "utf8") <= 80 * 1024) {
        try {
          packPayload = obfuscateLua(plainSource, deriveObfSeed(scriptId));
        } catch (e) {
          console.error("pack obfuscateLua regen failed:", e);
          return sendLua(kickPlayer("Pack Obf Error"));
        }
      }

      const plainBuf = Buffer.from(packPayload, "utf8");
      const startIdx = (Math.max(1, partNum) - 1) * psz;
      if (startIdx >= plainBuf.length) return sendLua("");
      try {
        const slice = scrambleSlice(plainBuf, packKey, seed, startIdx, psz);
        return sendLua(slice.toString("base64"));
      } catch (e) {
        console.error("pack part error:", e);
        return sendLua(kickPlayer("Pack Error"));
      }
    }

    // ----- Full loader bootstrap -----
    // Public format (no ?key= in the URL):
    //   script_key = "KEY"
    //   loadstring(game:HttpGet(".../api/loader/ID.lua"))()
    // Bootstrap resolves script_key from getgenv/_G at runtime and checks HWID.
    if (!isFreeMode && providedKey) {
      const auth = validateKey(providedKey);
      if (!auth.ok) return sendLua(kickPlayer(auth.reason));
    }

    try {
      const doObf = script.obfuscated === true;
      // Empty providedKey → loader reads global script_key (preferred public format)
      const boot = buildSecureLoader(plainSource, providedKey || "", isFreeMode, base, scriptId, doObf);
      return sendLua(boot);
    } catch (e) {
      console.error("buildSecureLoader failed:", e);
      return sendLua(kickPlayer("Protect Error"));
    }
  }

  // Browser page (copy loader). Never accept an arbitrary ?uid here: a key is
  // shown only to the account that owns it, otherwise anyone could enumerate IDs.
  const uid = req.session?.user?.id ? String(req.session.user.id) : null;
  let userScriptKey = null;
  if (!isFreeMode && uid) {
    const userKey = loaderKeys.find(k => String(k.userId) === uid && String(k.scriptId) === String(scriptId));
    if (userKey) {
      const isExpired = userKey.expiry && new Date(userKey.expiry) < new Date();
      if (!isExpired) userScriptKey = userKey.key;
    }
  }
  const loaderUrl = `${base}/api/loader/${encodeURIComponent(scriptId)}.lua`;
  const loaderDisplay = isFreeMode
    ? `script_key = nil;\nloadstring(game:HttpGet("${loaderUrl}"))()`
    : userScriptKey
      ? `script_key = ${JSON.stringify(userScriptKey)};\nloadstring(game:HttpGet("${loaderUrl}"))()`
      : `loadstring(game:HttpGet("${loaderUrl}"))()`;
  return res.status(200).send(page({
    req, title: `VALUTMOR • ${script.name}`, active: "", bare: true,
    body: `<main class="wrap center"><div class="card" style="text-align:center;width:min(620px,100%)">
      <span class="badge prem">👑 Source protected</span>
      <h1 style="margin-top:14px">${escapeHtml(script.name)}</h1>
      <p>Copy the loader below and run it in your executor.</p>
      <div class="code">${escapeHtml(loaderDisplay)}</div>
      <div class="stack"><button class="btn btn-gold btn-block" onclick="copyText(LOADER)">Copy loader</button></div>
    </div></main>`,
    script: `var LOADER=${JSON.stringify(loaderDisplay)};`,
  }));
});

// ==================== FILES LOADER (redirect) ====================
app.get("/files/loaders/:id.lua", (req, res) => {
  res.redirect(`/api/loader/${req.params.id}.lua`);
});

// ==================== FREEMODE ====================


// ==================== INTERNAL STORE SYNC (bot.js ↔ PostgreSQL) ====================
const INTERNAL_STORE_NAMES = new Set([
  "keys", "botconfig", "blacklist", "premium", "premium_keys",
  "hwid_cooldowns", "obf_usage", "guilds", "scripts", "bot_stats", "cookies",
]);

function storeFileFor(name) {
  const map = {
    keys: KEYS_FILE,
    botconfig: BOT_CONFIG_FILE,
    blacklist: BLACKLIST_FILE,
    bot_stats: BOT_STATS_FILE,
    premium: PREMIUM_FILE,
    premium_keys: PREMIUM_KEYS_FILE,
    hwid_cooldowns: HWID_COOLDOWN_FILE,
    obf_usage: OBF_USAGE_FILE,
    guilds: GUILDS_FILE,
    scripts: DB_FILE,
    cookies: COOKIES_FILE,
  };
  return map[name] || null;
}

app.get("/api/internal/store/:name", requireInternalSecret, (req, res) => {
  const name = String(req.params.name || "");
  if (!INTERNAL_STORE_NAMES.has(name)) return res.status(400).json({ error: "Unknown store" });
  const file = storeFileFor(name);
  const fallback = STORE_DEFAULTS[name];
  const data = readJSON(file, fallback);
  res.json(data);
});

app.post("/api/internal/store/:name", requireInternalSecret, async (req, res) => {
  const name = String(req.params.name || "");
  if (!INTERNAL_STORE_NAMES.has(name)) return res.status(400).json({ error: "Unknown store" });
  if (req.body == null || req.body.data === undefined) {
    return res.status(400).json({ error: "Body must be { data: ... }" });
  }
  const data = req.body.data;
  const expected = STORE_DEFAULTS[name];
  if (Array.isArray(expected) && !Array.isArray(data)) {
    return res.status(400).json({ error: "Expected array data" });
  }
  if (expected && !Array.isArray(expected) && (typeof data !== "object" || data === null || Array.isArray(data))) {
    return res.status(400).json({ error: "Expected object data" });
  }
  const file = storeFileFor(name);
  try {
    await writeJSONChecked(file, data);
  } catch (e) {
    console.error(`❌ Shared store persistence failed for ${name}:`, e.message);
    return res.status(503).json({ error: `Could not persist ${name}. Please retry.` });
  }
  console.log(`Store synced from bot: ${name}`);
  res.json({ success: true, name });
});

// Convenience: list keys for a script (debug / bot)
app.get("/api/keys/internal", requireInternalSecret, (req, res) => {
  const scriptId = req.query.scriptId ? String(req.query.scriptId) : null;
  let keys = readKeys();
  if (scriptId) keys = keys.filter(k => String(k.scriptId) === scriptId);
  res.json(keys);
});

app.post("/api/keys/sync", requireInternalSecret, async (req, res) => {
  const keys = req.body?.keys;
  if (!Array.isArray(keys)) return res.status(400).json({ error: "keys array required" });
  // Normalize all keys to lowercase for consistent matching
  const normalized = keys.map(k => ({
    ...k,
    key: normalizeKey(k.key),
    scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
    userId: k.userId != null ? String(k.userId) : k.userId,
  }));
  try {
    await writeJSONChecked(KEYS_FILE, normalized);
  } catch (e) {
    console.error("❌ Key sync persistence failed:", e.message);
    return res.status(503).json({ error: "Keys could not be durably saved. Please retry." });
  }
  console.log(`🔑 Keys synced from bot: ${normalized.length} total`);
  res.json({ success: true, count: normalized.length });
});

app.get("/api/freemode/:guildId/:scriptId", requireInternalSecret, (req, res) => {
  const botConfig = readBotConfig();
  const status = getFreeModeStatus(botConfig, req.params.scriptId);
  res.json(status);
});

app.post("/api/freemode/update", requireInternalSecret, async (req, res) => {
  const { guildId, scriptId, enabled, expiresAt } = req.body;
  if (!guildId || !scriptId) return res.status(400).json({ error: "guildId and scriptId are required" });
  if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be a boolean" });
  let normalizedExpiry = null;
  if (enabled) {
    const expiryMs = typeof expiresAt === "string" ? new Date(expiresAt).getTime() : NaN;
    const now = Date.now();
    const maxExpiry = now + 30 * 24 * 60 * 60 * 1000 + 60 * 1000;
    if (!Number.isFinite(expiryMs) || expiryMs <= now || expiryMs > maxExpiry) {
      return res.status(400).json({ error: "A future expiry within 30 days is required for free mode" });
    }
    normalizedExpiry = new Date(expiryMs).toISOString();
  }
  const botConfig = JSON.parse(JSON.stringify(readBotConfig()));
  // Free mode is shared for this script; replace any prior guild entry so there is one timer.
  for (const guildConfig of Object.values(botConfig)) {
    if (guildConfig?.freeMode) delete guildConfig.freeMode[String(scriptId)];
  }
  if (enabled) {
    if (!botConfig[guildId]) botConfig[guildId] = {};
    if (!botConfig[guildId].freeMode) botConfig[guildId].freeMode = {};
    botConfig[guildId].freeMode[String(scriptId)] = {
      expiresAt: normalizedExpiry,
      updatedAt: new Date().toISOString()
    };
  }
  try {
    await writeJSONChecked(BOT_CONFIG_FILE, botConfig);
  } catch (e) {
    console.error("❌ Free-mode persistence failed:", e.message);
    return res.status(503).json({ error: "Free-mode state could not be durably saved. Please retry." });
  }
  res.json({ success: true, freeMode: enabled, expiresAt: normalizedExpiry });
});

// ==================== BOT SERVER INVITES ====================
function safeInvite(value) {
  const v = String(value || "").trim();
  return /^https:\/\/(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]+$/.test(v) ? v : null;
}
function getBotToken(botId) {
  const id = String(botId);
  if (id === "1") return process.env.BOT_TOKEN_1 || process.env.BOT_TOKEN || "";
  return process.env[`BOT_TOKEN_${id}`] || "";
}

// ==================== ADMIN API ====================

app.get("/api/admin/guilds", isAdmin, (req, res) => {
  res.json(readJSON(GUILDS_FILE, []));
});

app.post("/api/admin/guilds/update", requireInternalSecret, async (req, res) => {
  const { guilds, botId, botName, clientId, avatar } = req.body || {};
  const safeAvatar = typeof avatar === "string" && /^https:\/\/cdn\.discordapp\.com\//.test(avatar) ? avatar : null;
  if (!guilds || !Array.isArray(guilds)) return res.status(400).json({ error: "Invalid guilds data" });

  const id = String(botId || "1");
  const stats = readBotStats();
  const prevInvites = new Map(((stats[id] && stats[id].guilds) || []).map((g) => [String(g.id), g.invite]));
  stats[id] = {
    guildCount: guilds.length,
    guilds: guilds.map((g) => ({
      id: g.id,
      name: g.name,
      memberCount: g.memberCount || 0,
      invite: safeInvite(g.invite) || safeInvite(prevInvites.get(String(g.id))),
    })),
    botName: botName || null,
    clientId: clientId || null,
    avatar: safeAvatar || (stats[id] && stats[id].avatar) || null,
    updatedAt: new Date().toISOString(),
  };
  await writeBotStats(stats);

  // Keep a merged list for homepage stats (unique guild ids)
  const merged = new Map();
  for (const entry of Object.values(stats)) {
    if (!entry || !Array.isArray(entry.guilds)) continue;
    for (const g of entry.guilds) {
      if (g && g.id) merged.set(String(g.id), g);
    }
  }
  await writeJSON(GUILDS_FILE, Array.from(merged.values()));

  console.log(`Bot ${id} guilds updated: ${guilds.length}`);
  res.json({ success: true, botId: id, guildCount: guilds.length });
});

app.post("/api/admin/guilds/:botId/:guildId/invite", isAdmin, async (req, res) => {
  const botId = String(req.params.botId);
  const guildId = String(req.params.guildId);
  if (!/^\d{1,3}$/.test(botId) || !/^\d{5,25}$/.test(guildId)) return res.status(400).json({ error: "Invalid bot or server id." });

  const stats = readBotStats();
  const entry = stats[botId];
  const guild = entry && Array.isArray(entry.guilds) ? entry.guilds.find((g) => String(g.id) === guildId) : null;
  if (!guild) return res.status(404).json({ error: "That bot has not reported this server." });
  if (safeInvite(guild.invite)) return res.json({ success: true, invite: guild.invite });

  const token = getBotToken(botId);
  if (!token) return res.status(400).json({ error: `No bot token is set on the website for bot ${botId} (add BOT_TOKEN_${botId}).` });
  const headers = { Authorization: `Bot ${token}` };

  try {
    const chRes = await axios.get(`https://discord.com/api/v10/guilds/${guildId}/channels`, { headers, timeout: 10000 });
    const channels = (Array.isArray(chRes.data) ? chRes.data : [])
      .filter((c) => c.type === 0 || c.type === 5)
      .sort((a, b) => (a.position || 0) - (b.position || 0))
      .slice(0, 5);
    let code = null;
    for (const ch of channels) {
      try {
        const inv = await axios.post(`https://discord.com/api/v10/channels/${ch.id}/invites`, { max_age: 0, max_uses: 0, unique: false }, { headers, timeout: 10000 });
        if (inv.data && inv.data.code) { code = inv.data.code; break; }
      } catch (e) { /* try next channel */ }
    }
    if (!code) return res.status(502).json({ error: "The bot could not create an invite. Give it the Create Invite permission in that server." });

    // re-read so we do not overwrite a bot update that landed while we were calling Discord
    const fresh = readBotStats();
    const freshGuild = fresh[botId] && Array.isArray(fresh[botId].guilds) ? fresh[botId].guilds.find((g) => String(g.id) === guildId) : null;
    const invite = `https://discord.gg/${code}`;
    if (freshGuild) { freshGuild.invite = invite; await writeBotStats(fresh); }
    return res.json({ success: true, invite });
  } catch (err) {
    const status = err.response && err.response.status;
    console.warn(`Invite for guild ${guildId} (bot ${botId}) failed:`, status || err.message);
    const msg = status === 403 || status === 404 ? "The bot cannot see that server any more, or lacks permission." : "Could not reach Discord. Try again.";
    return res.status(502).json({ error: msg });
  }
});

app.get("/api/admin/scripts", isAdmin, (req, res) => {
  const db = readDB();
  res.json(db.map(script => {
    const filepath = path.join(SCRIPTS_DIR, script.filename);
    return { ...script, source: readScriptSource(script) };
  }));
});

app.get("/api/admin/users/scripts", isAdmin, (req, res) => {
  const db = readDB();
  const grouped = {};
  for (const s of db) {
    if (!grouped[s.ownerId]) {
      grouped[s.ownerId] = { ownerId: s.ownerId, ownerUsername: s.ownerUsername, scripts: [] };
    }
    grouped[s.ownerId].scripts.push({
      id: s.id, name: s.name, enabled: s.enabled,
      createdAt: s.createdAt, updatedAt: s.updatedAt,
    });
  }
  res.json(Object.values(grouped));
});

app.get("/api/admin/premium", isAdmin, (req, res) => {
  res.json(readPremium());
});

app.get("/api/admin/premiumkeys", isAdmin, (req, res) => {
  res.json(readPremiumKeys());
});

// ==================== PUBLIC PAGES ====================

app.get("/", (req, res) => {
  const db = readDB();
  const base = getBaseUrl(req);
  const user = req.session && req.session.user;
  const nScripts = db.length;
  const nUsers = new Set(db.map((s) => s.ownerId)).size;
  const nKeys = readKeys().length;
  const nGuilds = readJSON(GUILDS_FILE, []).length;

  const body = `
<main class="wrap hm">
<div class="ticker" aria-hidden="true"><div class="ticker-track"><span>NEW ENGINES LIVE: VORTEX SPIRAL &nbsp;•&nbsp; ECLIPSE VEIL &nbsp;•&nbsp; PRISM CASCADE &nbsp;•&nbsp; NEW: VALUTMOR CODE · AI CODE GENERATOR &nbsp;•&nbsp; IRON SHROUD &nbsp;•&nbsp; PHANTOM CHAIN &nbsp;•&nbsp; ONYX LATTICE &nbsp;•&nbsp; HELIX CIPHER &nbsp;•&nbsp; QUASAR DRIFT &nbsp;•&nbsp; OBSIDIAN VAULT &nbsp;•&nbsp; NEBULA SPLIT &nbsp;•&nbsp; VOID GLASS &nbsp;•&nbsp; KEYS · HWID LOCK · DISCORD DELIVERY &nbsp;•&nbsp; </span><span>NEW ENGINES LIVE: VORTEX SPIRAL &nbsp;•&nbsp; ECLIPSE VEIL &nbsp;•&nbsp; PRISM CASCADE &nbsp;•&nbsp; NEW: VALUTMOR CODE · AI CODE GENERATOR &nbsp;•&nbsp; IRON SHROUD &nbsp;•&nbsp; PHANTOM CHAIN &nbsp;•&nbsp; ONYX LATTICE &nbsp;•&nbsp; HELIX CIPHER &nbsp;•&nbsp; QUASAR DRIFT &nbsp;•&nbsp; OBSIDIAN VAULT &nbsp;•&nbsp; NEBULA SPLIT &nbsp;•&nbsp; VOID GLASS &nbsp;•&nbsp; KEYS · HWID LOCK · DISCORD DELIVERY &nbsp;•&nbsp; </span></div></div>
  <section class="v3-hero">
    <div class="v3-hero-l">
      <div class="sticker">NEW ENGINES LIVE</div>
      <div class="hm-kicker">VALUTMOR · Lua Protection Workspace</div>
      ${user ? `<div class="welcome-back">Welcome back, <b>${escapeHtml(user.username)}</b></div>` : ""}
      <h1 class="hm-title">Ship Lua scripts.<br><em>Keep the source yours.</em></h1>
      <p class="hm-lead">Encrypted source storage, device-bound keys, Discord delivery and a protection lab that tells you what to fix before you ship.</p>
      <div class="hm-cta">
        <a class="btn btn-gold" href="${user ? "/dashboard" : "/login"}">${user ? "Open dashboard" : "Get started free"}</a>
        <a class="btn btn-discord" href="${BOT_INVITE}" target="_blank" rel="noopener">Invite bot</a>
      </div>
    </div>

  </section>
<section class="v3-strip">
    <div><b>${nScripts}</b><span>scripts protected</span></div>
    <div><b>${nUsers}</b><span>developers</span></div>
    <div><b>${nKeys}</b><span>keys issued</span></div>
    <div><b>${nGuilds}</b><span>Discord servers</span></div>
  </section>

  <section class="section engines-sec">
    <div class="hm-kicker">THE ENGINES</div>
    <h2 class="hm-h2">Eleven engines to seal a script.</h2>
    <div class="engines-row">
      <div class="engine-card"><span class="engine-tag">V1.8.0 ENGINE</span><h3>Vortex Spiral</h3><p>Bytes wind into rings of 48; each ring spins on a hidden rotation, then every byte seals with an XOR key and additive drift keyed to its original position.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.8.0 ENGINE</span><h3>Eclipse Veil</h3><p>Every real byte hides on the even lane between random decoy bytes. The loader reads only the even lane; the odd lane is pure noise.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.8.0 ENGINE</span><h3>Prism Cascade</h3><p>Every byte is bit-rotated by a hidden amount from a 32-byte key, then masked by a second key lane. Pure arithmetic, no bit library needed.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.5.0 ENGINE</span><h3>Obsidian Vault</h3><p>Dual-layer seal: a fixed-key XOR table locked under a rolling additive cipher, chunked into base64 pieces. Small builds, fast startup.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.5.0 ENGINE</span><h3>Nebula Split</h3><p>Your script is cut into random-size shards, every shard sealed with its own cipher, then shuffled. No two builds come out the same.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.5.0 ENGINE</span><h3>Void Glass</h3><p>A numeric byte vault with randomized decoy cells between real bytes and shuffled slots. A raw dump reads as pure noise.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.7.0 ENGINE</span><h3>Iron Shroud</h3><p>Every 64-byte block carries its own XOR key under a rolling multiplicative cipher, padded with random decoy bytes. Raw dumps read as junk.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.7.0 ENGINE</span><h3>Phantom Chain</h3><p>Each byte locks to the one before it with a rolling key and the chunks ship shuffled. Cut one link and the chain collapses.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.7.0 ENGINE</span><h3>Onyx Lattice</h3><p>A shuffled 256-entry substitution box rotates on a hidden key per 64-byte block, over a parity-split dual-cipher stream. Two ciphers, one lattice.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.7.0 ENGINE</span><h3>Helix Cipher</h3><p>Each 32-byte block is wound on a hidden stride, then sealed with a rolling XOR keystream and additive drift. Unwind it without the key and you get noise.</p></div>
      <div class="engine-card"><span class="engine-tag">V1.7.0 ENGINE</span><h3>Quasar Drift</h3><p>Four alternating affine ciphers drift across the script while random decoy streams pad both ends. The payload hides inside a bigger lie.</p></div>
    </div>
  </section>

  <section class="console-sec">
    <div class="console-grid">
      <div class="term" aria-label="Example loader session">
        <div class="term-bar"><s></s><s></s><s></s><span>LAB / DELIVERY TRACE</span></div>
        <div class="term-body">
          <span class="ln"><span class="c">-- buyer-side loader</span></span>
          <span class="ln"><span class="k">script_key</span> = <span class="s">"YOUR_KEY"</span></span>
          <span class="ln"><span class="k">loadstring</span>(game:<span class="k">HttpGet</span>(<span class="s">"${escapeHtml(base)}/api/loader/3fa9…e1.lua"</span>))()</span>
          <span class="ln"><span class="c">-- VALUTMOR verification pipeline</span></span>
          <span class="ln"><span class="ok">✓</span> key valid, not expired</span>
          <span class="ln"><span class="ok">✓</span> HWID matches the bound device</span>
          <span class="ln"><span class="ok">✓</span> source delivered, webhook sent</span>
        </div>
      </div>
      <div class="console-stats">
        <div><b>${nScripts}</b><span>scripts protected</span></div>
        <div><b>${nUsers}</b><span>developers</span></div>
        <div><b>${nKeys}</b><span>keys issued</span></div>
        <div><b>${nGuilds}</b><span>Discord servers</span></div>
      </div>
    </div>
  </section>



  <section class="section">
    <div class="hm-kicker" style="margin-bottom:10px">HOW IT RUNS</div>
    <h2 class="hm-h2">From upload to first sale</h2>
    <div class="v3-steps" style="margin-top:26px">
      <div><i>1</i><div><h3>Upload your script</h3><p>Log in with Discord and paste or upload your .lua file. Free accounts can protect ${SCRIPT_LIMIT.free} scripts.</p></div></div>
      <div><i>2</i><div><h3>Set up your server</h3><p>Invite the bot, run <span class="mono">/setpanel</span>, then whitelist buyers or generate keys.</p></div></div>
      <div><i>3</i><div><h3>Buyers run the loader</h3><p>They press Get Script on the panel, run the loader, and the key and device checks happen automatically.</p></div></div>
    </div>
  </section>

  <section class="section" id="features">
    <div class="hm-kicker" style="margin-bottom:10px">THE STACK</div>
    <h2 class="hm-h2">Everything a script seller needs, nothing they don't.</h2>
    <p class="hm-sub">Upload once on the web, then sell and support from your Discord server.</p>
    <div class="v3-spec">
      <div><i>01</i><div><h3>Source stays on the server</h3><p>Buyers load your script through a protected loader. They never get the raw file.</p></div></div>
      <div><i>02</i><div><h3>Keys and HWID lock</h3><p>Every key binds to the first device that uses it. Wrong device, expired key, or no key and the player is kicked.</p></div></div>
      <div><i>03</i><div><h3>Discord control panel</h3><p>Post a panel with Redeem Key, Get Script, Get Role, Reset HWID and Stats buttons. Whitelist users or whole roles with a slash command.</p></div></div>
      <div><i>04</i><div><h3>Execution webhooks</h3><p>Get a Discord message every time your script runs: who, which key, which device.</p></div></div>
      <div><i>05</i><div><h3>Blacklists and free mode</h3><p>Block abusers in one command. Premium can also blacklist roles or open a script to everyone for a launch.</p></div></div>
      <div><i>06</i><div><h3>Self-service HWID reset</h3><p>Buyers reset their own device with a cooldown, so you stop answering the same ticket. Every reset is logged, rate-limited and visible in your dashboard.</p></div></div>
    </div>
  </section>


  <section class="v3-band">
    <div><h2>VALUTMOR Code is live</h2><p>Describe what you need, get complete working code. A chain of AI providers rotates automatically when one is busy.</p></div>
    <a class="btn btn-gold" href="/codegen">Open the code generator</a>
  </section>

  <section class="v3-band">
    <div><h2>Need more room?</h2><p>Premium gives you ${SCRIPT_LIMIT.premium} scripts, ${10} panels, free mode and more. Redeem a key in seconds.</p></div>
    <a class="btn btn-gold" href="/redeem">Redeem a key</a>
  </section>

</main>`;

  res.send(page({ req, title: "THE LAB — Lua Protection System", active: "home", body }));
});


app.get("/api/engines", (req, res) => {
  res.json({
    version: "1.14.1",
    count: Object.keys(OBF_MODES).length,
    engines: Object.values(OBF_MODES).map((m) => ({ id: m.id, name: m.name, desc: m.desc })),
  });
});

app.get("/api/status", (req, res) => {
  try {
    const db = readDB();
    res.json({
      version: "1.14.1",
      ts: new Date().toISOString(),
      uptime_seconds: Math.floor(process.uptime()),
      scripts: db.length,
      developers: new Set(db.map((s) => s.ownerId)).size,
      keys: readKeys().length,
      discordServers: readJSON(GUILDS_FILE, []).length,
      engines: Object.keys(OBF_MODES).length,
    });
  } catch (e) {
    res.status(500).json({ error: "status_unavailable" });
  }
});

app.get("/updates", (req, res) => {
  const releases = [
    {
      version: "1.14.1",
      label: "IPA BRANDING \u00b7 @everyone",
      items: [
        "New on the IPA Installer: a Brand button on every hosted IPA. Set a custom app name and swap the app icon, and the IPA is rebuilt with your branding.",
        "The name change rewrites the app's own Info.plist (binary or XML), so the new name shows under the icon after install.",
        "The icon swap replaces the icon PNG files the app declares. If an IPA packs its icons inside an asset catalog they can't be swapped, and the page tells you so.",
        "Branded IPAs download branded by default with the original one click away; the iPhone install link uses the branded copy.",
        "Upload fixes: the file picker no longer hides .ipa files, and error messages now say what actually went wrong.",
        "Honest note: rebranding breaks an IPA's code signature, so a signed app can refuse to install after rebranding. Unsigned ones are unaffected.",
        "Upload got one step: click the big Upload & host box, pick your .ipa, and it hosts itself the moment you choose it. You can drag the file onto the box too.",
        "The workspace tab picker got bigger and now wraps onto extra rows instead of cutting tabs off the edge, on desktop and phones.",
        "IPA downloads start faster: the server now loads only the one file you asked for instead of both copies, and if nothing changed your browser reuses the copy it already has instead of downloading it again.",
        "Mobile menu fix: the slide-out menu is solid now, so the page no longer shows through it, the page dims behind it while it is open, and tapping outside the menu closes it.",
        "Uploads register instantly: the IPA shows in the hosted list the moment the upload starts (with an uploading badge until the bytes land), and the progress line now shows live speed and time left.",
        "Uploads got fast: the file now goes up in several pieces at once instead of one slow stream, a dropped piece retries by itself, and the IPA still registers in the hosted list the moment you pick it.",
        "The upload size cap went from 120MB up to 1GB, so big IPAs are no longer refused.",
        "Public APIs now report version 1.14.1.",
      ],
    },

    {
      version: "1.11.0",
      label: "IPA INSTALLER \u00b7 @everyone",
      items: [
        "New tool: the IPA Installer tab. Give it an IPA file and VALUTMOR hosts it for you, stored in the site database so it survives redeploys.",
        "Every hosted IPA gets a Download button anyone can use.",
        "One-tap install on iPhone and iPad: an Install button opens Apple's own install prompt straight in Safari, built from the app's bundle ID and version.",
        "Each upload is scanned for the app's name, bundle ID and version out of the IPA's Info.plist so the install link is built correctly.",
        "Honest limit: installing needs Safari on an iPhone or iPad and an app signed with a profile the device trusts. Unsigned IPAs download fine but won't install; that's Apple's rule.",
        "Uploads and deletes are admin-only; downloads and installs are open to everyone.",
        "Public APIs now report version 1.11.0.",
      ],
    },

    {
      version: "1.9.1",
      label: "NO DISCORD REQUIRED \u00b7 @everyone",
      items: [
        "The big one: you no longer have to be in the VALUTMOR Discord server to use the site or the bot. Log in and run commands freely \u2014 joining stays an invitation, not a wall.",
        "/keydrop now drops Script Access keys only. The Premium and Ultra Premium options are off the command; Premium and Ultra keys still exist everywhere else (the redeem page and the owner key commands).",
        "The Join Servers tab and the dashboard join banner stay, reworded as an invitation: they now say joining is optional and list what the server gets you (support, updates, key drops).",
        "The join status on the Join Servers tab still shows live from your Discord login.",
        "Bot note: the Discord-membership gate removal on the bot applies after the next bot restart.",
        "Public APIs now report version 1.9.1.",
      ],
    },
    {
      version: "1.9.0",
      label: "JOIN SERVERS \u00b7 @everyone",
      items: [
        "New in the app: the Join Servers tab is live in your workspace \u2014 one of the first things you see after logging in.",
        "It shows the official VALUTMOR Discord server with a live member count and online count, pulled fresh from Discord every time you open the tab.",
        "One-tap join: not in the server yet? The page gives you the join button. Already in? You get a green Joined state and a note that the bot\u2019s full command set is unlocked for you.",
        "If your Discord login is older than the guilds check, the page says so and still hands you the join link; your next login verifies automatically.",
        "Second card on the tab: invite the VALUTMOR bot to your own server straight from the page.",
        "Dashboard upgrade: if you\u2019re logged in but not in the VALUTMOR server, a join banner sits at the top of your workspace until you join.",
        "New public endpoint GET /api/discord/servers returns the live server name, member count and online count.",
        "Public APIs now report version 1.9.0.",
      ],
    },
    {
      version: "1.8.0",
      label: "REALLY BIG UPDATE \u00b7 @everyone",
      items: [
        "The headline: VALUTMOR Code is live \u2014 a brand-new AI code generator at /codegen. Describe what you need, get complete working code with Copy and Download buttons.",
        "VALUTMOR Code runs a chain of AI providers (Gemini, then OpenRouter free models, then Groq) and rotates automatically when one is busy or out of quota.",
        "20 generations per minute per person, no login needed \u2014 open the page and type.",
        "Three new obfuscation engines land in the Protection Lab: Vortex Spiral, Eclipse Veil and Prism Cascade.",
        "Vortex Spiral: bytes wind into rings of 48, each ring spun by a hidden per-ring rotation, then sealed with an XOR key and additive drift keyed to each byte's original index.",
        "Eclipse Veil: every real byte hides on the even lane between random decoy bytes; the loader reads only the even lane under an XOR key and rolling additive drift.",
        "Prism Cascade: every byte is bit-rotated by a hidden amount from a 32-byte key, then XOR-masked with a second key lane. Pure arithmetic, no bit library.",
        "All three are portable Lua 5.1, run anywhere loadstring or load exists, and passed 54/54 round-trip tests across three consecutive runs before release.",
        "The Protection Lab engine dropdown includes all three new engines with fresh descriptions.",
        "Homepage engines section expanded to eleven cards and the ticker now names the new engines.",
        "Public API GET /api/engines now lists eleven engines with descriptions.",
      ],
    },
    {
      version: "1.7.0",
      label: "LATEST UPDATE \u00b7 @everyone",
      items: [
        "Five new obfuscation engines are live in the Protection Lab: Iron Shroud, Phantom Chain, Onyx Lattice, Helix Cipher and Quasar Drift.",
        "Iron Shroud: every 64-byte block carries its own XOR key under a multiplicative-rolling additive cipher, padded with random decoy bytes. A raw dump shows blocks full of junk.",
        "Phantom Chain: every byte locks to the byte before it with a rolling key, then the chunks ship shuffled. Cut one link and the whole chain collapses.",
        "Onyx Lattice: a shuffled 256-entry substitution box rotates on a hidden key per 64-byte block, over a parity-split dual-cipher stream.",
        "Helix Cipher: each 32-byte block is wound on a hidden stride, then sealed with a rolling XOR keystream and additive drift.",
        "Quasar Drift: four alternating affine ciphers drift across the script while random decoy streams pad both ends.",
        "All five are portable Lua 5.1, run on every executor that supports loadstring/load, and passed 30/30 round-trip tests before release.",
        "New public API: GET /api/engines lists every engine with descriptions, and GET /api/status returns the live system stats as JSON.",
        "The Protection Lab engine dropdown now includes all five new engines with fresh descriptions.",
        "Homepage engines section expanded to eight cards and the ticker now names all five new engines.",
        "Under the hood: internal key lookup API for the bot, release-notes pipeline, and stability fixes.",
      ],
    },
    {
      version: "1.6.0",
      label: "TOTAL UI REBUILD · @everyone",
      items: [
        "Every page rebuilt: the sidebar is gone on desktop — navigation is now a full-width top bar.",
        "New brutal-console design: hard edges, thick borders, offset block shadows, electric blue and cyan on near-black.",
        "Homepage: scrolling update ticker, rotated status stickers, bento feature grid and a horizontal 3-step flow.",
        "Giant outlined VALUTMOR wordmark in the footer.",
        "New type system: Archivo Black headlines, Space Mono labels.",
        "The three new engines from 1.5.0 stay live: Obsidian Vault, Nebula Split, Void Glass.",
      ],
    },
    {
      version: "1.5.0",
      label: "HUGE UPDATE · @everyone",
      items: [
        "Three new obfuscation engines are live in the Obfuscator dropdown: Obsidian Vault, Nebula Split and Void Glass.",
        "Obsidian Vault: dual-layer seal (fixed-key XOR table under a rolling additive cipher) with a small fast-startup shell.",
        "Nebula Split: your script is cut into random-size shards, every shard sealed with its own cipher, then shuffled. No two builds come out the same.",
        "Void Glass: a numeric byte vault with randomized decoy cells interleaved between real bytes and shuffled slots. A raw dump reads as pure noise without the index map.",
        "All three engines are portable Lua 5.1 and run on every executor that supports loadstring/load.",
        "Maintenance framework deployed so we can ship upgrades without you noticing the downtime.",
      ],
    },
    {
      version: "1.4.3",
      label: "PREVIOUS UPDATE · @everyone",
      items: [
        "Fresh workspace design: aurora backdrop, cleaner cards, sharper sidebar.",
        "Mobile tabs are now a floating pill dock that scrolls sideways, with custom icons.",
        "New Profile tab: your stats, staff roles, and notifications in one page.",
        "Every Premium and Ultra key now shows on Profile, with copy and share.",
        "Share API key with one account: they request, you verify, and only then it activates. Anyone else who tries that key is blocked and reported to you in Profile.",
        "Script license keys are listed masked, with a shortcut to reveal them."
      ]
    },
    {
      version: "1.3.3",
      label: "OLDER UPDATE · @everyone",
      items: [
        "New engine: XKingmor — our strongest VM yet, with opcode numbers mixed per build and layered byte keys. Premium and Ultra only; Free sees it locked and cannot use it, even through the API.",
        "V11/V12 FPS drop fixed — heavy scripts went from about 12 seconds to about 1.2 seconds.",
        "New Style UI, fully in English, back to the purple, white, and black theme.",
        "Engine picker now lives inside Protect as well, with Macro selection next to the Obfuscator tab.",
        "Bug fixes: HTML escaping on several pages, obfuscation configuration on save, and a 32-bit overflow in the session digest.",
        "Safer builds: unsupported or failed compiles are reported instead of silently falling back to a weaker engine.",
        "Improved V11 and V12 script compatibility.",
        "Fixed loader and script execution issues.",
        "Added support for more Luau syntax.",
        "Older Protect scripts may update automatically.",
        "Re-obfuscate old standalone files to get the fixes."
      ]
    }
  ];
  const body = `
<main class="wrap">
  <section class="page-head">
    <div class="badge free" style="margin-bottom:14px">VALUTMOR · RELEASE NOTES</div>
    <h1>VALUTMOR <em>updates</em></h1>
    <p>Release highlights for VALUTMOR 1.7.0 and 1.6.0.</p>
  </section>
  <section style="padding:22px 0 72px">
    ${releases.map((release, index) => `
      <article class="workspace-panel update-card" aria-labelledby="release-${escapeHtml(release.version)}">
        <div class="panel-kicker">${escapeHtml(release.label)}</div>
        <h2 id="release-${escapeHtml(release.version)}">VALUTMOR ${escapeHtml(release.version)}</h2>
        <ul class="update-list">
          ${release.items.map(item => `<li>${escapeHtml(item)}</li>`).join("")}
        </ul>
      </article>`).join("")}
  </section>

</main>`;
  res.send(page({ req, title: "VALUTMOR Updates", active: "updates", body }));
});

app.get("/redeem", requireAuth, (req, res) => {
  const user = req.session.user;
  const userId = String(user.id);
  const csrfToken = getCsrfToken(req);
  const prem = isPremium(userId);
  const entry = readPremium()[userId];
  const planRow = prem
    ? (entry && entry.expiry ? `Premium until ${fmtDate(entry.expiry)}` : "Premium (lifetime)")
    : (entry && entry.expiry ? `Expired on ${fmtDate(entry.expiry)}` : "Free");

  const body = `
<main class="wrap center"><div class="card">
  <h1>Redeem Premium key</h1>
  <p>Enter the key you received from VALUTMOR staff. Duration is added to your account right away.</p>
  <div class="kv">
    <div><span>Account</span><b>${escapeHtml(user.username)}</b></div>
    <div><span>Current plan</span><b>${escapeHtml(planRow)}</b></div>
    <div><span>Script slots</span><b>${scriptLimitFor(userId)}</b></div>
  </div>
  <div class="stack">
    <input id="rk" class="mono" placeholder="VALUTMOR-XXXXXX-XXXXXX-XXXXXX" autocomplete="off" spellcheck="false">
    <button class="btn btn-gold btn-block" id="rb" onclick="redeem()">Redeem key</button>
    
  </div>
</div></main>`;

  const script = `
var REDEEM_CSRF=${JSON.stringify(csrfToken)};
$('rk').addEventListener('keydown',function(e){if(e.key==='Enter')redeem();});
async function redeem(){
  var key=$('rk').value.trim();
  if(!key){toast('Enter your Premium key','err');return;}
  var b=$('rb');b.disabled=true;b.textContent='Redeeming...';
  try{
    var r=await fetch('/api/premium/redeem',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':REDEEM_CSRF},body:JSON.stringify({key:key})});
    var d=await r.json();
    if(!r.ok){toast(d.error||'Redeem failed','err');b.disabled=false;b.textContent='Redeem key';return;}
    if(d.pendingShare){toast('Request sent to the key owner. Access starts only after approval.','ok');setTimeout(function(){location.href='/profile';},1200);return;}
    if(d.shareApproved){toast('Approved shared access is active.','ok');setTimeout(function(){location.href='/dashboard';},1200);return;}
    var planName=d.plan==='ultra'?'Ultra Premium':'Premium';
    toast(d.lifetime?(planName+' activated: lifetime'):(planName+' activated until '+d.expiry.slice(0,10)),'ok');
    setTimeout(function(){location.href='/dashboard';},1400);
  }catch(e){toast('Server error','err');b.disabled=false;b.textContent='Redeem key';}
}`;
  res.send(page({ req, title: "THE LAB — Redeem Premium", active: "redeem", body, script, bare: true }));
});

const profileRevealBuckets = new Map();
function allowProfileReveal(userId) {
  const now = Date.now();
  const id = String(userId);
  let bucket = profileRevealBuckets.get(id);
  if (!bucket || now >= bucket.resetAt) bucket = { count: 0, resetAt: now + 10 * 60 * 1000 };
  if (bucket.count >= 40) {
    profileRevealBuckets.set(id, bucket);
    return false;
  }
  bucket.count++;
  profileRevealBuckets.set(id, bucket);
  return true;
}
function parseShareAttempts(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { value = []; }
  }
  return Array.isArray(value) ? value : [];
}

app.get("/profile", requireAuth, async (req, res) => {
  const user = req.session.user;
  const userId = String(user.id);
  const csrfToken = getCsrfToken(req);
  const allScripts = readDB();
  const ownedScripts = allScripts.filter((script) => String(script.ownerId) === userId);
  const premiumKeys = readPremiumKeys().filter((entry) => String(entry.redeemedBy || "") === userId && typeof entry.key === "string");
  const licenseKeys = readKeys().filter((entry) => String(entry.userId || "") === userId && typeof entry.key === "string");
  const planEntry = getPlanEntry(userId);
  const currentPlan = getUserPlan(userId) || "free";
  let shareRows = [];
  try {
    const shares = await pool.query(
      `SELECT key_hash, recipient_discord_id, recipient_username, plan, status, expires_at, requested_at, decided_at, blocked_attempts
         FROM premium_key_shares WHERE owner_discord_id = $1 ORDER BY requested_at DESC LIMIT 100`,
      [userId]
    );
    shareRows = shares.rows.map((row) => ({ ...row, blocked_attempts: parseShareAttempts(row.blocked_attempts) }));
  } catch (err) {
    console.warn("Profile share notices could not be loaded:", err.message);
  }
  const sharesByHash = new Map(shareRows.map((row) => [String(row.key_hash), row]));
  const roleTags = [
    isAdminId(userId) ? `<span class="profile-role staff">Staff / Admin</span>` : "",
    currentPlan !== "free" ? `<span class="profile-role plan">${escapeHtml(currentPlan === "ultra" ? "Ultra Buyer" : "Buyer")}</span>` : `<span class="profile-role">Free</span>`,
    `<span class="profile-role">Discord verified</span>`,
  ].filter(Boolean).join("");
  const planText = planEntry
    ? `${currentPlan === "ultra" ? "Ultra Buyer" : "Buyer"}${planEntry.expiry ? ` · until ${fmtDate(planEntry.expiry)}` : " · lifetime"}`
    : "Free plan";

  const premiumKeyCards = premiumKeys.map((entry) => {
    const fingerprint = premiumKeyHash(entry.key);
    const mask = maskCredential(entry.key);
    const plan = String(entry.plan || "premium").toLowerCase() === "ultra" ? "Ultra" : "Premium";
    const share = sharesByHash.get(fingerprint);
    const shareStatus = !share ? "Not shared" : share.status === "pending"
      ? `Request pending from ${String(share.recipient_username || "Discord user")} (${String(share.recipient_discord_id)})`
      : share.status === "approved"
        ? `Shared with ${String(share.recipient_username || "Discord user")} (${String(share.recipient_discord_id)})`
        : `Share ${String(share.status)}${share.blocked_attempts.length ? ` · ${share.blocked_attempts.length} blocked attempt${share.blocked_attempts.length === 1 ? "" : "s"} logged` : ""}`;
    const expiresAt = resolvePremiumShareExpiry(entry, readPremium()[userId]);
    const expiresText = expiresAt ? `Share window ends ${fmtDate(expiresAt)}` : "Lifetime share window";
    return `<article class="profile-key-card">
      <div class="profile-key-meta"><div class="profile-key-title">${plan} plan key</div>
        <div class="profile-key-sub">Redeemed ${escapeHtml(entry.redeemedAt ? fmtDate(entry.redeemedAt) : "date unavailable")} · ${escapeHtml(expiresText)}<br>${escapeHtml(shareStatus)}</div>
        <code class="profile-key-value" id="profile-key-${fingerprint}" data-masked="${escapeHtml(mask)}">${escapeHtml(mask)}</code>
      </div>
      <div class="profile-key-actions">
        <button class="btn btn-ghost btn-sm" type="button" onclick="revealProfileKey('premium','${fingerprint}',this)">Reveal</button>
        <button class="btn btn-ghost btn-sm" type="button" onclick="copyProfileKey('premium','${fingerprint}')">Copy</button>
        <button class="btn btn-gold btn-sm" type="button" onclick="copyPremiumForShare('${fingerprint}')">Share</button>
      </div>
    </article>`;
  }).join("");

  const licenseCards = licenseKeys.map((entry) => {
    const fingerprint = licenseKeyFingerprint(entry.scriptId, entry.key);
    const mask = maskCredential(entry.key);
    const script = allScripts.find((item) => String(item.id) === String(entry.scriptId));
    const expiryText = entry.expiry ? `Expires ${fmtDate(entry.expiry)}` : "No expiry recorded";
    const hwidText = entry.hwid ? "Device bound" : "Not yet device-bound";
    return `<article class="profile-key-card">
      <div class="profile-key-meta"><div class="profile-key-title">${escapeHtml(script?.name || "Script license")}</div>
        <div class="profile-key-sub">${escapeHtml(expiryText)} · ${escapeHtml(hwidText)}</div>
        <code class="profile-key-value" id="profile-key-${fingerprint}" data-masked="${escapeHtml(mask)}">${escapeHtml(mask)}</code>
      </div>
      <div class="profile-key-actions">
        <button class="btn btn-ghost btn-sm" type="button" onclick="revealProfileKey('license','${fingerprint}',this)">Reveal</button>
        <button class="btn btn-ghost btn-sm" type="button" onclick="copyProfileKey('license','${fingerprint}')">Copy</button>
      </div>
    </article>`;
  }).join("");

  const notificationCards = shareRows.flatMap((share) => {
    const keyHash = String(share.key_hash);
    const username = escapeHtml(share.recipient_username || "Discord user");
    const recipientId = escapeHtml(share.recipient_discord_id);
    const cards = [];
    if (share.status === "pending") {
      cards.push(`<div class="profile-notice"><span class="profile-notice-mark">?</span><div><strong>${escapeHtml(String(share.plan).toUpperCase())} access request</strong>${username} · Discord ID ${recipientId} · requested ${escapeHtml(fmtDate(share.requested_at))}<div class="profile-key-actions" style="margin-top:10px"><button class="btn btn-gold btn-sm" type="button" onclick="managePremiumShare('${keyHash}','approve')">Approve</button><button class="btn btn-ghost btn-sm" type="button" onclick="managePremiumShare('${keyHash}','deny')">Deny</button></div></div></div>`);
    } else if (share.status === "approved") {
      cards.push(`<div class="profile-notice"><span class="profile-notice-mark">✓</span><div><strong>Shared access is active</strong>${username} · Discord ID ${recipientId}${share.expires_at ? ` · ends ${escapeHtml(fmtDate(share.expires_at))}` : " · lifetime"}<div class="profile-key-actions" style="margin-top:10px"><button class="btn btn-ghost btn-sm" type="button" onclick="managePremiumShare('${keyHash}','revoke')">Revoke access</button></div></div></div>`);
    }
    for (const attempt of share.blocked_attempts.slice(-5).reverse()) {
      cards.push(`<div class="profile-notice"><span class="profile-notice-mark">!</span><div><strong>Blocked key-share attempt</strong>${escapeHtml(attempt.username || "Discord user")} · Discord ID ${escapeHtml(attempt.discordId || "unknown")} · ${escapeHtml(fmtDate(attempt.attemptedAt))}. No access was activated.</div></div>`);
    }
    return cards;
  }).join("");

  const body = `<main class="wrap" style="padding-bottom:42px">
    <header class="workspace-panel profile-heading"><div><div class="panel-kicker">ACCOUNT / PROFILE</div><h1>${escapeHtml(user.username)}<span style="color:#a991ff">.</span></h1><p>Account stats, access keys, roles, and security activity tied to your signed-in Discord account.</p><div class="profile-role-list">${roleTags}</div></div><a class="btn btn-ghost btn-sm" href="/dashboard">Open workspace</a></header>
    <section class="stats" aria-label="Profile stats">
      <div class="stat"><b>${escapeHtml(planText)}</b><span>Current plan</span></div>
      <div class="stat"><b>${ownedScripts.length}</b><span>Scripts owned</span></div>
      <div class="stat"><b>${licenseKeys.length}</b><span>License keys assigned to you</span></div>
      <div class="stat"><b>${premiumKeys.length}</b><span>Redeemed Premium/Ultra keys</span></div>
    </section>
    <section class="profile-section" aria-labelledby="profile-notices-title"><div class="profile-section-title"><h2 id="profile-notices-title">Notifications &amp; access requests</h2><span>${notificationCards ? "Recent activity" : "Inbox"}</span></div>
      <div class="profile-key-list">${notificationCards || `<div class="profile-empty">No recent access requests or security notices.</div>`}</div>
    </section>
    <section class="profile-section" aria-labelledby="profile-premium-title"><div class="profile-section-title"><h2 id="profile-premium-title">Premium &amp; Ultra keys</h2><span>Masked by default</span></div>
      <div class="profile-notice" style="margin-bottom:11px"><span class="profile-notice-mark">i</span><div><strong>Share safely</strong>Share copies the selected redeemed plan key. The recipient must sign in and submit it; access remains off until you approve their Discord account here. The key is not a script-loader license.</div></div>
      <div class="profile-key-list">${premiumKeyCards || `<div class="profile-empty">No redeemed Premium or Ultra keys are linked to this account.</div>`}</div>
    </section>
    <section class="profile-section" aria-labelledby="profile-license-title"><div class="profile-section-title"><h2 id="profile-license-title">Script license keys</h2><span>Assigned to your Discord account</span></div>
      <div class="profile-key-list">${licenseCards || `<div class="profile-empty">No script license keys are assigned to this Discord account.</div>`}</div>
    </section>
  </main>`;
  const script = `window.VALUTMOR_PROFILE_CSRF=${JSON.stringify(csrfToken)};var profileScript=document.createElement('script');profileScript.src='/profile.js';document.body.appendChild(profileScript);`;
  res.set("Cache-Control", "no-store, private");
  res.send(page({ req, title: "VALUTMOR — Profile", active: "profile", body, script, workspace: true }));
});

app.get("/api/profile/premium-keys/:fingerprint/reveal", requireAuth, (req, res) => {
  res.set("Cache-Control", "no-store, private").set("Pragma", "no-cache");
  const userId = String(req.session.user.id);
  if (!allowProfileReveal(userId)) return res.status(429).json({ error: "Reveal limit reached. Try again later." });
  const fingerprint = String(req.params.fingerprint || "");
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) return res.status(404).json({ error: "Key not found." });
  const entry = readPremiumKeys().find((item) => String(item.redeemedBy || "") === userId && premiumKeyHash(item.key) === fingerprint);
  if (!entry) return res.status(404).json({ error: "Key not found." });
  console.info(`Profile premium key revealed by ${userId} (${fingerprint.slice(0, 12)})`);
  return res.json({ key: entry.key });
});

app.get("/api/profile/license-keys/:fingerprint/reveal", requireAuth, (req, res) => {
  res.set("Cache-Control", "no-store, private").set("Pragma", "no-cache");
  const userId = String(req.session.user.id);
  if (!allowProfileReveal(userId)) return res.status(429).json({ error: "Reveal limit reached. Try again later." });
  const fingerprint = String(req.params.fingerprint || "");
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) return res.status(404).json({ error: "Key not found." });
  const entry = readKeys().find((item) => String(item.userId || "") === userId && licenseKeyFingerprint(item.scriptId, item.key) === fingerprint);
  if (!entry) return res.status(404).json({ error: "Key not found." });
  console.info(`Profile script key revealed by ${userId} (${fingerprint.slice(0, 12)})`);
  return res.json({ key: entry.key });
});

// ==================== DASHBOARD ====================


// ==================== STANDALONE OBF TOOL ====================
app.get("/obf", requireAuth, (req, res) => {
  const userId = String(req.session.user.id);
  const premium = isPremium(userId);
  const ultra = isUltra(userId);
  const limit = obfLimitFor(userId);
  const used = getObfUsed(userId);
  const left = ultra ? 999999 : Math.max(0, limit - used);
  const limitLabel = ultra ? "∞" : String(limit);
  const luraphReady = Boolean(process.env.LURAPH_API_KEY);
  const luraphOn = isLuraphEnabled();
  const leftLabel = ultra ? "∞" : String(left);

  const obfEngineOptions = Object.values(OBF_MODES).filter((engine) => engine.id !== "luraph" || (luraphOn && premium)).map((engine) => {
    const selected = engine.id === "lubmour" ? " selected" : "";
    let label = engine.id === "lubmour" ? `${engine.name} (default)` : engine.name;
    let disabled = "";
    if (engine.id === "luraph" && !luraphReady) { label += " \u00b7 unavailable"; disabled = " disabled"; }
    return `<option value="${escapeHtml(engine.id)}"${selected}${disabled}>${escapeHtml(label)}</option>`;
  }).join("");
  const obfModeDescriptions = JSON.stringify(Object.fromEntries(
    Object.values(OBF_MODES).map((engine) => [engine.id, engine.desc])
  )).replace(/</g, "\\u003c");

  res.send(page({
    req,
    title: "LUBMOUR OBF • Lua Protection",
    active: "obf",
    body: `
<main class="wrap" style="padding:40px 0 60px">
  <div class="h-row"><h2>LUBMOUR OBF</h2><div class="ln"></div></div>
  <p style="color:var(--mute);margin-bottom:20px;max-width:640px">
    Paste or upload a Lua script, run LUBMOUR OBF, and download the result.
    This is a standalone tool — separate from Discord protect / panels.
  </p>

  <div class="stats" style="margin-bottom:24px">
    <div class="stat"><b>${used}/${limitLabel}</b><span>OBF used</span></div>
    <div class="stat"><b>${leftLabel}</b><span>Remaining</span></div>
    <div class="stat"><b>${ultra ? "Ultra Buyer" : premium ? "Buyer" : "Free"}</b><span>Free ${OBF_LIMIT.free} · Premium ${OBF_LIMIT.premium} · Ultra ∞</span></div>
  </div>

  ${!ultra && left <= 0 ? `<div class="alert" style="margin-bottom:16px;padding:14px 16px;border:1px solid rgba(255,107,94,.4);border-radius:12px;background:rgba(255,107,94,.08)">
    <b>Quota reached.</b> Free: ${OBF_LIMIT.free} · Premium: ${OBF_LIMIT.premium} · Ultra: unlimited.
    ${!premium ? '<a class="btn btn-gold btn-sm" href="/redeem" style="margin-left:10px">Redeem Premium</a>' : ""}
  </div>` : ""}

  <section class="form">
    <input id="obfName" placeholder="Output filename (optional) e.g. myhub_obf" value="script_obf">
    <label class="l" for="obfProfile" style="margin-top:12px">Protection profile</label>
    <select id="obfProfile" style="width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--panel);color:var(--ink);font:inherit;margin-bottom:8px">
      <option value="balanced" selected>Balanced — LUBMOUR OBF, up to 2 passes</option>
      <option value="fortress">Fortress — LUBMOUR OBF, up to 3 passes when size caps allow</option>
      <option value="compatibility">Compatibility — portable Luau / Lua 5.1 delivery</option>
    </select>
    <label class="l" for="obfMode" style="margin-top:12px">Engine mode</label>
    <select id="obfMode" style="width:100%;padding:12px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--panel);color:var(--ink);font:inherit;margin-bottom:8px">
      ${obfEngineOptions}
    </select>
    <p id="obfModeDesc" style="color:var(--mute);font-size:13px;margin:0 0 14px">${escapeHtml(OBF_MODES.lubmour.desc)}</p>
    ${luraphOn && premium && !luraphReady ? `<p style="color:var(--amber);font-size:12.5px;margin:-6px 0 14px">Luraph cloud needs the LURAPH_API_KEY environment variable on this server (your key lives at lura.ph/dashboard/account). Add it in your host, and this mode lights up.</p>` : ""}
    <p style="color:var(--mute2);font-size:12px;margin:-8px 0 16px">LUBMOUR OBF layers randomized loaders; extra passes trade larger output and slower startup for more analysis work. It is not full bytecode virtualization, encryption, or a guarantee against source recovery. Test in the target runtime, which must allow loadstring or load.</p>
    <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center;margin:2px 0 12px">
      <label style="display:flex;gap:8px;align-items:center;font-size:13px"><input id="runtimeIntegrity" type="checkbox" checked style="width:17px;height:17px;accent-color:var(--gold)"> Runtime integrity</label>
      <label style="display:flex;gap:8px;align-items:center;font-size:13px"><input id="antiTamper" type="checkbox" checked style="width:17px;height:17px;accent-color:var(--gold)"> Anti-tamper posture</label>
    </div>
    <div class="file-row">
      <label class="btn btn-ghost btn-sm" for="obfFile">Choose .lua / .txt file</label>
      <input id="obfFile" type="file" accept=".lua,.txt,text/plain">
      <span id="obfFileName">No file selected</span>
    </div>
    <textarea id="obfSource" placeholder="Or paste your Lua source here" style="min-height:280px"></textarea>
    <div style="display:flex;gap:10px;flex-wrap:wrap;grid-column:1/-1">
      <button class="btn btn-ghost" id="analyzeBtn" onclick="analyzeLua()">Run protection analysis</button>
      <button class="btn btn-ghost" id="copilotBtn" onclick="askCopilot()">Ask Lua Copilot</button>
      <button class="btn btn-gold" id="obfBtn" onclick="runObf()" ${left <= 0 ? "disabled" : ""}>
        ${left <= 0 ? "Quota reached" : "Ship hardened loader"}
      </button>
    </div>
    <div id="analysisPanel" class="workspace-panel" style="display:none;grid-column:1/-1;margin-top:2px;text-align:left"></div>
  </section>
</main>
`,
    script: `
var MAX=${MAX_SOURCE_CHARS};
function readObfFile(input){
  var f=input.files&&input.files[0]; if(!f)return;
  if(f.size>MAX){toast('Maximum file size is 25MB','err');input.value='';return;}
  $('obfFileName').textContent=f.name;
  var r=new FileReader();
  r.onload=function(){ $('obfSource').value=String(r.result||''); };
  r.readAsText(f);
}
document.getElementById('obfFile').addEventListener('change',function(){ readObfFile(this); });

var MODE_DESC=${obfModeDescriptions};
(function(){
  var sel=$('obfMode'); var desc=$('obfModeDesc');
  if(sel&&desc){
    sel.addEventListener('change',function(){ desc.textContent=MODE_DESC[sel.value]||''; });
  }
  var profile=$('obfProfile');
  if(profile){
    profile.addEventListener('change',function(){
      var map={fortress:'lubmour',compatibility:'luau51',balanced:'lubmour'};
      if($('obfMode')){
        $('obfMode').value=map[profile.value]||'lubmour';
        if(desc) desc.textContent=MODE_DESC[$('obfMode').value]||'';
      }
    });
  }
})();
function renderAnalysis(data, copilotText){
  var panel=$('analysisPanel'); if(!panel)return;
  var a=data.analysis||data; var fs=a.findings||[];
  var rows=fs.length?fs.map(function(f){return '<div style="padding:11px 0;border-bottom:1px solid var(--line)"><b style="color:'+(f.severity==='warning'?'var(--gold)':f.severity==='error'?'var(--bad)':'var(--cyan)')+'">'+f.severity.toUpperCase()+' · '+f.title+'</b><div style="color:var(--mute);font-size:13px;margin-top:3px">'+f.detail+'</div>'+(f.fix?'<div style="color:var(--ink);font-size:12px;margin-top:4px">Next: '+f.fix+'</div>':'')+'</div>';}).join(''):'<div style="color:var(--ok)">No high-risk patterns detected.</div>';
  panel.style.display='block';
  panel.innerHTML='<div class="panel-kicker">VALUTMOR / ANALYSIS</div><h3 style="margin:0 0 5px">Protection score '+a.score+'/100 · Grade '+a.grade+'</h3><p class="panel-copy">'+a.summary+'</p>'+(copilotText?'<div style="margin-top:14px;padding:13px;border:1px solid rgba(210,173,99,.25);border-radius:12px;background:rgba(210,173,99,.06)"><b>Lua Copilot</b><div style="color:var(--mute);font-size:13px;margin-top:5px;white-space:pre-wrap">'+copilotText+'</div></div>':'')+'<div style="margin-top:14px">'+rows+'</div>';
}
async function analyzeLua(){
  var source=$('obfSource').value; if(!source.trim()){toast('Add Lua source first','err');return;}
  var b=$('analyzeBtn');b.disabled=true;b.textContent='Analyzing...';
  try{var r=await fetch('/api/lua/analyze',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:source})});var d=await r.json();if(!r.ok)throw new Error(d.error||'Analysis failed');renderAnalysis(d);toast('Protection analysis ready','ok');}catch(e){toast(e.message||'Analysis failed','err');}finally{b.disabled=false;b.textContent='Run protection analysis';}
}
async function askCopilot(){
  var source=$('obfSource').value; if(!source.trim()){toast('Add Lua source first','err');return;}
  var b=$('copilotBtn');b.disabled=true;b.textContent='Thinking...';
  try{var r=await fetch('/api/lua/copilot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:source,question:'Find bugs, portability risks, and the three highest-impact improvements for this Lua script.'})});var d=await r.json();if(!r.ok)throw new Error(d.error||'Copilot failed');renderAnalysis(d,d.answer);toast('Copilot review ready','ok');}catch(e){toast(e.message||'Copilot failed','err');}finally{b.disabled=false;b.textContent='Ask Lua Copilot';}
}

async function runObf(){
  var source=$('obfSource').value;
  var name=($('obfName').value||'script_obf').trim().replace(/[^a-zA-Z0-9._-]+/g,'_') || 'script_obf';
  var mode=($('obfMode')&&$('obfMode').value)||'lubmour';
  var profile=($('obfProfile')&&$('obfProfile').value)||'balanced';
  var protection={profile:profile,mode:mode,runtimeIntegrity:!!$('runtimeIntegrity')&&$('runtimeIntegrity').checked,antiTamper:!!$('antiTamper')&&$('antiTamper').checked};
  if(!source.trim()){toast('Paste or upload a Lua script first','err');return;}
  var b=$('obfBtn'); b.disabled=true; b.textContent='Obfuscating...';
  try{
    var r=await fetch('/api/obf',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source:source,name:name,mode:mode,profile:profile,protection:protection})});
    if(!r.ok){
      var d={}; try{d=await r.json()}catch(e){}
      toast(d.error||('OBF failed ('+r.status+')'),'err');
      b.disabled=false; b.textContent='Obfuscate & download';
      return;
    }
    var blob=await r.blob();
    var cd=r.headers.get('Content-Disposition')||'';
    var m=cd.match(/filename="?([^";]+)"?/i);
    var fname=m?m[1]:(name+'.lua');
    var a=document.createElement('a');
    a.href=URL.createObjectURL(blob);
    a.download=fname;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(a.href);
    toast('Hardened loader downloaded','ok');
    setTimeout(function(){ location.reload(); }, 600);
  }catch(e){
    toast('Server error','err');
    b.disabled=false; b.textContent='Obfuscate & download';
  }
}
`,
    workspace: true,
  }));
});

app.post("/api/obf", requireAuth, async (req, res) => {
  const userId = String(req.session.user.id);
  const { source, name, mode, profile, protection } = req.body || {};
  if (!source || typeof source !== "string" || !source.trim()) {
    return res.status(400).json({ error: "Lua source is required" });
  }
  if (source.length > MAX_SOURCE_CHARS) {
    return res.status(413).json({ error: `File too large. Maximum ${Math.floor(MAX_SOURCE_CHARS / (1024 * 1024))}MB.` });
  }

  const limit = obfLimitFor(userId);
  const used = getObfUsed(userId);
  if (used >= limit) {
    return res.status(403).json({
      error: isUltra(userId)
        ? `OBF quota error`
        : `OBF quota reached (${used}/${limit}). Free ${OBF_LIMIT.free} · Premium ${OBF_LIMIT.premium} · Ultra unlimited.`,
      used, limit, premium: isPremium(userId), plan: getUserPlan(userId) || "free",
    });
  }

  const protectionSettings = normalizeProtectionSettings({
    ...(protection && typeof protection === "object" ? protection : {}),
    profile: profile || protection?.profile,
    mode: mode || protection?.mode,
  });
  let out;
  if (protectionSettings.mode === "luraph") {
    if (!isLuraphEnabled()) {
      return res.status(403).json({ error: "Luraph is turned off right now." });
    }
    if (!isPremium(userId)) {
      return res.status(403).json({ error: "Luraph obfuscation requires a paid plan (Premium or Ultra).", premium: isPremium(userId), plan: getUserPlan(userId) || "free" });
    }
    if (!process.env.LURAPH_API_KEY) {
      console.error("luraph obf skipped: LURAPH_API_KEY not set");
      return res.status(503).json({ error: "Luraph is not configured on this server yet. Set the LURAPH_API_KEY environment variable (key lives at lura.ph/dashboard/account), or pick another engine mode." });
    }
    try {
      out = await luraphObfuscate(source, req.body && req.body.name ? req.body.name : "script.lua");
    } catch (e) {
      console.error("luraph obf failed:", e.message);
      return res.status(502).json({ error: `Luraph: ${e.message}` });
    }
  } else {
    try {
      out = obfuscateByMode(source, protectionSettings.mode, protectionSettings);
    } catch (e) {
      console.error("standalone obf failed:", e);
      return res.status(500).json({ error: "Obfuscation failed" });
    }
  }
  if (!out || !String(out).trim()) {
    return res.status(500).json({ error: "Obfuscation produced empty output" });
  }

  const newCount = incObfUsed(userId);
  const safe = String(name || "script_obf").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "script_obf";
  const filename = safe.endsWith(".lua") ? safe : safe + ".lua";

  console.log(`OBF standalone: user ${userId} -> ${filename} (${protectionSettings.mode}/${protectionSettings.profile}, ${newCount}/${limit})`);

  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("X-Obf-Used", String(newCount));
  res.setHeader("X-Obf-Limit", String(limit));
  res.setHeader("X-Lab-Protection-Profile", protectionSettings.profile);
  res.setHeader("X-Lab-Obf-Mode", protectionSettings.mode);
  return res.send(out);
});

app.post("/api/lua/analyze", requireAuth, (req, res) => {
  const source = req.body?.source;
  if (typeof source !== "string" || !source.trim()) return res.status(400).json({ error: "Lua source is required", requestId: req.requestId });
  if (source.length > MAX_SOURCE_CHARS) return res.status(413).json({ error: "Lua source exceeds the 25MB limit", requestId: req.requestId });
  return res.json({ success: true, analysis: analyzeLuaSource(source), requestId: req.requestId });
});

app.post("/api/lua/copilot", requireAuth, async (req, res) => {
  const source = req.body?.source;
  const question = typeof req.body?.question === "string" ? req.body.question.slice(0, 800) : undefined;
  if (typeof source !== "string" || !source.trim()) return res.status(400).json({ error: "Lua source is required", requestId: req.requestId });
  if (source.length > MAX_SOURCE_CHARS) return res.status(413).json({ error: "Lua source exceeds the 25MB limit", requestId: req.requestId });
  const result = await askLuaCopilot(source, question);
  return res.json({ success: true, ...result, requestId: req.requestId });
});

app.get("/api/discord/servers", (req, res) => {
  res.set("Cache-Control", "no-store");
  const inviteCode = DISCORD_INVITE.split("/").filter(Boolean).pop() || "";
  const tokens = [
    process.env.BOT_TOKEN, process.env.BOT_TOKEN_1, process.env.BOT_TOKEN_2,
    process.env.BOT_TOKEN_3, process.env.BOT_TOKEN_4,
  ].filter(Boolean);
  const respond = (payload) => {
    if (res.headersSent) return;
    res.json(payload);
  };
  const tryWidget = () => axios.get(
    `https://discord.com/api/v10/guilds/${REQUIRED_GUILD_ID}/widget.json`,
    { timeout: 8000 }
  ).then((r) => {
    respond({ ok: true, source: "widget", id: REQUIRED_GUILD_ID, name: r.data.name, members: r.data.presence_count, presence: r.data.presence_count });
  }).catch(() => respond({ ok: false }));
  const tryToken = () => {
    if (!tokens.length) return tryWidget();
    const token = tokens.shift();
    return axios.get(
      `https://discord.com/api/v10/invites/${inviteCode}?with_counts=true`,
      { headers: { Authorization: `Bot ${token}` }, timeout: 8000 }
    ).then((r) => {
      const guild = (r.data && r.data.guild) || {};
      respond({
        ok: true,
        source: "invite",
        id: guild.id,
        name: guild.name,
        members: (r.data && r.data.approximate_member_count) != null ? r.data.approximate_member_count : guild.approximate_member_count,
        presence: (r.data && r.data.approximate_presence_count) != null ? r.data.approximate_presence_count : guild.approximate_presence_count,
      });
    }).catch(() => tryToken());
  };
  if (!REQUIRED_GUILD_ID || !inviteCode) return respond({ ok: false });
  return tryToken();
});

app.get("/joinservers", requireAuth, (req, res) => {
  const joinedIds = Array.isArray(req.session.joinedGuildIds) ? req.session.joinedGuildIds : null;
  const joined = !!joinedIds && joinedIds.includes(REQUIRED_GUILD_ID);
  const known = !!joinedIds;
  const statusText = joined ? "Joined \u2713" : (known ? "Not joined" : "Unverified");
  const statusDesc = joined
    ? "You\u2019re in. Support, updates and key drops land here \u2014 and you\u2019re set if you ever need a hand."
    : (known
      ? "Joining is optional: the site and the bot work without it. The server is where support, updates and key drops land."
      : "We couldn\u2019t verify your membership automatically (this login is older than the guilds check). Joining is optional; your next login verifies it automatically.");
  const body = `<main class="wrap" style="padding-bottom:42px">
    <header class="workspace-panel profile-heading">
      <div>
        <div class="panel-kicker">COMMUNITY / SERVERS</div>
        <h1>Join Servers<span style="color:#a991ff">.</span></h1>
        <p>The servers VALUTMOR runs on. Joining the official server is optional \u2014 it\u2019s where support, updates and key drops land. Add the bot to your own server to protect and sell your scripts.</p>
      </div>
    </header>
    <section class="stats" aria-label="Server status">
      <div class="stat"><b id="jsMembers">\u2014</b><span>Members in the VALUTMOR server</span></div>
      <div class="stat"><b id="jsPresence">\u2014</b><span>Online right now</span></div>
      <div class="stat"><b>${statusText}</b><span>Your status</span></div>
    </section>
    <section class="v3-band" style="margin-top:18px">
      <div>
        <h2 id="jsName">VALUTMOR Discord server</h2>
        <p>${statusDesc}</p>
      </div>
      ${joined
        ? `<a class="btn btn-ghost" href="${DISCORD_INVITE}" target="_blank" rel="noopener">Open the server</a>`
        : `<a class="btn btn-gold" href="${DISCORD_INVITE}" target="_blank" rel="noopener">Join now</a>`}
    </section>
    <section class="v3-band" style="margin-top:18px">
      <div>
        <h2>Run VALUTMOR in your own server</h2>
        <p>Invite the bot, run /setuppanel and sell your scripts with keys, HWID locks and Discord delivery.</p>
      </div>
      <a class="btn btn-ghost" href="${botInviteUrl(DISCORD_CLIENT_ID)}" target="_blank" rel="noopener">Invite the bot</a>
    </section>
  </main>`;
  const script = `fetch('/api/discord/servers').then(function(r){return r.json()}).then(function(d){ if(!d||!d.ok) return; var el=document.getElementById('jsMembers'); if(el&&typeof d.members==='number') el.textContent=d.members.toLocaleString(); var pv=document.getElementById('jsPresence'); if(pv&&typeof d.presence==='number') pv.textContent=d.presence.toLocaleString(); var nm=document.getElementById('jsName'); if(nm&&d.name) nm.textContent=d.name; }).catch(function(){});`;
  res.set("Cache-Control", "no-store, private");
  res.send(page({ req, title: "VALUTMOR — Join Servers", active: "joinservers", body, script, workspace: true }));
});

app.get("/dashboard", requireAuth, (req, res) => {
  const csrfToken = getCsrfToken(req);
  const db = readDB();
  const user = req.session.user;
  const userId = String(user.id);
  const base = getBaseUrl(req);
  const scripts = db.filter((s) => String(s.ownerId) === userId);
  const totalKeys = readKeys().filter((k) => k.createdBy === userId).length;
  const premium = isPremium(userId);
  const pdata = readPremium()[userId] || null;
  const limit = scriptLimitFor(userId);
  const reached = scripts.length >= limit;
  const pct = Math.min(100, Math.round((scripts.length / limit) * 100));
  const planName = planLabel(userId);
  const planText = premium
    ? (pdata && pdata.expiry ? `${planName} · until ${fmtDate(pdata.expiry)}` : `${planName} · lifetime`)
    : "Free plan";

  const cards = scripts.map((s) => {
    const loaderUrl = `${base}/api/loader/${s.id}.lua`;
    const loaderCode = `loadstring(game:HttpGet("${loaderUrl}"))()`;
    const upd = s.updatedAt ? fmtDate(s.updatedAt) : "-";
    return `
<div class="sc">
  <div class="sc-info">
    <div class="sc-ic">${escapeHtml(((s.name||"S").trim().charAt(0).toUpperCase())||"S")}</div>
    <div>
      <div class="sc-name">${escapeHtml(s.name)}</div>
      <div class="sc-st ${s.enabled ? "on" : "off"}">${s.enabled ? "● Enabled" : "● Disabled"}</div>
      <div class="sc-up">Updated ${escapeHtml(upd)}</div>
    </div>
  </div>
  <button class="dots" onclick="toggleMenu('${s.id}')" aria-label="Script actions">⋮</button>
  <div class="menu" id="menu-${s.id}">
    <button onclick="openEdit('${s.id}')">Edit source</button>
    <button onclick="openServers('${s.id}')">Panel servers</button>
    <button onclick="copyText(${escapeHtml(JSON.stringify(loaderCode))})">Copy loader</button>
    <button onclick="window.open(${escapeHtml(JSON.stringify(loaderUrl))},'_blank')">Open loader page</button>
    <button onclick="toggleScript('${s.id}')">${s.enabled ? "Disable" : "Enable"}</button>
    <button class="del" onclick="deleteScript('${s.id}')">Delete</button>
  </div>
</div>`;
  }).join("");

  const limitAlert = reached
    ? `<div class="alert ${premium ? "" : "gold"}"><span>${premium
        ? `You're using all ${limit} Premium script slots. Delete a script to upload another.`
        : `You're using ${scripts.length}/${limit} free script slots. Redeem a Premium key to get ${SCRIPT_LIMIT.premium}.`}</span>${premium ? "" : `<a class="btn btn-gold btn-sm" href="/redeem">Redeem key</a>`}</div>`
    : "";

  const joinIds = Array.isArray(req.session.joinedGuildIds) ? req.session.joinedGuildIds : null;
  const joinNeeded = !!joinIds && !joinIds.includes(REQUIRED_GUILD_ID);
  const body = `
<main class="wrap db">
  <section class="v3-dbar">
    <div>
      <div class="db-kicker">Workspace · ${escapeHtml(planText)} plan</div>
      <h1>Command center</h1>
    </div>
    <div class="v3-dbar-r">
      <span class="v3-chip">${scripts.length} / ${limit} slots</span>
      <span class="v3-chip">${scripts.filter((s) => s.enabled).length} enabled</span>
    </div>
  </section>

${joinNeeded ? `
  <section class="v3-band" style="margin-top:16px">
    <div><h2>Join the VALUTMOR server</h2><p>Joining is optional now: the site and the bot work without it. The official server gets you support, updates and key drops. You can open it any time from the Join Servers tab.</p></div>
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <a class="btn btn-gold" href="${DISCORD_INVITE}" target="_blank" rel="noopener">Join now</a>
      <a class="btn btn-ghost" href="/joinservers">Join Servers</a>
    </div>
  </section>` : ""}

  <div class="v3-dgrid">
    <div class="v3-dmain">
      <section class="db-card">
        <div class="db-card-head">
          <h2>Upload a script</h2>
          <span class="db-slots">${scripts.length} / ${limit} slots</span>
        </div>
        ${limitAlert}
        <section class="form">
          <input id="scriptName" placeholder="Script name">
          <div class="file-row">
            <label class="btn btn-ghost btn-sm" for="fileInput">Choose .lua / .txt file</label>
            <input id="fileInput" type="file" accept=".lua,.txt,text/plain">
            <span id="fileName">No file selected</span>
          </div>
          <textarea id="scriptSource" placeholder="Or paste your Lua source here"></textarea>
          <label style="display:flex;align-items:center;gap:10px;margin:12px 0;cursor:pointer;user-select:none">
            <input type="checkbox" id="scriptObf" checked style="width:18px;height:18px;accent-color:var(--gold)">
            <span><b>Obfuscate on deliver</b> <span style="color:var(--mute);font-size:13px">(extra layer when buyer runs loader)</span></span>
          </label>
          <button class="btn btn-gold" id="upBtn" onclick="uploadScript()" ${reached ? "disabled" : ""}>${reached ? "Script limit reached" : "Protect and upload"}</button>
        </section>
      </section>

      <section class="db-card">
        <div class="db-card-head">
          <h2>Your scripts</h2>
          <span class="db-slots">${scripts.length} protected</span>
        </div>
        <section class="scripts">
          ${cards || `<div class="empty" style="grid-column:1/-1">No scripts yet. Upload your first Lua script above.</div>`}
        </section>
      </section>
    </div>

    <aside class="v3-dside">
      <div class="workspace-panel">
        <div class="panel-kicker">ACCOUNT</div>
        <div class="v3-kv"><span>Plan</span><b>${escapeHtml(planText)}</b></div>
        <div class="v3-kv"><span>Slots</span><b>${scripts.length} / ${limit}</b></div>
        <div class="v3-kv"><span>Enabled</span><b>${scripts.filter((s) => s.enabled).length}</b></div>
        <div class="v3-kv"><span>Keys issued</span><b>${totalKeys}</b></div>
        <div class="meter" style="margin-top:12px"><i style="width:${pct}%"></i></div>
        ${premium ? "" : `<a class="btn btn-gold btn-sm" href="/redeem" style="width:100%;justify-content:center;margin-top:14px">Redeem Premium key</a>`}
      </div>

      ${(() => {
        const sid = String(req.session.selectedBot || "1");
        const cat = getBotCatalog().find(b => b.id === sid) || getBotCatalog()[0];
        const count = getBotServerCount(sid);
        return `<div class="workspace-panel">
        <div class="panel-kicker">DISCORD BOT</div>
        <div class="db-bot-tag"><span class="db-bot-dot"></span>${escapeHtml(cat.tag)}</div>
        <div class="db-bot-sub">${count} server${count === 1 ? "" : "s"} connected</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
          <a class="btn btn-ghost btn-sm" href="/select-bot">Change bot</a>
          <a class="btn btn-gold btn-sm" href="${cat.invite || BOT_INVITE}" target="_blank" rel="noopener">Invite bot</a>
        </div>
      </div>`;
      })()}

      <div class="workspace-panel">
        <div class="panel-kicker">PROTECTION LAB</div>
        <p class="panel-copy" style="font-size:13px">Analyze portability risks before shipping a loader. Balanced is the default; Fortress costs more to reverse, Compatibility targets older runtimes.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
          <a class="btn btn-gold btn-sm" href="/obf">Open lab</a>
          <a class="btn btn-ghost btn-sm" href="/health" target="_blank" rel="noopener">Service health</a>
        </div>
      </div>
    </aside>
  </div>
</main>

<div class="modal-bg" id="editModal">
  <div class="modal">
    <h3>Edit script</h3>
    <label class="l" for="editName">Script name</label>
    <input id="editName" placeholder="Script name">
    <label class="l">Source code</label>
    <div class="file-row" style="margin-bottom:10px">
      <label class="btn btn-ghost btn-sm" for="editFileInput">Replace with file</label>
      <input id="editFileInput" type="file" accept=".lua,.txt,text/plain">
      <span id="editFileName">No file selected</span>
    </div>
    <textarea id="editSource" placeholder="Paste your Lua source here"></textarea>
    <label style="display:flex;align-items:center;gap:10px;margin:12px 0;cursor:pointer;user-select:none">
      <input type="checkbox" id="editObf" style="width:18px;height:18px;accent-color:var(--gold)">
      <span><b>Obfuscate on deliver</b></span>
    </label>
    <div id="editObfNote" style="display:none;margin-bottom:10px">
      <button class="btn btn-ghost btn-sm" type="button" onclick="viewObfSource()">View obfuscated preview</button>
      <span style="color:var(--mute);font-size:12px;margin-left:8px">Preview only — keep editing plain source</span>
    </div>
    <div class="modal-act">
      <button class="btn btn-ghost" onclick="closeEdit()">Cancel</button>
      <button class="btn btn-gold" id="editSaveBtn" onclick="saveEdit()">Save changes</button>
    </div>
  </div>

<div class="modal-bg" id="serversModal">
  <div class="modal">
    <h3>Panel servers</h3>
    <p style="color:var(--mute);font-size:13px;margin:0 0 12px">Choose the servers this script's panels are for. The bot only offers this script in <b>/setpanel</b> in the servers you tick.</p>
    <div id="serversList" style="max-height:280px;overflow:auto;display:flex;flex-direction:column;gap:6px"></div>
    <div class="modal-act">
      <button class="btn btn-ghost" onclick="closeServers()">Cancel</button>
      <button class="btn btn-gold" id="serversSaveBtn" onclick="saveServers()">Save servers</button>
    </div>
  </div>
</div>`;

  const script = `
var editingId=null;
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
var SRV_CSRF=${JSON.stringify(csrfToken)};
var serversId=null;
async function openServers(id){
  serversId=id;
  var list=$('serversList');list.innerHTML='<span style="color:var(--mute)">Loading...</span>';
  $('serversSaveBtn').disabled=false;
  $('serversModal').classList.add('show');
  try{
    var r=await fetch('/api/scripts/'+id+'/servers');var d=await r.json();
    if(!r.ok){toast(d.error||'Failed to load servers','err');closeServers();return;}
    if(d.needsRelogin){list.innerHTML='<span>To load your servers, <a href="/logout" style="color:var(--gold)">log out</a> and log back in with Discord.</span>';$('serversSaveBtn').disabled=true;return;}
    if(!d.servers.length){list.innerHTML='<span style="color:var(--mute)">No servers found. You need Manage Server permission in a server this bot has joined.</span>';$('serversSaveBtn').disabled=true;return;}
    list.innerHTML=d.servers.map(function(g){
      return '<label style="display:flex;align-items:center;gap:10px;cursor:pointer;user-select:none"><input type="checkbox" class="srvChk" value="'+esc(g.id)+'"'+(g.selected?' checked':'')+' style="width:18px;height:18px;accent-color:var(--gold)"><span>'+esc(g.name)+'</span></label>';
    }).join('');
  }catch(e){toast('Failed to load servers','err');closeServers();}
}
function closeServers(){$('serversModal').classList.remove('show');serversId=null;}
async function saveServers(){
  if(!serversId)return;
  var ids=[].slice.call(document.querySelectorAll('.srvChk')).filter(function(c){return c.checked;}).map(function(c){return c.value;});
  var b=$('serversSaveBtn');b.disabled=true;b.textContent='Saving...';
  try{
    var r=await fetch('/api/scripts/'+serversId+'/servers',{method:'PUT',headers:{'Content-Type':'application/json','X-CSRF-Token':SRV_CSRF},body:JSON.stringify({guildIds:ids})});
    var d=await r.json();
    if(!r.ok){toast(d.error||'Failed to save','err');b.disabled=false;b.textContent='Save servers';return;}
    toast('Servers saved','ok');closeServers();b.disabled=false;b.textContent='Save servers';
  }catch(e){toast('Server error','err');b.disabled=false;b.textContent='Save servers';}
}
$('serversModal').addEventListener('click',function(e){if(e.target.id==='serversModal')closeServers();});
var MAX=25*1024*1024;
function readFileInto(input,nameEl,onText){
  var f=input.files[0];if(!f)return;
  var n=f.name.toLowerCase();
  if(!n.endsWith('.lua')&&!n.endsWith('.txt')){toast('Only .lua or .txt files are allowed','err');input.value='';return;}
  if(f.size>MAX){toast('Maximum file size is 25MB','err');input.value='';return;}
  nameEl.textContent=f.name;
  var rd=new FileReader();rd.onload=function(e){onText(e.target.result,f.name);};rd.readAsText(f);
}
$('fileInput').addEventListener('change',function(){
  readFileInto(this,$('fileName'),function(t,n){$('scriptSource').value=t;$('scriptName').value=n.replace(/\\.(lua|txt)$/i,'');});
});
$('editFileInput').addEventListener('change',function(){
  readFileInto(this,$('editFileName'),function(t){$('editSource').value=t;});
});
function toggleMenu(id){
  document.querySelectorAll('.menu').forEach(function(m){if(m.id!=='menu-'+id)m.classList.remove('show');});
  var m=$('menu-'+id);if(m)m.classList.toggle('show');
}
document.addEventListener('click',function(e){
  if(!e.target.closest('.menu')&&!e.target.closest('.dots'))document.querySelectorAll('.menu').forEach(function(m){m.classList.remove('show');});
});
async function uploadScript(){
  var name=$('scriptName').value.trim(),source=$('scriptSource').value;
  var obfuscate=!!$('scriptObf')&&$('scriptObf').checked;
  if(!name){toast('Enter a script name','err');return;}
  if(!source.trim()){toast('Add your Lua source','err');return;}
  var b=$('upBtn');b.disabled=true;b.textContent='Uploading...';
  try{
    var r=await fetch('/api/scripts',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name,source:source,obfuscate:obfuscate})});
    var d=await r.json();
    if(!r.ok){toast(d.error||'Upload failed','err');b.disabled=false;b.textContent='Protect and upload';return;}
    location.reload();
  }catch(e){toast('Server error','err');b.disabled=false;b.textContent='Protect and upload';}
}
async function toggleScript(id){
  var r=await fetch('/api/scripts/'+id+'/toggle',{method:'POST'});
  if(r.ok)location.reload();else toast('Failed to change status','err');
}
async function deleteScript(id){
  if(!confirm('Delete this script? This cannot be undone.'))return;
  var r=await fetch('/api/scripts/'+id,{method:'DELETE'});
  if(r.ok)location.reload();else toast('Delete failed','err');
}
async function openEdit(id){
  editingId=id;
  $('editFileInput').value='';$('editFileName').textContent='No file selected';
  $('editName').value='Loading...';$('editSource').value='Loading...';
  if($('editObf')) $('editObf').checked=false;
  if($('editObfNote')) $('editObfNote').style.display='none';
  $('editModal').classList.add('show');
  try{
    var r=await fetch('/api/scripts/'+id+'/source');var d=await r.json();
    if(!r.ok){toast(d.error||'Failed to load script','err');closeEdit();return;}
    $('editName').value=d.name;$('editSource').value=d.source||'';
    if($('editObf')) $('editObf').checked=!!d.obfuscated;
    if($('editObfNote')) $('editObfNote').style.display=d.obfuscated?'block':'none';
  }catch(e){toast('Failed to load script source','err');closeEdit();}
}
async function viewObfSource(){
  if(!editingId)return;
  try{
    var r=await fetch('/api/scripts/'+editingId+'/source?obf=1');var d=await r.json();
    if(!r.ok){toast(d.error||'Failed','err');return;}
    $('editSource').value=d.source||'';
    toast('Showing obfuscated preview — do not save unless you intend to replace source','ok');
  }catch(e){toast('Failed to load OBF preview','err');}
}
function closeEdit(){$('editModal').classList.remove('show');editingId=null;}
async function saveEdit(){
  if(!editingId)return;
  var name=$('editName').value.trim(),source=$('editSource').value;
  if(!name){toast('Script name cannot be empty','err');return;}
  if(!source.trim()){toast('Source code cannot be empty','err');return;}
  var b=$('editSaveBtn');b.disabled=true;b.textContent='Saving...';
  try{
    var r=await fetch('/api/scripts/'+editingId,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name,source:source,obfuscate:(!!$('editObf')&&$('editObf').checked)})});
    var d=await r.json();
    if(!r.ok){toast(d.error||'Failed to save','err');b.disabled=false;b.textContent='Save changes';return;}
    location.reload();
  }catch(e){toast('Server error','err');b.disabled=false;b.textContent='Save changes';}
}
$('editModal').addEventListener('click',function(e){if(e.target.id==='editModal')closeEdit();});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&$('editModal').classList.contains('show'))closeEdit();if(e.key==='Escape'&&$('serversModal').classList.contains('show'))closeServers();});`;

  res.send(page({ req, title: "THE LAB — Dashboard", active: "dashboard", body, script, workspace: true }));
});

// ==================== ADMIN: PLAYER SOURCE ====================
app.get("/admin", isAdmin, (req, res) => {
  res.redirect("/admin/sources");
});

app.get("/admin/sources", isAdmin, (req, res) => {
  const db = readDB();
  const keys = readKeys();
  const base = getBaseUrl(req);

  const grouped = {};
  for (const s of db) {
    if (!grouped[s.ownerId]) {
      grouped[s.ownerId] = {
        ownerId: s.ownerId,
        ownerUsername: s.ownerUsername || "Unknown",
        scripts: [],
      };
    }
    grouped[s.ownerId].scripts.push(s);
  }

  const users = Object.values(grouped).sort((a, b) =>
    (a.ownerUsername || "").localeCompare(b.ownerUsername || "")
  );

  const totalScripts = db.length;
  const totalUsers = users.length;
  const totalKeys = keys.length;
  const enabledCount = db.filter(s => s.enabled).length;

  const userCards = users.map(u => {
    const scriptCards = u.scripts.map(s => {
      const sourceForSize = readScriptSource(s);
      const size = sourceForSize ? Buffer.byteLength(sourceForSize, "utf8") : 0;
      const sizeStr = size > 1024 * 1024
        ? (size / 1024 / 1024).toFixed(2) + " MB"
        : size > 1024 ? (size / 1024).toFixed(1) + " KB" : size + " B";
      const scriptKeys = keys.filter(k => k.scriptId === s.id);
      const usedKeys = scriptKeys.filter(k => k.userId).length;
      const upd = s.updatedAt ? fmtDate(s.updatedAt) : (s.createdAt ? fmtDate(s.createdAt) : "-");
      return `
        <div class="src-script" data-script-id="${s.id}">
          <div class="src-head">
            <div>
              <div class="src-title">
                <span class="sc-st ${s.enabled ? "on" : "off"}">${s.enabled ? "● ON" : "● OFF"}</span>
                ${escapeHtml(s.name)}
              </div>
              <div class="src-meta">
                <span title="Script ID">ID ${escapeHtml(s.id)}</span>
                <span>📦 ${sizeStr}</span>
                <span>🔑 ${usedKeys}/${scriptKeys.length} keys used</span>
                <span>${escapeHtml(upd)}</span>
              </div>
            </div>
            <div class="src-act">
              <button class="btn btn-ghost btn-sm" onclick="viewSource('${s.id}', this)">View Source</button>
              <a class="btn btn-ghost btn-sm" href="/api/scripts/${s.id}/source/admin/download" download>Download</a>
              <button class="btn btn-ghost btn-sm" onclick="copyLoader('${escapeHtml(base)}/api/loader/${s.id}.lua')">Loader</button>
            </div>
          </div>
          <pre id="src-${s.id}" class="code src-pre" style="display:none"></pre>
        </div>
      `;
    }).join("");

    return `
      <div class="src-user">
        <div class="src-user-head">
          <div class="src-user-avatar">👤</div>
          <div>
            <div class="src-user-name">${escapeHtml(u.ownerUsername)}</div>
            <div class="src-user-id">ID: ${escapeHtml(u.ownerId)} • ${u.scripts.length} script(s)</div>
          </div>
          <div class="src-user-badges">
            ${isPremium(u.ownerId) ? '<span class="badge prem">👑 Premium</span>' : '<span class="badge free">Free</span>'}
          </div>
        </div>
        <div class="src-user-body">${scriptCards}</div>
      </div>
    `;
  }).join("");

  const body = `
<main class="wrap" style="padding-bottom:60px">
  <div class="page-head">
    <h1>🕵 Player Source</h1>
    <p>View and download original Lua sources uploaded by every user. Admin only.</p>
  </div>

  <div class="stats" style="margin-top:0">
    <div class="stat"><b>${totalUsers}</b><span>Total users</span></div>
    <div class="stat"><b>${totalScripts}</b><span>Total scripts</span></div>
    <div class="stat"><b>${enabledCount}</b><span>Enabled scripts</span></div>
    <div class="stat"><b>${totalKeys}</b><span>Total keys</span></div>
  </div>

  <div class="h-row">
    <h2>Search</h2>
    <div class="ln"></div>
  </div>
  <input id="srcSearch" placeholder="Search by username or script name..." style="margin-bottom:20px">

  <div class="h-row">
    <h2>All players</h2>
    <div class="ln"></div>
  </div>

  <div id="srcList">
    ${userCards || `<div class="empty">No scripts have been uploaded yet.</div>`}
  </div>
</main>

<style>
.src-user{margin-bottom:22px;padding:20px;border:1px solid var(--line2);border-radius:16px;background:var(--panel)}
.src-user-head{display:flex;align-items:center;gap:14px;padding-bottom:14px;border-bottom:1px solid var(--line);margin-bottom:14px;flex-wrap:wrap}
.src-user-avatar{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:linear-gradient(135deg,var(--gold),var(--amber));font-size:20px;flex-shrink:0}
.src-user-name{font-weight:700;font-size:16px;letter-spacing:-.3px}
.src-user-id{font-size:12px;color:var(--mute);font-family:var(--mono);margin-top:2px}
.src-user-badges{margin-left:auto}
.src-user-body{display:grid;gap:12px}
.src-script{padding:14px;border:1px solid var(--line);border-radius:12px;background:#071525}
.src-head{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:flex-start}
.src-title{font-weight:700;font-size:15px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.src-meta{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--mute);font-family:var(--mono);margin-top:8px}
.src-act{display:flex;gap:8px;flex-wrap:wrap}
.src-pre{margin-top:12px;max-height:420px;overflow:auto;font-size:12px;line-height:1.55}
@media(max-width:700px){
  .src-head{flex-direction:column}
  .src-act{width:100%}
  .src-act .btn{flex:1}
  .src-user-badges{margin-left:0}
}
</style>

<script>
async function viewSource(id, btn){
  var pre = document.getElementById('src-' + id);
  if (pre.style.display === 'block') {
    pre.style.display = 'none';
    btn.textContent = 'View Source';
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Loading...';
  pre.style.display = 'block';
  pre.textContent = '// Loading source...';
  try {
    var r = await fetch('/api/scripts/' + id + '/source/admin');
    if (!r.ok) {
      pre.textContent = '// Failed to load source (HTTP ' + r.status + ')';
      btn.disabled = false;
      btn.textContent = 'View Source';
      return;
    }
    var d = await r.json();
    pre.textContent = d.source || '// Empty source';
    btn.disabled = false;
    btn.textContent = 'Hide Source';
  } catch (e) {
    pre.textContent = '// Error: ' + e.message;
    btn.disabled = false;
    btn.textContent = 'View Source';
  }
}

function downloadSource(id, name) {
  // Direct file download via dedicated endpoint (session cookie is sent automatically)
  var a = document.createElement('a');
  a.href = '/api/scripts/' + id + '/source/admin/download';
  a.download = '';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (typeof toast === 'function') toast('Downloading...', 'ok');
}

function copyLoader(url){
  copyText('loadstring(game:HttpGet("' + url + '"))()');
}

document.getElementById('srcSearch').addEventListener('input', function(e){
  var q = e.target.value.toLowerCase().trim();
  document.querySelectorAll('.src-user').forEach(function(card){
    var text = card.textContent.toLowerCase();
    card.style.display = (!q || text.includes(q)) ? '' : 'none';
  });
});
</script>`;

  res.send(page({
    req,
    title: "THE LAB — Player Source",
    active: "sources",
    body,
  }));
});

// ==================== E-WALLET PAYMENTS (pay to phone number) ====================
const PAY_PHONE = String(process.env.PAY_PHONE || "7279027507").replace(/[^\d+]/g, "");
const PAY_ACCOUNT_NAME = String(process.env.PAY_ACCOUNT_NAME || "").trim();
const PAY_WALLETS = String(process.env.PAY_WALLETS || "Apple Cash").split(",").map((w) => w.trim()).filter(Boolean);
const PAY_WEBHOOK_URL = String(process.env.PAY_WEBHOOK_URL || "").trim();
const PAY_PLANS = {
  premium: { label: "Premium", amount: Math.round((parseFloat(process.env.PAY_PREMIUM_USD) || 2) * 100), days: 30 },
  ultra: { label: "Ultra Premium", amount: Math.round((parseFloat(process.env.PAY_ULTRA_USD) || 5) * 100), days: 30 },
};
const PAY_OPEN = new Set(["awaiting", "submitted"]);

function readPayments() { return readJSON(PAYMENTS_FILE, []); }
function writePayments(data) { return writeJSON(PAYMENTS_FILE, Array.isArray(data) ? data : []); }
function fmtIDR(cents) { return "$" + ((Number(cents) || 0) / 100).toFixed(2); }
function cleanText(v, max) { return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max); }

/** Adds plan time to a user the same way a redeemed Premium key does. */
function grantPremiumPlan(userId, plan, durationMs, via) {
  const now = Date.now();
  const p = readPremium();
  const existing = p[userId];
  let newExpiry;
  if (durationMs === null) newExpiry = null;
  else if (existing && !existing.expiry) newExpiry = null;
  else {
    const current = existing && existing.expiry ? new Date(existing.expiry).getTime() : 0;
    const base = current > now ? current : now;
    newExpiry = new Date(base + durationMs).toISOString();
  }
  const wanted = String(plan).toLowerCase() === "ultra" ? "ultra" : "premium";
  const prevPlan = existing && (!existing.expiry || new Date(existing.expiry) > new Date())
    ? String(existing.plan || "premium").toLowerCase() : null;
  const finalPlan = (prevPlan === "ultra" || wanted === "ultra") ? "ultra" : wanted;
  p[userId] = { plan: finalPlan, expiry: newExpiry, since: existing?.since || new Date().toISOString(), updatedAt: new Date().toISOString(), via: via || "payment" };
  writePremium(p);
  return { plan: finalPlan, expiry: newExpiry };
}

function payStatusLabel(status) {
  return { awaiting: "Waiting for your payment", submitted: "Waiting for staff to confirm", approved: "Approved", rejected: "Rejected", cancelled: "Cancelled" }[status] || status;
}

function payOrderCard(o) {
  const plan = PAY_PLANS[o.plan] || { label: o.plan };
  const rows = `<div class="kv">
      <div><span>Order</span><b class="mono">#${escapeHtml(o.id)}</b></div>
      <div><span>Plan</span><b>${escapeHtml(plan.label)}${plan.days ? " · " + plan.days + " days" : ""}</b></div>
      <div><span>Wallet</span><b>${escapeHtml(o.wallet)}</b></div>
      <div><span>Status</span><b>${escapeHtml(payStatusLabel(o.status))}</b></div>
    </div>`;
  if (o.status === "awaiting") {
    return `<article class="workspace-panel pay-order" data-order="${escapeHtml(o.id)}" style="margin-top:18px">
      <div class="panel-kicker">STEP 2 · SEND THE PAYMENT</div>
      <h2>Send exactly <span class="mono">${escapeHtml(fmtIDR(o.amount))}</span></h2>
      <p class="panel-copy">Use the exact amount. The extra cents identify your payment, so do not round it.</p>
      <div class="kv">
        <div><span>Amount</span><b>${escapeHtml(fmtIDR(o.amount))} <button class="btn btn-ghost btn-sm" type="button" data-copy="${escapeHtml((o.amount / 100).toFixed(2))}">Copy</button></b></div>
        <div><span>Send to (${escapeHtml(o.wallet)})</span><b class="mono">${escapeHtml(PAY_PHONE)} <button class="btn btn-ghost btn-sm" type="button" data-copy="${escapeHtml(PAY_PHONE)}">Copy</button></b></div>
        ${PAY_ACCOUNT_NAME ? `<div><span>Account name</span><b>${escapeHtml(PAY_ACCOUNT_NAME)}</b></div>` : ""}
        <div><span>Order</span><b class="mono">#${escapeHtml(o.id)}</b></div>
      </div>
      <div class="stack" style="display:grid;gap:10px;margin-top:18px">
        <input name="senderName" maxlength="60" placeholder="Name on your Apple Cash" autocomplete="off">
        <input name="senderPhone" maxlength="20" placeholder="Your phone number (optional)" inputmode="tel" autocomplete="off">
        <input name="note" maxlength="200" placeholder="Note or reference (optional)" autocomplete="off">
        <button class="btn btn-gold btn-block" type="button" data-confirm>I have paid</button>
        <button class="btn btn-ghost btn-block" type="button" data-cancel>Cancel order</button>
      </div>
    </article>`;
  }
  const extra = o.status === "submitted"
    ? `<p class="panel-copy">Staff will check the payment and turn Premium on. This usually does not take long.</p>`
    : o.status === "approved" ? `<p class="panel-copy">Your plan is active. Thank you!</p>`
    : o.status === "rejected" ? `<p class="panel-copy">${o.resolutionNote ? escapeHtml(o.resolutionNote) : "This payment could not be confirmed."} Open a ticket on Discord if you think this is a mistake.</p>` : "";
  return `<article class="workspace-panel" style="margin-top:18px"><div class="panel-kicker">${escapeHtml(fmtIDR(o.amount))}</div>${rows}${extra}</article>`;
}

app.get("/pay", requireAuth, (req, res) => {
  const user = req.session.user;
  const userId = String(user.id);
  const csrf = getCsrfToken(req);
  const orders = readPayments().filter((o) => o.userId === userId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const open = orders.filter((o) => PAY_OPEN.has(o.status));
  const history = orders.filter((o) => !PAY_OPEN.has(o.status)).slice(0, 5);
  const configured = !!PAY_PHONE;

  const planOptions = Object.entries(PAY_PLANS).map(([key, p]) => `<option value="${escapeHtml(key)}">${escapeHtml(p.label)} — ${escapeHtml(fmtIDR(p.amount))} + a few cents / ${p.days} days</option>`).join("");
  const walletOptions = PAY_WALLETS.map((w) => `<option value="${escapeHtml(w)}">${escapeHtml(w)}</option>`).join("");

  const body = `<main class="wrap" style="padding-bottom:60px">
    <div class="page-head">
      <div class="panel-kicker">APPLE CASH PAYMENT</div>
      <h1>Pay with <em>Apple Cash</em></h1>
      <p>Send the payment straight to our phone number with ${escapeHtml(PAY_WALLETS.join(", "))}. No bank transfer needed.</p>
    </div>
    ${configured ? `<section class="workspace-grid">
      <div class="workspace-panel">
        <div class="panel-kicker">STEP 1 · CREATE AN ORDER</div>
        <h2>Choose your plan</h2>
        <div class="form" style="margin-top:16px;display:grid;gap:12px">
          <label class="l">Plan<select id="payPlan">${planOptions}</select></label>
          <label class="l">Pay with<select id="payWallet">${walletOptions}</select></label>
          <button class="btn btn-gold" id="payCreate" type="button">Create order</button>
        </div>
      </div>
      <aside class="workspace-panel">
        <div class="panel-kicker">HOW IT WORKS</div>
        <div class="kv" style="margin-top:14px"><div><span>1</span><b>Create an order</b></div><div><span>2</span><b>Send the exact amount</b></div><div><span>3</span><b>Press "I have paid"</b></div><div><span>4</span><b>Staff confirms, plan turns on</b></div></div>
      </aside>
    </section>` : `<div class="workspace-panel"><h2>Not available yet</h2><p class="panel-copy">Apple Cash payments are not set up yet. You can still buy Premium through a ticket on our <a href="${DISCORD_INVITE}" target="_blank" rel="noopener" style="color:var(--gold)">Discord</a>.</p></div>`}
    ${open.map(payOrderCard).join("")}
    ${history.length ? `<div class="h-row" style="margin-top:34px"><h2>Recent orders</h2><span class="ln"></span></div>${history.map(payOrderCard).join("")}` : ""}
  </main>`;

  const script = `
var PAY_CSRF=${JSON.stringify(csrf)};
async function payApi(url,body){
  var r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':PAY_CSRF},body:JSON.stringify(body||{})});
  var d=await r.json().catch(function(){return {};});
  return {ok:r.ok,d:d};
}
var createBtn=document.getElementById('payCreate');
if(createBtn)createBtn.addEventListener('click',async function(){
  createBtn.disabled=true;createBtn.textContent='Creating...';
  var res=await payApi('/api/pay/orders',{plan:$('payPlan').value,wallet:$('payWallet').value});
  if(!res.ok){toast(res.d.error||'Could not create order','err');createBtn.disabled=false;createBtn.textContent='Create order';return;}
  location.reload();
});
document.addEventListener('click',async function(e){
  var c=e.target.closest('[data-copy]');
  if(c){copyText(c.dataset.copy);return;}
  var card=e.target.closest('[data-order]');
  if(!card)return;
  var id=card.dataset.order;
  if(e.target.closest('[data-confirm]')){
    var name=card.querySelector('[name=senderName]').value.trim();
    if(!name){toast('Enter the name on your Apple Cash','err');return;}
    var b=e.target.closest('[data-confirm]');b.disabled=true;b.textContent='Sending...';
    var res=await payApi('/api/pay/orders/'+id+'/confirm',{senderName:name,senderPhone:card.querySelector('[name=senderPhone]').value,note:card.querySelector('[name=note]').value});
    if(!res.ok){toast(res.d.error||'Could not send','err');b.disabled=false;b.textContent='I have paid';return;}
    toast('Sent. Staff will confirm your payment.','ok');setTimeout(function(){location.reload();},900);
  } else if(e.target.closest('[data-cancel]')){
    if(!confirm('Cancel this order?'))return;
    var res2=await payApi('/api/pay/orders/'+id+'/cancel');
    if(!res2.ok){toast(res2.d.error||'Could not cancel','err');return;}
    location.reload();
  }
});
`;
  res.send(page({ req, title: "THE LAB — Pay with Apple Cash", active: "pay", body, script }));
});

app.post("/api/pay/orders", requireAuth, requireCsrf, (req, res) => {
  if (!PAY_PHONE) return res.status(503).json({ error: "Apple Cash payments are not set up yet." });
  const user = req.session.user;
  const userId = String(user.id);
  const planKey = String(req.body.plan || "");
  const plan = PAY_PLANS[planKey];
  if (!plan) return res.status(400).json({ error: "Choose a valid plan." });
  const wallet = PAY_WALLETS.find((w) => w === String(req.body.wallet || ""));
  if (!wallet) return res.status(400).json({ error: "Choose a valid payment method." });

  const all = readPayments();
  const openMine = all.filter((o) => o.userId === userId && PAY_OPEN.has(o.status));
  if (openMine.length >= 3) return res.status(429).json({ error: "You already have 3 open orders. Finish or cancel one first." });

  const usedAmounts = new Set(all.filter((o) => PAY_OPEN.has(o.status)).map((o) => o.amount));
  let code = 0;
  for (let i = 0; i < 60; i++) {
    const c = 1 + crypto.randomInt(0, 49);
    if (!usedAmounts.has(plan.amount + c)) { code = c; break; }
  }
  if (!code) return res.status(503).json({ error: "Could not reserve a payment amount. Try again." });

  const order = {
    id: crypto.randomBytes(4).toString("hex"),
    userId, username: cleanText(user.username, 60),
    plan: planKey, wallet,
    baseAmount: plan.amount, uniqueCode: code, amount: plan.amount + code,
    durationMs: plan.days * 86400000,
    status: "awaiting", createdAt: new Date().toISOString(),
  };
  all.push(order);
  writePayments(all);
  return res.json({ success: true, order: { id: order.id, amount: order.amount } });
});

app.post("/api/pay/orders/:id/confirm", requireAuth, requireCsrf, (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-f0-9]{8}$/.test(id)) return res.status(400).json({ error: "Invalid order." });
  const all = readPayments();
  const order = all.find((o) => o.id === id && o.userId === String(req.session.user.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.status !== "awaiting") return res.status(409).json({ error: "This order was already sent or closed." });
  const senderName = cleanText(req.body.senderName, 60);
  if (!senderName) return res.status(400).json({ error: "Enter the name on your Apple Cash." });
  order.senderName = senderName;
  order.senderPhone = cleanText(req.body.senderPhone, 20).replace(/[^\d+]/g, "");
  order.note = cleanText(req.body.note, 200);
  order.status = "submitted";
  order.submittedAt = new Date().toISOString();
  writePayments(all);

  if (PAY_WEBHOOK_URL) {
    void axios.post(PAY_WEBHOOK_URL, {
      content: `💸 New payment to review: **${order.username}** · ${PAY_PLANS[order.plan].label} · ${fmtIDR(order.amount)} (${order.wallet}). Review: ${PUBLIC_ORIGIN}/admin/payments`,
      allowed_mentions: { parse: [] },
    }, { timeout: 8000 }).catch((err) => console.warn("Payment webhook failed:", err.message));
  }
  return res.json({ success: true });
});

app.post("/api/pay/orders/:id/cancel", requireAuth, requireCsrf, (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-f0-9]{8}$/.test(id)) return res.status(400).json({ error: "Invalid order." });
  const all = readPayments();
  const order = all.find((o) => o.id === id && o.userId === String(req.session.user.id));
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.status !== "awaiting") return res.status(409).json({ error: "Only unpaid orders can be cancelled." });
  order.status = "cancelled";
  order.resolvedAt = new Date().toISOString();
  writePayments(all);
  return res.json({ success: true });
});

// ---- owner review ----
app.get("/admin/payments", isAdmin, (req, res) => {
  const csrf = getCsrfToken(req);
  const all = readPayments().slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const review = all.filter((o) => o.status === "submitted");
  const waiting = all.filter((o) => o.status === "awaiting");
  const done = all.filter((o) => !PAY_OPEN.has(o.status)).slice(0, 30);

  const card = (o, actions) => {
    const plan = PAY_PLANS[o.plan] || { label: o.plan };
    return `<article class="workspace-panel" data-order="${escapeHtml(o.id)}" style="margin-top:14px">
      <div class="panel-kicker">#${escapeHtml(o.id)} · ${escapeHtml(payStatusLabel(o.status))}</div>
      <h2>${escapeHtml(fmtIDR(o.amount))} <span style="font-size:14px;color:var(--mute)">${escapeHtml(plan.label)} · ${escapeHtml(o.wallet)}</span></h2>
      <div class="kv">
        <div><span>User</span><b>${escapeHtml(o.username)} <span class="mono" style="font-size:11px">${escapeHtml(o.userId)}</span></b></div>
        <div><span>Created</span><b>${escapeHtml(fmtDate(o.createdAt))}</b></div>
        ${o.senderName ? `<div><span>Sender name</span><b>${escapeHtml(o.senderName)}</b></div>` : ""}
        ${o.senderPhone ? `<div><span>Sender number</span><b class="mono">${escapeHtml(o.senderPhone)}</b></div>` : ""}
        ${o.note ? `<div><span>Note</span><b>${escapeHtml(o.note)}</b></div>` : ""}
        ${o.resolutionNote ? `<div><span>Reason</span><b>${escapeHtml(o.resolutionNote)}</b></div>` : ""}
      </div>
      ${actions ? `<div style="display:flex;gap:10px;margin-top:16px;flex-wrap:wrap"><button class="btn btn-gold btn-sm" type="button" data-approve>Approve and activate</button><button class="btn btn-ghost btn-sm" type="button" data-reject>Reject</button></div>` : ""}
    </article>`;
  };
  const section = (title, list, actions, empty) => `<div class="h-row" style="margin-top:34px"><h2>${title} (${list.length})</h2><span class="ln"></span></div>${list.length ? list.map((o) => card(o, actions)).join("") : `<p class="panel-copy">${empty}</p>`}`;

  const body = `<main class="wrap" style="padding-bottom:60px">
    <div class="workspace-panel page-head">
      <div class="panel-kicker">OWNER TOOL / PAYMENTS</div>
      <h1>Apple Cash payments</h1>
      <p>Open Apple Cash, check that the exact amount arrived, then approve. Approving turns the plan on right away.${PAY_PHONE ? "" : " <b>PAY_PHONE is not set, so users cannot create orders yet.</b>"}</p>
    </div>
    ${section("Needs review", review, true, "Nothing to review.")}
    ${section("Waiting for payment", waiting, true, "No unpaid orders.")}
    ${section("History", done, false, "No past orders yet.")}
  </main>`;
  const script = `
var ADM_CSRF=${JSON.stringify(csrf)};
document.addEventListener('click',async function(e){
  var card=e.target.closest('[data-order]');if(!card)return;
  var approve=e.target.closest('[data-approve]'),reject=e.target.closest('[data-reject]');
  if(!approve&&!reject)return;
  var id=card.dataset.order,body={};
  if(approve&&!confirm('Approve order #'+id+' and activate the plan?'))return;
  if(reject){var why=prompt('Reason for rejecting (shown to the user):','Payment not received');if(why===null)return;body.reason=why;}
  var btn=approve||reject;btn.disabled=true;
  try{
    var r=await fetch('/api/admin/payments/'+id+'/'+(approve?'approve':'reject'),{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':ADM_CSRF},body:JSON.stringify(body)});
    var d=await r.json().catch(function(){return {};});
    if(!r.ok){toast(d.error||'Failed','err');btn.disabled=false;return;}
    toast(approve?'Approved. Plan activated.':'Rejected.','ok');setTimeout(function(){location.reload();},700);
  }catch(err){toast('Server error','err');btn.disabled=false;}
});
`;
  res.send(page({ req, title: "THE LAB — Payments", active: "admin", body, script }));
});

app.post("/api/admin/payments/:id/approve", isAdmin, requireCsrf, (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-f0-9]{8}$/.test(id)) return res.status(400).json({ error: "Invalid order." });
  const all = readPayments();
  const order = all.find((o) => o.id === id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (!PAY_OPEN.has(order.status)) return res.status(409).json({ error: "This order is already closed." });
  const result = grantPremiumPlan(order.userId, order.plan, order.durationMs, "payment");
  order.status = "approved";
  order.resolvedAt = new Date().toISOString();
  order.resolvedBy = String(req.session.user.id);
  writePayments(all);
  console.log(`💸 Payment #${order.id} approved: ${order.plan} for ${order.userId} (${order.username}), expiry ${result.expiry || "lifetime"}`);
  return res.json({ success: true, plan: result.plan, expiry: result.expiry });
});

app.post("/api/admin/payments/:id/reject", isAdmin, requireCsrf, (req, res) => {
  const id = String(req.params.id);
  if (!/^[a-f0-9]{8}$/.test(id)) return res.status(400).json({ error: "Invalid order." });
  const all = readPayments();
  const order = all.find((o) => o.id === id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (!PAY_OPEN.has(order.status)) return res.status(409).json({ error: "This order is already closed." });
  order.status = "rejected";
  order.resolutionNote = cleanText(req.body.reason, 200) || "Payment not received";
  order.resolvedAt = new Date().toISOString();
  order.resolvedBy = String(req.session.user.id);
  writePayments(all);
  return res.json({ success: true });
});

// ==================== DIAGNOSTICS (loader + UI) ====================
app.get("/api/diag/ping", (req, res) => res.json({ ok: true, t: Date.now() }));

async function probeLoader(req, scriptId) {
  try {
    const r = await axios.get(`http://127.0.0.1:${PORT}/api/loader/${encodeURIComponent(scriptId)}.lua`, {
      headers: { Host: req.get("host") || "", "User-Agent": "Roblox/WinInet", "X-Forwarded-Proto": "https" },
      timeout: 8000, validateStatus: () => true, responseType: "text", transformResponse: (d) => d,
    });
    return { status: r.status, body: String(r.data || "") };
  } catch (e) {
    return { error: e.message };
  }
}

function classifyProbe(p) {
  if (p.error) return { ok: false, label: "Loader endpoint responds", detail: `The server could not reach its own loader URL: ${p.error}`, fix: "Check that the server is running and PORT is set correctly." };
  const body = p.body || "";
  const kb = (Buffer.byteLength(body, "utf8") / 1024).toFixed(1);
  if (p.status === 200 && /secure loader/i.test(body)) return { ok: true, label: "Loader endpoint responds", detail: `HTTP 200, ${kb} KB, valid loader returned` };
  const kick = body.match(/Kick\("\[VALUTMOUR\] ([^"]+)"\)/);
  if (kick) return { ok: false, label: "Loader endpoint responds", detail: `Players are kicked with: "${kick[1]}"`, fix: "Fix the item marked above that matches this message." };
  if (/temporarily unavailable/i.test(body)) return { ok: false, label: "Loader endpoint responds", detail: `HTTP ${p.status}: the loader could not read its data and sends only a comment, so nothing runs.`, fix: "Check the 'Server data' checks at the top and the server logs." };
  if (p.status === 404) return { ok: false, label: "Loader endpoint responds", detail: "HTTP 404: script not found.", fix: "The loader URL has the wrong script ID." };
  return { ok: false, label: "Loader endpoint responds", detail: `HTTP ${p.status}, ${kb} KB, unexpected response.`, fix: "Open the loader URL in a browser and check the output." };
}

async function runLoaderChecks(req, script, botConfig, keys) {
  const checks = [];
  const add = (ok, label, detail, fix) => checks.push({ ok, label, detail: detail || "", fix: fix || "" });
  add(!!script.enabled, "Script is enabled", script.enabled ? "" : "The loader kicks players with 'Script Disabled'.", "Turn the script on in your dashboard.");

  let src = null, srcErr = null;
  try { src = await readScriptSourceFresh(script); } catch (e) { srcErr = e.message; }
  if (srcErr) add(false, "Protected source readable", srcErr, "The database could not return the source. Check DATABASE_URL and redeploy.");
  else if (src == null || src === "") add(false, "Protected source saved", "No source is stored for this script. The loader kicks with 'Source Missing'.", "Re-upload the script in your dashboard.");
  else {
    const kb = Buffer.byteLength(String(src), "utf8") / 1024;
    add(true, "Protected source saved", `${kb.toFixed(1)} KB, sent ${kb <= LOADER_INLINE_MAX_KB ? "in one piece" : "as packed parts (large script)"}`);
  }
  if (src != null && src !== "") {
    const willObf = DELIVER_TIME_OBFUSCATION && script.obfuscated === true && Buffer.byteLength(String(src), "utf8") <= 80 * 1024;
    add(true, willObf ? "Extra obfuscation pass: ON for this script" : "Extra obfuscation pass: off for this script",
      willObf ? "This script is small and marked Obfuscated, so it gets rewritten before sending." : "This script is sent the same transit-only way as large scripts.");
  }
  if (src != null && src !== "" && !srcErr) {
    const text = String(src);
    const head = text.slice(0, 120).replace(/\s+/g, " ");
    const looksHtml = /^\s*<(!doctype|html|\?xml)/i.test(text);
    const looksJson = /^\s*[\[{]\s*"/.test(text);
    const hasBinary = /[\u0000-\u0008\u000e-\u001f]/.test(text.slice(0, 2000));
    const badSrc = looksHtml || looksJson || hasBinary;
    add(!badSrc, "Stored source looks like Lua",
      badSrc ? (looksHtml ? "It starts like a web page (HTML), not Lua." : looksJson ? "It starts like JSON, not Lua." : "It contains unreadable binary characters.") : `Starts with: ${head}`,
      "Re-upload the real script file in your dashboard.");
  }

  const freeTab = isScriptFreeUntilActive(script);
  const free = getFreeModeStatus(botConfig, script.id).freeMode || freeTab;
  add(true, free ? "Free mode is ON (no key needed)" : "Key mode (a key is required)",
    freeTab ? `Free tab: free until ${new Date(script.freeUntil).toLocaleString()}` : "");
  if (!free) {
    const sk = keys.filter((k) => String(k.scriptId) === String(script.id));
    add(sk.length > 0, "A key exists for this script", `${sk.length} key(s)`, "Whitelist someone with /whitelist so a key exists.");
  }

  let panelGuilds = 0;
  for (const g of Object.values(botConfig || {})) {
    if (!g || typeof g !== "object") continue;
    if ((g.panels && typeof g.panels === "object" && g.panels[script.id]) || String(g.panelScriptId) === String(script.id)) panelGuilds++;
  }
  add(panelGuilds > 0, "Discord panel set up", panelGuilds ? `${panelGuilds} server(s)` : "No server has a panel for this script.", "Run /setpanel in your server and pick this script.");

  const c = classifyProbe(await probeLoader(req, script.id));
  checks.push(c);
  return checks;
}

app.get("/diagnostics", requireAuth, async (req, res) => {
  const user = req.session.user;
  const admin = isAdminId(user.id);
  const base = getBaseUrl(req);

  // server-wide data checks
  const sys = [];
  const addSys = (ok, label, detail, fix) => sys.push({ ok, label, detail: detail || "", fix: fix || "" });
  addSys(!!databaseReady, "Database connected", databaseReady ? "" : "Running without PostgreSQL. Data is not durable.", "Check DATABASE_URL on your host.");
  let db = [], botConfig = {}, keys = [];
  try {
    [db, botConfig, keys] = await Promise.all([readStoreFresh("scripts", []), readStoreFresh("botconfig", {}), readStoreFresh("keys", [])]);
    addSys(true, "Server data readable (scripts, bot config, keys)", `${Array.isArray(db) ? db.length : 0} scripts, ${Array.isArray(keys) ? keys.length : 0} keys`);
  } catch (e) {
    addSys(false, "Server data readable (scripts, bot config, keys)", `${e.name}: ${e.message}`, "This is the error that makes the loader send an empty comment. Fix it first, then redeploy.");
  }
  if (!Array.isArray(db)) db = [];
  if (!Array.isArray(keys)) keys = [];
  if (!botConfig || typeof botConfig !== "object" || Array.isArray(botConfig)) botConfig = {};
  addSys(true, "Public address", base);
  if (admin) {
    const stats = readBotStats();
    addSys(Object.keys(stats).length > 0, "Bots reporting their servers", `${Object.keys(stats).length} bot(s)`, "Bots send this every minute. If 0, check the bot's API URL and INTERNAL_API_SECRET.");
    addSys(!!PAY_PHONE, "Payment number set", PAY_PHONE ? "" : "Users cannot create orders.", "Set PAY_PHONE on your host.");
  }

  const mine = db.filter((s) => admin || String(s.ownerId) === String(user.id)).slice(0, 12);
  const perScript = await Promise.all(mine.map(async (s) => ({ s, checks: await runLoaderChecks(req, s, botConfig, keys) })));

  const rowHtml = (c) => `<div class="dg-row ${c.ok ? "ok" : "bad"}"><span class="dg-ic">${c.ok ? "✓" : "✕"}</span><div><b>${escapeHtml(c.label)}</b>${c.detail ? `<span>${escapeHtml(c.detail)}</span>` : ""}${!c.ok && c.fix ? `<em>Fix: ${escapeHtml(c.fix)}</em>` : ""}</div></div>`;
  const problems = (list) => list.filter((c) => !c.ok).length;
  const totalProblems = problems(sys) + perScript.reduce((n, x) => n + problems(x.checks), 0);

  const cards = perScript.map(({ s, checks }) => {
    const bad = problems(checks);
    return `<article class="workspace-panel" style="margin-top:18px">
      <div class="panel-kicker">LOADER CHECK · ${escapeHtml(String(s.id))}</div>
      <h2>${escapeHtml(s.name || "Untitled script")} <span class="dg-pill ${bad ? "bad" : "ok"}">${bad ? bad + " problem" + (bad > 1 ? "s" : "") : "All good"}</span></h2>
      ${checks.map(rowHtml).join("")}
    </article>`;
  }).join("");

  const body = `<main class="wrap" style="padding-bottom:60px">
    <style>
      .dg-row{display:flex;gap:12px;padding:11px 0;border-bottom:1px solid var(--line);font-size:13px}
      .dg-row:last-child{border-bottom:none}
      .dg-row div{display:flex;flex-direction:column;gap:3px;min-width:0}
      .dg-row span{color:var(--mute)}
      .dg-row em{font-style:normal;color:var(--amber)}
      .dg-ic{flex:0 0 22px;height:22px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:12px}
      .dg-row.ok .dg-ic{background:rgba(52,211,153,.18);color:#34d399}
      .dg-row.bad .dg-ic{background:rgba(255,93,110,.18);color:#ff5d6e}
      .dg-pill{font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;vertical-align:middle;margin-left:8px;letter-spacing:.04em}
      .dg-pill.ok{background:rgba(52,211,153,.16);color:#34d399}
      .dg-pill.bad{background:rgba(255,93,110,.16);color:#ff5d6e}
      .dg-err{padding:10px 12px;margin-top:8px;border:1px solid var(--line);border-radius:12px;font-size:12px;font-family:var(--mono);overflow-wrap:anywhere}
    </style>
    <div class="page-head">
      <div class="panel-kicker">DIAGNOSTICS</div>
      <h1>What is <em>wrong</em>?</h1>
      <p>${totalProblems ? totalProblems + " problem" + (totalProblems > 1 ? "s" : "") + " found on the server side. Each one says how to fix it." : "The server side looks healthy."} The browser checks below run on your device.</p>
    </div>
    <article class="workspace-panel"><div class="panel-kicker">SERVER DATA</div>${sys.map(rowHtml).join("")}</article>
    ${cards || '<article class="workspace-panel" style="margin-top:18px"><p class="panel-copy">No scripts to check yet.</p></article>'}
    <article class="workspace-panel" style="margin-top:18px">
      <div class="panel-kicker">UI CHECK · THIS BROWSER</div>
      <div id="uiChecks"></div>
      <div class="h-row" style="margin-top:22px"><h2 style="font-size:16px">Recorded page errors</h2><span class="ln"></span></div>
      <div id="uiErrors"></div>
      <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap"><button class="btn btn-ghost btn-sm" type="button" id="uiClear">Clear errors</button><button class="btn btn-ghost btn-sm" type="button" id="uiCopy">Copy report</button></div>
    </article>
  </main>`;

  const script = `
var rows=[];
function chk(ok,label,detail,fix){rows.push({ok:ok,label:label,detail:detail||'',fix:fix||''});}
function mk(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
function render(){
  var box=document.getElementById('uiChecks');box.textContent='';
  rows.forEach(function(c){
    var r=mk('div','dg-row '+(c.ok?'ok':'bad'));r.appendChild(mk('span','dg-ic',c.ok?'✓':'✕'));
    var d=mk('div');d.appendChild(mk('b',null,c.label));
    if(c.detail)d.appendChild(mk('span',null,c.detail));
    if(!c.ok&&c.fix)d.appendChild(mk('em',null,'Fix: '+c.fix));
    r.appendChild(d);box.appendChild(r);
  });
  var eb=document.getElementById('uiErrors');eb.textContent='';
  var errs=[];try{errs=JSON.parse(sessionStorage.getItem('labmour-ui-errors')||'[]');}catch(e){}
  if(!errs.length){eb.appendChild(mk('p','panel-copy','No page errors recorded in this session.'));}
  errs.slice().reverse().forEach(function(x){eb.appendChild(mk('div','dg-err',new Date(x.t).toLocaleTimeString()+'  '+x.p+'  '+x.m+(x.s?'  ('+x.s.split('/').pop()+':'+x.l+')':'')));});
}
chk(true,'JavaScript is running','');
try{localStorage.setItem('__t','1');localStorage.removeItem('__t');chk(true,'Browser storage works','');}catch(e){chk(false,'Browser storage works','Blocked (private mode or cookies off).','Theme choice and the welcome screen will not be remembered.');}
var hasCss=!!(window.CSS&&CSS.supports);
chk(hasCss&&CSS.supports('background','conic-gradient(red,blue)'),'Glowing card borders (conic-gradient)','','Update your browser.');
chk(hasCss&&(CSS.supports('backdrop-filter','blur(4px)')||CSS.supports('-webkit-backdrop-filter','blur(4px)')),'Glass blur (backdrop-filter)','','Update your browser. Panels still work without it.');
chk(!!(window.CSS&&CSS.registerProperty),'Animated borders (@property)','','Update your browser. The borders just will not rotate.');
chk(true,'Theme: '+(document.documentElement.getAttribute('data-theme')||'Aether (default)'),'');
chk(!!document.querySelector('.nav'),'Navigation bar rendered','','Reload the page. If it stays missing, a script error stopped the page (see below).');
if(document.fonts&&document.fonts.check){chk(document.fonts.check('16px Sora'),'Sora font loaded','','Google Fonts may be blocked. The site falls back to a system font.');}
fetch('/api/diag/ping').then(function(r){return r.json();}).then(function(d){chk(!!d.ok,'Server reachable from this browser','');render();}).catch(function(){chk(false,'Server reachable from this browser','The request failed.','Check your connection.');render();});
document.getElementById('uiClear').addEventListener('click',function(){try{sessionStorage.removeItem('labmour-ui-errors');}catch(e){}render();});
document.getElementById('uiCopy').addEventListener('click',function(){
  var t=rows.map(function(c){return (c.ok?'[ok] ':'[FAIL] ')+c.label+(c.detail?' - '+c.detail:'');}).join('\\n');
  t+='\\n\\nErrors:\\n'+(sessionStorage.getItem('labmour-ui-errors')||'none');copyText(t);
});
render();
`;
  res.send(page({ req, title: "VALUTMOR — Diagnostics", active: "diag", body, script }));
});

// ==================== FREE TAB (quick upload, time-limited, no key) ====================
const FREE_UNIT_MS = { minutes: 60 * 1000, hours: 60 * 60 * 1000, days: 24 * 60 * 60 * 1000 };
const FREE_MIN_MS = 5 * 60 * 1000;        // 5 minutes
const FREE_MAX_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

/** Turns a user-supplied amount + unit into milliseconds, clamped to a sane range. */
function parseFreeDuration(amount, unit) {
  const n = Number(amount);
  const unitMs = FREE_UNIT_MS[String(unit)];
  if (!unitMs || !Number.isFinite(n) || n <= 0) return null;
  const ms = Math.round(n * unitMs);
  if (ms < FREE_MIN_MS || ms > FREE_MAX_MS) return null;
  return ms;
}

/** True while a script's standalone free window (set from the Free tab) is still open. */
function isScriptFreeUntilActive(script) {
  if (!script || !script.freeUntil) return false;
  const t = new Date(script.freeUntil).getTime();
  return Number.isFinite(t) && t > Date.now();
}

app.post("/api/free/create", requireAuth, async (req, res) => {
  const { name, source, duration } = req.body || {};
  if (!name || typeof name !== "string") return res.status(400).json({ error: "Script name is required" });
  if (!source || typeof source !== "string" || !source.trim()) return res.status(400).json({ error: "Lua source is required" });
  if (source.length > MAX_SOURCE_CHARS) return res.status(413).json({ error: `File too large. Maximum ${Math.floor(MAX_SOURCE_CHARS / (1024 * 1024))}MB.` });
  const durationMs = parseFreeDuration(req.body.durationAmount, req.body.durationUnit);
  if (!durationMs) return res.status(400).json({ error: "Enter a valid time between 5 minutes and 90 days." });

  const userId = String(req.session.user.id);
  const db = readDB().slice();
  const owned = db.filter((s) => String(s.ownerId) === userId).length;
  const premium = isPremium(userId);
  const limit = scriptLimitFor(userId);
  if (owned >= limit) {
    return res.status(403).json({
      error: isUltra(userId)
        ? `Script limit reached (${owned}/${limit}).`
        : premium
          ? `Premium allows ${limit} scripts (${owned}/${limit}). Upgrade to Ultra for unlimited.`
          : `Free plan allows ${limit} scripts (${owned}/${limit}). Redeem Premium (${SCRIPT_LIMIT.premium}) or Ultra (unlimited).`,
      limitReached: true, count: owned, limit, premium, plan: getUserPlan(userId) || "free",
    });
  }

  const id = generateId();
  const filename = `${id}.lua`;
  const protectedPayload = protectSource(source, id);
  const freeUntil = new Date(Date.now() + durationMs).toISOString();

  const script = {
    id, name: name.trim().slice(0, 100), filename, enabled: true,
    protected: true, obfuscated: false,
    ownerId: userId, ownerUsername: req.session.user.username,
    guildId: null, freeUntil, createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  try {
    await saveScriptSource(id, protectedPayload);
    db.push(script);
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    await deleteScriptSource(id).catch(() => {});
    console.error("❌ Free script creation persistence failed:", e.message);
    return res.status(503).json({ error: "The script could not be durably saved. Please retry." });
  }

  console.log(`Free script created: "${script.name}" (${script.id}) by ${script.ownerId}, free until ${freeUntil}`);

  const base = getBaseUrl(req);
  res.json({
    success: true,
    script: { id: script.id, name: script.name, freeUntil },
    loader: `loadstring(game:HttpGet("${base}/api/loader/${id}.lua"))()`,
  });
});

app.post("/api/free/:id/end", requireAuth, async (req, res) => {
  const db = readDB().map((item) => ({ ...item }));
  const script = db.find((x) => String(x.id) === String(req.params.id));
  if (!script) return res.status(404).json({ error: "Script not found" });
  if (String(script.ownerId) !== String(req.session.user.id)) return res.status(403).json({ error: "Forbidden" });
  script.freeUntil = null;
  script.updatedAt = new Date().toISOString();
  try {
    await writeJSONChecked(DB_FILE, db);
  } catch (e) {
    return res.status(503).json({ error: "Could not save. Please retry." });
  }
  res.json({ success: true });
});

app.get("/api/free/list", requireAuth, (req, res) => {
  const db = readDB();
  const userId = String(req.session.user.id);
  const base = getBaseUrl(req);
  const list = db
    .filter((s) => String(s.ownerId) === userId && s.freeUntil)
    .map((s) => ({
      id: s.id, name: s.name, freeUntil: s.freeUntil,
      active: isScriptFreeUntilActive(s),
      loader: `loadstring(game:HttpGet("${base}/api/loader/${s.id}.lua"))()`,
    }))
    .sort((a, b) => String(b.freeUntil).localeCompare(String(a.freeUntil)));
  res.json(list);
});

app.get("/free", requireAuth, (req, res) => {
  const body = `<main class="wrap" style="padding:40px 0 60px">
  <div class="h-row"><h2>Free scripts</h2><div class="ln"></div></div>
  <p style="color:var(--mute);margin-bottom:20px;max-width:640px">
    Upload a script, choose your own amount of time, and get a loadstring with no key needed.
    It locks itself automatically once the time is up.
  </p>

  <section class="form">
    <input id="freeName" placeholder="Script name" maxlength="100">
    <label class="l" style="margin-top:12px">Free for</label>
    <div style="display:flex;gap:10px;grid-column:1/-1;margin-bottom:8px">
      <input id="freeAmount" type="number" min="1" step="1" value="1" placeholder="Amount" style="width:120px;padding:12px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--panel);color:var(--ink);font:inherit">
      <select id="freeUnit" style="flex:1;padding:12px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--panel);color:var(--ink);font:inherit">
        <option value="minutes">Minutes</option>
        <option value="hours" selected>Hours</option>
        <option value="days">Days</option>
      </select>
    </div>
    <p style="color:var(--mute2);font-size:12px;margin:-8px 0 14px;grid-column:1/-1">Between 5 minutes and 90 days.</p>
    <div class="file-row">
      <label class="btn btn-ghost btn-sm" for="freeFile">Choose .lua / .txt file</label>
      <input id="freeFile" type="file" accept=".lua,.txt,text/plain">
      <span id="freeFileName">No file selected</span>
    </div>
    <textarea id="freeSource" placeholder="Or paste your Lua source here" style="min-height:260px"></textarea>
    <div style="display:flex;gap:10px;flex-wrap:wrap;grid-column:1/-1">
      <button class="btn btn-gold" id="freeBtn" type="button" onclick="createFree()">Create free script</button>
    </div>
  </section>

  <div id="freeResult" class="workspace-panel" style="display:none;margin-top:18px">
    <div class="panel-kicker">READY</div>
    <h2 id="freeResultName" style="margin-bottom:6px"></h2>
    <p class="panel-copy" id="freeResultExpiry" style="margin-bottom:14px"></p>
    <div class="term" style="margin:0 0 14px"><div class="term-bar"><span></span><span></span><span></span></div><pre id="freeResultCode" class="mono" style="padding:16px;white-space:pre-wrap;word-break:break-all"></pre></div>
    <button class="btn btn-ghost btn-sm" type="button" onclick="copyText($('freeResultCode').textContent)">Copy loadstring</button>
  </div>

  <div class="h-row" style="margin-top:36px"><h2 style="font-size:18px">Your free scripts</h2><div class="ln"></div></div>
  <div id="freeList"><p class="panel-copy">Loading…</p></div>
</main>`;

  const script = `
var MAX=${MAX_SOURCE_CHARS};
function readFreeFile(input){
  var f=input.files&&input.files[0]; if(!f)return;
  if(f.size>MAX){toast('File is too large','err');input.value='';return;}
  $('freeFileName').textContent=f.name;
  var r=new FileReader();
  r.onload=function(){ $('freeSource').value=String(r.result||''); };
  r.readAsText(f);
}
$('freeFile').addEventListener('change',function(){readFreeFile(this);});

function fmtLeft(iso){
  var ms=new Date(iso).getTime()-Date.now();
  if(ms<=0)return 'Expired';
  var m=Math.floor(ms/60000), h=Math.floor(m/60), d=Math.floor(h/24);
  if(d>0)return d+'d '+(h%24)+'h left';
  if(h>0)return h+'h '+(m%60)+'m left';
  return Math.max(1,m)+'m left';
}

async function createFree(){
  var name=$('freeName').value.trim();
  var source=$('freeSource').value;
  var amount=$('freeAmount').value;
  var unit=$('freeUnit').value;
  if(!name){toast('Enter a script name','err');return;}
  if(!source.trim()){toast('Add a script (upload or paste)','err');return;}
  if(!amount||Number(amount)<=0){toast('Enter how long it should stay free','err');return;}
  var btn=$('freeBtn');btn.disabled=true;btn.textContent='Creating...';
  try{
    var r=await fetch('/api/free/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name,source:source,durationAmount:amount,durationUnit:unit})});
    var d=await r.json().catch(function(){return {};});
    if(!r.ok){toast(d.error||'Could not create','err');btn.disabled=false;btn.textContent='Create free script';return;}
    $('freeResult').style.display='';
    $('freeResultName').textContent=d.script.name;
    $('freeResultExpiry').textContent='Free until '+new Date(d.script.freeUntil).toLocaleString();
    $('freeResultCode').textContent=d.loader;
    $('freeName').value='';$('freeSource').value='';$('freeAmount').value='1';$('freeFileName').textContent='No file selected';$('freeFile').value='';
    toast('Free script created','ok');
    loadFreeList();
  }catch(e){toast('Server error','err');}
  btn.disabled=false;btn.textContent='Create free script';
}

async function endFree(id,btn){
  if(!confirm('End free access now? A key will be required after this.'))return;
  btn.disabled=true;
  try{
    var r=await fetch('/api/free/'+id+'/end',{method:'POST'});
    var d=await r.json().catch(function(){return {};});
    if(!r.ok){toast(d.error||'Could not end','err');btn.disabled=false;return;}
    toast('Free access ended','ok');
    loadFreeList();
  }catch(e){toast('Server error','err');btn.disabled=false;}
}

async function loadFreeList(){
  var box=$('freeList');
  try{
    var r=await fetch('/api/free/list');
    var list=await r.json();
    if(!Array.isArray(list)||!list.length){box.innerHTML='<p class="panel-copy">No free scripts yet.</p>';return;}
    box.innerHTML=list.map(function(s){
      return '<div class="workspace-panel" style="margin-top:12px">'
        +'<div class="panel-kicker">'+(s.active?'ACTIVE':'EXPIRED')+'</div>'
        +'<h2 style="margin-bottom:4px">'+s.name.replace(/</g,'&lt;')+'</h2>'
        +'<p class="panel-copy" style="margin-bottom:12px">'+(s.active?fmtLeft(s.freeUntil):'No longer free — needs a key now')+'</p>'
        +'<div style="display:flex;gap:10px;flex-wrap:wrap">'
        +'<button class="btn btn-ghost btn-sm" type="button" onclick="copyText('+JSON.stringify(s.loader)+')">Copy loadstring</button>'
        +(s.active?'<button class="btn btn-ghost btn-sm" type="button" onclick="endFree(\\''+s.id+'\\',this)">End free now</button>':'')
        +'</div></div>';
    }).join('');
  }catch(e){box.innerHTML='<p class="panel-copy">Could not load your free scripts.</p>';}
}
loadFreeList();
`;
  res.send(page({ req, title: "VALUTMOR — Free", active: "free", body, script, workspace: true }));
});

// ==================== OWNER BOT SERVERS ====================
function formatServerTime(iso) {
  if (!iso) return "never";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "never" : d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

app.get("/admin/servers", isAdmin, (req, res) => {
  const stats = readBotStats();
  const catalog = getBotCatalog();
  const known = new Set(catalog.map((b) => b.id));
  // Include any bot ids that reported in but are not in the catalog
  const extra = Object.keys(stats).filter((id) => !known.has(id)).map((id) => ({
    id, name: (stats[id] && stats[id].botName) || `Bot ${id}`, tag: "", clientId: (stats[id] && stats[id].clientId) || "",
  }));
  const bots = catalog.filter((b) => b.full || stats[b.id]).concat(extra);

  const uniqueGuilds = new Map();
  for (const entry of Object.values(stats)) {
    if (!entry || !Array.isArray(entry.guilds)) continue;
    for (const g of entry.guilds) if (g && g.id) uniqueGuilds.set(String(g.id), g);
  }

  const cards = bots.map((bot) => {
    const entry = stats[bot.id];
    const guilds = entry && Array.isArray(entry.guilds) ? entry.guilds.slice().sort((a, b) => (b.memberCount || 0) - (a.memberCount || 0)) : [];
    const count = entry && typeof entry.guildCount === "number" ? entry.guildCount : guilds.length;
    const rows = guilds.length
      ? guilds.map((g) => `<div class="srv-row"><div><b>${escapeHtml(g.name || "Unknown server")}</b><span class="mono">${escapeHtml(g.id)}</span></div><div class="srv-side"><span>${Number(g.memberCount || 0).toLocaleString("en-US")} members</span>${safeInvite(g.invite) ? `<a class="btn btn-discord btn-sm" href="${escapeHtml(safeInvite(g.invite))}" target="_blank" rel="noopener">Join</a>` : `<button class="btn btn-ghost btn-sm" type="button" data-invite data-bot="${escapeHtml(bot.id)}" data-guild="${escapeHtml(g.id)}">Get invite</button>`}</div></div>`).join("")
      : `<p class="panel-copy" style="margin:14px 0 0">${entry ? "This bot is not in any servers." : "No data yet. This bot has not reported its servers."}</p>`;
    return `<article class="workspace-panel bot-card" style="margin-top:18px">
      <div class="panel-kicker">BOT ${escapeHtml(bot.id)}${bot.tag ? " · " + escapeHtml(bot.tag) : ""}</div>
      <h2>${escapeHtml(bot.name)}</h2>
      <div class="kv"><div><span>Servers</span><b>${count}</b></div><div><span>Last reported</span><b>${escapeHtml(formatServerTime(entry && entry.updatedAt))}</b></div></div>
      <div class="srv-list">${rows}</div>
    </article>`;
  }).join("");

  const body = `<main class="wrap" style="padding-bottom:60px">
    <div class="workspace-panel page-head">
      <div class="panel-kicker">OWNER TOOL / BOT SERVERS</div>
      <h1>Bot servers</h1>
      <p>See which Discord servers each VALUTMOR bot is in. This area is restricted to owner accounts.</p>
    </div>
    <style>
      .srv-list{margin-top:16px;border:1px solid var(--line);border-radius:14px;overflow:hidden}
      .srv-list:empty{display:none}
      .srv-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 15px;font-size:13px;border-bottom:1px solid var(--line)}
      .srv-row:last-child{border-bottom:none}
      .srv-row div{display:flex;flex-direction:column;gap:3px;min-width:0}
      .srv-row div b{overflow-wrap:anywhere}
      .srv-row span{color:var(--mute);font-size:12px}
      .srv-row .srv-side{flex-direction:row;align-items:center;gap:10px;flex-shrink:0}
    </style>
    <section class="workspace-panel" style="margin-top:18px">
      <div class="kv" style="margin-top:0"><div><span>Bots reporting</span><b>${Object.keys(stats).length}</b></div><div><span>Unique servers (all bots)</span><b>${uniqueGuilds.size}</b></div></div>
      <label class="l" style="margin-top:16px">Search servers<input id="srvSearch" type="search" placeholder="Server name or ID"></label>
    </section>
    ${cards || '<div class="workspace-panel" style="margin-top:18px"><p class="panel-copy">No bots have reported yet.</p></div>'}
  </main>`;
  const script = `
document.addEventListener('click',async function(e){
  var b=e.target.closest('[data-invite]');if(!b)return;
  var old=b.textContent;b.disabled=true;b.textContent='Creating...';
  try{
    var r=await fetch('/api/admin/guilds/'+encodeURIComponent(b.dataset.bot)+'/'+encodeURIComponent(b.dataset.guild)+'/invite',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    var d=await r.json().catch(function(){return {};});
    if(!r.ok||!d.invite){toast(d.error||'Could not create invite','err');b.disabled=false;b.textContent=old;return;}
    var a=document.createElement('a');a.className='btn btn-discord btn-sm';a.href=d.invite;a.target='_blank';a.rel='noopener';a.textContent='Join';
    b.replaceWith(a);toast('Invite ready','ok');
  }catch(err){toast('Server error','err');b.disabled=false;b.textContent=old;}
});
document.getElementById('srvSearch').addEventListener('input',function(e){
  var q=e.target.value.toLowerCase().trim();
  document.querySelectorAll('.srv-row').forEach(function(row){
    row.style.display=(!q||row.textContent.toLowerCase().includes(q))?'':'none';
  });
});
`;
  res.send(page({ req, title: "THE LAB — Bot Servers", active: "servers", body, script }));
});

// ==================== ADMIN PAGE ====================

app.get("/admin/dashboard", isAdmin, (req, res) => {
  const db = readDB();
  const keys = readKeys();
  const premium = readPremium();
  const pkeys = readPremiumKeys();

  const rows = [
    ["Total scripts", db.length],
    ["Total users", new Set(db.map((s) => s.ownerId)).size],
    ["Total keys", keys.length],
    ["Enabled scripts", db.filter((s) => s.enabled).length],
    ["Premium users", Object.keys(premium).filter((id) => isPremium(id)).length],
    ["Premium keys (unused)", pkeys.filter((k) => !k.redeemedBy).length],
    ["Premium keys (redeemed)", pkeys.filter((k) => k.redeemedBy).length],
    ["Discord servers (all bots)", readJSON(GUILDS_FILE, []).length],
    ["Payments to review", readPayments().filter((o) => o.status === "submitted").length],
  ];
  const body = `<main class="wrap center"><div class="card" style="width:min(560px,100%)">
    <h1>Admin overview</h1>
    <div class="kv">${rows.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>
    <div class="stack">
      <a class="btn btn-ghost btn-block" href="/admin/sources">🕵 Player Source</a>
      <a class="btn btn-ghost btn-block" href="/admin/servers">🤖 Bot Servers</a>
      <a class="btn btn-ghost btn-block" href="/admin/payments">💸 Payments</a>
      <a class="btn btn-ghost btn-block" href="/diagnostics">Diagnostics</a>
      <a class="btn btn-ghost btn-block" href="/dashboard">Back to dashboard</a>
    </div>
  </div></main>`;
  res.send(page({ req, title: "THE LAB — Admin", active: "admin", body, bare: true }));
});

// ==================== HEALTH CHECK ====================
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    uptime: process.uptime(),
    databaseReady: !!databaseReady,
  });
});

// ==================== GUI RECREATOR (image -> editable spec) ====================
app.get("/api/gui/models", (req, res) => {
  guiCors(res);
  const configured = { gemini: !!GEMINI_API_KEY, openrouter: !!OPENROUTER_API_KEY, groq: !!GROQ_API_KEY };
  if (!GROQ_API_KEY && !GEMINI_API_KEY && !OPENROUTER_API_KEY) return res.status(503).json({ ok: false, error: "missing_key" });
  if (!GROQ_API_KEY) return res.json({ ok: true, configured, provider: GEMINI_API_KEY ? "gemini" : "openrouter", model: GEMINI_API_KEY ? GEMINI_MODEL : OPENROUTER_MODEL });
  axios.get("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + GROQ_API_KEY }, timeout: 20000 })
    .then((r) => {
      const ids = (r.data && r.data.data ? r.data.data : []).map((x) => (x && x.id) || "").filter(Boolean);
      res.json({ ok: true, configured, provider: "groq", model: GROQ_MODEL, models: ids });
    })
    .catch((e) => res.status(502).json({ ok: false, error: "models_failed", message: e.response ? JSON.stringify(e.response.data).slice(0, 300) : e.message }));
});
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "llama-4-scout-17b-16e-instruct";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "nvidia/nemotron-3.5-super-vl:free";
const GUI_RATE_LIMIT = 12; // analyses per minute per IP
const guiRateMap = new Map();
const GUI_TYPES = ["Frame", "TextLabel", "TextButton", "TextBox", "ImageLabel"];
let guiLastPick = "";

// ==================== CODE GENERATOR (v1.7.1) ====================
const CODE_RATE_LIMIT = 20; // generations per minute per IP
const codeRateMap = new Map();
const OPENROUTER_TEXT_MODELS = (process.env.OPENROUTER_TEXT_MODELS || "deepseek/deepseek-chat-v3-0324:free,qwen/qwen3-coder:free,meta-llama/llama-3.3-70b-instruct:free").split(",").map((s) => s.trim()).filter(Boolean);
const CODE_TIMEOUT_MS = 90000;
let groqTextModelCache = { model: "", at: 0 };

function codeStripFences(text) {
  let out = String(text || "").replace(/^\uFEFF/, "").trim();
  const fence = /^```[a-zA-Z0-9_+\-]*\s*\n([\s\S]*?)\n?\s*```\s*$/;
  const m = fence.exec(out);
  if (m) out = m[1];
  return out.trim();
}

function codeExtractText(data) {
  try {
    if (data && data.choices && data.choices[0]) {
      const msg = data.choices[0].message || {};
      return String(msg.content || "");
    }
    if (data && data.candidates && data.candidates[0]) {
      const parts = (data.candidates[0].content && data.candidates[0].content.parts) || [];
      return parts.map((p) => p.text || "").join("");
    }
  } catch (e) {}
  return "";
}

async function codeViaGroq(prompt, sys) {
  let model = "";
  if (groqTextModelCache.model && Date.now() - groqTextModelCache.at < 10 * 60 * 1000) {
    model = groqTextModelCache.model;
  } else {
    try {
      const r = await axios.get("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + GROQ_API_KEY }, timeout: 20000 });
      const ids = ((r.data && r.data.data) || []).map((x) => (x && x.id) || "").filter(Boolean);
      const bad = /whisper|orpheus|guard|embed|tts|vision/i;
      const gpt = ids.filter((id) => /gpt-oss/i.test(id) && !bad.test(id));
      model = (gpt.find((id) => /120b/i.test(id)) || gpt[0] || ids.find((id) => /qwen/i.test(id) && !bad.test(id)) || GROQ_MODEL);
      groqTextModelCache = { model, at: Date.now() };
    } catch (e) {
      model = GROQ_MODEL;
    }
  }
  const r = await axios.post(
    "https://api.groq.com/openai/v1/chat/completions",
    { model, messages: [{ role: "system", content: sys }, { role: "user", content: prompt }], max_tokens: 8192, temperature: 0.2 },
    { headers: { Authorization: "Bearer " + GROQ_API_KEY, "Content-Type": "application/json" }, timeout: CODE_TIMEOUT_MS }
  );
  const text = codeExtractText(r.data);
  if (!text) throw new Error("empty response");
  return { code: codeStripFences(text), provider: "groq", model };
}

async function codeViaOpenRouter(prompt, sys) {
  let lastErr = null;
  for (const model of OPENROUTER_TEXT_MODELS) {
    try {
      const r = await axios.post(
        "https://openrouter.ai/api/v1/chat/completions",
        { model, messages: [{ role: "system", content: sys }, { role: "user", content: prompt }], max_tokens: 8192, temperature: 0.2 },
        { headers: { Authorization: "Bearer " + OPENROUTER_API_KEY, "Content-Type": "application/json", "HTTP-Referer": "https://valutmor.up.railway.app", "X-Title": "VALUTMOR Code" }, timeout: CODE_TIMEOUT_MS }
      );
      const text = codeExtractText(r.data);
      if (text) return { code: codeStripFences(text), provider: "openrouter", model };
      lastErr = new Error("empty response");
    } catch (e) {
      lastErr = e;
      if (e.response && (e.response.status === 401 || e.response.status === 403)) throw new Error("openrouter key rejected");
    }
  }
  throw lastErr || new Error("no openrouter model answered");
}

async function codeViaGemini(prompt, sys) {
  const r = await axios.post(
    "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL + ":generateContent?key=" + encodeURIComponent(GEMINI_API_KEY),
    { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 8192, temperature: 0.2 } },
    { headers: { "Content-Type": "application/json" }, timeout: CODE_TIMEOUT_MS }
  );
  const text = codeExtractText(r.data);
  if (!text) throw new Error("empty response");
  return { code: codeStripFences(text), provider: "gemini", model: GEMINI_MODEL };
}

app.options("/api/ai/code", (req, res) => {
  guiCors(res);
  res.sendStatus(204);
});

app.post("/api/ai/code", async (req, res) => {
  guiCors(res);
  try {
    if (!GEMINI_API_KEY && !GROQ_API_KEY && !OPENROUTER_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "missing_key",
        message: "No AI key is set. Add GEMINI_API_KEY (aistudio.google.com) or OPENROUTER_API_KEY (openrouter.ai, email signup only) in Railway to generate code.",
      });
    }
    const ip = String((req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip || "unknown");
    const now = Date.now();
    const hits = (codeRateMap.get(ip) || []).filter((t) => now - t < 60000);
    if (hits.length >= CODE_RATE_LIMIT) return res.status(429).json({ ok: false, error: "rate_limited", message: "Too many generations this minute, try again shortly." });
    hits.push(now);
    codeRateMap.set(ip, hits);

    const prompt = typeof (req.body || {}).prompt === "string" ? req.body.prompt.trim() : "";
    const language = typeof (req.body || {}).language === "string" ? req.body.language.trim().slice(0, 40) : "";
    if (!prompt) return res.status(400).json({ ok: false, error: "bad_prompt", message: "Tell it what code you need." });
    if (prompt.length > 8000) return res.status(400).json({ ok: false, error: "too_long", message: "Prompt too long (8000 character limit)." });

    const sys = [
      "You are VALUTMOR Code, an expert code generator.",
      "Write complete, working code for the user's request.",
      "Return ONLY the code itself: no explanations, no markdown code fences, no prose before or after.",
      "If a comment header helps, write it as a comment in the code itself.",
      language ? "The output language is: " + language + "." : "Pick the most sensible language for the request and state it as a first-line comment.",
    ].join(" ");

    let out = null, lastErr = null;
    const providers = [];
    if (GEMINI_API_KEY) providers.push(codeViaGemini);
    if (OPENROUTER_API_KEY) providers.push(codeViaOpenRouter);
    if (GROQ_API_KEY) providers.push(codeViaGroq);
    for (const fn of providers) {
      try {
        out = await fn(prompt, sys);
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!out) {
      const detail = lastErr && lastErr.response ? JSON.stringify(lastErr.response.data).slice(0, 160) : lastErr && lastErr.message ? lastErr.message.slice(0, 160) : "network";
      return res.status(502).json({ ok: false, error: "generate_failed", message: "Code generation failed (" + detail + ")." });
    }
    res.json({ ok: true, code: out.code, provider: out.provider, model: out.model });
  } catch (e) {
    res.status(500).json({ ok: false, error: "server_error", message: (e && e.message) || "Unexpected error." });
  }
});

// ---- /codegen page ----
app.get("/codegen", (req, res) => {
  res.send(page({
    req,
    title: "Code Generator \u2014 VALUTMOR",
    active: "",
    body: `
    <style>
      .cg{max-width:880px;margin:0 auto;padding:58px 0 90px}
      .cg-kicker{font-family:var(--mono);font-size:11px;letter-spacing:4px;color:var(--mute);text-transform:uppercase}
      .cg-h1{font-family:'Sora',sans-serif;font-size:clamp(34px,6vw,56px);line-height:1.05;margin:10px 0 12px;color:var(--ink)}
      .cg-lead{color:var(--mute);font-size:15px;max-width:560px;margin:0 0 28px}
      .cg-card{border:1px solid var(--line);border-radius:22px;background:rgba(255,255,255,.03);backdrop-filter:blur(14px);padding:22px;box-shadow:0 18px 50px rgba(0,0,0,.45)}
      .cg-card textarea{width:100%;min-height:140px;resize:vertical;border:1px solid var(--line);border-radius:14px;background:rgba(0,0,0,.45);color:var(--ink);padding:14px;font-size:14px;font-family:inherit;outline:none}
      .cg-card textarea:focus{border-color:rgba(255,255,255,.3)}
      .cg-row{display:flex;gap:10px;margin-top:12px;flex-wrap:wrap}
      .cg-row input{flex:1;min-width:200px;border:1px solid var(--line);border-radius:999px;background:rgba(0,0,0,.45);color:var(--ink);padding:11px 18px;font-size:13px;outline:none}
      .cg-status{min-height:20px;margin-top:12px;color:var(--mute);font-size:13px}
      .cg-outwrap{margin-top:14px;border:1px solid var(--line);border-radius:16px;background:rgba(0,0,0,.5);overflow:hidden}
      .cg-outhead{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--line);font-family:var(--mono);font-size:11px;letter-spacing:1px;color:var(--mute);text-transform:uppercase;flex-wrap:wrap}
      .cg-minibtn{border:1px solid var(--line);border-radius:999px;background:rgba(255,255,255,.05);color:var(--ink);font-size:11px;letter-spacing:.5px;padding:5px 12px;cursor:pointer}
      .cg-minibtn:hover{background:rgba(255,255,255,.12)}
      .cg-out{margin:0;padding:16px;max-height:520px;overflow:auto;font-family:var(--mono);font-size:12.5px;line-height:1.55;color:var(--ink);white-space:pre}
    </style>
    <main class="wrap">
      <section class="cg">
        <div class="cg-kicker">VALUTMOR CODE</div>
        <h1 class="cg-h1">Code generator</h1>
        <p class="cg-lead">Describe what you need. A chain of AI providers writes the full code and rotates automatically when one is busy.</p>
        <div class="cg-card">
          <textarea id="cgPrompt" placeholder="e.g. a Roblox Lua script that gives players a speed boost when they touch a pad, with a 5 second cooldown"></textarea>
          <div class="cg-row">
            <input id="cgLang" placeholder="Language (default: Lua)" />
            <button id="cgGo" class="btn btn-gold" type="button">Generate</button>
          </div>
          <div id="cgStatus" class="cg-status"></div>
          <div id="cgOutWrap" class="cg-outwrap" style="display:none">
            <div class="cg-outhead"><span id="cgProv"></span><span><button id="cgCopy" class="cg-minibtn" type="button">Copy</button> <button id="cgDl" class="cg-minibtn" type="button">Download</button></span></div>
            <pre id="cgOut" class="cg-out"></pre>
          </div>
        </div>
      </section>
    </main>
    <script>
    (function(){
      var out=document.getElementById('cgOut');
      function cgCopyText(t){ if(window.copyText){copyText(t);return;} try{navigator.clipboard.writeText(t);}catch(e){} }
      document.getElementById('cgGo').addEventListener('click',async function(){
        var btn=this,prompt=document.getElementById('cgPrompt').value.trim(),st=document.getElementById('cgStatus');
        if(!prompt){st.textContent='Describe what you need first.';return;}
        btn.disabled=true;st.textContent='Generating...';
        try{
          var r=await fetch('/api/ai/code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompt:prompt,language:document.getElementById('cgLang').value.trim()})});
          var d=await r.json();
          if(d && d.ok){
            out.textContent=d.code;
            document.getElementById('cgProv').textContent=d.provider+' \\u00b7 '+d.model;
            document.getElementById('cgOutWrap').style.display='block';
            st.textContent='';
          }else{ st.textContent=(d && d.message)||('Failed ('+r.status+')'); }
        }catch(e){ st.textContent='Network error, try again.'; }
        btn.disabled=false;
      });
      document.getElementById('cgCopy').addEventListener('click',function(){cgCopyText(out.textContent);});
      document.getElementById('cgDl').addEventListener('click',function(){
        try{var blob=new Blob([out.textContent],{type:'text/plain'});var a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='valutmor-code.txt';a.click();}catch(e){}
      });
    })();
    </script>`,
  }));
});



function guiCors(res) {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
}

function guiClampNum(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
}

function guiHex(v) {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null;
}

function sanitizeGuiSpec(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {
    guiName: String(raw.guiName || "RecreatedGui").replace(/[^\w \-]/g, "").slice(0, 50) || "RecreatedGui",
    canvas: { width: 1280, height: 720 },
    elements: [],
  };
  const seen = new Set();
  const list = Array.isArray(raw.elements) ? raw.elements.slice(0, 90) : [];
  for (const el of list) {
    if (!el || typeof el !== "object") continue;
    const type = GUI_TYPES.includes(el.type) ? el.type : "Frame";
    let id = typeof el.id === "string" && el.id.trim() ? el.id.trim().slice(0, 24) : "";
    if (!id || seen.has(id)) id = "e" + (out.elements.length + 1) + "_" + Math.random().toString(36).slice(2, 6);
    if (seen.has(id)) continue;
    const parent = el.parent && seen.has(el.parent) ? el.parent : null;
    const name = String(el.name || type).replace(/[^\w \-]/g, "").slice(0, 40) || type;
    out.elements.push({
      id,
      parent,
      type,
      name,
      text: typeof el.text === "string" ? el.text.slice(0, 300) : "",
      x: guiClampNum(el.x, -60, out.canvas.width, 0),
      y: guiClampNum(el.y, -60, out.canvas.height, 0),
      w: guiClampNum(el.w, 1, out.canvas.width, 100),
      h: guiClampNum(el.h, 1, out.canvas.height, 30),
      bg: guiHex(el.bg),
      color: guiHex(el.color) || "#ffffff",
      radius: guiClampNum(el.radius, 0, 240, 0),
      fontSize: guiClampNum(el.fontSize, 6, 96, 14),
      transparency: Math.max(0, Math.min(1, Number(el.transparency) || 0)),
      stroke: !!el.stroke,
      image: typeof el.image === "string" ? el.image.slice(0, 140) : null,
    });
    seen.add(id);
  }
  return out;
}

const GUI_VISION_PROMPT = [
  "You are given a screenshot of a user interface, usually a Roblox game GUI.",
  "Reconstruct it as a hierarchy of UI elements so it can be rebuilt in code.",
  "Return ONLY minified JSON, no markdown fences, matching this exact shape:",
  '{"guiName":"short name","canvas":{"width":1280,"height":720},"elements":[{"id":"e1","parent":null,"type":"Frame","name":"Background","text":"","x":0,"y":0,"w":1280,"h":720,"bg":"#111111","color":"#ffffff","radius":0,"fontSize":14,"transparency":0,"stroke":false,"image":null}]}',
  "Rules:",
  "- canvas is always width 1280 height 720; map the screenshot proportionally onto it, integers only.",
  "- type is one of Frame, TextLabel, TextButton, TextBox, ImageLabel. Use TextLabel for static text, TextButton for clickable-looking buttons, TextBox for input-looking fields, ImageLabel for icons or pictures.",
  "- parent is the id of the containing element, or null for top-level. Every parent must appear before its children.",
  "- name: short descriptive PascalCase name (it becomes the Instance name in the generated code).",
  "- text: the visible text, empty for non-text elements.",
  "- bg: background color hex like #1a1a1a, or null for fully transparent. color: text color hex.",
  "- radius: visible corner rounding in px. fontSize: text height in px. transparency: 0 opaque to 1 invisible. stroke: true if the element has a visible outline. image: one-line description for ImageLabel, else null.",
  "- Measure carefully: match positions, sizes, layering and colors as closely as you can, including stacked background frames and thin border frames.",
  "- At most 60 elements including the root container.",
].join("\n");

app.options("/api/gui/analyze", (req, res) => {
  guiCors(res);
  res.sendStatus(204);
});

app.post("/api/gui/analyze", async (req, res) => {
  guiCors(res);
  try {
    if (!GEMINI_API_KEY && !GROQ_API_KEY && !OPENROUTER_API_KEY) {
      return res.status(503).json({
        ok: false,
        error: "missing_key",
        message: "No AI key is set. Add GEMINI_API_KEY (aistudio.google.com, may ask for ID verification) or OPENROUTER_API_KEY (openrouter.ai, email signup only) in Railway to analyze images.",
      });
    }
    const ip = String((req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.ip || "unknown");
    const now = Date.now();
    const hits = (guiRateMap.get(ip) || []).filter((t) => now - t < 60000);
    if (hits.length >= GUI_RATE_LIMIT) return res.status(429).json({ ok: false, error: "rate_limited", message: "Too many recreations this minute, try again shortly." });
    hits.push(now);
    guiRateMap.set(ip, hits);

    const dataUrl = typeof (req.body || {}).image === "string" ? req.body.image : "";
    const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) return res.status(400).json({ ok: false, error: "bad_image", message: "Send the image as a base64 data URL." });
    const mime = m[1] === "image/jpg" ? "image/jpeg" : m[1];
    const b64 = m[2];
    if (b64.length > 9 * 1024 * 1024) return res.status(413).json({ ok: false, error: "too_large", message: "Image too large after compression." });

    let ai = null, usedProvider = "", lastErr = null;
    const providers = [];
    if (GEMINI_API_KEY) providers.push("gemini");
    if (OPENROUTER_API_KEY) providers.push("openrouter");
    if (GROQ_API_KEY) providers.push("groq");
    for (let pi = 0; pi < providers.length && !ai; pi++) {
      const provider = providers[pi];
      try {
        if (provider === "gemini") {
          ai = await axios.post(
            "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(GEMINI_MODEL) + ":generateContent",
            {
              contents: [{ role: "user", parts: [{ text: GUI_VISION_PROMPT }, { inline_data: { mime_type: mime, data: b64 } }] }],
              generationConfig: { temperature: 0.2, responseMimeType: "application/json", maxOutputTokens: 8192 },
            },
            { headers: { "x-goog-api-key": GEMINI_API_KEY, "Content-Type": "application/json" }, timeout: 90000 }
          );
          usedProvider = "gemini";
        } else if (provider === "openrouter") {
          const orCall = (modelId) => axios.post(
            "https://openrouter.ai/api/v1/chat/completions",
            {
              model: modelId,
              messages: [{ role: "user", content: [{ type: "text", text: GUI_VISION_PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }],
              temperature: 0.2,
              max_tokens: 8192,
            },
            { headers: { Authorization: "Bearer " + OPENROUTER_API_KEY, "Content-Type": "application/json", "X-Title": "VALUTMOR GUI Recreator" }, timeout: 90000 }
          );
          try {
            ai = await orCall(OPENROUTER_MODEL);
            usedProvider = "openrouter";
          } catch (orErr) {
            const os2 = orErr.response ? orErr.response.status : 0;
            const otxt = orErr.response ? JSON.stringify(orErr.response.data) : "";
            if ((os2 === 404 || os2 === 400) && /model|exist|access/i.test(otxt)) {
              const alt = /nemotron/i.test(OPENROUTER_MODEL) ? "google/gemma-4-26b-a4b-it:free" : "nvidia/nemotron-3.5-super-vl:free";
              ai = await orCall(alt);
              usedProvider = "openrouter";
            } else throw orErr;
          }
        } else if (provider === "groq") {
          const groqCall = (modelId) => axios.post(
            "https://api.groq.com/openai/v1/chat/completions",
            {
              model: modelId,
              messages: [{ role: "user", content: [{ type: "text", text: GUI_VISION_PROMPT }, { type: "image_url", image_url: { url: dataUrl } }] }],
              temperature: 0.2,
              max_tokens: 8192,
            },
            { headers: { Authorization: "Bearer " + GROQ_API_KEY, "Content-Type": "application/json" }, timeout: 90000 }
          );
          try {
            ai = await groqCall(GROQ_MODEL);
            usedProvider = "groq";
          } catch (modelErr) {
            const ms = modelErr.response ? modelErr.response.status : 0;
            const mtxt = modelErr.response ? JSON.stringify(modelErr.response.data) : "";
            if ((ms === 404 || ms === 400) && /model|exist|access|decommission/i.test(mtxt)) {
              let pick = "";
              try {
                const list = await axios.get("https://api.groq.com/openai/v1/models", { headers: { Authorization: "Bearer " + GROQ_API_KEY }, timeout: 20000 });
                const ids = (list.data && list.data.data ? list.data.data : []).map((x) => (x && x.id) || "").filter(Boolean);
                const prefs = [/^llama-4-scout/i, /^meta-llama\/llama-4-scout/i, /scout/i, /maverick/i, /vision/i];
                for (const re of prefs) {
                  const hit = ids.find((id) => re.test(id) && !/guard|whisper|tts|embed|compound/i.test(id));
                  if (hit) { pick = hit; break; }
                }
              } catch (e) {}
              guiLastPick = pick;
              if (pick && pick !== GROQ_MODEL) {
                ai = await groqCall(pick);
                usedProvider = "groq";
              } else {
                lastErr = modelErr;
                console.error("GUI analyze: Groq has no vision model, trying next provider");
              }
            } else throw modelErr;
          }
        }
      } catch (providerErr) {
        lastErr = providerErr;
      }
    }
    if (!ai) {
      const aiErr = lastErr;
      const status = aiErr && aiErr.response ? aiErr.response.status : 0;
      const detail = aiErr && aiErr.response ? JSON.stringify(aiErr.response.data).slice(0, 200) : (aiErr ? aiErr.message : "no provider configured");
      console.error("GUI analyze upstream error:", status, detail);
      if (status === 401 || status === 403) {
        return res.status(502).json({ ok: false, error: "key_rejected", message: "The AI key was rejected by the provider (" + status + "). Check the key in Railway variables." });
      }
      if (status === 429) {
        return res.status(502).json({ ok: false, error: "rate_limited", message: "The AI provider is rate limiting the key right now. Wait a minute and try again." });
      }
      return res.status(502).json({ ok: false, error: "analyze_failed", message: "Image analysis failed (" + (status || "network") + "). " + detail.slice(0, 140) + (guiLastPick ? " [fallback model: " + guiLastPick + "]" : "") });
    }

    const cand = ai.data && ai.data.candidates && ai.data.candidates[0];
    const text = usedProvider === "gemini"
      ? (cand && cand.content && cand.content.parts ? cand.content.parts.map((p) => p.text || "").join("") : "")
      : (ai.data && ai.data.choices && ai.data.choices[0] && ai.data.choices[0].message ? ai.data.choices[0].message.content || "" : "");

    let raw = null;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      const mm = text.match(/\{[\s\S]*\}/);
      if (mm) {
        try { raw = JSON.parse(mm[0]); } catch (e2) {}
      }
    }
    const spec = sanitizeGuiSpec(raw);
    if (!spec || spec.elements.length === 0) return res.status(502).json({ ok: false, error: "bad_model_output", message: "Could not read a GUI out of that image, try a cleaner screenshot." });
    res.json({ ok: true, spec, model: GEMINI_MODEL });
  } catch (err) {
    console.error("GUI analyze error:", err.message);
    res.status(500).json({ ok: false, error: "server_error", message: "Something went wrong analyzing the image." });
  }
});


// ==================== IPA INSTALLER (v1.10.0) ====================
const zlib = require("zlib");
const IPA_MAX_MB = Number(process.env.IPA_MAX_MB || 1024);

function bplistStringAfter(data, keyStr) {
  const key = Buffer.from(keyStr, "latin1");
  let idx = data.indexOf(key);
  while (idx !== -1) {
    let p = idx + key.length;
    while (p < data.length && data[p] === 0x00) p++;
    const b = data[p];
    let len = -1;
    let shift = 0;
    if (b >= 0xa0 && b <= 0xaf) len = b & 0x0f;
    else if (b === 0x5f && data[p + 1] >= 0x80 && data[p + 1] <= 0x8f && p + 2 < data.length) { len = data[p + 2]; p += 1; }
    if (len > 0 && len < 64 && p + 1 + len <= data.length) {
      const s = data.slice(p + 1, p + 1 + len);
      let ok = true;
      for (const ch of s) { if (ch < 0x20 || ch > 0x7e) { ok = false; break; } }
      if (ok) return s.toString("ascii");
    }
    idx = data.indexOf(key, idx + 1);
  }
  return null;
}

function parseInfoPlistXml(raw) {
  const s = raw.toString("utf8");
  const grab = (key) => {
    const m = s.match(new RegExp("<key>" + key + "</key>\\s*<string>([^<]*)</string>"));
    return m ? m[1] : null;
  };
  return {
    bundleId: grab("CFBundleIdentifier"),
    version: grab("CFBundleShortVersionString"),
    name: grab("CFBundleDisplayName") || grab("CFBundleName"),
  };
}

function parseInfoPlist(raw) {
  if (raw.length > 6 && raw.slice(0, 6).toString("latin1") === "bplist") {
    return {
      bundleId: bplistStringAfter(raw, "CFBundleIdentifier"),
      version: bplistStringAfter(raw, "CFBundleShortVersionString"),
      name: bplistStringAfter(raw, "CFBundleDisplayName") || bplistStringAfter(raw, "CFBundleName"),
    };
  }
  return parseInfoPlistXml(raw);
}

function ipaInfo(buf) {
  try {
    let eocd = -1;
    const scanStart = Math.max(0, buf.length - 66000);
    for (let i = buf.length - 22; i >= scanStart; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd === -1) return {};
    const count = buf.readUInt16LE(eocd + 10);
    let ptr = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count && ptr + 46 <= buf.length; n++) {
      if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
      const method = buf.readUInt16LE(ptr + 10);
      const compSize = buf.readUInt32LE(ptr + 20);
      const nameLen = buf.readUInt16LE(ptr + 28);
      const extraLen = buf.readUInt16LE(ptr + 30);
      const commentLen = buf.readUInt16LE(ptr + 32);
      const lho = buf.readUInt32LE(ptr + 42);
      const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString("latin1");
      if (/^payload\/[^\/]+\.app\/info\.plist$/i.test(name) && lho + 30 <= buf.length && buf.readUInt32LE(lho) === 0x04034b50) {
        const lNameLen = buf.readUInt16LE(lho + 26);
        const lExtraLen = buf.readUInt16LE(lho + 28);
        const dataStart = lho + 30 + lNameLen + lExtraLen;
        const comp = buf.slice(dataStart, dataStart + compSize);
        const raw = method === 0 ? comp : zlib.inflateRawSync(comp);
        return parseInfoPlist(raw);
      }
      ptr += 46 + nameLen + extraLen + commentLen;
    }
    return {};
  } catch (err) {
    console.error("IPA info scan failed:", err.message || err);
    return {};
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function zipEntries(buf) {
  let eocd = -1;
  const scanStart = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("not_a_zip");
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count && ptr + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const modTime = buf.readUInt16LE(ptr + 12);
    const modDate = buf.readUInt16LE(ptr + 14);
    const lho = buf.readUInt32LE(ptr + 42);
    const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString("latin1");
    entries.push({ name, method, compSize, uncompSize, modTime, modDate, lho });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function zipEntryData(buf, e) {
  if (buf.readUInt32LE(e.lho) !== 0x04034b50) throw new Error("bad_local_header");
  const lNameLen = buf.readUInt16LE(e.lho + 26);
  const lExtraLen = buf.readUInt16LE(e.lho + 28);
  const dataStart = e.lho + 30 + lNameLen + lExtraLen;
  const comp = buf.slice(dataStart, dataStart + e.compSize);
  if (e.method === 0) return comp;
  if (e.method === 8) return zlib.inflateRawSync(comp);
  throw new Error("unsupported_compression_" + e.method);
}

function rebuildZip(buf, replacements) {
  const entries = zipEntries(buf);
  const parts = [];
  const central = [];
  let partsSize = 0;
  for (const e of entries) {
    let data;
    if (replacements && replacements.has(e.name)) data = replacements.get(e.name);
    else data = zipEntryData(buf, e);
    const nameBuf = Buffer.from(e.name, "latin1");
    const comp = zlib.deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const localOffset = partsSize;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(e.modTime, 10);
    lh.writeUInt16LE(e.modDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    parts.push(lh, nameBuf, comp);
    partsSize += 30 + nameBuf.length + comp.length;
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(e.modTime, 12);
    ch.writeUInt16LE(e.modDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(localOffset, 42);
    central.push(ch, nameBuf);
  }
  const cdOffset = partsSize;
  const cdBuf = Buffer.concat(central);
  const cdSize = cdBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

function bplReadBE(buf, off, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + buf[off + i];
  return v;
}

function bplistParse(buf) {
  if (buf.length < 40) throw new Error("bplist_too_small");
  if (buf.slice(0, 6).toString("latin1") !== "bplist") throw new Error("not_bplist");
  const t = buf.length - 32;
  const offsetIntSize = buf[t + 6];
  const refSize = buf[t + 7];
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const topObject = Number(buf.readBigUInt64BE(t + 16));
  const tableOffset = Number(buf.readBigUInt64BE(t + 24));
  if (offsetIntSize < 1 || offsetIntSize > 8 || refSize < 1 || refSize > 8) throw new Error("bad_bplist_sizes");
  const offsets = [];
  for (let i = 0; i < numObjects; i++) offsets.push(bplReadBE(buf, tableOffset + i * offsetIntSize, offsetIntSize));
  const memo = new Array(numObjects);
  function readLenAt(marker, off) {
    const info = marker & 0x0f;
    if (info !== 0x0f) return { len: info, header: 0 };
    const m2 = buf[off];
    if ((m2 >> 4) !== 0x1) throw new Error("bad_length_marker");
    const size = 1 << (m2 & 0x0f);
    return { len: bplReadBE(buf, off + 1, size), header: 1 + size };
  }
  function parseObject(idx) {
    if (idx < 0 || idx >= numObjects) throw new Error("bad_object_ref");
    if (memo[idx] !== undefined) return memo[idx];
    const off = offsets[idx];
    const marker = buf[off];
    const type = marker >> 4;
    const info = marker & 0x0f;
    let value;
    if (type === 0x0) {
      if (info === 0x0) value = null;
      else if (info === 0x8) value = false;
      else if (info === 0x9) value = true;
      else throw new Error("bad_atom");
    } else if (type === 0x1) {
      const size = 1 << info;
      if (size > 6) {
        let bv = 0n;
        for (let i = 0; i < size; i++) bv = (bv << 8n) | BigInt(buf[off + 1 + i]);
        if (size === 8 && bv >= 0x8000000000000000n) bv -= 0x10000000000000000n;
        value = Number(bv);
      } else {
        value = bplReadBE(buf, off + 1, size);
      }
    } else if (type === 0x2) {
      value = (info === 2) ? buf.readFloatBE(off + 1) : buf.readDoubleBE(off + 1);
    } else if (type === 0x3) {
      value = new Date((buf.readDoubleBE(off + 1) + 978307200) * 1000);
    } else if (type === 0x4 || type === 0x5 || type === 0x6) {
      const L = readLenAt(marker, off + 1);
      const start = off + 1 + L.header;
      const raw = buf.slice(start, start + L.len);
      if (type === 0x4) value = raw;
      else if (type === 0x5) value = raw.toString("latin1");
      else {
        const swapped = Buffer.alloc(raw.length - (raw.length % 2));
        for (let i = 0; i + 1 < swapped.length; i += 2) { swapped[i] = raw[i + 1]; swapped[i + 1] = raw[i]; }
        value = swapped.toString("utf16le");
      }
    } else if (type === 0x8) {
      value = { __uid: bplReadBE(buf, off + 1, info + 1) };
    } else if (type === 0xa || type === 0xc) {
      const L = readLenAt(marker, off + 1);
      const base = off + 1 + L.header;
      const arr = [];
      for (let i = 0; i < L.len; i++) arr.push(parseObject(bplReadBE(buf, base + i * refSize, refSize)));
      value = (type === 0xc) ? { __set: arr } : arr;
    } else if (type === 0xd) {
      const L = readLenAt(marker, off + 1);
      const base = off + 1 + L.header;
      const obj = {};
      for (let i = 0; i < L.len; i++) {
        const k = parseObject(bplReadBE(buf, base + i * refSize, refSize));
        const v = parseObject(bplReadBE(buf, base + (L.len + i) * refSize, refSize));
        obj[String(k)] = v;
      }
      value = obj;
    } else throw new Error("bad_bplist_type_" + type);
    memo[idx] = value;
    return value;
  }
  const root = parseObject(topObject);
  return { root, numObjects };
}

function bplLenPrefix(baseNibble, len) {
  if (len < 15) return Buffer.from([baseNibble | len]);
  let n = 0;
  while (len >= Math.pow(2, 8 * Math.pow(2, n))) n++;
  if (n > 3) n = 3;
  const size = Math.pow(2, n);
  const out = Buffer.alloc(2 + size);
  out[0] = baseNibble | 0x0f;
  out[1] = 0x10 | n;
  let v = len;
  for (let i = size - 1; i >= 0; i--) { out[2 + i] = v % 256; v = Math.floor(v / 256); }
  return out;
}

function bplistWrite(root) {
  const objects = [];
  const ids = new Map();
  function beBytes(v, size) {
    const out = Buffer.alloc(size);
    if (typeof v === "bigint") {
      for (let i = size - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
    } else {
      let x = v;
      for (let i = size - 1; i >= 0; i--) { out[i] = Number(x % 256); x = Math.floor(x / 256); }
    }
    return out;
  }
  function id(v) {
    if (typeof v === "object" && v !== null && !(v instanceof Buffer) && !(v instanceof Date)) {
      if (ids.has(v)) return ids.get(v);
      const idx = objects.length;
      objects.push(null);
      ids.set(v, idx);
      objects[idx] = encode(v);
      return idx;
    }
    const idx = objects.length;
    objects.push(encode(v));
    return idx;
  }
  function encode(v) {
    if (v === null || v === undefined) return Buffer.from([0x00]);
    if (v === true) return Buffer.from([0x09]);
    if (v === false) return Buffer.from([0x08]);
    if (typeof v === "number") {
      if (Number.isInteger(v)) {
        if (v >= 0 && v <= 255) return Buffer.concat([Buffer.from([0x10]), Buffer.from([v])]);
        if (v >= 0 && v <= 65535) return Buffer.concat([Buffer.from([0x11]), beBytes(v, 2)]);
        if (v >= 0 && v <= 4294967295) return Buffer.concat([Buffer.from([0x12]), beBytes(v, 4)]);
        let big = BigInt(v);
        if (big < 0) big = BigInt.asUintN(64, big);
        return Buffer.concat([Buffer.from([0x13]), beBytes(big, 8)]);
      }
      const out = Buffer.alloc(9);
      out[0] = 0x23;
      out.writeDoubleBE(v, 1);
      return out;
    }
    if (v instanceof Date) {
      const out = Buffer.alloc(9);
      out[0] = 0x33;
      out.writeDoubleBE(v.getTime() / 1000 - 978307200, 1);
      return out;
    }
    if (v instanceof Buffer) {
      const out = Buffer.concat([bplLenPrefix(0x40, v.length), v]);
      return out;
    }
    if (typeof v === "string") {
      if (/^[\x20-\x7e]*$/.test(v)) {
        const b = Buffer.from(v, "latin1");
        return Buffer.concat([bplLenPrefix(0x50, b.length), b]);
      }
      const le = Buffer.from(v, "utf16le");
      const be = Buffer.alloc(le.length);
      for (let i = 0; i + 1 < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; }
      return Buffer.concat([bplLenPrefix(0x60, v.length), be]);
    }
    if (v && v.__uid !== undefined) {
      let size = 1;
      let x = v.__uid;
      while (x >= 256 && size < 8) { size++; x = Math.floor(x / 256); }
      return Buffer.concat([Buffer.from([0x80 | (size - 1)]), beBytes(v.__uid, size)]);
    }
    if (Array.isArray(v) || (v && v.__set)) {
      const arr = Array.isArray(v) ? v : v.__set;
      const refs = arr.map((x) => id(x));
      const refSize = refs.length < 256 ? 1 : (refs.length < 65536 ? 2 : 4);
      const head = bplLenPrefix(0xa0, arr.length);
      const refBufs = refs.map((r) => beBytes(r, refSize));
      return Buffer.concat([head, ...refBufs]);
    }
    if (typeof v === "object") {
      const keys = Object.keys(v).filter((k) => v[k] !== undefined);
      const keyRefs = keys.map((k) => id(k));
      const valRefs = keys.map((k) => id(v[k]));
      const allRefs = keyRefs.concat(valRefs);
      const refSize = allRefs.length < 256 ? 1 : (allRefs.length < 65536 ? 2 : 4);
      const head = bplLenPrefix(0xd0, keys.length);
      const refBufs = allRefs.map((r) => beBytes(r, refSize));
      return Buffer.concat([head, ...refBufs]);
    }
    throw new Error("unserializable_plist_value");
  }
  const top = id(root);
  const refSize = objects.length <= 256 ? 1 : (objects.length <= 65536 ? 2 : 4);
  const datas = [];
  const offsets = [];
  let off = 8;
  for (const d of objects) { offsets.push(off); datas.push(d); off += d.length; }
  let maxOff = off;
  let offsetIntSize = 1;
  while (maxOff >= Math.pow(2, 8 * offsetIntSize) && offsetIntSize < 8) offsetIntSize++;
  const tableStart = off;
  const tableParts = offsets.map((o) => beBytes(o, offsetIntSize));
  const trailer = Buffer.alloc(32);
  trailer[6] = offsetIntSize;
  trailer[7] = refSize;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(top), 16);
  trailer.writeBigUInt64BE(BigInt(tableStart), 24);
  return Buffer.concat([Buffer.from("bplist00", "latin1"), ...datas, ...tableParts, trailer]);
}

function xmlPlistEsc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function xmlPlistSetString(xmlBuf, keys, value) {
  let s = xmlBuf.toString("utf8");
  for (const k of keys) {
    const re = new RegExp("(<key>" + k + "</key>\\s*<string>)([^<]*)(</string>)");
    if (re.test(s)) s = s.replace(re, "$1" + xmlPlistEsc(value) + "$3");
    else s = s.replace(/<\/dict>\s*$/, "<key>" + k + "</key><string>" + xmlPlistEsc(value) + "</string>\n</dict>");
  }
  return Buffer.from(s, "utf8");
}

function xmlPlistIconCandidates(xmlStr) {
  const names = [];
  const arrRe = /<key>CFBundleIconFiles<\/key>\s*<array>((?:.|\n)*?)<\/array>/;
  const m = xmlStr.match(arrRe);
  if (m) {
    const sRe = /<string>([^<]+)<\/string>/g;
    let sm;
    while ((sm = sRe.exec(m[1]))) names.push(sm[1].trim());
  }
  const one = xmlStr.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/);
  if (one) names.push(one[1].trim());
  return names;
}

function collectIconNames(info) {
  const names = [];
  const push = (n) => { if (typeof n === "string" && n.trim()) names.push(n.trim()); };
  const walk = (o) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (typeof o === "string") push(o);
  };
  if (info.CFBundleIconFiles) walk(info.CFBundleIconFiles);
  if (info.CFBundleIconName) walk(info.CFBundleIconName);
  if (info.CFBundleIconFile) push(info.CFBundleIconFile);
  if (info.CFBundleIcons && typeof info.CFBundleIcons === "object") {
    const p = info.CFBundleIcons.CFBundlePrimaryIcon;
    if (p && typeof p === "object") {
      if (p.CFBundleIconFiles) walk(p.CFBundleIconFiles);
      if (p.CFBundleIconName) walk(p.CFBundleIconName);
    }
  }
  names.push("Icon");
  return names;
}

function iconStemMatches(entryBase, candidates) {
  if (!/\.png$/i.test(entryBase)) return false;
  const stem = entryBase.replace(/\.png$/i, "").replace(/@2x$|@3x$|~ipad$/g, "");
  return candidates.some((c) => c.replace(/\.png$/i, "").replace(/@2x$|@3x$|~ipad$/g, "") === stem);
}

function rebrandIpa(buf, opts) {
  const entries = zipEntries(buf);
  let plistEntry = null;
  for (const e of entries) {
    if (/^payload\/[^\/]+\.app\/info\.plist$/i.test(e.name)) { plistEntry = e; break; }
  }
  if (!plistEntry) return { error: "no_info_plist" };
  const plistRaw = zipEntryData(buf, plistEntry);
  const isBinary = plistRaw.length > 6 && plistRaw.slice(0, 6).toString("latin1") === "bplist";
  const replacements = new Map();
  const replacedIcons = [];
  if (opts.icon) {
    let candidates;
    if (isBinary) {
      try { candidates = collectIconNames(bplistParse(plistRaw).root); }
      catch (_) { candidates = collectIconNames({}); }
    } else {
      candidates = xmlPlistIconCandidates(plistRaw.toString("utf8"));
    }
    for (const e of entries) {
      if (e.name === plistEntry.name) continue;
      const base = e.name.split("/").pop();
      if (iconStemMatches(base, candidates)) {
        replacements.set(e.name, opts.icon);
        replacedIcons.push(e.name);
      }
    }
  }
  if (opts.name) {
    if (isBinary) {
      const parsed = bplistParse(plistRaw);
      parsed.root.CFBundleDisplayName = opts.name;
      parsed.root.CFBundleName = opts.name;
      replacements.set(plistEntry.name, bplistWrite(parsed.root));
    } else {
      replacements.set(plistEntry.name, xmlPlistSetString(plistRaw, ["CFBundleDisplayName", "CFBundleName"], opts.name));
    }
  } else if (!replacements.size) {
    return { error: "nothing_to_change" };
  }
  const data = rebuildZip(buf, replacements);
  return { data, replacedIcons, isBinary };
}

app.post("/api/ipa/upload", requireCsrf, (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  const ct = String(req.get("content-type") || "");
  if (!ct.includes("application/octet-stream")) return res.status(415).json({ ok: false, error: "wrong_content_type" });
  let filename = "app.ipa";
  try {
    const rawName = String(req.get("x-filename") || "");
    if (rawName) filename = decodeURIComponent(rawName);
  } catch (_) {}
  filename = filename.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._\- ]+/g, "_").trim() || "app.ipa";
  if (filename.length > 120) filename = filename.slice(-120);
  const maxBytes = IPA_MAX_MB * 1024 * 1024;
  const cl = parseInt(req.headers["content-length"], 10);
  if (Number.isFinite(cl) && cl > maxBytes) return res.status(413).json({ ok: false, error: "too_large", message: "Max " + IPA_MAX_MB + " MB per IPA." });
  const id = crypto.randomBytes(10).toString("hex");
  // Register the IPA the moment the upload starts: the row goes in now with an
  // "uploading" status so it shows in the hosted list right away, then flips to
  // ready the instant the bytes land. A dropped upload leaves nothing behind.
  const insertP = pool.query(
    "INSERT INTO ipa_files (id, filename, size, content_type, uploaded_by, data, upload_status) VALUES ($1,$2,$3,$4,$5,$6,'uploading')",
    [id, filename, Number.isFinite(cl) ? cl : 0, "application/octet-stream", String(user.id), Buffer.alloc(0)]
  ).catch((err) => { console.error("IPA register error:", err.message || err); return { failed: true }; });
  const dropRow = () => pool.query("DELETE FROM ipa_files WHERE id = $1 AND upload_status = 'uploading'", [id]).catch(() => {});
  const chunks = [];
  let total = 0;
  let dead = false;
  req.on("data", (c) => {
    if (dead) return;
    total += c.length;
    if (total > maxBytes) {
      dead = true;
      chunks.length = 0;
      try { res.status(413).json({ ok: false, error: "too_large", message: "Max " + IPA_MAX_MB + " MB per IPA." }); } catch (_) {}
      dropRow();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("error", () => { dead = true; });
  req.on("aborted", dropRow);
  req.on("close", () => { if (!res.writableFinished) dropRow(); });
  req.on("end", async () => {
    if (dead || res.headersSent) { dropRow(); return; }
    try {
      const ins = await insertP;
      if (ins && ins.failed) { dropRow(); return res.status(500).json({ ok: false, error: "server_error" }); }
      const buf = Buffer.concat(chunks);
      if (buf.length < 100) { dropRow(); return res.status(400).json({ ok: false, error: "empty_file" }); }
      const info = ipaInfo(buf);
      await pool.query(
        "UPDATE ipa_files SET size = $2, bundle_id = $3, version = $4, display_name = $5, data = $6, upload_status = 'ready' WHERE id = $1",
        [id, buf.length, info.bundleId || null, info.version || null, info.name || null, buf]
      );
      res.json({ ok: true, id, filename, size: buf.length, bundle_id: info.bundleId || null, version: info.version || null, name: info.name || null });
    } catch (err) {
      console.error("IPA upload error:", err.message || err);
      dropRow();
      try { res.status(500).json({ ok: false, error: "server_error" }); } catch (_) {}
    }
  });
});

// ---- chunked parallel uploads: a big IPA goes up in several pieces at once ----
const IPA_CHUNK = 6 * 1024 * 1024;
const ipaUploads = new Map(); // id -> { total, received, parts: Map(index -> Buffer), chunkSize, at }
function dropIpaRow(id) {
  return pool.query("DELETE FROM ipa_files WHERE id = $1 AND upload_status = 'uploading'", [id]).catch(() => {});
}
setInterval(() => {
  const now = Date.now();
  for (const [id, up] of ipaUploads) {
    if (now - up.at > 30 * 60 * 1000) {
      ipaUploads.delete(id);
      dropIpaRow(id);
    }
  }
}, 10 * 60 * 1000).unref();

app.post("/api/ipa/upload/begin", requireCsrf, (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  let filename = "app.ipa";
  try { const rawName = String(req.get("x-filename") || ""); if (rawName) filename = decodeURIComponent(rawName); } catch (_) {}
  filename = filename.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._\- ]+/g, "_").trim() || "app.ipa";
  if (filename.length > 120) filename = filename.slice(-120);
  const maxBytes = IPA_MAX_MB * 1024 * 1024;
  const declared = parseInt(req.get("x-file-size"), 10);
  if (!Number.isFinite(declared) || declared < 100) return res.status(400).json({ ok: false, error: "bad_size" });
  if (declared > maxBytes) return res.status(413).json({ ok: false, error: "too_large", message: "Max " + IPA_MAX_MB + " MB per IPA." });
  const id = crypto.randomBytes(10).toString("hex");
  // Registered before the first byte moves: the row is in the hosted list right now.
  pool.query(
    "INSERT INTO ipa_files (id, filename, size, content_type, uploaded_by, data, upload_status) VALUES ($1,$2,$3,$4,$5,$6,'uploading')",
    [id, filename, declared, "application/octet-stream", String(user.id), Buffer.alloc(0)]
  ).then(() => {
    ipaUploads.set(id, { total: declared, received: 0, parts: new Map(), chunkSize: IPA_CHUNK, at: Date.now() });
    res.json({ ok: true, id, chunkSize: IPA_CHUNK });
  }).catch((err) => { console.error("IPA begin error:", err.message || err); res.status(500).json({ ok: false, error: "server_error" }); });
});

app.post("/api/ipa/upload/chunk", requireCsrf, (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  const id = String(req.get("x-upload-id") || "");
  const idx = parseInt(req.get("x-chunk-index"), 10);
  const up = ipaUploads.get(id);
  if (!up) return res.status(404).json({ ok: false, error: "unknown_upload", message: "Upload expired. Pick the file again." });
  if (!Number.isInteger(idx) || idx < 0 || idx > 100000) return res.status(400).json({ ok: false, error: "bad_chunk" });
  const chunks = [];
  let size = 0, dead = false;
  req.on("data", (c) => {
    if (dead) return;
    size += c.length;
    if (size > up.chunkSize * 2) {
      dead = true;
      try { res.status(400).json({ ok: false, error: "bad_chunk" }); } catch (_) {}
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("error", () => { dead = true; });
  req.on("end", () => {
    if (dead) return;
    const buf = Buffer.concat(chunks);
    const prev = up.parts.get(idx);
    up.received += buf.length - (prev ? prev.length : 0);
    up.parts.set(idx, buf);
    up.at = Date.now();
    res.json({ ok: true, received: up.received, total: up.total });
  });
});

app.post("/api/ipa/upload/finish", requireCsrf, async (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  const id = String(req.get("x-upload-id") || "");
  const up = ipaUploads.get(id);
  if (!up) return res.status(404).json({ ok: false, error: "unknown_upload", message: "Upload expired. Pick the file again." });
  const count = Math.ceil(up.total / up.chunkSize);
  const missing = [];
  const bufs = [];
  for (let k = 0; k < count; k++) {
    const b = up.parts.get(k);
    if (!b) missing.push(k); else bufs.push(b);
  }
  if (missing.length) return res.status(400).json({ ok: false, error: "incomplete", missing });
  const buf = Buffer.concat(bufs);
  if (buf.length !== up.total) { ipaUploads.delete(id); dropIpaRow(id); return res.status(400).json({ ok: false, error: "size_mismatch" }); }
  try {
    const info = ipaInfo(buf);
    await pool.query(
      "UPDATE ipa_files SET size = $2, bundle_id = $3, version = $4, display_name = $5, data = $6, upload_status = 'ready' WHERE id = $1",
      [id, buf.length, info.bundleId || null, info.version || null, info.name || null, buf]
    );
    ipaUploads.delete(id);
    res.json({ ok: true, id, size: buf.length, bundle_id: info.bundleId || null, version: info.version || null, name: info.name || null });
  } catch (err) {
    console.error("IPA finish error:", err.message || err);
    ipaUploads.delete(id);
    dropIpaRow(id);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.get("/api/ipa/list", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, filename, size, bundle_id, version, display_name, brand_name, brand_icons, upload_status, uploaded_at FROM ipa_files ORDER BY uploaded_at DESC");
    res.json({ ok: true, ipas: rows });
  } catch (err) {
    console.error("IPA list error:", err.message || err);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

async function ipaSend(req, res, inline) {
  try {
    // Cheap metadata pass first: pick which blob is needed and build the cache tag,
    // so unchanged repeat downloads answer 304 without ever pulling the file out of the DB.
    const meta = await pool.query("SELECT filename, size, upload_status, (rebranded_data IS NOT NULL) AS branded FROM ipa_files WHERE id = $1", [String(req.params.id)]);
    if (!meta.rows.length) return res.status(404).send("Not found");
    if (meta.rows[0].upload_status === "uploading") return res.status(404).send("Still uploading");
    const f = meta.rows[0];
    const useBrand = !!f.branded && String(req.query.original) !== "1";
    const etag = '"ipa-' + String(req.params.id) + "-" + (useBrand ? "b" : "o") + "-" + String(f.size) + '"';
    if (req.headers["if-none-match"] === etag) {
      res.status(304).set("ETag", etag).set("Cache-Control", "public, max-age=86400").end();
      return;
    }
    // Pull ONLY the one blob being served (used to load both copies, doubling the wait).
    const q = useBrand
      ? "SELECT filename, rebranded_data AS payload FROM ipa_files WHERE id = $1"
      : "SELECT filename, data AS payload FROM ipa_files WHERE id = $1";
    const { rows } = await pool.query(q, [String(req.params.id)]);
    if (!rows.length) return res.status(404).send("Not found");
    const payload = rows[0].payload;
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", (inline ? "inline" : "attachment") + '; filename="' + String(rows[0].filename).replace(/"/g, "") + '"');
    res.setHeader("Content-Length", String(payload.length));
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.send(payload);
  } catch (err) {
    console.error("IPA download error:", err.message || err);
    res.status(500).send("Error");
  }
}
app.get("/api/ipa/:id/download", (req, res) => ipaSend(req, res, false));
app.get("/api/ipa/:id/file", (req, res) => ipaSend(req, res, true));

app.get("/api/ipa/:id/manifest.plist", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, filename, bundle_id, version, display_name, upload_status FROM ipa_files WHERE id = $1", [String(req.params.id)]);
    if (!rows.length) return res.status(404).send("Not found");
    if (rows[0].upload_status === "uploading") return res.status(404).send("Still uploading");
    const f = rows[0];
    const base = getBaseUrl(req);
    const bid = f.bundle_id || ("com.valutmor.ipa." + f.id.slice(0, 8));
    const ver = f.version || "1.0";
    const title = f.brand_name || f.display_name || f.filename.replace(/\.ipa$/i, "");
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
      + '<plist version="1.0">\n<dict>\n  <key>items</key>\n  <array>\n    <dict>\n'
      + '      <key>assets</key>\n      <array>\n        <dict>\n'
      + '          <key>kind</key>\n          <string>software-package</string>\n'
      + '          <key>url</key>\n          <string>' + base + "/api/ipa/" + f.id + "/file" + '</string>\n'
      + '        </dict>\n      </array>\n'
      + '      <key>metadata</key>\n      <dict>\n'
      + '        <key>bundle-identifier</key>\n        <string>' + escapeHtml(bid) + '</string>\n'
      + '        <key>bundle-version</key>\n        <string>' + escapeHtml(ver) + '</string>\n'
      + '        <key>kind</key>\n        <string>software</string>\n'
      + '        <key>title</key>\n        <string>' + escapeHtml(title) + '</string>\n'
      + '      </dict>\n    </dict>\n  </array>\n</dict>\n</plist>';
    res.set("Content-Type", "application/xml");
    res.send(xml);
  } catch (err) {
    console.error("IPA manifest error:", err.message || err);
    res.status(500).send("Error");
  }
});

app.delete("/api/ipa/:id", requireCsrf, (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  pool.query("DELETE FROM ipa_files WHERE id = $1", [String(req.params.id)])
    .then((r) => res.json({ ok: true, removed: r.rowCount }))
    .catch((err) => { console.error("IPA delete error:", err.message || err); res.status(500).json({ ok: false, error: "server_error" }); });
});

app.post("/api/ipa/:id/brand", requireCsrf, async (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  try {
    const name = (typeof req.body.name === "string" && req.body.name.trim()) ? req.body.name.trim().slice(0, 50) : null;
    let icon = null;
    if (typeof req.body.icon_b64 === "string" && req.body.icon_b64.length > 20) {
      icon = Buffer.from(req.body.icon_b64, "base64");
      if (icon.length < 8 || icon.slice(0, 8).toString("hex") !== "89504e470d0a1a0a") return res.status(400).json({ ok: false, error: "not_png" });
      if (icon.length > 2 * 1024 * 1024) return res.status(400).json({ ok: false, error: "icon_too_large" });
    }
    if (!name && !icon) return res.status(400).json({ ok: false, error: "nothing_to_change" });
    const { rows } = await pool.query("SELECT filename, data FROM ipa_files WHERE id = $1", [String(req.params.id)]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "not_found" });
    const r = rebrandIpa(rows[0].data, { name, icon });
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    await pool.query(
      "UPDATE ipa_files SET rebranded_data = $2, brand_name = $3, brand_icons = $4, rebranded_at = NOW() WHERE id = $1",
      [String(req.params.id), r.data, name, JSON.stringify(r.replacedIcons)]
    );
    res.json({ ok: true, replaced_icons: r.replacedIcons, name_applied: !!name, icon_missing_asset_catalog: !!(icon && !r.replacedIcons.length) });
  } catch (err) {
    console.error("IPA brand error:", err.message || err);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.post("/api/ipa/:id/unbrand", requireCsrf, async (req, res) => {
  const user = req.session && req.session.user;
  if (!user || !isAdminId(user.id)) return res.status(403).json({ ok: false, error: "forbidden" });
  try {
    await pool.query("UPDATE ipa_files SET rebranded_data = NULL, brand_name = NULL, brand_icons = NULL, rebranded_at = NULL WHERE id = $1", [String(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    console.error("IPA unbrand error:", err.message || err);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.get("/ipa", async (req, res) => {
  const user = req.session && req.session.user;
  const admin = !!(user && isAdminId(user.id));
  const csrfToken = getCsrfToken(req);
  const body = `<main class="wrap" style="padding-bottom:42px">
  <header class="workspace-panel profile-heading">
    <div>
      <div class="panel-kicker">TOOLS / IPA INSTALLER</div>
      <h1>IPA Installer<span style="color:#a991ff">.</span></h1>
      <p>Give it an IPA and it hosts it for you: anyone can download it, and on an iPhone or iPad one tap installs it straight from Safari through Apple's own install prompt. Each upload is scanned for the app's name, bundle ID and version so the install link is built right.</p>
    </div>
  </header>
  ${admin ? `
  <section class="workspace-panel" id="ipaUpload" style="margin-top:18px">
    <div class="panel-kicker">UPLOAD &middot; ADMIN ONLY</div>
    <label for="ipaFile" id="ipaDrop" style="display:block;margin-top:14px;padding:36px 20px;text-align:center;cursor:pointer;border:2px dashed #3a3a44;border-radius:12px;background:#0d0d0f">
      <input id="ipaFile" type="file" style="position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;clip:rect(0 0 0 0)">
      <div style="font-size:18px;font-weight:700;color:#f5f5f5">Upload &amp; host</div>
      <div style="margin-top:7px;color:#8a8a92;font-size:13.5px;line-height:1.55">Tap or click here to choose your .ipa &mdash; it hosts itself the moment you pick it.<br>You can also drag the file onto this box.</div>
    </label>
    <div id="ipaStatus" style="margin-top:10px;color:#cfcfcf;font-size:13px">Max ${IPA_MAX_MB} MB per file. Files are stored in the site database, so they survive redeploys.</div>
  </section>` : ""}
  <div class="alert" style="margin-top:18px"><span>Install works from Safari on an iPhone or iPad and needs the app to be signed with a profile the device trusts (Apple's rule, not ours). Unsigned apps download fine but won't install. Downloading works everywhere.</span></div>
  <section class="workspace-panel" style="margin-top:18px">
    <div class="panel-kicker">HOSTED IPAS</div>
    <div id="ipaRows" style="margin-top:14px"><div style="color:#8a8a92;font-size:14px">Loading&hellip;</div></div>
  </section>
</main>`;
  const script = `window.VCSRF = "${csrfToken}";
window.VIPAADMIN = ${admin ? "true" : "false"};
function ipaEsc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function ipaSize(n){if(n==null)return '';if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';return (n/1048576).toFixed(1)+' MB';}
function ipaBrandToggle(id){
  const el=document.getElementById('brand-'+id);
  if(el)el.style.display=(el.style.display==='none'||!el.style.display)?'block':'none';
}
async function ipaBrandSave(id){
  const st=document.getElementById('bstat-'+id);
  if(!st)return;
  const name=(document.getElementById('bname-'+id).value||'').trim();
  const fin=document.getElementById('bicon-'+id);
  const f=fin&&fin.files&&fin.files[0];
  if(!name&&!f){st.textContent='Type a name or pick a PNG icon first.';return;}
  st.textContent='Rebuilding the IPA...';
  try{
    let icon_b64=null;
    if(f){
      const u8=new Uint8Array(await f.arrayBuffer());
      let bin='';
      for(let i=0;i<u8.length;i+=8192)bin+=String.fromCharCode.apply(null,u8.subarray(i,i+8192));
      icon_b64=btoa(bin);
    }
    const r=await fetch('/api/ipa/'+id+'/brand',{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':window.VCSRF},body:JSON.stringify({name:name||null,icon_b64:icon_b64})});
    const d=await r.json();
    if(r.ok&&d.ok){
      if(f&&!d.replaced_icons.length)st.textContent='Saved. The new name is applied, but this IPA packs its icons in an asset catalog, so the icon could not be swapped.';
      else st.textContent='Saved \u2713 '+(d.name_applied?'name applied':'')+(d.replaced_icons.length?(' , '+d.replaced_icons.length+' icon file(s) replaced'):'');
      ipaLoad();
    } else st.textContent='Failed'+(d.error?': '+d.error:' ('+r.status+')');
  }catch(e){st.textContent='Failed \u2014 network error.';}
}
async function ipaUnbrand(id){
  try{
    const r=await fetch('/api/ipa/'+id+'/unbrand',{method:'POST',headers:{'x-csrf-token':window.VCSRF}});
    if(r.ok)ipaLoad();else toast('Failed to remove branding','err');
  }catch(e){toast('Failed to remove branding','err');}
}
async function ipaLoad(){
  const rows=document.getElementById('ipaRows');
  if(!rows)return;
  try{
    const r=await fetch('/api/ipa/list');const d=await r.json();
    if(!d.ok||!d.ipas||!d.ipas.length){rows.innerHTML='<div style="color:#8a8a92;font-size:14px">Nothing hosted yet.'+(VIPAADMIN?' Upload the first IPA above.':'')+'</div>';return;}
    rows.innerHTML=d.ipas.map(function(f){
      const itms='itms-services://?action=download-manifest&url='+encodeURIComponent(location.origin+'/api/ipa/'+f.id+'/manifest.plist');
      const dl=location.origin+'/api/ipa/'+f.id+'/download';
      const meta=[f.display_name,f.bundle_id,f.version?('v'+f.version):null].filter(Boolean).join(' &middot; ');
      const branded = !!(f.brand_name || f.brand_icons);
      const busy = f.upload_status === 'uploading';
      return '<div style="border:1px solid #23232b;border-radius:14px;padding:16px;background:#0a0a0a;margin-bottom:12px">'
        +'<div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center">'
        +'<div><div style="font-weight:700;color:#f5f5f5">'+ipaEsc(f.filename)+'</div>'
        +'<div style="color:#8a8a92;font-size:12.5px;margin-top:3px">'+ipaEsc(ipaSize(f.size))+(meta?' &middot; '+ipaEsc(meta):'')+(busy?' &middot; <span style="color:#a991ff">uploading&hellip;</span>':'')+(branded?' &middot; <span style="color:#a991ff">branded'+(f.brand_name?' as '+ipaEsc(f.brand_name):'')+'</span>':'')+'</div></div>'
        +'<div style="display:flex;gap:8px;flex-wrap:wrap">'
        +(busy?'<span style="color:#8a8a92;font-size:12.5px">Uploading&hellip;</span>'
              :'<a class="btn btn-gold btn-sm" href="'+itms+'">Install on iPhone</a>'
              +'<a class="btn btn-ghost btn-sm" href="'+dl+'">'+(branded?'Download (branded)':'Download')+'</a>')
        +(branded?'<a class="btn btn-ghost btn-sm" href="'+dl+'?original=1">Original</a>':'')
        +'<button class="btn btn-ghost btn-sm" onclick="copyText('+ipaEsc(JSON.stringify(dl))+')">Copy link</button>'
        +(VIPAADMIN?'<button class="btn btn-ghost btn-sm" onclick="ipaBrandToggle('+ipaEsc(JSON.stringify(f.id))+')">Brand</button>'
                    +'<button class="btn btn-ghost btn-sm" onclick="ipaDelete('+ipaEsc(JSON.stringify(f.id))+')">Delete</button>':'')
        +'</div></div>'
        +(VIPAADMIN?'<div id="brand-'+f.id+'" style="display:none;margin-top:12px;border-top:1px solid #1c1c22;padding-top:12px">'
          +'<input id="bname-'+f.id+'" placeholder="Custom app name (optional)" maxlength="50" style="width:100%;max-width:320px;background:#0f0f13;border:1px solid #23232b;border-radius:8px;color:#f5f5f5;padding:8px 10px;font-size:13px">'
          +'<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
          +'<input id="bicon-'+f.id+'" type="file" style="color:#cfcfcf;font-size:12.5px;max-width:260px">'
          +'<button class="btn btn-gold btn-sm" onclick="ipaBrandSave('+ipaEsc(JSON.stringify(f.id))+')">Save branding</button>'
          +((f.brand_name||f.brand_icons)?'<button class="btn btn-ghost btn-sm" onclick="ipaUnbrand('+ipaEsc(JSON.stringify(f.id))+')">Remove branding</button>':'')
          +'</div>'
          +'<div id="bstat-'+f.id+'" style="margin-top:8px;color:#8a8a92;font-size:12.5px"></div>'
          +'</div>':'')
        +'</div>';
    }).join('');
  }catch(e){rows.innerHTML='<div style="color:#ed4245;font-size:14px">Could not load the list.</div>';}
}
async function ipaUpload(f){
  const inp=document.getElementById('ipaFile');
  if(!f)f=inp&&inp.files&&inp.files[0];
  if(!f){toast('Pick an .ipa file first','err');return;}
  const st=document.getElementById('ipaStatus');
  st.textContent='Registering '+f.name+' ...';
  try{
    const br=await fetch('/api/ipa/upload/begin',{method:'POST',headers:{'x-csrf-token':window.VCSRF,'x-filename':encodeURIComponent(f.name),'x-file-size':String(f.size)}});
    const bd=await br.json().catch(function(){return {};});
    if(!br.ok||!bd.ok){st.textContent='Upload failed'+(bd.message?': '+bd.message:(bd.error?': '+bd.error:' ('+br.status+')'));return;}
    const id=bd.id, cs=bd.chunkSize||6291456, total=Math.max(1,Math.ceil(f.size/cs));
    ipaLoad();
    let sent=0; const t0=Date.now();
    const prog=function(){const pct=Math.round(sent/f.size*100),sec=(Date.now()-t0)/1000,rate=(sent/1048576)/Math.max(sec,0.25),left=((f.size-sent)/1048576)/Math.max(rate,0.01);st.textContent='Uploading '+f.name+' ... '+pct+'% ('+rate.toFixed(1)+' MB/s, '+(left>=90?'~'+Math.round(left/60)+'m':'~'+Math.ceil(left)+'s')+' left)';};
    prog();
    const sendOne=async function(i,tries){for(var t=0;t<tries;t++){try{const blob=f.slice(i*cs,Math.min((i+1)*cs,f.size));const r=await fetch('/api/ipa/upload/chunk',{method:'POST',headers:{'x-csrf-token':window.VCSRF,'x-upload-id':id,'x-chunk-index':String(i)},body:blob});if(r.ok){sent+=blob.size;prog();return true;}}catch(e){}await new Promise(function(r2){setTimeout(r2,400*(t+1));});}return false;};
    let failed=false; const idxs=[]; for(var qi=0;qi<total;qi++)idxs.push(qi);
    const next=function(){const i=idxs.shift();if(i===undefined)return Promise.resolve();return sendOne(i,4).then(function(ok){if(!ok)failed=true;return next();});};
    const W=Math.min(6,Math.max(1,total)); const ws=[]; for(var w=0;w<W;w++)ws.push(next());
    await Promise.all(ws);
    const finishCall=async function(){const fr=await fetch('/api/ipa/upload/finish',{method:'POST',headers:{'x-csrf-token':window.VCSRF,'x-upload-id':id}});const fd=await fr.json().catch(function(){return {};});return {r:fr,d:fd};};
    const giveUp=function(msg){st.textContent=msg;fetch('/api/ipa/'+id,{method:'DELETE',headers:{'x-csrf-token':window.VCSRF}}).catch(function(){});};
    let out=await finishCall();
    if(out.d&&out.d.error==='incomplete'&&out.d.missing&&out.d.missing.length){
      let ok2=true; for(var mk=0;mk<out.d.missing.length;mk++){ if(!await sendOne(out.d.missing[mk],4)) ok2=false; }
      out = ok2 ? await finishCall() : {r:null,d:{error:'incomplete'}};
    }
    if(out.r&&out.r.ok&&out.d.ok){st.textContent='Uploaded and hosted \u2713';inp.value='';ipaLoad();}
    else if(failed){giveUp('Upload failed \u2014 network error. Pick the file again to retry.');}
    else if(out.r&&out.r.ok){giveUp('Upload failed \u2014 pick the file again.');}
    else{giveUp('Upload failed'+((out.d&&(out.d.message||out.d.error))?': '+(out.d.message||out.d.error):'')); }
  }catch(e){st.textContent='Upload failed \u2014 network error.';}
}
async function ipaDelete(id){
  if(!confirm('Delete this IPA?'))return;
  try{
    const r=await fetch('/api/ipa/'+id,{method:'DELETE',headers:{'x-csrf-token':window.VCSRF}});
    if(r.ok)ipaLoad();else toast('Delete failed','err');
  }catch(e){toast('Delete failed','err');}
}
var ipaInp=document.getElementById('ipaFile');
if(ipaInp)ipaInp.addEventListener('change',function(){if(ipaInp.files&&ipaInp.files[0])ipaUpload(ipaInp.files[0]);});
var ipaDrop=document.getElementById('ipaDrop');
if(ipaDrop){
  ipaDrop.addEventListener('dragover',function(e){e.preventDefault();ipaDrop.style.borderColor='#a991ff';ipaDrop.style.background='#15151c';});
  ipaDrop.addEventListener('dragleave',function(){ipaDrop.style.borderColor='#3a3a44';ipaDrop.style.background='#0d0d0f';});
  ipaDrop.addEventListener('drop',function(e){e.preventDefault();ipaDrop.style.borderColor='#3a3a44';ipaDrop.style.background='#0d0d0f';var f=e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0];if(f)ipaUpload(f);});
}
ipaLoad();`;
  res.send(page({ req, title: "THE LAB — IPA Installer", active: "ipa", body, script }));
});

// ==================== START ====================
async function startServer() {
  // Listen first so Railway does not show 502 while DB is connecting
  app.listen(PORT, () => {
    console.log(`VALUTMOR running on port ${PORT}`);
    console.log(`API_SECRET loaded: ${API_SECRET ? "yes (" + API_SECRET.length + " chars)" : "NO"}`);
    console.log(`Premium price: ${PREMIUM_PRICE_IDR} / ${PREMIUM_PRICE_USD}`);
    console.log(`Script limits: free ${SCRIPT_LIMIT.free}, premium ${SCRIPT_LIMIT.premium}`);
  });

  const maxAttempts = 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initPostgres();
      console.log(`PostgreSQL: connected`);
      return;
    } catch (err) {
      console.error(`❌ PostgreSQL startup attempt ${attempt}/${maxAttempts} failed:`, err.message || err);
      if (attempt === maxAttempts) {
        console.error("❌ PostgreSQL still unavailable after retries. Process stays up for /health; fix DATABASE_URL and redeploy.");
        return;
      }
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

async function shutdown(signal) {
  console.log(`\n${signal} received. Waiting for database writes...`);
  try {
    await dbWriteQueue;
    await pool.end();
  } catch (e) {
    console.error("Shutdown error:", e.message);
  } finally {
    process.exit(0);
  }
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

startServer();
