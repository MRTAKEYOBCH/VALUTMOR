const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  AttachmentBuilder,
  ChannelType,
  ActivityType
} = require("discord.js");

const fs = require("fs");
const path = require("path");
const axios = require("axios");

// ==================== MULTI-BOT CONFIG ====================
// Primary bot: BOT_TOKEN or BOT_TOKEN_1 + DISCORD_CLIENT_ID / DISCORD_CLIENT_ID_1
const BOTS = [];

if (process.env.BOT_TOKEN || process.env.BOT_TOKEN_1) {
  BOTS.push({
    id: "1",
    name: "Bot-1",
    token: process.env.BOT_TOKEN || process.env.BOT_TOKEN_1,
    clientId: process.env.DISCORD_CLIENT_ID_1 || process.env.DISCORD_CLIENT_ID || ""
  });
}
if (process.env.BOT_TOKEN_2) {
  BOTS.push({
    id: "2",
    name: "Bot-2",
    token: process.env.BOT_TOKEN_2,
    clientId: process.env.DISCORD_CLIENT_ID_2 || ""
  });
}
if (process.env.BOT_TOKEN_3) {
  BOTS.push({
    id: "3",
    name: "Bot-3",
    token: process.env.BOT_TOKEN_3,
    clientId: process.env.DISCORD_CLIENT_ID_3 || ""
  });
}
if (process.env.BOT_TOKEN_4) {
  BOTS.push({
    id: "4",
    name: "Bot-4",
    token: process.env.BOT_TOKEN_4,
    clientId: process.env.DISCORD_CLIENT_ID_4 || ""
  });
}

if (BOTS.length === 0) {
  console.error("❌ FATAL: Set BOT_TOKEN or BOT_TOKEN_1 (optional: BOT_TOKEN_2/3/4)!");
  process.exit(1);
}

const CONFIG = {
  apiBase: process.env.API_BASE,
  apiSecret: process.env.API_SECRET
};

const missing = [];
if (!CONFIG.apiBase) missing.push("API_BASE");
if (!CONFIG.apiSecret) missing.push("API_SECRET");
if (missing.length > 0) {
  console.error(`❌ FATAL: The following env vars are not set: ${missing.join(", ")}`);
  process.exit(1);
}

CONFIG.apiBase = CONFIG.apiBase.replace(/\/+$/, "");
console.log(`🚀 Multi-bot mode: ${BOTS.length} bot(s) akan dijalankan`);

// Comma-separated Discord user IDs authorized for owner-only bot commands.
const OWNER_IDS = new Set(String(process.env.OWNER_IDS || process.env.OWNER_ID || "1207803375807373415").split(",").map(id => id.trim()).filter(Boolean));
function isOwnerId(id) { return OWNER_IDS.has(String(id)); }

// Support-server gate: slash-command users must be in the VALUTMOR Discord server (override with env).
const SUPPORT_GUILD_ID = process.env.REQUIRED_GUILD_ID || "1523551973280841778";
const SUPPORT_INVITE = process.env.REQUIRED_GUILD_INVITE || "https://discord.gg/P9wC9crXxU";
async function isInSupportServer(client, userId) {
  if (!SUPPORT_GUILD_ID || !userId) return true;
  const guild = client && client.guilds && client.guilds.cache ? client.guilds.cache.get(SUPPORT_GUILD_ID) : null;
  if (!guild) return true; // bot not in the support server: gate can't be checked, don't lock everyone out
  if (guild.members.cache.get(userId)) return true;
  const member = await guild.members.fetch(userId).catch(() => null);
  return Boolean(member);
}

// Slash commands that only bot owners should see and run; locked per-guild via command permissions.
const OWNER_ONLY_COMMANDS = new Set(["generateapikey", "disableserver", "enableserver", "sources", "premiumwhitelist", "turnbotoff", "turnboton", "keypremium"]);

const DATA_DIR = path.join(__dirname, "data");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");
const CONFIG_FILE = path.join(DATA_DIR, "botconfig.json");
const BLACKLIST_FILE = path.join(DATA_DIR, "blacklist.json");
const PREMIUM_FILE = path.join(DATA_DIR, "premium.json");
const HWID_COOLDOWN_FILE = path.join(DATA_DIR, "hwid_cooldowns.json");
const COOKIES_FILE = path.join(DATA_DIR, "cookies.json");
const BOT_STATE_FILE = path.join(DATA_DIR, "bot_state.json");
function readBotState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BOT_STATE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}
function isBotTurnedOff() { return readBotState().turnedOff === true; }
function writeBotState(state) {
  try { fs.writeFileSync(BOT_STATE_FILE, JSON.stringify(state, null, 2)); return true; } catch { return false; }
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ==================== PREMIUM HELPERS ====================
const PREMIUM_INFO = {
  discord: "https://discord.gg/P9wC9crXxU",
  priceIDR: "Rp 20.000",
  priceUSD: "$2",
  ultraPriceIDR: "Rp 50.000",
  ultraPriceUSD: "$5",
};

const internalHeaders = { "x-api-secret": CONFIG.apiSecret };

// ==================== DATA STORE (PostgreSQL via server API) ====================
// Source of truth is the web server. Local JSON files are migration-only.
const storeCache = {
  keys: [],
  botconfig: {},
  blacklist: [],
  premium: {},
  hwid_cooldowns: {},
  cookies: [],
};
let storeWriteChain = Promise.resolve();
/** true only after a successful load from the web server (PostgreSQL) */
let storeHydrated = false;

function localRead(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function isEmptyStore(data, fallback) {
  if (Array.isArray(fallback)) return !Array.isArray(data) || data.length === 0;
  return !data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0;
}

async function pullStore(name) {
  const res = await axios.get(`${CONFIG.apiBase}/api/internal/store/${name}`, {
    headers: internalHeaders,
    timeout: 20000,
  });
  return res.data;
}

async function pushStore(name, data) {
  await axios.post(
    `${CONFIG.apiBase}/api/internal/store/${name}`,
    { data },
    { headers: { ...internalHeaders, "Content-Type": "application/json" }, timeout: 20000 }
  );
}

function queuePush(name, data) {
  // Never push while not hydrated — prevents wiping PostgreSQL with empty cache on boot failure
  if (!storeHydrated) {
    console.warn(`⚠️  Skip persist ${name}: store not hydrated from server yet`);
    return Promise.resolve(false);
  }
  const snapshot = JSON.parse(JSON.stringify(data));
  const write = storeWriteChain.then(() => pushStore(name, snapshot));
  storeWriteChain = write.catch((err) => {
    console.error(`❌ Failed to persist ${name}:`, err.response?.data || err.message);
  });
  return write.then(() => true, () => false);
}

function readKeys() { return Array.isArray(storeCache.keys) ? storeCache.keys : []; }
function writeKeys(data) {
  const previous = storeCache.keys;
  const keys = Array.isArray(data) ? data.map((k) => ({
    ...k,
    key: String(k.key || "").toLowerCase().trim(),
    scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
    userId: k.userId != null ? String(k.userId) : k.userId,
  })) : [];
  storeCache.keys = keys;
  return queuePush("keys", keys).then((saved) => {
    if (!saved && storeCache.keys === keys) storeCache.keys = previous;
    return saved;
  });
}
async function persistKeys(data) {
  if (!(await writeKeys(data))) throw new Error("Key records could not be saved to the website database.");
}

function readConfig() {
  return storeCache.botconfig && typeof storeCache.botconfig === "object" ? storeCache.botconfig : {};
}
function writeConfig(data) {
  const previous = storeCache.botconfig;
  const config = data && typeof data === "object" ? data : {};
  storeCache.botconfig = config;
  return queuePush("botconfig", config).then((saved) => {
    if (!saved && storeCache.botconfig === config) storeCache.botconfig = previous;
    return saved;
  });
}

// ==================== SERVER SCRIPT REGISTRATION ====================
// An empty panelGuildIds list means no server restriction (all bot servers).
// If one or more servers are selected on the website, restrict panels to those servers.
function scriptAllowedInGuild(script, guildId) {
  const ids = Array.isArray(script?.panelGuildIds) ? script.panelGuildIds.map(String) : [];
  return ids.length === 0 || ids.includes(String(guildId));
}

// ==================== PER-SERVER DISABLE ====================
// Stored inside botconfig[guildId].disabledBots (array of bot application IDs) so it persists with the existing store.
function isBotDisabledInGuild(guildId, applicationId) {
  if (!guildId || !applicationId) return false;
  const list = readConfig()[String(guildId)]?.disabledBots;
  return Array.isArray(list) && list.includes(String(applicationId));
}
async function setBotDisabledInGuild(guildId, applicationId, disabled) {
  const cfg = { ...readConfig() };
  const gid = String(guildId);
  const entry = { ...(cfg[gid] || {}) };
  const set = new Set(Array.isArray(entry.disabledBots) ? entry.disabledBots.map(String) : []);
  if (disabled) set.add(String(applicationId)); else set.delete(String(applicationId));
  if (set.size) entry.disabledBots = [...set]; else delete entry.disabledBots;
  if (Object.keys(entry).length) cfg[gid] = entry; else delete cfg[gid];
  return writeConfig(cfg);
}

function readBlacklist() { return Array.isArray(storeCache.blacklist) ? storeCache.blacklist : []; }
function writeBlacklist(data) {
  storeCache.blacklist = Array.isArray(data) ? data : [];
  return queuePush("blacklist", storeCache.blacklist);
}

function readPremium() {
  return storeCache.premium && typeof storeCache.premium === "object" ? storeCache.premium : {};
}
function writePremium(data) {
  storeCache.premium = data && typeof data === "object" ? data : {};
  return queuePush("premium", storeCache.premium);
}

function readCooldowns() {
  return storeCache.hwid_cooldowns && typeof storeCache.hwid_cooldowns === "object"
    ? storeCache.hwid_cooldowns
    : {};
}
function writeCooldowns(data) {
  storeCache.hwid_cooldowns = data && typeof data === "object" ? data : {};
  return queuePush("hwid_cooldowns", storeCache.hwid_cooldowns);
}

function readCookieDrops() { return Array.isArray(storeCache.cookies) ? storeCache.cookies : []; }
function writeCookieDrops(data) {
  storeCache.cookies = Array.isArray(data) ? data : [];
  return queuePush("cookies", storeCache.cookies);
}

async function initStoreFromServer() {
  const specs = [
    ["keys", KEYS_FILE, []],
    ["botconfig", CONFIG_FILE, {}],
    ["blacklist", BLACKLIST_FILE, []],
    ["premium", PREMIUM_FILE, {}],
    ["hwid_cooldowns", HWID_COOLDOWN_FILE, {}],
    ["cookies", COOKIES_FILE, []],
  ];

  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      for (const [name, file, fallback] of specs) {
        let data = await pullStore(name);

        // One-time migrate local → PG only if server is empty and local has data
        if (isEmptyStore(data, fallback)) {
          const local = localRead(file, fallback);
          if (!isEmptyStore(local, fallback)) {
            console.log(`⬆️  Migrating local ${name} → PostgreSQL`);
            await pushStore(name, local);
            data = local;
          }
        }

        if (name === "keys" && Array.isArray(data)) {
          data = data.map((k) => ({
            ...k,
            key: String(k.key || "").toLowerCase().trim(),
            scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
            userId: k.userId != null ? String(k.userId) : k.userId,
          }));
        }
        storeCache[name] = data ?? fallback;
        console.log(`✅ Store loaded: ${name}`);
      }

      storeHydrated = true;
      console.log(`🔑 Keys ready: ${readKeys().length} | panels guilds: ${Object.keys(readConfig()).length}`);
      return;
    } catch (err) {
      console.error(`⚠️  Store load attempt ${attempt}/${maxAttempts} failed:`, err.response?.data || err.message);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  // Last resort: local files for READ only — do NOT mark hydrated (blocks push wipe)
  console.error("❌ Could not hydrate store from server. Using local read-only fallback (writes disabled until restart succeeds).");
  for (const [name, file, fallback] of specs) {
    storeCache[name] = localRead(file, fallback);
  }
  storeHydrated = false;
}

function isPremiumLocal(userId) {
  const p = readPremium();
  const entry = p[String(userId)];
  if (!entry) return false;
  if (entry.expiry && new Date(entry.expiry) < new Date()) return false;
  return true;
}
function isUltraLocal(userId) {
  const p = readPremium();
  const entry = p[String(userId)];
  if (!entry) return false;
  if (entry.expiry && new Date(entry.expiry) < new Date()) return false;
  return String(entry.plan || "").toLowerCase() === "ultra";
}

async function checkPremium(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return res.data.premium === true;
  } catch {
    return isPremiumLocal(userId);
  }
}
async function checkUltra(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return res.data.ultra === true || res.data.plan === "ultra";
  } catch {
    return isUltraLocal(userId);
  }
}
async function getPlanInfo(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return {
      premium: !!res.data.premium,
      ultra: !!res.data.ultra || res.data.plan === "ultra",
      plan: res.data.plan || (res.data.premium ? "premium" : "free"),
    };
  } catch {
    const ultra = isUltraLocal(userId);
    const premium = isPremiumLocal(userId);
    return { premium, ultra, plan: ultra ? "ultra" : premium ? "premium" : "free" };
  }
}

function premiumRequiredReply(commandName, extraNote) {
  const embed = new EmbedBuilder()
    .setTitle("👑 Premium Feature")
    .setDescription(
      `The command \`/${commandName}\` is only available for **VALUTMOR Premium** users.\n\n` +
      `**Why upgrade?**\n` +
      `• 📜 **10 scripts** (Free: 2)\n` +
      `• 🎛️ \`/setpanel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
      `• 🎮 \`/freemode\` — enable free mode on your scripts\n` +
      `• 🚫 \`/blacklistrole\` — blacklist roles\n` +
      `• 🔓 \`/unblacklist role\` — unblacklist roles\n` +
      `• ⏱️ \`/cooldownhwid\` — custom HWID reset cooldown\n` +
      `• 🔄 \`/resethwiduser\` — reset HWID for any user\n\n` +
      `**Price:**\n` +
      `🇮🇩 Premium ${PREMIUM_INFO.priceIDR} / Ultra ${PREMIUM_INFO.ultraPriceIDR}\n` +
      `🌍 Premium ${PREMIUM_INFO.priceUSD} / Ultra ${PREMIUM_INFO.ultraPriceUSD}\n\n` +
      `**How to buy:**\n` +
      `1. Join our Discord server\n` +
      `2. Open a **ticket** in the ticket channel\n` +
      `3. Pay and receive a **Premium key** from staff\n` +
      `4. Redeem it on the website: ${CONFIG.apiBase}/redeem`
    )
    .setColor(0xFFD700)
    .setFooter({ text: "VALUTMOR ✦" });

  if (extraNote) embed.addFields({ name: "ℹ️ Note", value: extraNote });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel("💎 Buy Premium")
      .setStyle(ButtonStyle.Link)
      .setURL(PREMIUM_INFO.discord)
  );

  return { embeds: [embed], components: [row], ephemeral: true };
}

// ==================== DURATION HELPERS ====================
function parseDuration(str) {
  const m = String(str).trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d|w)?$/);
  if (!m) return null;
  const n = parseInt(m[1]);
  const unit = (m[2] || "m").toLowerCase();
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[unit];
  return n * mult;
}
function formatDuration(ms) {
  if (ms >= 604800000) return `${(ms / 604800000).toFixed(2)} week(s)`;
  if (ms >= 86400000) return `${(ms / 86400000).toFixed(2)} day(s)`;
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(2)} hour(s)`;
  if (ms >= 60000) return `${(ms / 60000).toFixed(2)} minute(s)`;
  return `${(ms / 1000).toFixed(0)} second(s)`;
}

// ==================== BLACKLIST HELPERS ====================
function isBlacklisted(userId, scriptId = null) {
  return readBlacklist().some(b => {
    if (b.type === "role") return false;
    if (String(b.userId) !== String(userId)) return false;
    // Legacy global blacklist (no scriptId) blocks all scripts
    if (!b.scriptId) return true;
    // Per-script blacklist
    if (scriptId && String(b.scriptId) === String(scriptId)) return true;
    return false;
  });
}
function isRoleBlacklisted(roleId, scriptId = null) {
  return readBlacklist().some(b => {
    if (b.type !== "role") return false;
    if (String(b.roleId) !== String(roleId)) return false;
    if (!b.scriptId) return true;
    if (scriptId && String(b.scriptId) === String(scriptId)) return true;
    return false;
  });
}
async function checkUserBlacklisted(interaction, scriptId = null) {
  if (isBlacklisted(interaction.user.id, scriptId)) return "user";
  if (!interaction.guild) return null;
  // Skip expensive member fetch when no role blacklists exist for this script
  const hasRoleBl = readBlacklist().some((b) => {
    if (b.type !== "role") return false;
    if (!b.scriptId) return true;
    return scriptId && String(b.scriptId) === String(scriptId);
  });
  if (!hasRoleBl) return null;
  try {
    const member = interaction.member
      || await interaction.guild.members.fetch(interaction.user.id);
    const roles = member.roles?.cache || member.roles;
    for (const roleId of roles.keys()) {
      if (isRoleBlacklisted(roleId, scriptId)) return roleId;
    }
  } catch {}
  return null;
}

// ==================== MISC HELPERS ====================
function generateKey() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 40 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

function hasPermission(member, guildId) {
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const cfg = readConfig();
  const roleId = cfg[guildId]?.whitelistRole;
  if (!roleId) return false;
  return member.roles.cache.has(roleId);
}

function canWhitelist(member, guildId) {
  if (!member) return false;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  const roleId = readConfig()[guildId]?.whitelistManagerRole;
  return Boolean(roleId && member.roles?.cache?.has(String(roleId)));
}

/** Validate a role from slash options. Returns { ok, role, error }. */
function validateRoleOption(interaction, role, { allowEveryone = false } = {}) {
  if (!role || !role.id) {
    return { ok: false, role: null, error: "❌ Please select a valid role from **this server**." };
  }
  if (!allowEveryone && interaction.guild && String(role.id) === String(interaction.guildId)) {
    return { ok: false, role: null, error: "❌ You cannot use @everyone for this command." };
  }
  if (role.managed) {
    return { ok: false, role: null, error: "❌ That role is managed by a bot/integration and cannot be used." };
  }
  // Ensure role belongs to this guild when possible
  if (interaction.guild && role.guild && role.guild.id !== interaction.guild.id) {
    return { ok: false, role: null, error: "❌ That role is not from this server." };
  }
  return { ok: true, role, error: null };
}

function getGuildPanelScript(guildId) {
  // Legacy single-panel helper (first panel found)
  const cfg = readConfig()[guildId] || {};
  if (cfg.panels && typeof cfg.panels === "object") {
    const ids = Object.keys(cfg.panels);
    if (ids.length > 0) {
      const sid = ids[0];
      const p = cfg.panels[sid];
      return { scriptId: sid, ownerId: p.ownerId || null, channelId: p.channelId || null };
    }
  }
  const scriptId = cfg.panelScriptId;
  const ownerId = cfg.panelOwnerId;
  if (!scriptId) return null;
  return { scriptId, ownerId: ownerId || null, channelId: cfg.panelChannelId || null };
}

/** Find panel for a specific script across all guilds. Returns { guildId, channelId, ownerId, scriptId } or null */
function findPanelForScript(scriptId, guildIdFilter = null) {
  const cfg = readConfig();
  for (const guildId of Object.keys(cfg)) {
    if (guildIdFilter && String(guildId) !== String(guildIdFilter)) continue;
    const g = cfg[guildId];
    if (!g) continue;
    if (g.panels && g.panels[scriptId]) {
      const p = g.panels[scriptId];
      return { guildId, scriptId, channelId: p.channelId, ownerId: p.ownerId || null };
    }
    // Legacy single panel
    if (g.panelScriptId === scriptId && g.panelChannelId) {
      return { guildId, scriptId, channelId: g.panelChannelId, ownerId: g.panelOwnerId || null };
    }
  }
  return null;
}

/** Fetch only scripts whose access panels are configured in the given Discord server. */
async function getPanelScriptsForGuild(guild) {
  if (!guild?.id) return [];
  const guildConfig = readConfig()[String(guild.id)] || {};
  const scriptIds = new Set(Object.keys(guildConfig.panels || {}));
  if (guildConfig.panelScriptId) scriptIds.add(String(guildConfig.panelScriptId));

  const results = [];
  for (const scriptId of scriptIds) {
    const panel = findPanelForScript(scriptId, String(guild.id));
    if (!panel?.channelId) continue;
    const channel = await guild.channels.fetch(String(panel.channelId)).catch(() => null);
    if (!channel || String(channel.guild?.id) !== String(guild.id)) continue;
    const script = await fetchScriptById(scriptId);
    if (script) results.push({ script, panel, channel });
  }
  return results.sort((a, b) => String(a.script.name || "").localeCompare(String(b.script.name || "")));
}

/** Scripts owned by this user AND panelled in this specific Discord server. */
async function getOwnedPanelScriptsForGuild(guild, ownerId) {
  const entries = await getPanelScriptsForGuild(guild);
  return entries
    .filter(entry => String(entry.panel?.ownerId || "") === String(ownerId))
    .map(entry => entry.script);
}

/** Revoke existing keys for members of a blacklisted role, for this script only. */
async function revokeRoleScriptKeys(guild, roleId, scriptId) {
  let members;
  let fetchFailed = false;
  try {
    members = await guild.members.fetch();
  } catch {
    fetchFailed = true;
    members = guild.members.cache;
  }
  const memberIds = new Set(
    members
      .filter(member => !member.user.bot && member.roles.cache.has(String(roleId)))
      .map(member => String(member.id))
  );
  const before = readKeys();
  const after = before.filter(key =>
    !(memberIds.has(String(key.userId)) && String(key.scriptId) === String(scriptId))
  );
  const removed = before.length - after.length;
  if (removed > 0) await persistKeys(after);
  return { members: memberIds.size, removed, fetchFailed };
}

/** Does this script have a panel set up anywhere? */
function scriptHasPanel(scriptId) {
  return !!findPanelForScript(scriptId);
}

/** Save / update a panel for a script in a guild */
async function savePanel(guildId, scriptId, channelId, ownerId) {
  const previous = readConfig();
  const cfg = JSON.parse(JSON.stringify(previous));
  if (!cfg[guildId]) cfg[guildId] = {};
  if (!cfg[guildId].panels) cfg[guildId].panels = {};
  cfg[guildId].panels[scriptId] = {
    channelId: String(channelId),
    ownerId: String(ownerId),
    updatedAt: new Date().toISOString()
  };
  // Keep legacy fields in sync with the latest panel (backwards compatible)
  cfg[guildId].panelScriptId = String(scriptId);
  cfg[guildId].panelChannelId = String(channelId);
  cfg[guildId].panelOwnerId = String(ownerId);
  const persisted = await writeConfig(cfg);
  if (!persisted) {
    if (readConfig() === cfg) storeCache.botconfig = previous;
    throw new Error("Panel configuration could not be saved to the website database.");
  }
}

function describeAxiosError(err) {
  if (err.response) return `HTTP ${err.response.status} — ${JSON.stringify(err.response.data)}`;
  if (err.request) return `No response from server: ${err.code || err.message}`;
  return err.message;
}

async function fetchScriptById(scriptId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal/${scriptId}`, {
      headers: internalHeaders, timeout: 8000
    });
    return res.data || null;
  } catch (err) {
    console.error(`❌ fetchScriptById(${scriptId}) failed: ${describeAxiosError(err)}`);
    return null;
  }
}

// ==================== CACHE ====================
const scriptCache = new Map();
const CACHE_TTL = 30000;

async function getScriptsByOwner(ownerId, { bypassCache = false } = {}) {
  const cacheKey = `scripts_${ownerId}`;
  const cached = scriptCache.get(cacheKey);
  if (!bypassCache && cached && (Date.now() - cached.timestamp) < CACHE_TTL) return cached.data;
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, {
      headers: internalHeaders, params: { ownerId }, timeout: 8000
    });
    const data = res.data || [];
    scriptCache.set(cacheKey, { data, timestamp: Date.now() });
    return data;
  } catch (err) {
    console.error(`❌ getScriptsByOwner(${ownerId}) failed: ${describeAxiosError(err)}`);
    if (cached) {
      console.warn(`⚠️  Using stale cache for ownerId ${ownerId}`);
      return cached.data;
    }
    return [];
  }
}

function clearCache(ownerId) {
  if (ownerId) scriptCache.delete(`scripts_${ownerId}`);
  else scriptCache.clear();
}

// ==================== PANEL LIMIT HELPER ====================
async function checkPanelLimit(ownerId, guildId = null, scriptId = null) {
  try {
    const params = { ownerId };
    if (guildId) params.guildId = guildId;
    if (scriptId) params.scriptId = scriptId;
    const res = await axios.get(`${CONFIG.apiBase}/api/panels/count`, {
      headers: internalHeaders, params, timeout: 8000
    });
    return res.data;
  } catch (err) {
    console.error(`❌ checkPanelLimit failed: ${describeAxiosError(err)}`);
    const cfg = readConfig();
    let count = 0;
    const seen = new Set();
    for (const gid of Object.keys(cfg)) {
      const g = cfg[gid];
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
    const premium = isPremiumLocal(ownerId);
    const max = premium ? 10 : 2;
    return { count, max, premium, remaining: Math.max(0, max - count), canCreate: count < max, replacing: false };
  }
}


async function postConfiguredGuildMessage(interaction, content) {
  if (!interaction.guild || typeof content !== "string" || content.startsWith("❌")) return false;
  let channel = interaction.channel;
  const configuredId = readConfig()[interaction.guildId]?.whitelistChannelId;
  if (configuredId) {
    try { channel = await interaction.guild.channels.fetch(String(configuredId)); } catch { channel = null; }
  }
  if (!channel || !channel.isTextBased()) return false;
  try { await channel.send({ content }); return true; } catch { return false; }
}

// ==================== TEMP DATA ====================
const panelTempData = new Map();
const buyerRoleTempData = new Map();
const freeModeTempData = new Map();
const FREE_MODE_DURATIONS = [
  { label: "1 hour", ms: 60 * 60 * 1000 },
  { label: "6 hours", ms: 6 * 60 * 60 * 1000 },
  { label: "12 hours", ms: 12 * 60 * 60 * 1000 },
  { label: "1 day", ms: 24 * 60 * 60 * 1000 },
  { label: "3 days", ms: 3 * 24 * 60 * 60 * 1000 },
  { label: "7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60 * 1000 },
];
const webhookTempData = new Map();
const cooldownTempData = new Map();
const resetHwidUserTempData = new Map();
const compensateTempData = new Map();
const cookieClaimLocks = new Set();
const getScriptClaimLocks = new Set();
let lastCookieDropStyle = -1;
const COOKIE_DROP_STYLES = [
  { title: "Fresh cookie just dropped!", body: "Be quick — the first few claimers get access." },
  { title: "A little access treat is here!", body: "Tap claim below while spots are still open." },
  { title: "Cookie time!", body: "Grab a spot and unlock the script." },
  { title: "Surprise script drop!", body: "Limited spots are available. First come, first served." },
  { title: "The cookie jar is open!", body: "Claim your access before the jar is empty." },
  { title: "Free access alert!", body: "Claim below to get whitelisted for this script." }
];
function chooseCookieDropStyle() {
  if (COOKIE_DROP_STYLES.length < 2) return COOKIE_DROP_STYLES[0];
  let index;
  do { index = Math.floor(Math.random() * COOKIE_DROP_STYLES.length); }
  while (index === lastCookieDropStyle);
  lastCookieDropStyle = index;
  return COOKIE_DROP_STYLES[index];
}

// ==================== CLIENTS (multi-bot) ====================
const clients = []; // semua Client yang aktif

// ==================== GUILDS LIST ====================
async function updateGuildsList(client, botConfig = null) {
  if (!client) return;
  try {
    const guilds = client.guilds.cache.map(g => ({
      id: g.id, name: g.name, icon: g.icon, memberCount: g.memberCount
    }));
    const botId = botConfig?.id || "1";
    await axios.post(`${CONFIG.apiBase}/api/admin/guilds/update`,
      {
        guilds,
        botId,
        botName: client.user?.tag || botConfig?.name || null,
        clientId: botConfig?.clientId || null,
        avatar: client.user?.displayAvatarURL ? client.user.displayAvatarURL({ extension: "png", size: 128 }) : null,
      },
      { headers: internalHeaders, timeout: 8000 }
    );
    console.log(`✅ [${client.user?.tag || "bot"}] Bot ${botId}: ${guilds.length} servers`);
  } catch (err) {
    console.error(`❌ Failed to update guilds list: ${describeAxiosError(err)}`);
  }
}

// ==================== EXTRAS (/generateapikey + /whitelist dropdown) ====================
const createExtras = function createExtras(ctx) {
  const {
    CONFIG, isOwnerId, internalHeaders,
    readKeys, writeKeys, readConfig,
    hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript,
    generateKey, parseDuration, formatDuration, describeAxiosError
  } = ctx;

  const commands = [
    new SlashCommandBuilder()
      .setName("generateapikey")
      .setDescription("[OWNER ONLY] Generate VALUTMOR Premium or Ultra Premium API key(s)")
      .setDefaultMemberPermissions(0)
      .addStringOption(o =>
        o.setName("plan")
          .setDescription("Which plan key to create")
          .setRequired(true)
          .addChoices(
            { name: "Premium (Rp 20k / $2)", value: "premium" },
            { name: "Ultra Premium (Rp 50k / $5) — unlimited", value: "ultra" },
          ))
      .addStringOption(o =>
        o.setName("duration")
          .setDescription("Duration, e.g. 7d, 30d, 12h, 1y, lifetime")
          .setRequired(true))
      .addIntegerOption(o =>
        o.setName("amount")
          .setDescription("Number of keys (1-20, default 1)")
          .setMinValue(1).setMaxValue(20)
          .setRequired(false))
      .toJSON()
  ];

  function parsePremiumDuration(input) {
    const s = String(input).trim().toLowerCase();
    if (["lifetime", "forever", "perm", "permanent", "0"].includes(s)) {
      return { ms: null, label: "Lifetime" };
    }
    if (/^\d+$/.test(s)) {
      const days = parseInt(s, 10);
      return { ms: days * 86400000, label: formatDuration(days * 86400000) };
    }
    const y = s.match(/^(\d+)\s*y$/);
    if (y) {
      const years = parseInt(y[1], 10);
      return { ms: years * 365 * 86400000, label: `${years} year(s)` };
    }
    const ms = parseDuration(s);
    if (!ms || ms < 60000) return null;
    return { ms, label: formatDuration(ms) };
  }

  function scriptOptions(scripts) {
    return [...scripts]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 25)
      .map(s =>
        new StringSelectMenuOptionBuilder()
          .setLabel(s.name.length > 50 ? s.name.slice(0, 47) + "..." : s.name)
          .setValue(s.id)
      );
  }

  // ⭐ UPDATED: Whitelist publik dengan ping user/role + link panel
  async function doWhitelist(interaction, { targetType, targetId, days, scriptId }) {
    const scriptInfo = await fetchScriptById(scriptId);
    if (!scriptInfo) return "❌ That script no longer exists.";

    if (!canWhitelist(interaction.member, interaction.guildId)) {
      return "❌ You need the configured whitelist role or Administrator permission.";
    }

    // Script MUST have a panel set up
    const panelInfo = findPanelForScript(scriptId, interaction.guildId);
    if (!panelInfo || !panelInfo.channelId) {
      return `❌ **${scriptInfo.name}** has no panel yet.\nRun \`/setpanel\` for this script first before whitelisting.`;
    }
    if (String(panelInfo.guildId) !== String(interaction.guildId)) {
      return `❌ **${scriptInfo.name}** belongs to a panel in a different server. Use /whitelist in the server where this script panel is configured.`;
    }
    const panelChannel = await interaction.guild.channels.fetch(String(panelInfo.channelId)).catch(() => null);
    if (!panelChannel || String(panelChannel.guild?.id) !== String(interaction.guildId)) {
      return `❌ **${scriptInfo.name}** has a panel channel from a different server. Run /setpanel again in this server before using /whitelist.`;
    }

    const previousKeys = readKeys();
    const keys = previousKeys.slice();
    const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
    const cfgPanelGuild = readConfig()[panelInfo.guildId] || {};
    const cfgHere = readConfig()[interaction.guildId] || {};
    const buyerRoleId =
      cfgPanelGuild.buyerRoles?.[scriptId] ||
      cfgHere.buyerRoles?.[scriptId] ||
      cfgPanelGuild.buyerRole ||
      cfgHere.buyerRole ||
      null;

    const hasActive = (uid) => keys.find(k =>
      String(k.userId) === String(uid) &&
      k.scriptId === scriptId &&
      !(k.expiry && new Date(k.expiry) < new Date())
    );

    // Only the channel LINK in the message changes (points to THIS script's panel)
    // The message itself is posted in the channel where the command was run.
    const panelMention = `<#${panelInfo.channelId}>`;
    const formatWhitelistMessage = (mention) =>
      `${mention}\nYou have been whitelisted for **${scriptInfo.name}**!\nYou can access the script via this message --> ${panelMention}`;

    if (targetType === "user") {
      if (isBlacklisted(targetId, scriptId)) return `❌ <@${targetId}> is blacklisted from **${scriptInfo.name}** and cannot be whitelisted.`;
      if (hasActive(targetId)) return `❌ <@${targetId}> already has access to **${scriptInfo.name}**.`;

      let username = null;
      try { username = (await interaction.client.users.fetch(targetId)).username; } catch {}

      keys.push({
        key: generateKey(), hwid: null,
        userId: String(targetId), username, scriptId,
        redeemedAt: new Date().toISOString(), expiry,
        createdAt: new Date().toISOString(), createdBy: interaction.user.id
      });
      const keyWrite = writeKeys(keys);
      const pendingKeys = readKeys();
      if (!(await keyWrite)) {
        if (readKeys() === pendingKeys) storeCache.keys = previousKeys;
        return "❌ Access could not be saved to the website database. No whitelist was granted; please try again.";
      }

      if (buyerRoleId) {
        try {
          const guild = await interaction.client.guilds.fetch(panelInfo.guildId).catch(() => interaction.guild);
          const member = await guild.members.fetch(targetId);
          await member.roles.add(buyerRoleId);
        } catch {}
      }

      return formatWhitelistMessage(`<@${targetId}>`);
    }

    // role
    let role = null;
    try {
      role = await interaction.guild.roles.fetch(targetId);
    } catch (e) {
      return "❌ Role not found or invalid in this server.";
    }
    if (!role) return "❌ Role not found or invalid in this server.";
    if (isRoleBlacklisted(targetId, scriptId)) return `❌ <@&${targetId}> is blacklisted from **${scriptInfo.name}** and cannot be whitelisted.`;

    let allMembers;
    try {
      allMembers = await interaction.guild.members.fetch();
    } catch (err) {
      console.error("Whitelist role member fetch failed:", describeAxiosError(err));
      return "❌ I couldn't fetch the full member list, so no one was whitelisted. Ask an Administrator to enable the Server Members Intent for the bot, then try again.";
    }
    const members = allMembers.filter(m => !m.user.bot && m.roles.cache.has(String(targetId)));
    let added = 0, skipped = 0, blacklisted = 0;
    const membersToUpdateRole = [];

    for (const [, member] of members) {
      if (isBlacklisted(member.id, scriptId)) { blacklisted++; continue; }
      if (hasActive(member.id)) { skipped++; continue; }
      keys.push({
        key: generateKey(), hwid: null,
        userId: String(member.id), username: member.user.username, scriptId,
        redeemedAt: new Date().toISOString(), expiry,
        createdAt: new Date().toISOString(), createdBy: interaction.user.id
      });
      added++;
      membersToUpdateRole.push(member);
    }
    const keyWrite = writeKeys(keys);
    const pendingKeys = readKeys();
    if (!(await keyWrite)) {
      if (readKeys() === pendingKeys) storeCache.keys = previousKeys;
      return "❌ Access could not be saved to the website database. No whitelist was granted; please try again.";
    }
    if (buyerRoleId) {
      for (const member of membersToUpdateRole) {
        try { await member.roles.add(buyerRoleId); } catch {}
      }
    }

    const note = ` (${added} added, ${skipped} already had access, ${blacklisted} individually blacklisted; ${members.size} non-bot members checked)`;
    return formatWhitelistMessage(`<@&${targetId}>`) + note;
  }



  /** Same grant as doWhitelist's "user" branch, but with NO permission gate —
   * used for cookie-drop claims, where the right to grant was already established
   * when an authorized staff member posted the drop; the clicker is just a claimant. */
  async function grantCookieWhitelist(interaction, { targetId, scriptId, days }) {
    const scriptInfo = await fetchScriptById(scriptId);
    if (!scriptInfo) return "❌ That script no longer exists.";

    const panelInfo = findPanelForScript(scriptId, interaction.guildId);
    if (!panelInfo || !panelInfo.channelId) {
      return `❌ **${scriptInfo.name}** has no panel set up in this server.`;
    }
    const blacklistReason = await checkUserBlacklisted(interaction, scriptId);
    if (blacklistReason) return `❌ You are blacklisted from **${scriptInfo.name}** and cannot claim this cookie.`;
    const panelChannel = await interaction.guild.channels.fetch(String(panelInfo.channelId)).catch(() => null);
    if (!panelChannel || String(panelChannel.guild?.id) !== String(interaction.guildId)) {
      return `❌ **${scriptInfo.name}**'s panel is from a different server.`;
    }

    const previousKeys = readKeys();
    const keys = previousKeys.slice();
    const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
    const cfgHere = readConfig()[interaction.guildId] || {};
    const buyerRoleId = cfgHere.buyerRoles?.[scriptId] || cfgHere.buyerRole || null;

    const hasActive = (uid) => keys.find(k =>
      String(k.userId) === String(uid) &&
      k.scriptId === scriptId &&
      !(k.expiry && new Date(k.expiry) < new Date())
    );
    if (hasActive(targetId)) return `❌ <@${targetId}> already has access to **${scriptInfo.name}**.`;

    let username = null;
    try { username = (await interaction.client.users.fetch(targetId)).username; } catch {}

    keys.push({
      key: generateKey(), hwid: null,
      userId: String(targetId), username, scriptId,
      redeemedAt: new Date().toISOString(), expiry,
      createdAt: new Date().toISOString(), createdBy: "cookie-drop",
    });
    const keyWrite = writeKeys(keys);
    const pendingKeys = readKeys();
    if (!(await keyWrite)) {
      if (readKeys() === pendingKeys) storeCache.keys = previousKeys;
      return "❌ Access could not be saved to the website database. Please try again.";
    }

    if (buyerRoleId) {
      try {
        const member = await interaction.guild.members.fetch(targetId);
        await member.roles.add(buyerRoleId);
      } catch {}
    }

    const panelMention = `<#${panelInfo.channelId}>`;
    return `🍪 You grabbed the cookie! You now have access to **${scriptInfo.name}**.\nYou can access the script via this message --> ${panelMention}`;
  }

  async function postWhitelistMessage(interaction, msg, { suppressMentions = false } = {}) {
    if (typeof msg !== "string" || msg.startsWith("❌")) return false;
    let channel = interaction.channel;
    const configuredId = readConfig()[interaction.guildId]?.whitelistChannelId;
    if (configuredId) {
      try { channel = await interaction.guild.channels.fetch(String(configuredId)); } catch { channel = null; }
    }
    if (!channel || !channel.isTextBased()) return false;
    try {
      await channel.send({ content: msg, ...(suppressMentions ? { allowedMentions: { parse: [] } } : {}) });
      return true;
    } catch { return false; }
  }

  // ==================== HANDLER ====================
  async function handle(interaction) {
    try {
      // ---------- /generateapikey ----------
      if (interaction.isChatInputCommand() && interaction.commandName === "generateapikey") {
        // Owner-only command; authorization is checked by the configured OWNER_IDS allowlist.
        if (!isOwnerId(interaction.user.id)) {
          await interaction.reply({ content: "❌ This command is restricted to the VALUTMOR admin only.", ephemeral: true }).catch(() => {});
          return true;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const plan = String(interaction.options.getString("plan") || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
        const parsed = parsePremiumDuration(interaction.options.getString("duration"));
        if (!parsed) {
          await interaction.editReply({
            content: "❌ Invalid duration. Examples: `7d`, `30d`, `12h`, `1w`, `1y`, `lifetime`.\nA plain number is read as days."
          }).catch(() => {});
          return true;
        }
        const amount = interaction.options.getInteger("amount") || 1;

        let data;
        try {
          const res = await axios.post(`${CONFIG.apiBase}/api/premiumkey/create`,
            { durationMs: parsed.ms, amount, createdBy: interaction.user.id, plan },
            { headers: internalHeaders, timeout: 8000 });
          data = res.data;
        } catch (err) {
          console.error(`❌ generateapikey failed: ${describeAxiosError(err)}`);
          await interaction.editReply({ content: "❌ Failed to create key(s). Check that the web server is online and API_SECRET matches." }).catch(() => {});
          return true;
        }

        const planTitle = plan === "ultra" ? "⚡ Ultra Premium API" : "👑 Premium API";
        const embed = new EmbedBuilder()
          .setTitle(`${planTitle} Key(s) Generated`)
          .setColor(plan === "ultra" ? 0xA855F7 : 0xFFD700)
          .setDescription(data.keys.map(k => "`" + k + "`").join("\n"))
          .addFields(
            { name: "📦 API Plan", value: plan === "ultra" ? "Ultra Buyer (unlimited)" : "Buyer", inline: true },
            { name: "⏱️ Duration", value: parsed.label, inline: true },
            { name: "🔑 Amount", value: String(data.keys.length), inline: true },
            { name: "🌐 Redeem at", value: `${CONFIG.apiBase}/redeem`, inline: false }
          )
          .setFooter({ text: "Each API key can be redeemed once • VALUTMOR" })
          .setTimestamp();

        await interaction.editReply({ embeds: [embed] }).catch(() => {});
        return true;
      }

      // ---------- /whitelist ----------
      if (interaction.isChatInputCommand() && interaction.commandName === "whitelist") {
        if (!canWhitelist(interaction.member, interaction.guildId)) {
          await interaction.reply({ content: "❌ You need the configured whitelist role or Administrator permission.", ephemeral: true }).catch(() => {});
          return true;
        }
        // Private (ephemeral) for selection UI
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const targetUser = interaction.options.getUser("user");
        const targetRole = interaction.options.getRole("role");
        const days = interaction.options.getInteger("days");

        if (!targetUser && !targetRole) {
          await interaction.editReply({ content: "❌ Select a **user** or a **role**!" }).catch(() => {});
          return true;
        }
        if (days === null || days < 0) {
          await interaction.editReply({ content: "❌ Days must be 0 (lifetime) or more." }).catch(() => {});
          return true;
        }

        if (targetRole) {
          const checked = validateRoleOption(interaction, targetRole);
          if (!checked.ok) {
            await interaction.editReply({ content: checked.error }).catch(() => {});
            return true;
          }
        }

        const targetType = targetUser ? "user" : "role";
        const targetId = targetUser ? targetUser.id : targetRole.id;

        // A script is eligible when it has a live website record and a panel
        // explicitly configured in this guild. The uploader may be the host or
        // another account; normal whitelist-role/admin checks still apply.
        const guildConfig = readConfig()[interaction.guildId] || {};
        const currentGuildScriptIds = new Set();
        if (guildConfig.panels && typeof guildConfig.panels === "object") {
          for (const scriptId of Object.keys(guildConfig.panels)) currentGuildScriptIds.add(String(scriptId));
        }
        if (guildConfig.panelScriptId) currentGuildScriptIds.add(String(guildConfig.panelScriptId));

        const candidates = [];
        for (const scriptId of currentGuildScriptIds) {
          const panel = findPanelForScript(scriptId, interaction.guildId);
          if (!panel || !panel.channelId) continue;
          const info = await fetchScriptById(scriptId);
          if (!info) continue;
          const panelChannel = await interaction.guild.channels.fetch(String(panel.channelId)).catch(() => null);
          if (!panelChannel || String(panelChannel.guild?.id) !== String(interaction.guildId)) continue;
          candidates.push(info);
        }

        if (candidates.length === 0) {
          let reason;
          if (currentGuildScriptIds.size === 0) {
            reason = "No script access panel is configured in this server. Ask the script uploader to run /setpanel here for the website script, then run /whitelist again.";
          } else {
            reason = "I couldn't find a live website script for the panels configured in this server. Ask the script uploader to re-run /setpanel and make sure the bot can view the panel channel, then try /whitelist again.";
          }
          await interaction.editReply({
            content: `❌ ${reason}`
          }).catch(() => {});
          return true;
        }

        if (candidates.length === 1) {
          const msg = await doWhitelist(interaction, { targetType, targetId, days, scriptId: candidates[0].id });
          const isError = typeof msg === "string" && msg.startsWith("❌");
          if (!isError) {
            const posted = await postWhitelistMessage(interaction, msg);
            await interaction.editReply({
              content: posted ? `✅ Whitelist done for **${interaction.guild.name}**. Message posted in this server's configured whitelist channel.` : msg
            }).catch(() => {});
          } else {
            await interaction.editReply({ content: msg }).catch(() => {});
          }
          return true;
        }

        // Multiple scripts with panels → private dropdown
        const select = new StringSelectMenuBuilder()
          .setCustomId(`whitelist_pick:${targetType}:${targetId}:${days}`)
          .setPlaceholder("Select a script...")
          .addOptions(scriptOptions(candidates));

        await interaction.editReply({
          content: `Select the script to whitelist ${targetType === "user" ? `<@${targetId}>` : `<@&${targetId}>`} for (${days === 0 ? "lifetime" : days + " day(s)"}):\n_Only scripts with a panel are listed._`,
          components: [new ActionRowBuilder().addComponents(select)]
        }).catch(() => {});
        return true;
      }

      // ---------- dropdown pilih script untuk /whitelist ----------
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("whitelist_pick:")) {
        await interaction.deferUpdate().catch(() => {});

        if (!interaction.guild || !canWhitelist(interaction.member, interaction.guildId)) {
          await interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          return true;
        }

        const [, targetType, targetId, daysStr] = interaction.customId.split(":");
        const days = parseInt(daysStr, 10);
        const scriptId = interaction.values[0];

        const guildPanel = findPanelForScript(scriptId, interaction.guildId);
        if (!guildPanel?.channelId) {
          await interaction.editReply({
            content: "❌ That script is not configured in this server. Run `/setpanel` here first.",
            components: []
          }).catch(() => {});
          return true;
        }

        const msg = await doWhitelist(interaction, { targetType, targetId, days, scriptId });
        const isError = typeof msg === "string" && msg.startsWith("❌");
        if (!isError) {
          const posted = await postWhitelistMessage(interaction, msg);
          await interaction.editReply({
            content: posted ? `✅ Whitelist done for **${interaction.guild.name}**. Message posted in this server's configured whitelist channel.` : msg,
            components: []
          }).catch(() => {});
        } else {
          await interaction.editReply({ content: msg, components: [] }).catch(() => {});
        }
        return true;
      }
    } catch (err) {
      console.error("❌ valutmor-extras error:", err);
      try {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: "❌ Something went wrong. Please try again.", components: [] });
        } else {
          await interaction.reply({ content: "❌ Something went wrong. Please try again.", ephemeral: true });
        }
      } catch {}
      return true;
    }
    return false;
  }

  return { commands, handle };
};

const extras = createExtras({
  CONFIG, isOwnerId, internalHeaders,
  readKeys, writeKeys, readConfig,
  hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript,
  generateKey, parseDuration, formatDuration, describeAxiosError
});

const ADDITIONAL_UTILITY_COMMANDS = new Set(["myscripts", "mypanels", "websitefaq"]);

async function handleAdditionalUtilityCommand(interaction, commandName) {
  if (!ADDITIONAL_UTILITY_COMMANDS.has(commandName)) return false;
  await interaction.deferReply({ ephemeral: true }).catch(() => {});
  const clean = value => String(value || "Unnamed script").replace(/[@`*_~|]/g, "").slice(0, 100);
  try {
    if (commandName === "myscripts") {
      const scripts = await getScriptsByOwner(interaction.user.id, { bypassCache: true });
      if (scripts.length === 0) return interaction.editReply({ content: `No scripts found on your website account. Upload one at ${CONFIG.apiBase}/dashboard` }).catch(() => {}), true;
      const lines = scripts.slice(0, 25).map(script => `• **${clean(script.name)}** — ID: \`${String(script.id).slice(0, 80)}\`${script.enabled === false ? " (disabled)" : ""}`);
      return interaction.editReply({ content: `**Your website scripts**\n${lines.join("\n")}${scripts.length > 25 ? `\n…and ${scripts.length - 25} more.` : ""}`.slice(0, 1950) }).catch(() => {}), true;
    }

    if (commandName === "mypanels") {
      const info = await checkPanelLimit(interaction.user.id);
      const limitLabel = Number(info.max) >= 999999 ? "Unlimited" : String(info.max);
      return interaction.editReply({ content: `**Your website panel usage**\nPlan: **${info.plan || "free"}**\nPanels: **${info.count}/${limitLabel}**\nRemaining: **${Number(info.max) >= 999999 ? "Unlimited" : info.remaining}**` }).catch(() => {}), true;
    }

    if (commandName === "websitefaq") {
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel("Dashboard").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/dashboard`),
        new ButtonBuilder().setLabel("Redeem key").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/redeem`)
      );
      return interaction.editReply({ content: `**Website FAQ**\n• Upload or manage a script from the dashboard.\n• The uploader runs /setpanel in this server to create its access panel.\n• An Administrator uses /setwhitelistrole to select the whitelist-manager role.\n• That role (and Administrators) can grant access with /whitelist to a user or role.\n• Premium/Ultra script owners can use /freemode to choose a 1-hour to 30-day free window and get one shared loader for everyone.\n• Free mode expires automatically; while enabled, anyone with the loader can access the script.\n• Script source is stored by the website; a panel is needed before the bot can grant access.`, components: [row] }).catch(() => {}), true;
    }

  } catch (err) {
    console.error(`${commandName} utility failed:`, err);
    await interaction.editReply({ content: `❌ Could not complete /${commandName}. Check the website connection and try again.` }).catch(() => {});
    return true;
  }
  return true;
}

const commands = [
  new SlashCommandBuilder()
    .setName("list")
    .setDescription("Publicly show all bot commands and what they do"),
  new SlashCommandBuilder()
    .setName("serverscripts")
    .setDescription("Show the scripts registered for this server"),
  new SlashCommandBuilder()
    .setName("owners")
    .setDescription("Show who the owners of this bot are"),
  new SlashCommandBuilder()
    .setName("disableserver")
    .setDescription("[OWNER ONLY] Make this bot stop responding in a server")
    .setDefaultMemberPermissions(0)
    .addStringOption(o => o.setName("server_id").setDescription("Server ID (leave empty to use the current server)").setRequired(false)),
  new SlashCommandBuilder()
    .setName("enableserver")
    .setDescription("[OWNER ONLY] Make this bot respond again in a server")
    .setDefaultMemberPermissions(0)
    .addStringOption(o => o.setName("server_id").setDescription("Server ID (leave empty to use the current server)").setRequired(false)),
  new SlashCommandBuilder()
    .setName("sources")
    .setDescription("[OWNER ONLY] DM you every script source in use as .txt files")
    .setDefaultMemberPermissions(0),
  new SlashCommandBuilder()
    .setName("website")
    .setDescription("Get quick links to the website dashboard, redeem page, and plans"),
  new SlashCommandBuilder()
    .setName("panelscripts")
    .setDescription("List scripts with access panels configured in this server"),
  new SlashCommandBuilder()
    .setName("websitehelp")
    .setDescription("Show the website upload and whitelist setup steps"),
  new SlashCommandBuilder().setName("myscripts").setDescription("Privately list scripts you uploaded to the website"),
  new SlashCommandBuilder().setName("mypanels").setDescription("Check your website panel usage and remaining limit"),
  new SlashCommandBuilder().setName("websitefaq").setDescription("Show common website and whitelist setup answers"),
  new SlashCommandBuilder()
    .setName("massgenkey")
    .setDescription("Generate multiple keys and download them as a TXT file")
    .addIntegerOption(o => o.setName("days").setDescription("Duration in days (0=lifetime)").setRequired(true))
    .addIntegerOption(o => o.setName("amount").setDescription("Number of keys (1-500)").setMinValue(1).setMaxValue(500).setRequired(true)),
  new SlashCommandBuilder()
    .setName("keydrop")
    .setDescription("Post script-access keys to a channel")
    .addStringOption(o => o.setName("type").setDescription("Kind of key to drop").setRequired(true).addChoices({ name: "Script Access", value: "script" }))
    .addIntegerOption(o => o.setName("amount").setDescription("Number of keys (1-50)").setMinValue(1).setMaxValue(50).setRequired(true))
    .addChannelOption(o => o.setName("channel").setDescription("Channel where each key will be posted").addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
    .addIntegerOption(o => o.setName("days").setDescription("Validity in days (0 = lifetime; default 0)").setMinValue(0).setMaxValue(3650).setRequired(false)),
  new SlashCommandBuilder()
    .setName("setbuyerrole")
    .setDescription("Set the buyer role for your script")
    .addRoleOption(o => o.setName("role").setDescription("Role given to users with a key").setRequired(true)),
  new SlashCommandBuilder()
    .setName("setpanel")
    .setDescription("Set up a script panel with usage instructions")
    .addStringOption(o => o.setName("title").setDescription("Panel title").setRequired(true)),
  new SlashCommandBuilder()
    .setName("resethwid")
    .setDescription("Reset HWID for a user or an entire role")
    .addUserOption(o => o.setName("user").setDescription("User whose HWID should be reset").setRequired(false))
    .addRoleOption(o => o.setName("role").setDescription("Role whose members' HWIDs should be reset").setRequired(false)),
  new SlashCommandBuilder()
    .setName("blacklist")
    .setDescription("Blacklist a user from your script")
    .addUserOption(o => o.setName("user").setDescription("User to blacklist").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
  new SlashCommandBuilder()
    .setName("unblacklist")
    .setDescription("Remove a user or role from this server's script blacklists")
    .addUserOption(o => o.setName("user").setDescription("User to unblacklist").setRequired(false))
    .addRoleOption(o => o.setName("role").setDescription("Role to unblacklist").setRequired(false)),
  new SlashCommandBuilder()
    .setName("setwhitelistchannel")
    .setDescription("Choose the channel used for whitelist activity")
    .addChannelOption(o => o.setName("channel").setDescription("Channel to use").setRequired(true)),
  new SlashCommandBuilder()
    .setName("setwhitelistrole")
    .setDescription("Choose the role allowed to use /whitelist")
    .addRoleOption(o => o.setName("role").setDescription("Role allowed to whitelist users").setRequired(true)),
  new SlashCommandBuilder()
    .setName("changeprofilepic")
    .setDescription("Change the bot profile picture (Premium only)")
    .addAttachmentOption(o => o.setName("image").setDescription("New bot profile picture").setRequired(true)),
  new SlashCommandBuilder()
    .setName("changename")
    .setDescription("Change the bot name (Premium only)")
    .addStringOption(o => o.setName("name").setDescription("New bot name").setMinLength(2).setMaxLength(32).setRequired(true)),
  new SlashCommandBuilder()
    .setName("whitelist")
    .setDescription("Whitelist a user or role for a script configured in this server")
    .addIntegerOption(o => o.setName("days").setDescription("Duration in days (0=lifetime)").setRequired(true))
    .addUserOption(o => o.setName("user").setDescription("User to whitelist").setRequired(false))
    .addRoleOption(o => o.setName("role").setDescription("Role to whitelist").setRequired(false)),
  new SlashCommandBuilder()
    .setName("freemode")
    .setDescription("Enable timed keyless access and get a shared loader (Premium/Ultra)")
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("turnbotoff")
    .setDescription("Owner only: turn the bot off everywhere until /turnboton")
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("turnboton")
    .setDescription("Owner only: turn the bot back on")
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("compensate")
    .setDescription("Adjust an existing user's key for one of your scripts")
    .addUserOption(o => o.setName("user").setDescription("User to compensate").setRequired(true))
    .addIntegerOption(o => o.setName("days").setDescription("Days to add (0 = lifetime)").setMinValue(0).setMaxValue(3650).setRequired(true)),
  new SlashCommandBuilder()
    .setName("premiumwhitelist")
    .setDescription("[OWNER ONLY] Grant or revoke Premium access")
    .setDefaultMemberPermissions(0)
    .addSubcommand(sub => sub.setName("add").setDescription("Grant Premium or Ultra access to a user").addUserOption(o => o.setName("user").setDescription("User to grant access").setRequired(true)).addStringOption(o => o.setName("plan").setDescription("Plan to grant").setRequired(true).addChoices({ name: "Premium", value: "premium" }, { name: "Ultra Premium", value: "ultra" })).addStringOption(o => o.setName("duration").setDescription("Duration (e.g. 7d, 30d, 1y, lifetime)").setRequired(true)))
    .addSubcommand(sub => sub.setName("removeapikey").setDescription("Remove a user's Premium API key and revoke access").addUserOption(o => o.setName("user").setDescription("User whose Premium API key should be removed").setRequired(true)))
    .addSubcommand(sub => sub.setName("list").setDescription("List all Premium users"))
    .addSubcommand(sub => sub.setName("check").setDescription("Check Premium status").addUserOption(o => o.setName("user").setDescription("User to check").setRequired(true))),
  new SlashCommandBuilder()
    .setName("joinserver")
    .setDescription("Get an instant invite to the VALUTMOR Discord server"),
].map(c => c.toJSON()).concat(extras.commands);


// ==================== ATTACH HANDLERS TO A CLIENT ====================
function attachClientHandlers(client, botConfig) {
  // After guild registration, lock owner-only commands to the owner IDs so Discord
  // hides them from everyone else in that server.
  async function applyOwnerOnlyPermissions(rest, applicationId, guildId, registered) {
    const targets = (Array.isArray(registered) ? registered : []).filter((c) => OWNER_ONLY_COMMANDS.has(c.name));
    if (targets.length === 0) return;
    const everyone = { id: guildId, type: 1, permission: false };
    const ownerGrants = [...OWNER_IDS].map((id) => ({ id, type: 2, permission: true }));
    for (const cmd of targets) {
      try {
        await rest.put(Routes.applicationCommandPermissions(applicationId, guildId, cmd.id), {
          body: { permissions: [everyone, ...ownerGrants] },
        });
      } catch (err) {
        console.error(`❌ [${botConfig.name}] Could not hide /${cmd.name} from non-owners in guild ${guildId}:`, err.rawError || err.message || err);
      }
    }
    console.log(`🔒 [${botConfig.name}] Owner-only commands locked to owners in ${guildId}: ${targets.map((c) => "/" + c.name).join(", ")}`);
  }

  client.once("ready", async () => {
    const rest = new REST({ version: "10" }).setToken(botConfig.token);
    const applicationId = client.application?.id || botConfig.clientId;
    botConfig.clientId = applicationId;
    console.log(`👑 [${botConfig.name}] Logged in as ${client.user.tag}`);
    console.log(`📌 [${botConfig.name}] application=${client.application?.id || botConfig.clientId} servers=${client.guilds.cache.size}`);

    // Custom "Watching" status per bot; other bots are left as-is.
    const PRESENCE_BY_BOT = {
      "2": "https://luarmor.net",
    };
    if (PRESENCE_BY_BOT[botConfig.id]) {
      try {
        client.user.setPresence({
          activities: [{ name: PRESENCE_BY_BOT[botConfig.id], type: ActivityType.Watching }],
          status: "online",
        });
        console.log(`👀 [${botConfig.name}] Status set: Watching ${PRESENCE_BY_BOT[botConfig.id]}`);
      } catch (err) {
        console.error(`❌ [${botConfig.name}] Could not set presence:`, err.message);
      }
    } else {
      // Every other bot (including the first) shows no activity.
      try { client.user.setPresence({ activities: [], status: "online" }); } catch {}
    }
    console.log(`🆔 Logged-in application ID: ${applicationId}`);
    console.log(`🧩 Command count: ${commands.length}`);

    try {
      // Remove global copies so Discord does not show every command twice.
      await rest.put(Routes.applicationCommands(applicationId), { body: [] });
      console.log(`✅ [${botConfig.name}] Cleared global command copies.`);
    } catch (err) {
      console.error(`❌ [${botConfig.name}] Could not clear global commands:`, err.rawError || err);
    }

    // Guild commands appear immediately and are the only registered copies.
    for (const guild of client.guilds.cache.values()) {
      try {
        const registered = await rest.put(Routes.applicationGuildCommands(applicationId, guild.id), { body: commands });
        console.log(`✅ [${botConfig.name}] Registered ${commands.length} commands in ${guild.name} (${guild.id}).`);
        await applyOwnerOnlyPermissions(rest, applicationId, guild.id, registered);
      } catch (err) {
        console.error(`❌ [${botConfig.name}] Guild command registration failed for ${guild.name} (${guild.id}):`, err.rawError || err);
      }
    }

    console.log(`🔗 API_BASE: ${CONFIG.apiBase}`);
    console.log(`💎 Premium: ${PREMIUM_INFO.priceIDR} / ${PREMIUM_INFO.priceUSD}`);
    console.log(`📢 Discord: ${PREMIUM_INFO.discord}`);
    console.log(`🔐 Owner IDs: ${[...OWNER_IDS].join(", ")}`);
    if (isBotTurnedOff()) {
      try { client.user.setPresence({ activities: [], status: "invisible" }); console.log("⏻ Bot state: OFF (from previous /turnbotoff)"); } catch {}
    }
    await updateGuildsList(client, botConfig);
    setInterval(() => updateGuildsList(client, botConfig), 60 * 1000);
  });

  client.on("guildCreate", async (guild) => {
    console.log(`✅ [${botConfig.name}] Joined guild: ${guild.name} (${guild.id})`);
    try {
      const rest = new REST({ version: "10" }).setToken(botConfig.token);
      const applicationId = client.application?.id || botConfig.clientId;
      const registered = await rest.put(Routes.applicationGuildCommands(applicationId, guild.id), { body: commands });
      console.log(`✅ [${botConfig.name}] Registered ${commands.length} commands in new guild ${guild.name}.`);
      await applyOwnerOnlyPermissions(rest, applicationId, guild.id, registered);
    } catch (err) {
      console.error(`❌ [${botConfig.name}] New-guild command registration failed:`, err.rawError || err);
    }
    await updateGuildsList(client, botConfig);
  });

  client.on("guildDelete", async (guild) => {
    console.log(`❌ [${botConfig.name}] Left guild: ${guild.name} (${guild.id})`);
    await updateGuildsList(client, botConfig);
  });

  // Attach shared interaction handler
  client.on("interactionCreate", handleInteraction);
}

// ==================== PANEL EMBED ====================
function panelDescription(scriptName) {
  return (
    `This control panel is for the project: **${scriptName}**\n` +
    "If you're a buyer, click on the buttons below to redeem your key, get the script or get your role"
  );
}

async function sendPanelEmbed(channel, title, scriptId, scriptName, ownerId, guildId) {
  // Footer: "Sent by username#discriminator" with the sender's avatar, plus a timestamp.
  const sender = await channel.client.users.fetch(ownerId).catch(() => null);
  const senderTag = sender ? `${sender.username}#${sender.discriminator ?? "0"}` : String(ownerId);

  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(panelDescription(scriptName))
    .setColor(0xD39834)
    .setFooter({
      text: `Sent by ${senderTag}`,
      ...(sender ? { iconURL: sender.displayAvatarURL({ size: 64 }) } : {})
    })
    .setTimestamp();

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("redeem_key").setLabel("Redeem Key").setEmoji("🔑").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`get_script:${ownerId}:${scriptId}`).setLabel("📜 Get Script").setStyle(ButtonStyle.Primary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`get_role:${scriptId}`).setLabel("Get Role").setEmoji("👤").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`reset_hwid:${scriptId}`).setLabel("Reset HWID").setEmoji("⚙️").setStyle(ButtonStyle.Secondary)
  );
  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`get_stats:${scriptId}`).setLabel("Get Stats").setEmoji("📊").setStyle(ButtonStyle.Secondary)
  );

  const panelMessage = await channel.send({ embeds: [embed], components: [row1, row2, row3] });
  try {
    await savePanel(guildId, scriptId, channel.id, ownerId);
  } catch (err) {
    await panelMessage.delete().catch(() => {});
    throw err;
  }
  return panelMessage;
}

// ==================== SMALL UI HELPER ====================
function scriptSelectOptions(scripts) {
  return [...scripts].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 25).map(s =>
    new StringSelectMenuOptionBuilder()
      .setLabel(s.name.length > 50 ? s.name.slice(0, 47) + "..." : s.name)
      .setValue(s.id)
  );
}

async function validateKeyDropChannel(interaction, channel) {
  if (!interaction.guild || !channel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) || String(channel.guildId) !== String(interaction.guildId)) {
    return "❌ Choose a text or announcement channel in this server.";
  }
  const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe().catch(() => null);
  const requester = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  const botPerms = botMember && channel.permissionsFor(botMember);
  const requesterPerms = requester && channel.permissionsFor(requester);
  if (!requesterPerms?.has(PermissionFlagsBits.ViewChannel) || !requesterPerms?.has(PermissionFlagsBits.SendMessages)) {
    return "❌ You need View Channel and Send Messages in the selected channel.";
  }
  if (!botPerms?.has(PermissionFlagsBits.ViewChannel) || !botPerms?.has(PermissionFlagsBits.SendMessages)) {
    return "❌ I need View Channel and Send Messages in the selected channel.";
  }
  return null;
}

async function publishKeyDrop(interaction, { channel, keys, label, fileName, messageForKey }) {
  await interaction.editReply({
    content: `⏳ Posting **${keys.length} ${label} key(s)** in <#${channel.id}>. The first key posts now; later keys are spaced 5 seconds apart.`,
    components: []
  }).catch(() => {});

  let sent = 0;
  try {
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, 5000));
      await channel.send({ content: messageForKey(keys[i]), allowedMentions: { parse: [] } });
      sent++;
    }
  } catch (err) {
    console.error(`❌ ${label} key drop failed after ${sent}/${keys.length} messages:`, describeAxiosError(err));
    const unsent = keys.slice(sent);
    const file = new AttachmentBuilder(Buffer.from(unsent.join("\n") + "\n", "utf8"), { name: fileName });
    return interaction.editReply({
      content: `⚠️ The drop stopped after **${sent}/${keys.length}** messages. Remaining valid, unused keys are attached privately so you can save or post them manually.`,
      files: [file]
    }).catch(() => {});
  }

  return interaction.editReply({ content: `✅ Key drop complete: **${sent}/${keys.length}** ${label} key(s) posted in <#${channel.id}>.` }).catch(() => {});
}

// Instant-invite helper: creates (and briefly caches) a one-click invite to the VALUTMOR support server.
const joinInviteCache = { url: "", createdAt: 0 };
async function makeSupportInvite(client) {
  try {
    if (joinInviteCache.url && Date.now() - joinInviteCache.createdAt < 23 * 60 * 60 * 1000) return joinInviteCache.url;
    const guild = client && client.guilds && client.guilds.cache ? client.guilds.cache.get(SUPPORT_GUILD_ID) : null;
    if (!guild) return SUPPORT_INVITE;
    const me = guild.members.me;
    let channel = null;
    if (guild.systemChannelID) {
      const sys = guild.channels.cache.get(guild.systemChannelID);
      if (sys && sys.type === ChannelType.GuildText && me && sys.permissionsFor(me).has(PermissionFlagsBits.CreateInstantInvite)) channel = sys;
    }
    if (!channel) {
      channel = guild.channels.cache
        .filter((c) => c.type === ChannelType.GuildText && me && c.permissionsFor(me).has(PermissionFlagsBits.CreateInstantInvite))
        .sort((a, b) => a.rawPosition - b.rawPosition)
        .first();
    }
    if (!channel) return SUPPORT_INVITE;
    const invite = await channel.createInvite({ maxAge: 86400, maxUses: 0, unique: true, reason: "VALUTMOR join-server request" });
    joinInviteCache.url = invite.url;
    joinInviteCache.createdAt = Date.now();
    return invite.url;
  } catch (err) {
    return SUPPORT_INVITE;
  }
}

// ==================== INTERACTION HANDLER ====================
// Shared interaction handler (akan di-attach ke setiap bot)
async function handleInteraction(interaction) {
  try {
    // Owner kill switch: when the bot is turned off, ignore everything except /turnboton (and a repeat /turnbotoff by an owner).
    if (isBotTurnedOff()) {
      const ownerTurnOn = interaction.isChatInputCommand?.() && interaction.commandName === "turnboton" && isOwnerId(interaction.user?.id);
      const ownerTurnOff = interaction.isChatInputCommand?.() && interaction.commandName === "turnbotoff" && isOwnerId(interaction.user?.id);
      if (ownerTurnOn) {
        // fall through so the normal handler can turn it back on
      } else if (ownerTurnOff) {
        await interaction.reply({ content: "The bot is already turned off. Use /turnboton to bring it back.", ephemeral: true }).catch(() => {});
        return;
      } else {
        return; // silently ignore everything else while off
      }
    }
    // Server disabled for this bot: block everyone, owners included, so the block is real.
    // The only exception is an owner running /enableserver, so the bot can always be turned back on.
    const ownerReenabling = interaction.isChatInputCommand?.() && interaction.commandName === "enableserver" && isOwnerId(interaction.user?.id);
    if (interaction.guildId && !ownerReenabling && isBotDisabledInGuild(interaction.guildId, interaction.applicationId)) {
      if (interaction.isRepliable?.() && !interaction.replied && !interaction.deferred) {
        await interaction.reply({
        embeds: [new EmbedBuilder().setColor(0xED4245).setDescription("The application did not respond")],
        ephemeral: true,
      }).catch(() => {});
      }
      return;
    }
    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
      console.log(`[interaction] ${interaction.constructor.name} id=${interaction.customId} user=${interaction.user?.id} guild=${interaction.guildId} app=${interaction.applicationId}`);
    }
    // ---- Acknowledge Discord within 3s (prevents "didn't respond in time") ----
    if (interaction.isButton()) {
      const cid0 = interaction.customId || "";
      if (
        cid0.startsWith("get_script:") ||
        cid0.startsWith("get_role:") ||
        cid0.startsWith("reset_hwid:") ||
        cid0.startsWith("get_stats:")
      ) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ ephemeral: true }).catch(() => {});
        }
      }
    }

    if (await extras.handle(interaction)) return;

    if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu()) && interaction.guild) {
      let sid = null;
      const cid = interaction.customId || "";
      if (cid.startsWith("get_script:")) sid = cid.split(":")[2] || null;
      else if (cid.startsWith("get_role:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("reset_hwid:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("get_stats:")) sid = cid.split(":")[1] || null;

      const blCheck = await checkUserBlacklisted(interaction, sid);
      if (blCheck) {
        const msg = blCheck === "user"
          ? "❌ You have been blacklisted from this script by the owner."
          : `❌ Your role <@&${blCheck}> has been blacklisted from this script.`;
        if (interaction.deferred) return interaction.editReply({ content: msg }).catch(() => {});
        if (!interaction.replied) return interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
        return;
      }
    }

    function notWhitelistedReply() {
      const embed = new EmbedBuilder()
        .setColor(0x9B1E18)
        .setTitle("Not whitelisted!")
        .setDescription(
          "You need to be whitelisted to get this script.\n" +
          "If you have a script key, click on the Redeem button below to redeem it"
        )
        .setTimestamp();
      return { embeds: [embed], components: [] };
    }

    async function resolveLoaderCode(scriptId) {
      let isFreeMode = false;
      try {
        const freeModeRes = await axios.get(`${CONFIG.apiBase}/api/freemode/${interaction.guildId}/${scriptId}`, {
          headers: internalHeaders, timeout: 4000
        });
        isFreeMode = freeModeRes.data.freeMode === true;
      } catch {
        const cfg = readConfig()[interaction.guildId] || {};
        const entry = cfg.freeMode?.[scriptId];
        const expiryMs = entry && typeof entry === "object" && entry.expiresAt ? new Date(entry.expiresAt).getTime() : null;
        isFreeMode = entry === true || (!!entry && (expiryMs === null || (Number.isFinite(expiryMs) && expiryMs > Date.now())));
      }

      if (isFreeMode) {
        return { code: `loadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${scriptId}.lua"))()` };
      }

      const validKey = readKeys().find(k =>
        String(k.userId) === String(interaction.user.id) &&
        String(k.scriptId) === String(scriptId) &&
        !(k.expiry && new Date(k.expiry) < new Date())
      );
      if (!validKey) return { code: null };
      const keyLiteral = JSON.stringify(validKey.key);
      const loaderUrl = JSON.stringify(`${CONFIG.apiBase}/api/loader/${encodeURIComponent(validKey.scriptId)}.lua`);
      return {
        code: `script_key=${keyLiteral};\nloadstring(game:HttpGet(${loaderUrl}))()`
      };
    }

    // ==================== BUTTONS ====================
    if (interaction.isButton()) {
      const customId = interaction.customId;


      if (customId.startsWith("cookie_claim:")) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ ephemeral: true }).catch(() => {});
        }
        try {
          const dropId = customId.slice("cookie_claim:".length);
          if (cookieClaimLocks.has(dropId)) {
            return interaction.editReply({ content: "⏳ Someone is claiming this cookie right now. Please tap again in a moment." }).catch(() => {});
          }
          cookieClaimLocks.add(dropId);
          const drops = readCookieDrops().slice();
          const idx = drops.findIndex(d => d.id === dropId);
          if (idx === -1) {
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: "❌ This cookie drop no longer exists." }).catch(() => {});
          }
          const drop = drops[idx];
          drop.claimedBy = Array.isArray(drop.claimedBy) ? drop.claimedBy : [];
          if (!interaction.guild || String(drop.guildId) !== String(interaction.guildId) ||
              String(drop.channelId) !== String(interaction.channelId) ||
              (drop.messageId && String(drop.messageId) !== String(interaction.message.id))) {
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: "❌ This cookie drop belongs to a different server or message." }).catch(() => {});
          }
          if (!drop.active || drop.claimedBy.length >= drop.amount) {
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: "❌ This cookie drop is already full." }).catch(() => {});
          }
          if (drop.claimedBy.some(c => String(c.userId) === String(interaction.user.id))) {
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: "❌ You've already claimed this cookie." }).catch(() => {});
          }

          // Reserve a spot first (atomic-ish: re-check length right after push, under the
          // single-threaded JS event loop this is safe between the check above and here
          // since no other await has happened yet).
          drop.claimedBy.push({ userId: String(interaction.user.id), claimedAt: new Date().toISOString() });
          const full = drop.claimedBy.length >= drop.amount;
          if (full) drop.active = false;
          if (!(await writeCookieDrops(drops))) {
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: "❌ Could not reserve your spot. Please try again." }).catch(() => {});
          }

          const result = await grantCookieWhitelist(interaction, { targetId: interaction.user.id, scriptId: drop.scriptId, days: drop.days });
          if (typeof result === "string" && result.startsWith("❌")) {
            // Grant failed after reserving a spot — give the spot back so someone else can claim it.
            const rollback = readCookieDrops().slice();
            const r = rollback.findIndex(d => d.id === dropId);
            if (r !== -1) {
              rollback[r].claimedBy = rollback[r].claimedBy.filter(c => String(c.userId) !== String(interaction.user.id));
              rollback[r].active = true;
              await writeCookieDrops(rollback);
            }
            cookieClaimLocks.delete(dropId);
            return interaction.editReply({ content: result }).catch(() => {});
          }

          const latestDrop = readCookieDrops().find(d => d.id === dropId) || drop;
          const claimedCount = Array.isArray(latestDrop.claimedBy) ? latestDrop.claimedBy.length : drop.claimedBy.length;
          const isFull = !latestDrop.active || claimedCount >= latestDrop.amount;
          const label = isFull ? `🍪 Claimed (${claimedCount}/${latestDrop.amount}) — ended` : `🍪 Claim (${claimedCount}/${latestDrop.amount})`;
          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`cookie_claim:${dropId}`).setLabel(label).setStyle(isFull ? ButtonStyle.Secondary : ButtonStyle.Success).setDisabled(isFull)
          );
          const durationLabel = latestDrop.days === 0 ? "Lifetime" : `${latestDrop.days} day(s)`;
          await interaction.message.edit({
            content: `🍪 **${latestDrop.styleTitle || "Cookie drop!"}**\n${latestDrop.styleBody || "Claim below while spots are available."}\nScript: **${latestDrop.scriptName || "Script"}**\nClaims: **${claimedCount}/${latestDrop.amount}** · Duration: **${durationLabel}**\nOne claim per person.`,
            components: [row]
          }).catch(() => {});
          cookieClaimLocks.delete(dropId);

          return interaction.editReply({ content: `${result}\n\nYour claim: **${claimedCount}/${latestDrop.amount}**.` }).catch(() => {});
        } catch (err) {
          const failedDropId = customId.slice("cookie_claim:".length);
          cookieClaimLocks.delete(failedDropId);
          console.error("cookie_claim failed:", err);
          return interaction.editReply({ content: "❌ Failed to claim this cookie." }).catch(() => {});
        }
      }

      if (customId.startsWith("get_script:")) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ ephemeral: true }).catch(() => {});
        }
        try {
          const parts = customId.split(":");
          const scriptId = parts[2];
          if (!interaction.guild || !scriptId) {
            return interaction.editReply({ content: "❌ This script button is not valid in this server." }).catch(() => {});
          }

          const scriptInfo = await fetchScriptById(scriptId);
          if (!scriptInfo) {
            return interaction.editReply({ content: "❌ This script no longer exists." }).catch(() => {});
          }
          const panelInfo = findPanelForScript(scriptId, interaction.guildId);
          if (!panelInfo || !panelInfo.channelId || String(panelInfo.guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This script is not configured for this server." }).catch(() => {});
          }
          const panelChannel = await interaction.guild.channels.fetch(String(panelInfo.channelId)).catch(() => null);
          if (!panelChannel || String(panelChannel.guild?.id) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ The script panel channel could not be verified in this server." }).catch(() => {});
          }

          // STRICT ACCESS GATE:
          // Get Script must only deliver to a Discord account that already has
          // an assigned, unexpired key for THIS script. Free Mode must not turn
          // this button into a public source/loader delivery path.
          // Never create or assign a key from this button.
          const now = Date.now();
          const activeKey = readKeys().find(k => {
            if (String(k.userId) !== String(interaction.user.id)) return false;
            if (String(k.scriptId) !== String(scriptId)) return false;
            if (!k.key) return false;
            if (k.expiry) {
              const expiryMs = new Date(k.expiry).getTime();
              if (!Number.isFinite(expiryMs) || expiryMs <= now) return false;
            }
            return true;
          });

          if (!activeKey) {
            console.info(`[Get Script] Denied: user ${interaction.user.id} has no active whitelist key for script ${scriptId}`);
            return interaction.editReply(notWhitelistedReply()).catch(() => {});
          }

          const cfgHere = readConfig()[interaction.guildId] || {};
          const buyerRoleId = cfgHere.buyerRoles?.[scriptId] || cfgHere.buyerRole || null;
          if (buyerRoleId) {
            try { await interaction.member.roles.add(buyerRoleId); } catch (err) {
              console.warn("Get Script buyer role could not be added:", err?.message || err);
            }
          }

          const loader = await resolveLoaderCode(scriptId);
          if (!loader.code) {
            // Key may have been revoked between the initial check and delivery.
            return interaction.editReply(notWhitelistedReply()).catch(() => {});
          }

          // Do not post a public receipt naming the user or announcing the access count.
          // The panel's access-count field above remains available without a public claim message.

          return interaction.editReply({
            content: `\`\`\`lua
${loader.code}
\`\`\``,
            components: []
          }).catch(() => {});
        } catch (err) {
          console.error("Get script error:", err);
          return interaction.editReply({ content: "❌ Failed to get script. Please try again.", components: [] }).catch(() => {});
        }
      }

      if (customId === "redeem_key") {
        try {
          const modal = new ModalBuilder().setCustomId("modal_redeem").setTitle("Redeem Key");
          const keyInput = new TextInputBuilder()
            .setCustomId("input_key").setLabel("Key")
            .setPlaceholder("Enter your key here...").setStyle(TextInputStyle.Short).setRequired(true);
          modal.addComponents(new ActionRowBuilder().addComponents(keyInput));
          return interaction.showModal(modal).catch(() => {});
        } catch {
          return interaction.reply({ content: "❌ Failed to open modal.", ephemeral: true }).catch(() => {});
        }
      }

      if (customId.startsWith("get_role:") || customId === "get_role") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          const cfg = readConfig()[interaction.guildId] || {};
          const buyerRoleId = scriptId && cfg.buyerRoles && cfg.buyerRoles[scriptId]
            ? cfg.buyerRoles[scriptId] : cfg.buyerRole;

          if (!buyerRoleId) return interaction.editReply({ content: "❌ Buyer role has not been set for this script!" }).catch(() => {});

          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(interaction.user.id));
          if (userKeys.length === 0) return interaction.editReply({ content: "❌ You don't have a key!" }).catch(() => {});

          if (scriptId) {
            const validKey = userKeys.find(k => k.scriptId === scriptId);
            if (!validKey) return interaction.editReply({ content: "❌ You don't have a key for this script!" }).catch(() => {});
          }

          const member = await interaction.guild.members.fetch(interaction.user.id);
          if (member.roles.cache.has(buyerRoleId)) return interaction.editReply({ content: "✅ You already have the buyer role!" }).catch(() => {});
          await member.roles.add(buyerRoleId);
          return interaction.editReply({ content: "✅ Buyer role has been assigned!" }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to assign role." }).catch(() => {});
        }
      }

      if (customId.startsWith("reset_hwid:") || customId === "reset_hwid") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          if (!scriptId) {
            return interaction.editReply({ content: "❌ Invalid script reference." }).catch(() => {});
          }

          const whitelisted = readKeys().some(k =>
            String(k.userId) === String(interaction.user.id) &&
            String(k.scriptId) === String(scriptId) &&
            !(k.expiry && new Date(k.expiry) < new Date())
          );
          if (!whitelisted) {
            const notWhitelisted = new EmbedBuilder()
              .setTitle("Not whitelisted!")
              .setDescription("You need to be whitelisted to reset HWID.\nIf you have a script key, click on the Redeem button below to redeem it")
              .setColor(0x9B1E18)
              .setTimestamp();
            return interaction.editReply({ embeds: [notWhitelisted], components: [] }).catch(() => {});
          }

          const result = await axios.post(`${CONFIG.apiBase}/api/hwid/reset-self`,
            { userId: interaction.user.id, scriptId },
            { headers: internalHeaders, timeout: 8000 }
          );

          const data = result.data;
          if (data.cooldown) {
            const remaining = formatDuration(data.remainingMs);
            const cooldownTotal = formatDuration(data.cooldownMs);
            return interaction.editReply({
              content: `⏳ You already reset your HWID recently.\n**Cooldown:** ${cooldownTotal}\n**Try again in:** ${remaining}`
            }).catch(() => {});
          }
          if (!data.success) {
            return interaction.editReply({ content: `❌ ${data.reason || "Failed to reset HWID"}` }).catch(() => {});
          }

          return interaction.editReply({
            content: `✅ HWID has been reset!\nYou can reset again in **${formatDuration(data.cooldownMs)}**.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ reset_hwid failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (customId.startsWith("get_stats:") || customId === "get_stats") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(interaction.user.id));
          if (userKeys.length === 0 || (scriptId && userKeys.every(k => k.scriptId !== scriptId))) {
            const nwEmbed = new EmbedBuilder()
              .setColor(0x9B1E18)
              .setTitle("Not whitelisted!")
              .setDescription(
                "You need to be whitelisted to view your stats.\n" +
                "If you have a script key, click on the Redeem button below to redeem it"
              )
              .setTimestamp();
            return interaction.editReply({ embeds: [nwEmbed], components: [] }).catch(() => {});
          }

          const relevantKeys = scriptId ? userKeys.filter(k => k.scriptId === scriptId) : userKeys;
          let stats = `📊 **YOUR KEY STATUS**\n\n`;
          relevantKeys.forEach(k => {
            const isExpired = k.expiry && new Date(k.expiry) < new Date();
            stats += `• Status: ${isExpired ? "❌ Expired" : "✅ Active"}\n`;
            stats += `• HWID: ${k.hwid ? "🔒 Bound" : "🔓 Not bound"}\n`;
            stats += `• Expiry: ${k.expiry ? new Date(k.expiry).toLocaleDateString() : "♾️ Lifetime"}\n`;
            stats += `• Key: \`${k.key}\`\n\n`;
          });
          if (stats.length > 2000) stats = stats.slice(0, 1990) + "\n...";
          return interaction.editReply({ content: stats }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to get stats." }).catch(() => {});
        }
      }
    }

    // ==================== MODAL ====================
    if (interaction.isModalSubmit() && interaction.customId === "modal_redeem") {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      try {
        const keyInput = interaction.fields.getTextInputValue("input_key").toLowerCase().trim();
        const previousKeys = readKeys();
        const keys = previousKeys.map(key => ({ ...key }));
        const keyData = keys.find(k => k.key === keyInput);

        if (!keyData) return interaction.editReply({ content: "❌ Invalid key." }).catch(() => {});

        const existingKey = keys.find(k =>
          k.key !== keyInput &&
          String(k.userId) === String(interaction.user.id) &&
          k.scriptId === keyData.scriptId &&
          !(k.expiry && new Date(k.expiry) < new Date())
        );
        if (existingKey) {
          return interaction.editReply({
            content: "❌ You already have access to this script. You cannot redeem another key for it."
          }).catch(() => {});
        }

        if (keyData.userId && String(keyData.userId) !== String(interaction.user.id)) {
          return interaction.editReply({ content: "❌ This key is already used by another user." }).catch(() => {});
        }

        const isFirstRedemption = !keyData.userId && !keyData.redeemedAt;
        keyData.userId = String(interaction.user.id);
        keyData.username = interaction.user.username;
        keyData.redeemedAt = new Date().toISOString();
        const keyWrite = writeKeys(keys);
        const pendingKeys = readKeys();
        if (!(await keyWrite)) {
          if (readKeys() === pendingKeys) storeCache.keys = previousKeys;
          return interaction.editReply({ content: "❌ The key could not be saved to the website database. Please try again." }).catch(() => {});
        }

        const cfg = readConfig()[interaction.guildId] || {};
        const buyerRoleId = cfg.buyerRoles && cfg.buyerRoles[keyData.scriptId]
          ? cfg.buyerRoles[keyData.scriptId] : cfg.buyerRole;

        if (buyerRoleId) {
          try {
            const member = await interaction.guild.members.fetch(interaction.user.id);
            await member.roles.add(buyerRoleId);
          } catch {}
        }

        if (isFirstRedemption && keyData.keyDrop?.channelId && keyData.keyDrop?.guildId) {
          try {
            const dropChannel = await interaction.client.channels.fetch(String(keyData.keyDrop.channelId)).catch(() => null);
            if (dropChannel && String(dropChannel.guildId) === String(keyData.keyDrop.guildId) && typeof dropChannel.send === "function") {
              const scriptName = String(keyData.keyDrop.scriptName || "the script").replace(/[@`*_~|]/g, "").slice(0, 100);
              await dropChannel.send({
                content: `<@${interaction.user.id}> has claimed a **Script Access** key for **${scriptName}**.`,
                allowedMentions: { parse: [], users: [String(interaction.user.id)] }
              });
            }
          } catch (noticeError) {
            console.warn("⚠️ Could not post script keydrop claim notice:", noticeError?.message || noticeError);
          }
        }

        return interaction.editReply({ content: "✅ Key redeemed successfully!" }).catch(() => {});
      } catch {
        return interaction.editReply({ content: "❌ Failed to redeem key." }).catch(() => {});
      }
    }

    // ==================== SELECT MENUS ====================
    if (interaction.isStringSelectMenu()) {

      if (interaction.customId === "deletescript_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          await axios.delete(`${CONFIG.apiBase}/api/scripts/internal/${scriptId}`, {
            headers: { ...internalHeaders, "x-owner-id": interaction.user.id }, timeout: 8000
          });
          const keys = readKeys();
          await persistKeys(keys.filter(k => k.scriptId !== scriptId));
          // Clear any guild panels that pointed at this script (fixes stuck panel slots)
          const cfg = readConfig();
          let panelsCleared = 0;
          for (const gid of Object.keys(cfg)) {
            const g = cfg[gid];
            if (!g) continue;
            if (g.panels && g.panels[scriptId]) {
              delete g.panels[scriptId];
              panelsCleared++;
            }
            if (g.panelScriptId === scriptId) {
              delete g.panelScriptId;
              delete g.panelOwnerId;
              delete g.panelChannelId;
              panelsCleared++;
            }
          }
          if (panelsCleared > 0) writeConfig(cfg);
          clearCache(interaction.user.id);
          return interaction.editReply({
            content: `✅ Script and all its keys have been permanently deleted!` +
              (panelsCleared ? `\n🧹 Cleared **${panelsCleared}** panel slot(s) that used this script.` : "")
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ deletescript failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to delete script." }).catch(() => {});
        }
      }

      if (interaction.customId === "freemode_mode_select") {
        await interaction.deferUpdate().catch(() => {});
        try {
          if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId) || !(await checkPremium(interaction.user.id))) {
            return interaction.editReply({ content: "❌ You no longer have permission or Premium access to change free mode.", components: [] }).catch(() => {});
          }
          const mode = interaction.values[0];
          if (!["enable", "disable"].includes(mode)) {
            return interaction.editReply({ content: "❌ Invalid mode. Run /freemode again.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server.", components: [] }).catch(() => {});
          }
          freeModeTempData.set(interaction.user.id, {
            mode, guildId: String(interaction.guildId), messageId: interaction.message.id, createdAt: Date.now()
          });

          if (mode === "enable") {
            const durationSelect = new StringSelectMenuBuilder()
              .setCustomId("freemode_duration_select")
              .setPlaceholder("Choose how long free mode should last...")
              .addOptions(FREE_MODE_DURATIONS.map(duration =>
                new StringSelectMenuOptionBuilder()
                  .setLabel(duration.label)
                  .setDescription(`Automatically restore key access after ${duration.label.toLowerCase()}`)
                  .setValue(String(duration.ms))
              ));
            return interaction.editReply({
              content: "How long should this script be free for? Free mode will expire automatically.",
              components: [new ActionRowBuilder().addComponents(durationSelect)]
            }).catch(() => {});
          }

          const scriptSelect = new StringSelectMenuBuilder()
            .setCustomId("freemode_script_select")
            .setPlaceholder("Select a script to restore key access...")
            .addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({
            content: "Select the script to disable free mode for:",
            components: [new ActionRowBuilder().addComponents(scriptSelect)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ freemode menu failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to open the free-mode menu.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId === "freemode_duration_select") {
        await interaction.deferUpdate().catch(() => {});
        try {
          const temp = freeModeTempData.get(interaction.user.id);
          if (!interaction.guild || !temp || temp.mode !== "enable" || temp.guildId !== String(interaction.guildId) || temp.messageId !== interaction.message.id || Date.now() - temp.createdAt > 10 * 60 * 1000) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ This free-mode session expired. Run /freemode again.", components: [] }).catch(() => {});
          }
          if (!hasPermission(interaction.member, interaction.guildId) || !(await checkPremium(interaction.user.id))) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ You no longer have permission or Premium access to change free mode.", components: [] }).catch(() => {});
          }
          const durationMs = Number(interaction.values[0]);
          const duration = FREE_MODE_DURATIONS.find(item => item.ms === durationMs);
          if (!duration) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ Invalid duration. Run /freemode again.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server.", components: [] }).catch(() => {});
          }
          freeModeTempData.set(interaction.user.id, {
            ...temp, durationMs: duration.ms, durationLabel: duration.label
          });
          const scriptSelect = new StringSelectMenuBuilder()
            .setCustomId("freemode_script_select")
            .setPlaceholder("Select the script to open for free...")
            .addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({
            content: `Free mode will last **${duration.label}**. Select the script to share with everyone:`,
            components: [new ActionRowBuilder().addComponents(scriptSelect)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ freemode duration selection failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set the free-mode duration.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId === "freemode_script_select") {
        await interaction.deferUpdate().catch(() => {});
        try {
          const temp = freeModeTempData.get(interaction.user.id);
          if (!interaction.guild || !temp || temp.guildId !== String(interaction.guildId) || temp.messageId !== interaction.message.id || Date.now() - temp.createdAt > 10 * 60 * 1000) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ This free-mode session expired. Run /freemode again.", components: [] }).catch(() => {});
          }
          if (!hasPermission(interaction.member, interaction.guildId) || !(await checkPremium(interaction.user.id))) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ You no longer have permission or Premium access to change free mode.", components: [] }).catch(() => {});
          }
          const enabled = temp.mode === "enable";
          if (temp.mode !== "enable" && temp.mode !== "disable") {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ Invalid mode. Run /freemode again.", components: [] }).catch(() => {});
          }
          if (enabled && !FREE_MODE_DURATIONS.some(item => item.ms === temp.durationMs)) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ Choose a valid duration. Run /freemode again.", components: [] }).catch(() => {});
          }
          const scriptId = interaction.values[0];
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          const script = myScripts.find(item => String(item.id) === String(scriptId));
          if (!script) {
            freeModeTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ That script is not owned by you or is no longer available.", components: [] }).catch(() => {});
          }

          const expiresAt = enabled ? new Date(Date.now() + temp.durationMs).toISOString() : null;
          await axios.post(`${CONFIG.apiBase}/api/freemode/update`,
            { guildId: interaction.guildId, scriptId: String(scriptId), enabled, expiresAt },
            { headers: internalHeaders, timeout: 8000 }
          );

          freeModeTempData.delete(interaction.user.id);

          if (!enabled) {
            return interaction.editReply({
              content: `✅ Free mode disabled for **${script.name}**. The key requirement is restored.`,
              components: []
            }).catch(() => {});
          }

          const expiresUnix = Math.floor(new Date(expiresAt).getTime() / 1000);
          const sharedLoader = `loadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${encodeURIComponent(scriptId)}.lua"))()`;
          return interaction.editReply({
            content: `✅ Free mode enabled for **${script.name}** until <t:${expiresUnix}:F> (<t:${expiresUnix}:R>).
Share this one loader with everyone; no personal key is needed:
\`\`\`lua
${sharedLoader}
\`\`\``,
            components: [],
            allowedMentions: { parse: [] }
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ freemode/update failed: ${describeAxiosError(err)}`);
          freeModeTempData.delete(interaction.user.id);
          return interaction.editReply({ content: "❌ Failed to enable or disable free mode. Check the bot-to-website connection and try again.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId === "cooldownhwid_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const temp = cooldownTempData.get(interaction.user.id);
          if (!temp) return interaction.editReply({ content: "❌ Session expired. Run /cooldownhwid again." }).catch(() => {});
          cooldownTempData.delete(interaction.user.id);

          await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
            { scriptId, userId: interaction.user.id, cooldownMs: temp.ms },
            { headers: internalHeaders, timeout: 8000 }
          );

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const s = myScripts.find(x => x.id === scriptId);
          return interaction.editReply({
            content: `✅ HWID reset cooldown for **${s?.name || scriptId}** set to **${formatDuration(temp.ms)}**.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ cooldownhwid_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set cooldown." }).catch(() => {});
        }
      }

      if (interaction.customId === "resethwiduser_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const temp = resetHwidUserTempData.get(interaction.user.id);
          if (!temp) return interaction.editReply({ content: "❌ Session expired. Run /resethwiduser again." }).catch(() => {});
          resetHwidUserTempData.delete(interaction.user.id);

          await axios.post(`${CONFIG.apiBase}/api/hwid/reset`,
            { userId: temp.targetUserId, scriptId },
            { headers: internalHeaders, timeout: 8000 }
          );

          return interaction.editReply({
            content: `✅ HWID reset for <@${temp.targetUserId}>.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ resethwiduser_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("compensate_select:")) {
        await interaction.deferUpdate().catch(() => {});
        try {
          if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) return interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          const parts = interaction.customId.split(":");
          const targetUserId = parts[1];
          const days = Number(parts[2]);
          const scriptId = interaction.values[0];
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          const script = myScripts.find(x => String(x.id) === String(scriptId));
          if (!script) return interaction.editReply({ content: "❌ Script not found or not yours.", components: [] }).catch(() => {});
          const keys = readKeys().map(k => ({ ...k }));
          const key = keys.find(k => String(k.userId) === String(targetUserId) && String(k.scriptId) === String(scriptId));
          if (!key) return interaction.editReply({ content: `❌ <@${targetUserId}> is not whitelisted for **${script.name}**.`, components: [] }).catch(() => {});
          key.expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
          key.compensatedAt = new Date().toISOString();
          key.compensatedBy = interaction.user.id;
          await persistKeys(keys);
          return interaction.editReply({ content: `✅ Key for <@${targetUserId}> on **${script.name}** adjusted to ${days === 0 ? "lifetime" : `${days} day(s)`}.`, components: [] }).catch(() => {});
        } catch (err) {
          console.error(`❌ compensate_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to compensate this key.", components: [] }).catch(() => {});
        }
      }

      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("blacklist_pick:")) {
        await interaction.deferUpdate().catch(() => {});
        try {
          if (!hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          }
          if (!interaction.guild) return interaction.editReply({ content: "❌ Use this selection in the server where it was created.", components: [] }).catch(() => {});
          const parts = interaction.customId.split(":");
          const targetUserId = parts[1];
          const reasonB64 = parts[2] || "";
          const guildId = parts[3] || "";
          if (String(guildId) !== String(interaction.guildId)) return interaction.editReply({ content: "❌ This blacklist selection belongs to another server. Run /blacklist again here.", components: [] }).catch(() => {});
          let reason = "No reason provided";
          try { reason = Buffer.from(reasonB64, "base64url").toString("utf8") || reason; } catch {}
          const scriptId = interaction.values[0];

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const script = guildScripts.find(entry => String(entry.script.id) === String(scriptId))?.script;
          if (!script) {
            return interaction.editReply({ content: "❌ Script not found or not yours.", components: [] }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUserId) && String(b.scriptId || "") === String(scriptId))) {
            return interaction.editReply({
              content: `❌ <@${targetUserId}> is already blacklisted from **${script.name}**.`,
              components: []
            }).catch(() => {});
          }
          bl.push({
            type: "user",
            userId: String(targetUserId),
            username: null,
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          await writeBlacklist(bl);
          await persistKeys(readKeys().filter(k =>
            !(String(k.userId) === String(targetUserId) && String(k.scriptId) === String(scriptId))
          ));
          const notice = `🚫 **<@${targetUserId}>** has been blacklisted from **${script.name}**.\nAccess to this script only has been revoked.`;
          const posted = await postConfiguredGuildMessage(interaction, notice);
          return interaction.editReply({
            content: posted ? "✅ Blacklist complete. The notice was sent to the configured whitelist channel." : notice,
            components: []
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist_pick error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("blacklistrole_select:")) {
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          }
          const parts = interaction.customId.split(":");
          const roleId = parts[1];
          let reason = "No reason provided";
          try { reason = Buffer.from(parts[2] || "", "base64url").toString("utf8") || reason; } catch {}
          const guildId = parts[3] || "";
          if (String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This blacklist selection belongs to another server. Run /blacklistrole again here.", components: [] }).catch(() => {});
          }
          const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
          if (!role || role.managed || String(role.id) === String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ That role is not valid in this server.", components: [] }).catch(() => {});
          }

          const scriptId = interaction.values[0];
          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const scriptInfo = guildScripts.find(entry => String(entry.script.id) === String(scriptId))?.script;
          if (!scriptInfo) {
            return interaction.editReply({ content: "❌ That script is not configured in this server.", components: [] }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type === "role" && String(b.roleId) === String(roleId) && String(b.scriptId || "") === String(scriptId))) {
            return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
          }

          bl.push({
            type: "role",
            roleId: String(roleId),
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          await writeBlacklist(bl);
          const revoked = await revokeRoleScriptKeys(interaction.guild, roleId, scriptId);

          return interaction.editReply({
            content: `🚫 **<@&${roleId}> has been blacklisted from script **${scriptInfo.name}**!**\n${revoked.removed} existing key(s) revoked for ${revoked.members} member(s) with this role.${revoked.fetchFailed ? " Full member fetch failed; only cached members were checked. Enable Server Members Intent for complete revocation." : ""}`
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole_select error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (interaction.customId === "setpanel_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = panelTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { title } = tempData;
          panelTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id, { bypassCache: true });
          const selectedScript = myScripts.find(s => s.id === scriptId);
          const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId, scriptId);
          if (!limitInfo.canCreate) {
            return interaction.editReply({
              content: `❌ **Panel limit reached!** (${limitInfo.count}/${limitInfo.max})\nYou can still update a panel for a script that already has one.`
            }).catch(() => {});
          }
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours!" }).catch(() => {});
          if (!scriptAllowedInGuild(selectedScript, interaction.guildId)) {
            return interaction.editReply({ content: "❌ That script is not registered for this server." }).catch(() => {});
          }

          await sendPanelEmbed(interaction.channel, title, scriptId, selectedScript.name, interaction.user.id, interaction.guildId);
          const used1 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
          return interaction.editReply({
            content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${selectedScript.name}**!\nPanel usage: **${used1}/${limitInfo.max}**`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (interaction.customId === "setbuyerrole_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = buyerRoleTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { roleId } = tempData;
          buyerRoleTempData.delete(interaction.user.id);

          const cfg = readConfig();
          if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
          if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
          cfg[interaction.guildId].buyerRoles[scriptId] = roleId;
          writeConfig(cfg);

          return interaction.editReply({ content: `✅ Buyer role <@&${roleId}> has been set!` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to set buyer role." }).catch(() => {});
        }
      }

      if (interaction.customId === "setwebhook_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = webhookTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired. Run /setwebhook again." }).catch(() => {});
          webhookTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const selectedScript = myScripts.find(s => s.id === scriptId);
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours." }).catch(() => {});

          await axios.post(`${CONFIG.apiBase}/api/webhook/set`,
            { scriptId, url: tempData.url },
            { headers: internalHeaders, timeout: 8000 }
          );

          return interaction.editReply({
            content: `✅ Webhook set for script **${selectedScript.name}**!\nYou will receive a notification every time the script is executed.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ setwebhook_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set webhook." }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("massgenkey_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const days = parseInt(parts[1]);
          const amount = parseInt(parts[2]);
          const adminId = parts[3];
          const guildId = parts[4] || "";
          const scriptId = interaction.values[0];
          if (!interaction.guild || String(adminId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-generation selection belongs to another user or server.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, adminId);
          const owned = myScripts.find(s => String(s.id) === String(scriptId));
          if (!owned) return interaction.editReply({ content: "❌ This script is not yours." }).catch(() => {});
          const keys = readKeys().slice();
          const generated = [];
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
          for (let i = 0; i < amount; i++) {
            const key = generateKey();
            keys.push({ key, hwid: null, userId: null, username: null, scriptId, redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: adminId });
            generated.push(key);
          }
          await persistKeys(keys);
          const file = new AttachmentBuilder(Buffer.from(generated.join("\n") + "\n", "utf8"), { name: `the-lab-${amount}-keys.txt` });
          return interaction.editReply({ content: `✅ **${amount} key(s)** generated for **${owned.name}**. Your TXT file is attached below.`, files: [file] }).catch(() => {});
        } catch (err) {
          console.error("massgenkey_select failed:", err);
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }


      if (interaction.customId.startsWith("keydrop_pick:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const [, amountText, daysText, channelId, ownerId, guildId] = interaction.customId.split(":");
          const amount = Number(amountText);
          const days = Number(daysText);
          if (!interaction.guild || String(ownerId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId) || !hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-drop selection is not yours or you no longer have permission.", components: [] }).catch(() => {});
          }
          if (!Number.isInteger(amount) || amount < 1 || amount > 50 || !Number.isInteger(days) || days < 0 || days > 3650) {
            return interaction.editReply({ content: "❌ This key-drop request is invalid. Run `/keydrop` again.", components: [] }).catch(() => {});
          }

          const selectedChannel = await interaction.guild.channels.fetch(channelId).catch(() => null);
          const channelError = await validateKeyDropChannel(interaction, selectedChannel);
          if (channelError) return interaction.editReply({ content: channelError, components: [] }).catch(() => {});

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const scriptId = interaction.values[0];
          const selectedEntry = guildScripts.find(entry => String(entry.script.id) === String(scriptId));
          const script = selectedEntry?.script;
          if (!script) return interaction.editReply({ content: "❌ That script is not configured in this server anymore. Run /keydrop again.", components: [] }).catch(() => {});

          const panelInfo = findPanelForScript(script.id, interaction.guildId);
          if (!panelInfo?.channelId) {
            return interaction.editReply({ content: `❌ **${script.name}** has no access panel in this server. Run \/setpanel first.`, components: [] }).catch(() => {});
          }
          const panelChannel = await interaction.guild.channels.fetch(String(panelInfo.channelId)).catch(() => null);
          if (!panelChannel || String(panelChannel.guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: `❌ The panel for **${script.name}** is missing from this server. Run \/setpanel again.`, components: [] }).catch(() => {});
          }

          const existingKeys = readKeys().slice();
          const knownKeys = new Set(existingKeys.map(k => String(k.key || "").toLowerCase()));
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
          const generated = [];
          const createdAt = new Date().toISOString();
          for (let i = 0; i < amount; i++) {
            let key;
            do { key = generateKey(); } while (knownKeys.has(key.toLowerCase()));
            knownKeys.add(key.toLowerCase());
            existingKeys.push({
              key,
              hwid: null,
              userId: null,
              username: null,
              scriptId: script.id,
              redeemedAt: null,
              expiry,
              createdAt,
              createdBy: ownerId,
              keyDrop: { channelId: String(selectedChannel.id), guildId: String(interaction.guildId), scriptName: String(script.name) }
            });
            generated.push(key);
          }
          await persistKeys(existingKeys);

          const durationLabel = days === 0 ? "Lifetime" : `${days} day(s)`;
          return publishKeyDrop(interaction, {
            channel: selectedChannel,
            keys: generated,
            label: `Script Access for ${script.name}`,
            fileName: `keydrop-unsent-${script.id}.txt`,
            messageForKey: key => `🎁 Key drop for **${script.name}**\nScript ID: \`${script.id}\`\nKey: \`${key}\`\nDuration: ${durationLabel}\nRedeem in <#${panelInfo.channelId}>.`
          });
        } catch (err) {
          console.error("keydrop selection failed:", describeAxiosError(err));
          return interaction.editReply({ content: "❌ Failed to prepare the key drop. Check the bot logs and try again.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("genkey_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const days = parseInt(parts[1]);
          const amount = parseInt(parts[2]);
          const adminId = parts[3];
          const guildId = parts[4] || "";
          const scriptId = interaction.values[0];
          if (!interaction.guild || String(adminId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-generation selection belongs to another user or server.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, adminId);
          const owned = myScripts.find(s => String(s.id) === String(scriptId));
          if (!owned) return interaction.editReply({ content: "❌ This script is not yours." }).catch(() => {});

          const keys = readKeys().slice();
          const generated = [];
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();

          for (let i = 0; i < amount; i++) {
            const key = generateKey();
            keys.push({
              key, hwid: null, userId: null, username: null, scriptId,
              redeemedAt: null, expiry,
              createdAt: new Date().toISOString(), createdBy: adminId
            });
            generated.push(key);
          }
          await persistKeys(keys);

          const keyList = generated.map(k => `\`${k}\``).join("\n");
          return interaction.editReply({
            content: `✅ **${amount} key(s)** generated for script **${owned.name}**!\n\n${keyList}`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }
    }

    // ==================== SLASH COMMANDS ====================
    if (interaction.isChatInputCommand()) {
      const commandName = interaction.commandName;
      if (commandName === "joinserver") {
        const joinUrl = await makeSupportInvite(interaction.client);
        const joinEmbed = new EmbedBuilder().setColor(0x9B59B6).setDescription("Instant invite to the **VALUTMOR** Discord server (valid 24 hours):");
        const joinRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Join the VALUTMOR server").setStyle(ButtonStyle.Link).setURL(joinUrl)
        );
        return interaction.reply({ embeds: [joinEmbed], components: [joinRow], ephemeral: true }).catch(() => {});
      }
      if (commandName === "list") {
        const viewerIsOwner = isOwnerId(interaction.user.id);
        const fields = commands.filter(command => viewerIsOwner || !/OWNER ONLY/i.test(command.description || "")).map(command => {
          const subcommands = (command.options || []).filter(option => option.type === 1).map(option => option.name);
          const label = `/${command.name}${subcommands.length ? ` ${subcommands.join(" · ")}` : ""}`;
          let access = "";
          if (/OWNER ONLY/i.test(command.description || "")) access = " · Owner only";
          else if (command.default_member_permissions) access = " · Admin permission";
          return { name: label.slice(0, 256), value: `${command.description || "No description"}${access}`.slice(0, 1024), inline: false };
        });
        const pageSize = 20;
        const embeds = [];
        for (let i = 0; i < fields.length; i += pageSize) {
          embeds.push(new EmbedBuilder()
            .setTitle(`All bot commands (${Math.floor(i / pageSize) + 1}/${Math.ceil(fields.length / pageSize)})`)
            .setDescription("Available commands and any access restrictions. Some commands require the configured whitelist role or Administrator permission.")
            .setColor(0x3B82F6)
            .addFields(fields.slice(i, i + pageSize)));
        }
        return interaction.reply({ embeds, ephemeral: false }).catch(() => {});
      }
      if (await handleAdditionalUtilityCommand(interaction, commandName)) return;

      if (commandName === "disableserver" || commandName === "enableserver") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ This command is restricted to the bot owners.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const disable = commandName === "disableserver";
          const guildId = String(interaction.options.getString("server_id") || interaction.guildId || "").trim();
          if (!/^\d{15,25}$/.test(guildId)) {
            return interaction.editReply({ content: "❌ Provide a valid server ID (or run this inside a server)." }).catch(() => {});
          }
          const already = isBotDisabledInGuild(guildId, interaction.applicationId);
          if (disable === already) {
            return interaction.editReply({ content: disable ? `⚠️ This bot is already disabled in server \`${guildId}\`.` : `⚠️ This bot is not disabled in server \`${guildId}\`.` }).catch(() => {});
          }
          const saved = await setBotDisabledInGuild(guildId, interaction.applicationId, disable);
          if (!saved) return interaction.editReply({ content: "❌ Could not save the change. Please try again." }).catch(() => {});
          const guildName = interaction.client.guilds.cache.get(guildId)?.name;
          const label = guildName ? `**${guildName}** (\`${guildId}\`)` : `\`${guildId}\``;
          return interaction.editReply({ content: disable ? `🔕 This bot will no longer respond in ${label}. Use \`/enableserver\` to turn it back on (owners can run that one there).` : `🔔 This bot will respond again in ${label}.` }).catch(() => {});
        } catch (err) {
          console.error(`${commandName} failed:`, err);
          return interaction.editReply({ content: "❌ Something went wrong." }).catch(() => {});
        }
      }

      if (commandName === "sources") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ This command is restricted to the bot owners.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          // Collect every script ID in use: panels (all servers) + issued keys.
          const usage = new Map(); // scriptId -> Set(guildId)
          const note = (sid, gid) => {
            if (!sid) return;
            const k = String(sid);
            if (!usage.has(k)) usage.set(k, new Set());
            if (gid) usage.get(k).add(String(gid));
          };
          const cfg = readConfig();
          for (const [gid, g] of Object.entries(cfg)) {
            if (!g || typeof g !== "object") continue;
            if (g.panels && typeof g.panels === "object") for (const sid of Object.keys(g.panels)) note(sid, gid);
            if (g.panelScriptId) note(g.panelScriptId, gid);
          }
          for (const k of readKeys()) note(k.scriptId, null);

          if (usage.size === 0) {
            return interaction.editReply({ content: "ℹ️ No scripts are currently in use." }).catch(() => {});
          }

          const safe = v => String(v ?? "").replace(/[^\w.-]+/g, "_").slice(0, 60) || "script";
          const SOURCE_FIELDS = ["source", "code", "content", "script", "lua", "body", "text"];
          const files = [];
          const summary = [];
          let failed = 0;
          for (const [sid, guildSet] of usage) {
            const info = await fetchScriptById(sid);
            if (!info) { failed++; summary.push(`• \`${sid}\` — ❌ could not fetch`); continue; }
            const name = info.name || "Unnamed script";
            let sourceBody = null;
            try {
              const src = await axios.get(`${CONFIG.apiBase}/api/scripts/internal/${encodeURIComponent(sid)}/source`, { headers: internalHeaders, timeout: 15000 });
              if (src.data && typeof src.data.source === "string" && src.data.source.length > 0) sourceBody = src.data.source;
            } catch (err) { sourceBody = null; }
            const body = sourceBody != null ? sourceBody : `-- No source file stored for this script.\n${JSON.stringify(info, null, 2)}`;
            files.push(new AttachmentBuilder(Buffer.from(body, "utf8"), { name: `${safe(name)}_${safe(sid)}.lua` }));
            summary.push(`• **${String(name).replace(/[@`*_~|]/g, "")}** — \`${sid}\` · ${guildSet.size} server(s)${sourceBody != null ? "" : " · ⚠️ no source file"}`);
          }

          if (files.length === 0) {
            return interaction.editReply({ content: `❌ Could not fetch any script sources (${failed} failed).` }).catch(() => {});
          }

          let dmOk = true;
          try {
            const dm = await interaction.user.createDM();
            await dm.send({ content: `📦 **Script sources in use** (${files.length})` });
            for (let i = 0; i < files.length; i += 10) {
              await dm.send({ files: files.slice(i, i + 10) });
            }
          } catch (err) {
            dmOk = false;
            console.error("sources DM failed:", err.message);
          }

          const list = summary.join("\n").slice(0, 1800);
          return interaction.editReply({
            content: (dmOk ? `✅ Sent **${files.length}** source file(s) to your DMs.` : "❌ I couldn't DM you. Open your DMs for this bot and try again.") + `\n\n${list}`
          }).catch(() => {});
        } catch (err) {
          console.error("sources failed:", err);
          return interaction.editReply({ content: "❌ Failed to collect script sources." }).catch(() => {});
        }
      }

      if (commandName === "serverscripts") {
        if (!interaction.guildId) {
          return interaction.reply({ content: "❌ Use this inside a server.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, { headers: internalHeaders, timeout: 8000 });
          const here = (Array.isArray(res.data) ? res.data : []).filter(sc =>
            scriptAllowedInGuild(sc, interaction.guildId)
          );
          if (here.length === 0) {
            return interaction.editReply({ content: "ℹ️ No scripts are registered for this server yet. On the website, open a script's menu → **Panel servers** and tick this server." }).catch(() => {});
          }
          const lines = here.slice(0, 25).map(sc =>
            `• **${String(sc.name || "Unnamed").replace(/[@`*_~|]/g, "")}** — \`${sc.id}\` · by ${sc.ownerUsername ? String(sc.ownerUsername).replace(/[@`*_~|]/g, "") : "unknown"}`
          );
          const embed = new EmbedBuilder()
            .setTitle("📜 Scripts for this server")
            .setDescription(lines.join("\n") + (here.length > 25 ? `\n…and ${here.length - 25} more` : ""))
            .setColor(0xD39834);
          return interaction.editReply({ embeds: [embed] }).catch(() => {});
        } catch (err) {
          console.error(`serverscripts failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Could not load this server's scripts." }).catch(() => {});
        }
      }

      if (commandName === "owners") {
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          const ids = [...OWNER_IDS];
          if (ids.length === 0) {
            return interaction.editReply({ content: "❌ No bot owners are configured." }).catch(() => {});
          }
          const lines = await Promise.all(ids.map(async id => {
            const user = await interaction.client.users.fetch(id).catch(() => null);
            return user ? `• <@${id}> (**${user.username}**)` : `• <@${id}> (\`${id}\`)`;
          }));
          const embed = new EmbedBuilder()
            .setTitle("👑 Bot Owners")
            .setDescription(lines.join("\n"))
            .setColor(0x3B82F6);
          return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => {});
        } catch (err) {
          console.error("owners failed:", err);
          return interaction.editReply({ content: "❌ Could not load the owners list." }).catch(() => {});
        }
      }

      if (commandName === "website") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Website home").setStyle(ButtonStyle.Link).setURL(CONFIG.apiBase),
          new ButtonBuilder().setLabel("Dashboard").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/dashboard`),
          new ButtonBuilder().setLabel("Redeem key").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/redeem`),
          new ButtonBuilder().setLabel("Plans").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/pricing`)
        );
        return interaction.reply({
          content: `**LABMOUR website links**\n${CONFIG.apiBase}`,
          components: [row],
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "panelscripts") {
        if (!canWhitelist(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ You need the configured whitelist role or Administrator permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const entries = await getPanelScriptsForGuild(interaction.guild);
          if (entries.length === 0) {
            return interaction.editReply({ content: "No active website scripts with panels are configured in this server yet. The script uploader can run /setpanel here." }).catch(() => {});
          }
          const lines = entries.map(({ script, panel }) => {
            const name = String(script.name || "Unnamed script").replace(/[@`*_~|]/g, "").slice(0, 100);
            return `• **${name}** — panel <#${panel.channelId}>`;
          });
          return interaction.editReply({ content: `**Scripts configured for ${interaction.guild.name}**\n${lines.join("\n")}`.slice(0, 1950) }).catch(() => {});
        } catch (err) {
          console.error("panelscripts failed:", err);
          return interaction.editReply({ content: "❌ Could not load this server's panel scripts. Check the bot-to-website connection and try again." }).catch(() => {});
        }
      }

      if (commandName === "websitehelp") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Open dashboard").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/dashboard`),
          new ButtonBuilder().setLabel("Redeem key").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/redeem`),
          new ButtonBuilder().setLabel("Plans").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/pricing`)
        );
        return interaction.reply({
          content: `**Website and whitelist quick start**\n1. Upload/manage scripts from the dashboard.\n2. The uploader runs /setpanel in this server.\n3. An Administrator runs /setwhitelistrole; members with that role can use /whitelist.\nWebsite: /website, /myscripts, /mypanels.\nPanels: /panelscripts, /setpanel.\nAccess: /whitelist; configure access with /setwhitelistrole and /setwhitelistchannel.\nPremium: /freemode asks for a 1-hour to 30-day duration and returns one shared loader.\nMore help: /websitefaq and /list.`,
          components: [row],
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "premiumwhitelist") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({
            content: "❌ This command is restricted to the bot owner only.",
            ephemeral: true
          }).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const sub = interaction.options.getSubcommand();

        try {
          if (sub === "add") {
            const targetUser = interaction.options.getUser("user");
            const plan = interaction.options.getString("plan") === "ultra" ? "ultra" : "premium";
            const durationInput = interaction.options.getString("duration").trim().toLowerCase();

            let expiry = null;
            let durationLabel = "Lifetime";

            if (durationInput !== "lifetime" && durationInput !== "forever" && durationInput !== "0") {
              const yearMatch = durationInput.match(/^(\d+)\s*y$/);
              if (yearMatch) {
                const years = parseInt(yearMatch[1]);
                expiry = new Date(Date.now() + years * 365 * 86400000).toISOString();
                durationLabel = `${years} year(s)`;
              } else {
                const ms = parseDuration(durationInput);
                if (!ms) {
                  return interaction.editReply({
                    content: "❌ Invalid duration format. Use `7d`, `30d`, `1y`, `12h`, or `lifetime`.\n\nSupported units: `m` (minutes), `h` (hours), `d` (days), `w` (weeks), `y` (years)."
                  }).catch(() => {});
                }
                expiry = new Date(Date.now() + ms).toISOString();
                durationLabel = formatDuration(ms);
              }
            }

            const premium = readPremium();
            const isNew = !premium[String(targetUser.id)];
            premium[String(targetUser.id)] = {
              plan,
              expiry,
              since: premium[String(targetUser.id)]?.since || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              grantedBy: interaction.user.id
            };
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                expiry,
                plan
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium to server: ${describeAxiosError(err)}`);
            }

            const planLabel = plan === "ultra" ? "Ultra Buyer" : "Buyer";
            const embed = new EmbedBuilder()
              .setTitle(`${plan === "ultra" ? "⚡" : "👑"} ${planLabel} Granted`)
              .setDescription(`<@${targetUser.id}> has been granted **VALUTMOR ${planLabel}**!`)
              .setColor(plan === "ultra" ? 0xA855F7 : 0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "💎 Plan", value: planLabel, inline: true },
                { name: "⏱️ Duration", value: durationLabel, inline: true },
                { name: "📅 Expiry", value: expiry ? new Date(expiry).toLocaleString() : "♾️ Lifetime", inline: false },
                { name: "🔄 Status", value: isNew ? "🆕 New grant" : "🔁 Updated", inline: true }
              )
              .setFooter({ text: "VALUTMOR ✦" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "removeapikey") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();

            if (!premium[String(targetUser.id)]) {
              return interaction.editReply({
                content: `❌ <@${targetUser.id}> has no active Premium API key or Premium access to remove.`
              }).catch(() => {});
            }

            delete premium[String(targetUser.id)];
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                remove: true
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium removal: ${describeAxiosError(err)}`);
            }

            const embed = new EmbedBuilder()
              .setTitle("🗝️ API Key Removed")
              .setDescription(`<@${targetUser.id}>'s Premium API key has been **removed** and Premium access revoked.`)
              .setColor(0xFF4D4D)
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "list") {
            const premium = readPremium();
            const entries = Object.entries(premium);

            if (entries.length === 0) {
              return interaction.editReply({ content: "📭 No Premium users yet." }).catch(() => {});
            }

            let list = "👑 **PREMIUM USERS**\n\n";
            let activeCount = 0;
            let expiredCount = 0;

            const sorted = entries.sort((a, b) => {
              const aE = a[1].expiry ? new Date(a[1].expiry).getTime() : Infinity;
              const bE = b[1].expiry ? new Date(b[1].expiry).getTime() : Infinity;
              return aE - bE;
            });

            for (const [userId, data] of sorted.slice(0, 25)) {
              const isExpired = data.expiry && new Date(data.expiry) < new Date();
              if (isExpired) expiredCount++; else activeCount++;

              const statusIcon = isExpired ? "❌" : "✅";
              const expiryText = data.expiry
                ? (isExpired ? `Expired ${new Date(data.expiry).toLocaleDateString()}` : `Until ${new Date(data.expiry).toLocaleDateString()}`)
                : "♾️ Lifetime";

              list += `${statusIcon} <@${userId}>\n`;
              const planLabel = data.plan === "ultra" ? "⚡ Ultra Premium" : "👑 Premium";
              list += `   └ ${planLabel} • \`${userId}\` • ${expiryText}\n\n`;
            }

            list += `📊 **Total**: ${entries.length} | ✅ Active: ${activeCount} | ❌ Expired: ${expiredCount}`;
            if (entries.length > 25) list += `\n\n_Showing first 25 entries_`;
            if (list.length > 2000) list = list.slice(0, 1990) + "\n...";

            return interaction.editReply({ content: list }).catch(() => {});
          }

          if (sub === "check") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();
            const entry = premium[String(targetUser.id)];

            if (!entry) {
              return interaction.editReply({
                content: `🆓 <@${targetUser.id}> is **not** a Premium user.`
              }).catch(() => {});
            }

            const isExpired = entry.expiry && new Date(entry.expiry) < new Date();

            const embed = new EmbedBuilder()
              .setTitle(entry.plan === "ultra" ? "⚡ Ultra Premium Status" : "👑 Premium Status")
              .setColor(isExpired ? 0xFF4D4D : entry.plan === "ultra" ? 0xA855F7 : 0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "💎 Plan", value: entry.plan === "ultra" ? "Ultra Buyer" : "Buyer", inline: true },
                { name: "📊 Status", value: isExpired ? "❌ Expired" : "✅ Active", inline: true },
                { name: "📅 Since", value: entry.since ? new Date(entry.since).toLocaleString() : "Unknown", inline: false },
                { name: "⏱️ Expiry", value: entry.expiry ? new Date(entry.expiry).toLocaleString() : "♾️ Lifetime", inline: false }
              )
              .setFooter({ text: "VALUTMOR ✦" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

        } catch (err) {
          console.error("❌ premiumwhitelist error:", err);
          return interaction.editReply({ content: "❌ Failed to process command." }).catch(() => {});
        }
      }

      if (commandName === "compensate") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user", true);
          const days = interaction.options.getInteger("days", true);
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server." }).catch(() => {});
          if (myScripts.length === 1) {
            const script = myScripts[0];
            const keys = readKeys().map(k => ({ ...k }));
            const key = keys.find(k => String(k.userId) === String(targetUser.id) && String(k.scriptId) === String(script.id));
            if (!key) return interaction.editReply({ content: `❌ <@${targetUser.id}> is not whitelisted for **${script.name}**.` }).catch(() => {});
            key.expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
            key.compensatedAt = new Date().toISOString();
            key.compensatedBy = interaction.user.id;
            await persistKeys(keys);
            return interaction.editReply({ content: `✅ Key for <@${targetUser.id}> on **${script.name}** adjusted to ${days === 0 ? "lifetime" : `${days} day(s)`}.` }).catch(() => {});
          }
          const select = new StringSelectMenuBuilder()
            .setCustomId(`compensate_select:${targetUser.id}:${days}:${interaction.user.id}`)
            .setPlaceholder("Select the script...").addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({ content: `Select the script to compensate for <@${targetUser.id}>:`, components: [new ActionRowBuilder().addComponents(select)] }).catch(() => {});
        } catch (err) {
          console.error(`❌ compensate failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to compensate this key." }).catch(() => {});
        }
      }

      if (commandName === "setwhitelistchannel") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        const channel = interaction.options.getChannel("channel");
        if (!channel || !channel.isTextBased()) return interaction.reply({ content: "❌ Choose a text-based channel.", ephemeral: true }).catch(() => {});
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistChannelId = String(channel.id);
        writeConfig(cfg);
        return interaction.reply({ content: `✅ Whitelist channel set to <#${channel.id}>.`, ephemeral: true }).catch(() => {});
      }

      if (commandName === "changeprofilepic" || commandName === "changename") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        const premium = await checkPremium(interaction.user.id);
        if (!premium) return interaction.reply(premiumRequiredReply(commandName, "Changing the bot profile picture or name is a Premium feature.")).catch(() => {});
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          if (!interaction.guild) {
            return interaction.editReply({ content: "❌ This command can only be used inside a server." }).catch(() => {});
          }
          if (commandName === "changeprofilepic") {
            const image = interaction.options.getAttachment("image");
            const imageType = String(image?.contentType || "").toLowerCase();
            const imageName = String(image?.name || image?.url || "").toLowerCase();
            const validImage = /^image\/(png|jpe?g|gif|webp)$/.test(imageType) || /\.(png|jpe?g|gif|webp)(?:\?|$)/i.test(imageName);
            if (!image || !validImage) {
              return interaction.editReply({ content: "❌ Upload a PNG, JPG, GIF, or WEBP image." }).catch(() => {});
            }
            const imageResponse = await axios.get(image.url, {
              responseType: "arraybuffer",
              timeout: 20000,
              maxContentLength: 10 * 1024 * 1024,
              maxBodyLength: 10 * 1024 * 1024
            });
            const avatarBuffer = Buffer.from(imageResponse.data);
            if (!avatarBuffer.length) throw new Error("The uploaded image was empty.");
            await interaction.guild.members.editMe({ avatar: avatarBuffer });
            return interaction.editReply({ content: `✅ Bot profile picture updated for **${interaction.guild.name}** only.` }).catch(() => {});
          }
          const name = interaction.options.getString("name", true).trim();
          // Discord account usernames are global. A guild nickname is the only server-specific name.
          await interaction.guild.members.editMe({ nick: name });
          return interaction.editReply({
            content: `✅ Bot display name changed to **${name}** in **${interaction.guild.name}** only.`
          }).catch(() => {});
        } catch (err) {
          console.error(`${commandName} failed:`, err);
          return interaction.editReply({ content: "❌ Discord rejected the change or rate-limited the bot. Try again later." }).catch(() => {});
        }
      }

      if (commandName === "premiuminfo") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const premium = await checkPremium(interaction.user.id);
        const statusText = premium ? "✅ **You are Premium!**" : "🆓 You are currently on the Free plan.";

        const embed = new EmbedBuilder()
          .setTitle("👑 VALUTMOR Premium")
          .setDescription(
            `${statusText}\n\n` +
            `**Free plan:** 2 scripts, 2 panels, lifetime whitelist, key system & HWID lock.\n\n` +
            `**Unlock Premium features:**\n` +
            `• 📜 **10 scripts** (Free: 2)\n` +
            `• 🎛️ \`/setpanel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
            `• 🎮 \`/freemode\` — Timed free access (1h–30d) + shared loader\n` +
            `• 🚫 \`/blacklistrole\` — Blacklist roles from using your scripts\n` +
            `• 🔓 \`/unblacklist role\` — Unblacklist roles\n` +
            `• ⏱️ \`/cooldownhwid\` — Set custom HWID reset cooldown (default is 1 day)\n` +
            `• 🔄 \`/resethwiduser\` — Reset HWID for any user on any of your scripts\n\n` +
            `**Price:**\n` +
            `🇮🇩 Indonesia: **${PREMIUM_INFO.priceIDR}**\n` +
            `🌍 International: **${PREMIUM_INFO.priceUSD}**\n\n` +
            `**How to buy:**\n` +
            `1. Join our Discord server (button below)\n` +
            `2. Open a **ticket** in the ticket channel\n` +
            `3. Pay and receive a **Premium key** from staff\n` +
            `4. Redeem it on the website: ${CONFIG.apiBase}/redeem`
          )
          .setColor(0xFFD700)
          .setFooter({ text: "VALUTMOR ✦" })
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel("💎 Join & Buy")
            .setStyle(ButtonStyle.Link)
            .setURL(PREMIUM_INFO.discord),
          new ButtonBuilder()
            .setLabel("🔑 Redeem Key")
            .setStyle(ButtonStyle.Link)
            .setURL(`${CONFIG.apiBase}/redeem`)
        );

        return interaction.editReply({ embeds: [embed], components: [row] }).catch(() => {});
      }

      if (commandName === "clearcache") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        clearCache();
        return interaction.reply({ content: "✅ Cache cleared successfully!", ephemeral: true }).catch(() => {});
      }

      if (commandName === "checkconnection") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const start = Date.now();
          await axios.get(`${CONFIG.apiBase}/health`, { timeout: 8000 });
          const ms = Date.now() - start;

          let secretStatus = "❓ Not checked";
          try {
            await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, {
              headers: internalHeaders, params: { ownerId: interaction.user.id }, timeout: 8000
            });
            secretStatus = "✅ API_SECRET matches";
          } catch (err) {
            secretStatus = err.response?.status === 403
              ? "❌ API_SECRET MISMATCH between bot and web"
              : `❌ Check failed: ${describeAxiosError(err)}`;
          }

          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ✅ OK (${ms}ms)\n• Secret check: ${secretStatus}`
          }).catch(() => {});
        } catch (err) {
          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ❌ FAILED — ${describeAxiosError(err)}`
          }).catch(() => {});
        }
      }

      if (commandName === "setwhitelistrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Administrator permission required to set the whitelist role.", ephemeral: true }).catch(() => {});
        }
        const rawRole = interaction.options.getRole("role");
        const checked = validateRoleOption(interaction, rawRole);
        if (!checked.ok) {
          return interaction.reply({ content: checked.error, ephemeral: true }).catch(() => {});
        }
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistManagerRole = String(checked.role.id);
        await writeConfig(cfg);
        return interaction.reply({
          content: `✅ **${checked.role.name}** can now use /whitelist in this server.`,
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "whitelistrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        const rawRole = interaction.options.getRole("role");
        const checked = validateRoleOption(interaction, rawRole);
        if (!checked.ok) {
          return interaction.reply({ content: checked.error, ephemeral: true }).catch(() => {});
        }
        const role = checked.role;
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistRole = String(role.id);
        writeConfig(cfg);
        return interaction.reply({
          content: `✅ Role **${role.name}** is now the bot admin role.`,
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "setbuyerrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const rawRole = interaction.options.getRole("role");
          const checked = validateRoleOption(interaction, rawRole);
          if (!checked.ok) {
            return interaction.editReply({ content: checked.error }).catch(() => {});
          }
          const role = checked.role;

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            const cfg = readConfig();
            if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
            if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
            cfg[interaction.guildId].buyerRoles[myScripts[0].id] = String(role.id);
            writeConfig(cfg);
            return interaction.editReply({
              content: `✅ Buyer role **${role.name}** (<@&${role.id}>) has been set for **${myScripts[0].name}**!`
            }).catch(() => interaction.editReply({
              content: `✅ Buyer role **${role.name}** has been set for **${myScripts[0].name}**!`
            }).catch(() => {}));
          }

          buyerRoleTempData.set(interaction.user.id, { roleId: String(role.id), roleName: role.name });
          const select = new StringSelectMenuBuilder()
            .setCustomId("setbuyerrole_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to assign buyer role **${role.name}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("setbuyerrole error:", err);
          return interaction.editReply({ content: "❌ Failed to set buyer role. Make sure you picked a real server role." }).catch(() => {});
        }
      }

      if (commandName === "setpanel") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId);
        if (!limitInfo.canCreate) {
          return interaction.editReply({
            content:
              `❌ **Panel limit reached!**\n\n` +
              `You currently have **${limitInfo.count}/${limitInfo.max}** panels.\n` +
              `Your tier: **${limitInfo.ultra ? "⚡ Ultra" : limitInfo.premium ? "👑 Premium" : "🆓 Free"}**\n\n` +
              (limitInfo.ultra
                ? `Ultra is unlimited. Try replacing an existing panel for this script.`
                : limitInfo.premium
                  ? `Premium users can create up to **${limitInfo.max} panels**. Re-run \`/setpanel\` for a script that already has a panel to replace it.`
                  : `Free users can create up to **${limitInfo.max} panels**.\nUpgrade to Premium (10) or Ultra (unlimited).`),
            components: limitInfo.premium ? [] : [new ActionRowBuilder().addComponents(
              new ButtonBuilder().setLabel("💎 Buy Premium / Ultra").setStyle(ButtonStyle.Link).setURL(PREMIUM_INFO.discord)
            )]
          }).catch(() => {});
        }

        try {
          const title = interaction.options.getString("title");
          const ownedScripts = await getScriptsByOwner(interaction.user.id, { bypassCache: true });
          if (ownedScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          const myScripts = ownedScripts.filter(sc => scriptAllowedInGuild(sc, interaction.guildId));
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ None of your scripts are available for this server. If you restricted a script in **Panel servers**, add this server or clear the server selections." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            await sendPanelEmbed(interaction.channel, title, myScripts[0].id, myScripts[0].name, interaction.user.id, interaction.guildId);
            const used0 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
            return interaction.editReply({
              content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${myScripts[0].name}**!\nPanel usage: **${used0}/${limitInfo.max}**`
            }).catch(() => {});
          }

          panelTempData.set(interaction.user.id, { title });
          setTimeout(() => panelTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("setpanel_select").setPlaceholder("Select a script for this panel...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script you want to use for this panel:\n_Panel usage: **${limitInfo.count}/${limitInfo.max}**_`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (commandName === "deletescript") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          const select = new StringSelectMenuBuilder()
            .setCustomId("deletescript_select").setPlaceholder("Select a script to delete...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script to delete permanently:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to load scripts." }).catch(() => {});
        }
      }

      if (commandName === "freemode") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }

        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("freemode", "Free users cannot use `/freemode`. Upgrade to Premium to enable free mode on your scripts.")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const options = [
            new StringSelectMenuOptionBuilder()
              .setLabel("Enable Free Mode").setDescription("Allow all users to use the script without a key")
              .setValue("enable").setEmoji("✅"),
            new StringSelectMenuOptionBuilder()
              .setLabel("Disable Free Mode").setDescription("Require a key to use the script")
              .setValue("disable").setEmoji("❌"),
          ];
          const select = new StringSelectMenuBuilder()
            .setCustomId("freemode_mode_select").setPlaceholder("Select mode...").addOptions(options);

          return interaction.editReply({
            content: "Select whether to enable or disable free mode:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to open free mode menu." }).catch(() => {});
        }
      }

      if (commandName === "setwebhook") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const url = interaction.options.getString("url");

          if (!url.startsWith("https://discord.com/api/webhooks/") && !url.startsWith("https://discordapp.com/api/webhooks/")) {
            return interaction.editReply({
              content: "❌ Invalid URL! Must be a Discord webhook URL.\nExample: `https://discord.com/api/webhooks/123456/token...`"
            }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            await axios.post(`${CONFIG.apiBase}/api/webhook/set`,
              { scriptId: myScripts[0].id, url },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ Webhook set for script **${myScripts[0].name}**!\nYou will receive a notification every time the script is executed.`
            }).catch(() => {});
          }

          webhookTempData.set(interaction.user.id, { url });
          setTimeout(() => webhookTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("setwebhook_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script to attach this webhook to:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ setwebhook failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set webhook." }).catch(() => {});
        }
      }

      if (commandName === "cooldownhwid") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("cooldownhwid")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const input = interaction.options.getString("cooldown").trim().toLowerCase();
          const ms = parseDuration(input);
          if (!ms || ms < 60 * 1000) {
            return interaction.editReply({
              content: "❌ Invalid duration. Use format like `30m`, `1h`, `6h`, `1d`, `3d`, `1w`. Minimum 1 minute."
            }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
              { scriptId: myScripts[0].id, userId: interaction.user.id, cooldownMs: ms },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset cooldown for **${myScripts[0].name}** set to **${formatDuration(ms)}**.`
            }).catch(() => {});
          }

          cooldownTempData.set(interaction.user.id, { ms });
          setTimeout(() => cooldownTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("cooldownhwid_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to set cooldown **${formatDuration(ms)}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ cooldownhwid failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set cooldown." }).catch(() => {});
        }
      }

      if (commandName === "resethwiduser") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("resethwiduser")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          const keys = readKeys();
          const myScriptIds = myScripts.map(s => s.id);
          const targetKeys = keys.filter(k =>
            String(k.userId) === String(targetUser.id) &&
            myScriptIds.includes(k.scriptId) &&
            k.hwid
          );

          if (targetKeys.length === 0) {
            return interaction.editReply({
              content: `❌ <@${targetUser.id}> doesn't have any HWID-bound keys for your scripts.`
            }).catch(() => {});
          }

          if (targetKeys.length === 1) {
            const tk = targetKeys[0];
            const scriptName = myScripts.find(s => s.id === tk.scriptId)?.name || tk.scriptId;
            await axios.post(`${CONFIG.apiBase}/api/hwid/reset`,
              { userId: targetUser.id, scriptId: tk.scriptId },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset for <@${targetUser.id}> on script **${scriptName}**.`
            }).catch(() => {});
          }

          resetHwidUserTempData.set(interaction.user.id, { targetUserId: targetUser.id });
          setTimeout(() => resetHwidUserTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const options = targetKeys.slice(0, 25).map(k => {
            const scriptName = myScripts.find(s => s.id === k.scriptId)?.name || k.scriptId;
            return new StringSelectMenuOptionBuilder()
              .setLabel(scriptName.length > 50 ? scriptName.slice(0, 47) + "..." : scriptName)
              .setValue(k.scriptId);
          });
          const select = new StringSelectMenuBuilder()
            .setCustomId("resethwiduser_select").setPlaceholder("Select a script...").addOptions(options);

          return interaction.editReply({
            content: `Select which script's HWID to reset for <@${targetUser.id}>:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ resethwiduser failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (commandName === "blacklist") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const reason = interaction.options.getString("reason") || "No reason provided";
          if (!targetUser) {
            return interaction.editReply({ content: "❌ Select a user to blacklist." }).catch(() => {});
          }

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const myScripts = guildScripts.map(entry => entry.script);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ This server has no active script panels to blacklist users from." }).catch(() => {});
          }

          async function applyBlacklist(scriptId, scriptName) {
            const bl = readBlacklist();
            if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUser.id) && String(b.scriptId || "") === String(scriptId))) {
              return `❌ <@${targetUser.id}> is already blacklisted from **${scriptName}**.`;
            }
            bl.push({
              type: "user",
              userId: String(targetUser.id),
              username: targetUser.username,
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            await writeBlacklist(bl);
            // Revoke keys only for this script
            await persistKeys(readKeys().filter(k =>
              !(String(k.userId) === String(targetUser.id) && String(k.scriptId) === String(scriptId))
            ));
            return `🚫 **<@${targetUser.id}>** has been blacklisted from **${scriptName}**.\nAccess to this script only has been revoked.`;
          }

          if (myScripts.length === 1) {
            const msg = await applyBlacklist(myScripts[0].id, myScripts[0].name);
            const posted = await postConfiguredGuildMessage(interaction, msg);
            return interaction.editReply({
              content: posted ? "✅ Blacklist complete. The notice was sent to the configured whitelist channel." : msg
            }).catch(() => {});
          }

          // Private dropdown to pick which script
          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklist_pick:${targetUser.id}:${Buffer.from(reason).toString("base64url").slice(0, 45)}:${interaction.guildId}`)
            .setPlaceholder("Select a script to blacklist from...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script to blacklist <@${targetUser.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist user." }).catch(() => {});
        }
      }

      if (commandName === "blacklistrole") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("blacklistrole")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const role = interaction.options.getRole("role");
          const checkedRole = validateRoleOption(interaction, role);
          if (!checkedRole.ok) return interaction.editReply({ content: checkedRole.error }).catch(() => {});
          const reason = interaction.options.getString("reason") || "No reason provided";

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const myScripts = guildScripts.map(entry => entry.script);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const bl = readBlacklist();
            if (bl.some(b => b.type === "role" && String(b.roleId) === String(role.id) && String(b.scriptId || "") === String(scriptId))) {
              return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
            }
            bl.push({
              type: "role",
              roleId: String(role.id),
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            await writeBlacklist(bl);
            const revoked = await revokeRoleScriptKeys(interaction.guild, role.id, scriptId);
            return interaction.editReply({
              content: `🚫 **<@&${role.id}> has been blacklisted from script **${myScripts[0].name}**!**\n${revoked.removed} existing key(s) revoked for ${revoked.members} member(s) with this role.${revoked.fetchFailed ? " Full member fetch failed; only cached members were checked. Enable Server Members Intent for complete revocation." : ""}`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklistrole_select:${role.id}:${Buffer.from(reason).toString("base64url").slice(0, 35)}:${interaction.guildId}`)
            .setPlaceholder("Select a script...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to blacklist role <@&${role.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (commandName === "unblacklist") {
        if (!interaction.guild) return interaction.reply({ content: "❌ Use this command in a server.", ephemeral: true }).catch(() => {});
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const targetRole = interaction.options.getRole("role");
          if (!!targetUser === !!targetRole) {
            return interaction.editReply({ content: "❌ Select exactly one user or role to unblacklist." }).catch(() => {});
          }
          if (targetRole) {
            const checked = validateRoleOption(interaction, targetRole);
            if (!checked.ok) return interaction.editReply({ content: checked.error }).catch(() => {});
          }
          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const currentGuildScriptIds = new Set(guildScripts.map(entry => String(entry.script.id)));
          if (currentGuildScriptIds.size === 0) {
            return interaction.editReply({ content: "❌ This server has no active script panels." }).catch(() => {});
          }

          const blacklist = readBlacklist();
          const matches = entry => {
            if (!entry.scriptId || !currentGuildScriptIds.has(String(entry.scriptId))) return false;
            if (targetUser) return entry.type !== "role" && String(entry.userId) === String(targetUser.id);
            return entry.type === "role" && String(entry.roleId) === String(targetRole.id);
          };
          const removed = blacklist.filter(matches).length;
          if (removed === 0) {
            const subject = targetUser ? `<@${targetUser.id}>` : `<@&${targetRole.id}>`;
            return interaction.editReply({ content: `ℹ️ ${subject} is not blacklisted from this server's scripts.` }).catch(() => {});
          }

          await writeBlacklist(blacklist.filter(entry => !matches(entry)));
          const subject = targetUser ? `<@${targetUser.id}>` : `<@&${targetRole.id}>`;
          return interaction.editReply({
            content: `✅ ${subject} has been unblacklisted from this server's scripts. (${removed} blacklist entr${removed === 1 ? "y" : "ies"} removed)`
          }).catch(() => {});
        } catch (err) {
          console.error("unblacklist error:", err);
          return interaction.editReply({ content: "❌ Failed to unblacklist the user." }).catch(() => {});
        }
      }


      if (commandName === "keydrop") {
        if (!interaction.guild) return interaction.reply({ content: "❌ Use this command in a server.", ephemeral: true }).catch(() => {});
        const type = interaction.options.getString("type", true);
        if (type !== "script") {
          return interaction.reply({ content: "❌ Only Script Access key drops are available here. Premium and Ultra keys come from the redeem page.", ephemeral: true }).catch(() => {});
        }
        const authorized = type === "script"
          ? hasPermission(interaction.member, interaction.guildId)
          : isOwnerId(interaction.user.id);
        if (!authorized) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const amount = interaction.options.getInteger("amount", true);
          const days = interaction.options.getInteger("days") ?? 0;
          const channel = interaction.options.getChannel("channel", true);
          if (!Number.isInteger(amount) || amount < 1 || amount > 50 || !Number.isInteger(days) || days < 0 || days > 3650) {
            return interaction.editReply({ content: "❌ Choose 1–50 keys and a duration from 0–3650 days." }).catch(() => {});
          }
          const channelError = await validateKeyDropChannel(interaction, channel);
          if (channelError) return interaction.editReply({ content: channelError }).catch(() => {});

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const script = guildScripts.find(entry => String(entry.script.id) === String(scriptId))?.script;
          if (!script) {
            return interaction.editReply({ content: "❌ Script not found or not yours.", components: [] }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUserId) && String(b.scriptId || "") === String(scriptId))) {
            return interaction.editReply({
              content: `❌ <@${targetUserId}> is already blacklisted from **${script.name}**.`,
              components: []
            }).catch(() => {});
          }
          bl.push({
            type: "user",
            userId: String(targetUserId),
            username: null,
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          await writeBlacklist(bl);
          await persistKeys(readKeys().filter(k =>
            !(String(k.userId) === String(targetUserId) && String(k.scriptId) === String(scriptId))
          ));
          const notice = `🚫 **<@${targetUserId}>** has been blacklisted from **${script.name}**.\nAccess to this script only has been revoked.`;
          const posted = await postConfiguredGuildMessage(interaction, notice);
          return interaction.editReply({
            content: posted ? "✅ Blacklist complete. The notice was sent to the configured whitelist channel." : notice,
            components: []
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist_pick error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("blacklistrole_select:")) {
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          }
          const parts = interaction.customId.split(":");
          const roleId = parts[1];
          let reason = "No reason provided";
          try { reason = Buffer.from(parts[2] || "", "base64url").toString("utf8") || reason; } catch {}
          const guildId = parts[3] || "";
          if (String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This blacklist selection belongs to another server. Run /blacklistrole again here.", components: [] }).catch(() => {});
          }
          const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
          if (!role || role.managed || String(role.id) === String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ That role is not valid in this server.", components: [] }).catch(() => {});
          }

          const scriptId = interaction.values[0];
          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const scriptInfo = guildScripts.find(entry => String(entry.script.id) === String(scriptId))?.script;
          if (!scriptInfo) {
            return interaction.editReply({ content: "❌ That script is not configured in this server.", components: [] }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type === "role" && String(b.roleId) === String(roleId) && String(b.scriptId || "") === String(scriptId))) {
            return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
          }

          bl.push({
            type: "role",
            roleId: String(roleId),
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          await writeBlacklist(bl);
          const revoked = await revokeRoleScriptKeys(interaction.guild, roleId, scriptId);

          return interaction.editReply({
            content: `🚫 **<@&${roleId}> has been blacklisted from script **${scriptInfo.name}**!**\n${revoked.removed} existing key(s) revoked for ${revoked.members} member(s) with this role.${revoked.fetchFailed ? " Full member fetch failed; only cached members were checked. Enable Server Members Intent for complete revocation." : ""}`
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole_select error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (interaction.customId === "setpanel_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = panelTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { title } = tempData;
          panelTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id, { bypassCache: true });
          const selectedScript = myScripts.find(s => s.id === scriptId);
          const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId, scriptId);
          if (!limitInfo.canCreate) {
            return interaction.editReply({
              content: `❌ **Panel limit reached!** (${limitInfo.count}/${limitInfo.max})\nYou can still update a panel for a script that already has one.`
            }).catch(() => {});
          }
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours!" }).catch(() => {});
          if (!scriptAllowedInGuild(selectedScript, interaction.guildId)) {
            return interaction.editReply({ content: "❌ That script is not registered for this server." }).catch(() => {});
          }

          await sendPanelEmbed(interaction.channel, title, scriptId, selectedScript.name, interaction.user.id, interaction.guildId);
          const used1 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
          return interaction.editReply({
            content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${selectedScript.name}**!\nPanel usage: **${used1}/${limitInfo.max}**`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (interaction.customId === "setbuyerrole_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = buyerRoleTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { roleId } = tempData;
          buyerRoleTempData.delete(interaction.user.id);

          const cfg = readConfig();
          if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
          if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
          cfg[interaction.guildId].buyerRoles[scriptId] = roleId;
          writeConfig(cfg);

          return interaction.editReply({ content: `✅ Buyer role <@&${roleId}> has been set!` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to set buyer role." }).catch(() => {});
        }
      }

      if (interaction.customId === "setwebhook_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = webhookTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired. Run /setwebhook again." }).catch(() => {});
          webhookTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const selectedScript = myScripts.find(s => s.id === scriptId);
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours." }).catch(() => {});

          await axios.post(`${CONFIG.apiBase}/api/webhook/set`,
            { scriptId, url: tempData.url },
            { headers: internalHeaders, timeout: 8000 }
          );

          return interaction.editReply({
            content: `✅ Webhook set for script **${selectedScript.name}**!\nYou will receive a notification every time the script is executed.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ setwebhook_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set webhook." }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("massgenkey_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const days = parseInt(parts[1]);
          const amount = parseInt(parts[2]);
          const adminId = parts[3];
          const guildId = parts[4] || "";
          const scriptId = interaction.values[0];
          if (!interaction.guild || String(adminId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-generation selection belongs to another user or server.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, adminId);
          const owned = myScripts.find(s => String(s.id) === String(scriptId));
          if (!owned) return interaction.editReply({ content: "❌ This script is not yours." }).catch(() => {});
          const keys = readKeys().slice();
          const generated = [];
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
          for (let i = 0; i < amount; i++) {
            const key = generateKey();
            keys.push({ key, hwid: null, userId: null, username: null, scriptId, redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: adminId });
            generated.push(key);
          }
          await persistKeys(keys);
          const file = new AttachmentBuilder(Buffer.from(generated.join("\n") + "\n", "utf8"), { name: `the-lab-${amount}-keys.txt` });
          return interaction.editReply({ content: `✅ **${amount} key(s)** generated for **${owned.name}**. Your TXT file is attached below.`, files: [file] }).catch(() => {});
        } catch (err) {
          console.error("massgenkey_select failed:", err);
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }


      if (interaction.customId.startsWith("keydrop_pick:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const [, amountText, daysText, channelId, ownerId, guildId] = interaction.customId.split(":");
          const amount = Number(amountText);
          const days = Number(daysText);
          if (!interaction.guild || String(ownerId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId) || !hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-drop selection is not yours or you no longer have permission.", components: [] }).catch(() => {});
          }
          if (!Number.isInteger(amount) || amount < 1 || amount > 50 || !Number.isInteger(days) || days < 0 || days > 3650) {
            return interaction.editReply({ content: "❌ This key-drop request is invalid. Run `/keydrop` again.", components: [] }).catch(() => {});
          }

          const selectedChannel = await interaction.guild.channels.fetch(channelId).catch(() => null);
          const channelError = await validateKeyDropChannel(interaction, selectedChannel);
          if (channelError) return interaction.editReply({ content: channelError, components: [] }).catch(() => {});

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const scriptId = interaction.values[0];
          const selectedEntry = guildScripts.find(entry => String(entry.script.id) === String(scriptId));
          const script = selectedEntry?.script;
          if (!script) return interaction.editReply({ content: "❌ That script is not configured in this server anymore. Run /keydrop again.", components: [] }).catch(() => {});

          const panelInfo = findPanelForScript(script.id, interaction.guildId);
          if (!panelInfo?.channelId) {
            return interaction.editReply({ content: `❌ **${script.name}** has no access panel in this server. Run \/setpanel first.`, components: [] }).catch(() => {});
          }
          const panelChannel = await interaction.guild.channels.fetch(String(panelInfo.channelId)).catch(() => null);
          if (!panelChannel || String(panelChannel.guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: `❌ The panel for **${script.name}** is missing from this server. Run \/setpanel again.`, components: [] }).catch(() => {});
          }

          const existingKeys = readKeys().slice();
          const knownKeys = new Set(existingKeys.map(k => String(k.key || "").toLowerCase()));
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
          const generated = [];
          const createdAt = new Date().toISOString();
          for (let i = 0; i < amount; i++) {
            let key;
            do { key = generateKey(); } while (knownKeys.has(key.toLowerCase()));
            knownKeys.add(key.toLowerCase());
            existingKeys.push({
              key,
              hwid: null,
              userId: null,
              username: null,
              scriptId: script.id,
              redeemedAt: null,
              expiry,
              createdAt,
              createdBy: ownerId,
              keyDrop: { channelId: String(selectedChannel.id), guildId: String(interaction.guildId), scriptName: String(script.name) }
            });
            generated.push(key);
          }
          await persistKeys(existingKeys);

          const durationLabel = days === 0 ? "Lifetime" : `${days} day(s)`;
          return publishKeyDrop(interaction, {
            channel: selectedChannel,
            keys: generated,
            label: `Script Access for ${script.name}`,
            fileName: `keydrop-unsent-${script.id}.txt`,
            messageForKey: key => `🎁 Key drop for **${script.name}**\nScript ID: \`${script.id}\`\nKey: \`${key}\`\nDuration: ${durationLabel}\nRedeem in <#${panelInfo.channelId}>.`
          });
        } catch (err) {
          console.error("keydrop selection failed:", describeAxiosError(err));
          return interaction.editReply({ content: "❌ Failed to prepare the key drop. Check the bot logs and try again.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("genkey_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const days = parseInt(parts[1]);
          const amount = parseInt(parts[2]);
          const adminId = parts[3];
          const guildId = parts[4] || "";
          const scriptId = interaction.values[0];
          if (!interaction.guild || String(adminId) !== String(interaction.user.id) || String(guildId) !== String(interaction.guildId)) {
            return interaction.editReply({ content: "❌ This key-generation selection belongs to another user or server.", components: [] }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, adminId);
          const owned = myScripts.find(s => String(s.id) === String(scriptId));
          if (!owned) return interaction.editReply({ content: "❌ This script is not yours." }).catch(() => {});

          const keys = readKeys().slice();
          const generated = [];
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();

          for (let i = 0; i < amount; i++) {
            const key = generateKey();
            keys.push({
              key, hwid: null, userId: null, username: null, scriptId,
              redeemedAt: null, expiry,
              createdAt: new Date().toISOString(), createdBy: adminId
            });
            generated.push(key);
          }
          await persistKeys(keys);

          const keyList = generated.map(k => `\`${k}\``).join("\n");
          return interaction.editReply({
            content: `✅ **${amount} key(s)** generated for script **${owned.name}**!\n\n${keyList}`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }
    }

    // ==================== SLASH COMMANDS ====================
    if (interaction.isChatInputCommand()) {
      const commandName = interaction.commandName;
      if (commandName === "joinserver") {
        const joinUrl = await makeSupportInvite(interaction.client);
        const joinEmbed = new EmbedBuilder().setColor(0x9B59B6).setDescription("Instant invite to the **VALUTMOR** Discord server (valid 24 hours):");
        const joinRow = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Join the VALUTMOR server").setStyle(ButtonStyle.Link).setURL(joinUrl)
        );
        return interaction.reply({ embeds: [joinEmbed], components: [joinRow], ephemeral: true }).catch(() => {});
      }
      if (commandName === "list") {
        const viewerIsOwner = isOwnerId(interaction.user.id);
        const fields = commands.filter(command => viewerIsOwner || !/OWNER ONLY/i.test(command.description || "")).map(command => {
          const subcommands = (command.options || []).filter(option => option.type === 1).map(option => option.name);
          const label = `/${command.name}${subcommands.length ? ` ${subcommands.join(" · ")}` : ""}`;
          let access = "";
          if (/OWNER ONLY/i.test(command.description || "")) access = " · Owner only";
          else if (command.default_member_permissions) access = " · Admin permission";
          return { name: label.slice(0, 256), value: `${command.description || "No description"}${access}`.slice(0, 1024), inline: false };
        });
        const pageSize = 20;
        const embeds = [];
        for (let i = 0; i < fields.length; i += pageSize) {
          embeds.push(new EmbedBuilder()
            .setTitle(`All bot commands (${Math.floor(i / pageSize) + 1}/${Math.ceil(fields.length / pageSize)})`)
            .setDescription("Available commands and any access restrictions. Some commands require the configured whitelist role or Administrator permission.")
            .setColor(0x3B82F6)
            .addFields(fields.slice(i, i + pageSize)));
        }
        return interaction.reply({ embeds, ephemeral: false }).catch(() => {});
      }
      if (await handleAdditionalUtilityCommand(interaction, commandName)) return;

      if (commandName === "disableserver" || commandName === "enableserver") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ This command is restricted to the bot owners.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const disable = commandName === "disableserver";
          const guildId = String(interaction.options.getString("server_id") || interaction.guildId || "").trim();
          if (!/^\d{15,25}$/.test(guildId)) {
            return interaction.editReply({ content: "❌ Provide a valid server ID (or run this inside a server)." }).catch(() => {});
          }
          const already = isBotDisabledInGuild(guildId, interaction.applicationId);
          if (disable === already) {
            return interaction.editReply({ content: disable ? `⚠️ This bot is already disabled in server \`${guildId}\`.` : `⚠️ This bot is not disabled in server \`${guildId}\`.` }).catch(() => {});
          }
          const saved = await setBotDisabledInGuild(guildId, interaction.applicationId, disable);
          if (!saved) return interaction.editReply({ content: "❌ Could not save the change. Please try again." }).catch(() => {});
          const guildName = interaction.client.guilds.cache.get(guildId)?.name;
          const label = guildName ? `**${guildName}** (\`${guildId}\`)` : `\`${guildId}\``;
          return interaction.editReply({ content: disable ? `🔕 This bot will no longer respond in ${label}. Use \`/enableserver\` to turn it back on (owners can run that one there).` : `🔔 This bot will respond again in ${label}.` }).catch(() => {});
        } catch (err) {
          console.error(`${commandName} failed:`, err);
          return interaction.editReply({ content: "❌ Something went wrong." }).catch(() => {});
        }
      }

      if (commandName === "sources") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ This command is restricted to the bot owners.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          // Collect every script ID in use: panels (all servers) + issued keys.
          const usage = new Map(); // scriptId -> Set(guildId)
          const note = (sid, gid) => {
            if (!sid) return;
            const k = String(sid);
            if (!usage.has(k)) usage.set(k, new Set());
            if (gid) usage.get(k).add(String(gid));
          };
          const cfg = readConfig();
          for (const [gid, g] of Object.entries(cfg)) {
            if (!g || typeof g !== "object") continue;
            if (g.panels && typeof g.panels === "object") for (const sid of Object.keys(g.panels)) note(sid, gid);
            if (g.panelScriptId) note(g.panelScriptId, gid);
          }
          for (const k of readKeys()) note(k.scriptId, null);

          if (usage.size === 0) {
            return interaction.editReply({ content: "ℹ️ No scripts are currently in use." }).catch(() => {});
          }

          const safe = v => String(v ?? "").replace(/[^\w.-]+/g, "_").slice(0, 60) || "script";
          const SOURCE_FIELDS = ["source", "code", "content", "script", "lua", "body", "text"];
          const files = [];
          const summary = [];
          let failed = 0;
          for (const [sid, guildSet] of usage) {
            const info = await fetchScriptById(sid);
            if (!info) { failed++; summary.push(`• \`${sid}\` — ❌ could not fetch`); continue; }
            const name = info.name || "Unnamed script";
            let sourceBody = null;
            try {
              const src = await axios.get(`${CONFIG.apiBase}/api/scripts/internal/${encodeURIComponent(sid)}/source`, { headers: internalHeaders, timeout: 15000 });
              if (src.data && typeof src.data.source === "string" && src.data.source.length > 0) sourceBody = src.data.source;
            } catch (err) { sourceBody = null; }
            const body = sourceBody != null ? sourceBody : `-- No source file stored for this script.\n${JSON.stringify(info, null, 2)}`;
            files.push(new AttachmentBuilder(Buffer.from(body, "utf8"), { name: `${safe(name)}_${safe(sid)}.lua` }));
            summary.push(`• **${String(name).replace(/[@`*_~|]/g, "")}** — \`${sid}\` · ${guildSet.size} server(s)${sourceBody != null ? "" : " · ⚠️ no source file"}`);
          }

          if (files.length === 0) {
            return interaction.editReply({ content: `❌ Could not fetch any script sources (${failed} failed).` }).catch(() => {});
          }

          let dmOk = true;
          try {
            const dm = await interaction.user.createDM();
            await dm.send({ content: `📦 **Script sources in use** (${files.length})` });
            for (let i = 0; i < files.length; i += 10) {
              await dm.send({ files: files.slice(i, i + 10) });
            }
          } catch (err) {
            dmOk = false;
            console.error("sources DM failed:", err.message);
          }

          const list = summary.join("\n").slice(0, 1800);
          return interaction.editReply({
            content: (dmOk ? `✅ Sent **${files.length}** source file(s) to your DMs.` : "❌ I couldn't DM you. Open your DMs for this bot and try again.") + `\n\n${list}`
          }).catch(() => {});
        } catch (err) {
          console.error("sources failed:", err);
          return interaction.editReply({ content: "❌ Failed to collect script sources." }).catch(() => {});
        }
      }

      if (commandName === "serverscripts") {
        if (!interaction.guildId) {
          return interaction.reply({ content: "❌ Use this inside a server.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, { headers: internalHeaders, timeout: 8000 });
          const here = (Array.isArray(res.data) ? res.data : []).filter(sc =>
            scriptAllowedInGuild(sc, interaction.guildId)
          );
          if (here.length === 0) {
            return interaction.editReply({ content: "ℹ️ No scripts are registered for this server yet. On the website, open a script's menu → **Panel servers** and tick this server." }).catch(() => {});
          }
          const lines = here.slice(0, 25).map(sc =>
            `• **${String(sc.name || "Unnamed").replace(/[@`*_~|]/g, "")}** — \`${sc.id}\` · by ${sc.ownerUsername ? String(sc.ownerUsername).replace(/[@`*_~|]/g, "") : "unknown"}`
          );
          const embed = new EmbedBuilder()
            .setTitle("📜 Scripts for this server")
            .setDescription(lines.join("\n") + (here.length > 25 ? `\n…and ${here.length - 25} more` : ""))
            .setColor(0xD39834);
          return interaction.editReply({ embeds: [embed] }).catch(() => {});
        } catch (err) {
          console.error(`serverscripts failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Could not load this server's scripts." }).catch(() => {});
        }
      }

      if (commandName === "owners") {
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          const ids = [...OWNER_IDS];
          if (ids.length === 0) {
            return interaction.editReply({ content: "❌ No bot owners are configured." }).catch(() => {});
          }
          const lines = await Promise.all(ids.map(async id => {
            const user = await interaction.client.users.fetch(id).catch(() => null);
            return user ? `• <@${id}> (**${user.username}**)` : `• <@${id}> (\`${id}\`)`;
          }));
          const embed = new EmbedBuilder()
            .setTitle("👑 Bot Owners")
            .setDescription(lines.join("\n"))
            .setColor(0x3B82F6);
          return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => {});
        } catch (err) {
          console.error("owners failed:", err);
          return interaction.editReply({ content: "❌ Could not load the owners list." }).catch(() => {});
        }
      }

      if (commandName === "website") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Website home").setStyle(ButtonStyle.Link).setURL(CONFIG.apiBase),
          new ButtonBuilder().setLabel("Dashboard").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/dashboard`),
          new ButtonBuilder().setLabel("Redeem key").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/redeem`),
          new ButtonBuilder().setLabel("Plans").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/pricing`)
        );
        return interaction.reply({
          content: `**LABMOUR website links**\n${CONFIG.apiBase}`,
          components: [row],
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "panelscripts") {
        if (!canWhitelist(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ You need the configured whitelist role or Administrator permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const entries = await getPanelScriptsForGuild(interaction.guild);
          if (entries.length === 0) {
            return interaction.editReply({ content: "No active website scripts with panels are configured in this server yet. The script uploader can run /setpanel here." }).catch(() => {});
          }
          const lines = entries.map(({ script, panel }) => {
            const name = String(script.name || "Unnamed script").replace(/[@`*_~|]/g, "").slice(0, 100);
            return `• **${name}** — panel <#${panel.channelId}>`;
          });
          return interaction.editReply({ content: `**Scripts configured for ${interaction.guild.name}**\n${lines.join("\n")}`.slice(0, 1950) }).catch(() => {});
        } catch (err) {
          console.error("panelscripts failed:", err);
          return interaction.editReply({ content: "❌ Could not load this server's panel scripts. Check the bot-to-website connection and try again." }).catch(() => {});
        }
      }

      if (commandName === "websitehelp") {
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setLabel("Open dashboard").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/dashboard`),
          new ButtonBuilder().setLabel("Redeem key").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/redeem`),
          new ButtonBuilder().setLabel("Plans").setStyle(ButtonStyle.Link).setURL(`${CONFIG.apiBase}/pricing`)
        );
        return interaction.reply({
          content: `**Website and whitelist quick start**\n1. Upload/manage scripts from the dashboard.\n2. The uploader runs /setpanel in this server.\n3. An Administrator runs /setwhitelistrole; members with that role can use /whitelist.\nWebsite: /website, /myscripts, /mypanels.\nPanels: /panelscripts, /setpanel.\nAccess: /whitelist; configure access with /setwhitelistrole and /setwhitelistchannel.\nPremium: /freemode asks for a 1-hour to 30-day duration and returns one shared loader.\nMore help: /websitefaq and /list.`,
          components: [row],
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "premiumwhitelist") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({
            content: "❌ This command is restricted to the bot owner only.",
            ephemeral: true
          }).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const sub = interaction.options.getSubcommand();

        try {
          if (sub === "add") {
            const targetUser = interaction.options.getUser("user");
            const plan = interaction.options.getString("plan") === "ultra" ? "ultra" : "premium";
            const durationInput = interaction.options.getString("duration").trim().toLowerCase();

            let expiry = null;
            let durationLabel = "Lifetime";

            if (durationInput !== "lifetime" && durationInput !== "forever" && durationInput !== "0") {
              const yearMatch = durationInput.match(/^(\d+)\s*y$/);
              if (yearMatch) {
                const years = parseInt(yearMatch[1]);
                expiry = new Date(Date.now() + years * 365 * 86400000).toISOString();
                durationLabel = `${years} year(s)`;
              } else {
                const ms = parseDuration(durationInput);
                if (!ms) {
                  return interaction.editReply({
                    content: "❌ Invalid duration format. Use `7d`, `30d`, `1y`, `12h`, or `lifetime`.\n\nSupported units: `m` (minutes), `h` (hours), `d` (days), `w` (weeks), `y` (years)."
                  }).catch(() => {});
                }
                expiry = new Date(Date.now() + ms).toISOString();
                durationLabel = formatDuration(ms);
              }
            }

            const premium = readPremium();
            const isNew = !premium[String(targetUser.id)];
            premium[String(targetUser.id)] = {
              plan,
              expiry,
              since: premium[String(targetUser.id)]?.since || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              grantedBy: interaction.user.id
            };
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                expiry,
                plan
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium to server: ${describeAxiosError(err)}`);
            }

            const planLabel = plan === "ultra" ? "Ultra Buyer" : "Buyer";
            const embed = new EmbedBuilder()
              .setTitle(`${plan === "ultra" ? "⚡" : "👑"} ${planLabel} Granted`)
              .setDescription(`<@${targetUser.id}> has been granted **VALUTMOR ${planLabel}**!`)
              .setColor(plan === "ultra" ? 0xA855F7 : 0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "💎 Plan", value: planLabel, inline: true },
                { name: "⏱️ Duration", value: durationLabel, inline: true },
                { name: "📅 Expiry", value: expiry ? new Date(expiry).toLocaleString() : "♾️ Lifetime", inline: false },
                { name: "🔄 Status", value: isNew ? "🆕 New grant" : "🔁 Updated", inline: true }
              )
              .setFooter({ text: "VALUTMOR ✦" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "removeapikey") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();

            if (!premium[String(targetUser.id)]) {
              return interaction.editReply({
                content: `❌ <@${targetUser.id}> has no active Premium API key or Premium access to remove.`
              }).catch(() => {});
            }

            delete premium[String(targetUser.id)];
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                remove: true
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium removal: ${describeAxiosError(err)}`);
            }

            const embed = new EmbedBuilder()
              .setTitle("🗝️ API Key Removed")
              .setDescription(`<@${targetUser.id}>'s Premium API key has been **removed** and Premium access revoked.`)
              .setColor(0xFF4D4D)
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "list") {
            const premium = readPremium();
            const entries = Object.entries(premium);

            if (entries.length === 0) {
              return interaction.editReply({ content: "📭 No Premium users yet." }).catch(() => {});
            }

            let list = "👑 **PREMIUM USERS**\n\n";
            let activeCount = 0;
            let expiredCount = 0;

            const sorted = entries.sort((a, b) => {
              const aE = a[1].expiry ? new Date(a[1].expiry).getTime() : Infinity;
              const bE = b[1].expiry ? new Date(b[1].expiry).getTime() : Infinity;
              return aE - bE;
            });

            for (const [userId, data] of sorted.slice(0, 25)) {
              const isExpired = data.expiry && new Date(data.expiry) < new Date();
              if (isExpired) expiredCount++; else activeCount++;

              const statusIcon = isExpired ? "❌" : "✅";
              const expiryText = data.expiry
                ? (isExpired ? `Expired ${new Date(data.expiry).toLocaleDateString()}` : `Until ${new Date(data.expiry).toLocaleDateString()}`)
                : "♾️ Lifetime";

              list += `${statusIcon} <@${userId}>\n`;
              const planLabel = data.plan === "ultra" ? "⚡ Ultra Premium" : "👑 Premium";
              list += `   └ ${planLabel} • \`${userId}\` • ${expiryText}\n\n`;
            }

            list += `📊 **Total**: ${entries.length} | ✅ Active: ${activeCount} | ❌ Expired: ${expiredCount}`;
            if (entries.length > 25) list += `\n\n_Showing first 25 entries_`;
            if (list.length > 2000) list = list.slice(0, 1990) + "\n...";

            return interaction.editReply({ content: list }).catch(() => {});
          }

          if (sub === "check") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();
            const entry = premium[String(targetUser.id)];

            if (!entry) {
              return interaction.editReply({
                content: `🆓 <@${targetUser.id}> is **not** a Premium user.`
              }).catch(() => {});
            }

            const isExpired = entry.expiry && new Date(entry.expiry) < new Date();

            const embed = new EmbedBuilder()
              .setTitle(entry.plan === "ultra" ? "⚡ Ultra Premium Status" : "👑 Premium Status")
              .setColor(isExpired ? 0xFF4D4D : entry.plan === "ultra" ? 0xA855F7 : 0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "💎 Plan", value: entry.plan === "ultra" ? "Ultra Buyer" : "Buyer", inline: true },
                { name: "📊 Status", value: isExpired ? "❌ Expired" : "✅ Active", inline: true },
                { name: "📅 Since", value: entry.since ? new Date(entry.since).toLocaleString() : "Unknown", inline: false },
                { name: "⏱️ Expiry", value: entry.expiry ? new Date(entry.expiry).toLocaleString() : "♾️ Lifetime", inline: false }
              )
              .setFooter({ text: "VALUTMOR ✦" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

        } catch (err) {
          console.error("❌ premiumwhitelist error:", err);
          return interaction.editReply({ content: "❌ Failed to process command." }).catch(() => {});
        }
      }

      if (commandName === "compensate") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user", true);
          const days = interaction.options.getInteger("days", true);
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server." }).catch(() => {});
          if (myScripts.length === 1) {
            const script = myScripts[0];
            const keys = readKeys().map(k => ({ ...k }));
            const key = keys.find(k => String(k.userId) === String(targetUser.id) && String(k.scriptId) === String(script.id));
            if (!key) return interaction.editReply({ content: `❌ <@${targetUser.id}> is not whitelisted for **${script.name}**.` }).catch(() => {});
            key.expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
            key.compensatedAt = new Date().toISOString();
            key.compensatedBy = interaction.user.id;
            await persistKeys(keys);
            return interaction.editReply({ content: `✅ Key for <@${targetUser.id}> on **${script.name}** adjusted to ${days === 0 ? "lifetime" : `${days} day(s)`}.` }).catch(() => {});
          }
          const select = new StringSelectMenuBuilder()
            .setCustomId(`compensate_select:${targetUser.id}:${days}:${interaction.user.id}`)
            .setPlaceholder("Select the script...").addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({ content: `Select the script to compensate for <@${targetUser.id}>:`, components: [new ActionRowBuilder().addComponents(select)] }).catch(() => {});
        } catch (err) {
          console.error(`❌ compensate failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to compensate this key." }).catch(() => {});
        }
      }

      if (commandName === "setwhitelistchannel") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        const channel = interaction.options.getChannel("channel");
        if (!channel || !channel.isTextBased()) return interaction.reply({ content: "❌ Choose a text-based channel.", ephemeral: true }).catch(() => {});
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistChannelId = String(channel.id);
        writeConfig(cfg);
        return interaction.reply({ content: `✅ Whitelist channel set to <#${channel.id}>.`, ephemeral: true }).catch(() => {});
      }

      if (commandName === "changeprofilepic" || commandName === "changename") {
        if (!hasPermission(interaction.member, interaction.guildId)) return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        const premium = await checkPremium(interaction.user.id);
        if (!premium) return interaction.reply(premiumRequiredReply(commandName, "Changing the bot profile picture or name is a Premium feature.")).catch(() => {});
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          if (!interaction.guild) {
            return interaction.editReply({ content: "❌ This command can only be used inside a server." }).catch(() => {});
          }
          if (commandName === "changeprofilepic") {
            const image = interaction.options.getAttachment("image");
            const imageType = String(image?.contentType || "").toLowerCase();
            const imageName = String(image?.name || image?.url || "").toLowerCase();
            const validImage = /^image\/(png|jpe?g|gif|webp)$/.test(imageType) || /\.(png|jpe?g|gif|webp)(?:\?|$)/i.test(imageName);
            if (!image || !validImage) {
              return interaction.editReply({ content: "❌ Upload a PNG, JPG, GIF, or WEBP image." }).catch(() => {});
            }
            const imageResponse = await axios.get(image.url, {
              responseType: "arraybuffer",
              timeout: 20000,
              maxContentLength: 10 * 1024 * 1024,
              maxBodyLength: 10 * 1024 * 1024
            });
            const avatarBuffer = Buffer.from(imageResponse.data);
            if (!avatarBuffer.length) throw new Error("The uploaded image was empty.");
            await interaction.guild.members.editMe({ avatar: avatarBuffer });
            return interaction.editReply({ content: `✅ Bot profile picture updated for **${interaction.guild.name}** only.` }).catch(() => {});
          }
          const name = interaction.options.getString("name", true).trim();
          // Discord account usernames are global. A guild nickname is the only server-specific name.
          await interaction.guild.members.editMe({ nick: name });
          return interaction.editReply({
            content: `✅ Bot display name changed to **${name}** in **${interaction.guild.name}** only.`
          }).catch(() => {});
        } catch (err) {
          console.error(`${commandName} failed:`, err);
          return interaction.editReply({ content: "❌ Discord rejected the change or rate-limited the bot. Try again later." }).catch(() => {});
        }
      }

      if (commandName === "premiuminfo") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const premium = await checkPremium(interaction.user.id);
        const statusText = premium ? "✅ **You are Premium!**" : "🆓 You are currently on the Free plan.";

        const embed = new EmbedBuilder()
          .setTitle("👑 VALUTMOR Premium")
          .setDescription(
            `${statusText}\n\n` +
            `**Free plan:** 2 scripts, 2 panels, lifetime whitelist, key system & HWID lock.\n\n` +
            `**Unlock Premium features:**\n` +
            `• 📜 **10 scripts** (Free: 2)\n` +
            `• 🎛️ \`/setpanel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
            `• 🎮 \`/freemode\` — Timed free access (1h–30d) + shared loader\n` +
            `• 🚫 \`/blacklistrole\` — Blacklist roles from using your scripts\n` +
            `• 🔓 \`/unblacklist role\` — Unblacklist roles\n` +
            `• ⏱️ \`/cooldownhwid\` — Set custom HWID reset cooldown (default is 1 day)\n` +
            `• 🔄 \`/resethwiduser\` — Reset HWID for any user on any of your scripts\n\n` +
            `**Price:**\n` +
            `🇮🇩 Indonesia: **${PREMIUM_INFO.priceIDR}**\n` +
            `🌍 International: **${PREMIUM_INFO.priceUSD}**\n\n` +
            `**How to buy:**\n` +
            `1. Join our Discord server (button below)\n` +
            `2. Open a **ticket** in the ticket channel\n` +
            `3. Pay and receive a **Premium key** from staff\n` +
            `4. Redeem it on the website: ${CONFIG.apiBase}/redeem`
          )
          .setColor(0xFFD700)
          .setFooter({ text: "VALUTMOR ✦" })
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel("💎 Join & Buy")
            .setStyle(ButtonStyle.Link)
            .setURL(PREMIUM_INFO.discord),
          new ButtonBuilder()
            .setLabel("🔑 Redeem Key")
            .setStyle(ButtonStyle.Link)
            .setURL(`${CONFIG.apiBase}/redeem`)
        );

        return interaction.editReply({ embeds: [embed], components: [row] }).catch(() => {});
      }

      if (commandName === "clearcache") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        clearCache();
        return interaction.reply({ content: "✅ Cache cleared successfully!", ephemeral: true }).catch(() => {});
      }

      if (commandName === "checkconnection") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const start = Date.now();
          await axios.get(`${CONFIG.apiBase}/health`, { timeout: 8000 });
          const ms = Date.now() - start;

          let secretStatus = "❓ Not checked";
          try {
            await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, {
              headers: internalHeaders, params: { ownerId: interaction.user.id }, timeout: 8000
            });
            secretStatus = "✅ API_SECRET matches";
          } catch (err) {
            secretStatus = err.response?.status === 403
              ? "❌ API_SECRET MISMATCH between bot and web"
              : `❌ Check failed: ${describeAxiosError(err)}`;
          }

          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ✅ OK (${ms}ms)\n• Secret check: ${secretStatus}`
          }).catch(() => {});
        } catch (err) {
          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ❌ FAILED — ${describeAxiosError(err)}`
          }).catch(() => {});
        }
      }

      if (commandName === "setwhitelistrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Administrator permission required to set the whitelist role.", ephemeral: true }).catch(() => {});
        }
        const rawRole = interaction.options.getRole("role");
        const checked = validateRoleOption(interaction, rawRole);
        if (!checked.ok) {
          return interaction.reply({ content: checked.error, ephemeral: true }).catch(() => {});
        }
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistManagerRole = String(checked.role.id);
        await writeConfig(cfg);
        return interaction.reply({
          content: `✅ **${checked.role.name}** can now use /whitelist in this server.`,
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "whitelistrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        const rawRole = interaction.options.getRole("role");
        const checked = validateRoleOption(interaction, rawRole);
        if (!checked.ok) {
          return interaction.reply({ content: checked.error, ephemeral: true }).catch(() => {});
        }
        const role = checked.role;
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistRole = String(role.id);
        writeConfig(cfg);
        return interaction.reply({
          content: `✅ Role **${role.name}** is now the bot admin role.`,
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "setbuyerrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const rawRole = interaction.options.getRole("role");
          const checked = validateRoleOption(interaction, rawRole);
          if (!checked.ok) {
            return interaction.editReply({ content: checked.error }).catch(() => {});
          }
          const role = checked.role;

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            const cfg = readConfig();
            if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
            if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
            cfg[interaction.guildId].buyerRoles[myScripts[0].id] = String(role.id);
            writeConfig(cfg);
            return interaction.editReply({
              content: `✅ Buyer role **${role.name}** (<@&${role.id}>) has been set for **${myScripts[0].name}**!`
            }).catch(() => interaction.editReply({
              content: `✅ Buyer role **${role.name}** has been set for **${myScripts[0].name}**!`
            }).catch(() => {}));
          }

          buyerRoleTempData.set(interaction.user.id, { roleId: String(role.id), roleName: role.name });
          const select = new StringSelectMenuBuilder()
            .setCustomId("setbuyerrole_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to assign buyer role **${role.name}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("setbuyerrole error:", err);
          return interaction.editReply({ content: "❌ Failed to set buyer role. Make sure you picked a real server role." }).catch(() => {});
        }
      }

      if (commandName === "setpanel") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId);
        if (!limitInfo.canCreate) {
          return interaction.editReply({
            content:
              `❌ **Panel limit reached!**\n\n` +
              `You currently have **${limitInfo.count}/${limitInfo.max}** panels.\n` +
              `Your tier: **${limitInfo.ultra ? "⚡ Ultra" : limitInfo.premium ? "👑 Premium" : "🆓 Free"}**\n\n` +
              (limitInfo.ultra
                ? `Ultra is unlimited. Try replacing an existing panel for this script.`
                : limitInfo.premium
                  ? `Premium users can create up to **${limitInfo.max} panels**. Re-run \`/setpanel\` for a script that already has a panel to replace it.`
                  : `Free users can create up to **${limitInfo.max} panels**.\nUpgrade to Premium (10) or Ultra (unlimited).`),
            components: limitInfo.premium ? [] : [new ActionRowBuilder().addComponents(
              new ButtonBuilder().setLabel("💎 Buy Premium / Ultra").setStyle(ButtonStyle.Link).setURL(PREMIUM_INFO.discord)
            )]
          }).catch(() => {});
        }

        try {
          const title = interaction.options.getString("title");
          const ownedScripts = await getScriptsByOwner(interaction.user.id, { bypassCache: true });
          if (ownedScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          const myScripts = ownedScripts.filter(sc => scriptAllowedInGuild(sc, interaction.guildId));
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ None of your scripts are available for this server. If you restricted a script in **Panel servers**, add this server or clear the server selections." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            await sendPanelEmbed(interaction.channel, title, myScripts[0].id, myScripts[0].name, interaction.user.id, interaction.guildId);
            const used0 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
            return interaction.editReply({
              content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${myScripts[0].name}**!\nPanel usage: **${used0}/${limitInfo.max}**`
            }).catch(() => {});
          }

          panelTempData.set(interaction.user.id, { title });
          setTimeout(() => panelTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("setpanel_select").setPlaceholder("Select a script for this panel...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script you want to use for this panel:\n_Panel usage: **${limitInfo.count}/${limitInfo.max}**_`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (commandName === "deletescript") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          const select = new StringSelectMenuBuilder()
            .setCustomId("deletescript_select").setPlaceholder("Select a script to delete...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script to delete permanently:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to load scripts." }).catch(() => {});
        }
      }

      if (commandName === "freemode") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }

        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("freemode", "Free users cannot use `/freemode`. Upgrade to Premium to enable free mode on your scripts.")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const options = [
            new StringSelectMenuOptionBuilder()
              .setLabel("Enable Free Mode").setDescription("Allow all users to use the script without a key")
              .setValue("enable").setEmoji("✅"),
            new StringSelectMenuOptionBuilder()
              .setLabel("Disable Free Mode").setDescription("Require a key to use the script")
              .setValue("disable").setEmoji("❌"),
          ];
          const select = new StringSelectMenuBuilder()
            .setCustomId("freemode_mode_select").setPlaceholder("Select mode...").addOptions(options);

          return interaction.editReply({
            content: "Select whether to enable or disable free mode:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to open free mode menu." }).catch(() => {});
        }
      }

      if (commandName === "setwebhook") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const url = interaction.options.getString("url");

          if (!url.startsWith("https://discord.com/api/webhooks/") && !url.startsWith("https://discordapp.com/api/webhooks/")) {
            return interaction.editReply({
              content: "❌ Invalid URL! Must be a Discord webhook URL.\nExample: `https://discord.com/api/webhooks/123456/token...`"
            }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            await axios.post(`${CONFIG.apiBase}/api/webhook/set`,
              { scriptId: myScripts[0].id, url },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ Webhook set for script **${myScripts[0].name}**!\nYou will receive a notification every time the script is executed.`
            }).catch(() => {});
          }

          webhookTempData.set(interaction.user.id, { url });
          setTimeout(() => webhookTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("setwebhook_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script to attach this webhook to:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ setwebhook failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set webhook." }).catch(() => {});
        }
      }

      if (commandName === "cooldownhwid") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("cooldownhwid")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const input = interaction.options.getString("cooldown").trim().toLowerCase();
          const ms = parseDuration(input);
          if (!ms || ms < 60 * 1000) {
            return interaction.editReply({
              content: "❌ Invalid duration. Use format like `30m`, `1h`, `6h`, `1d`, `3d`, `1w`. Minimum 1 minute."
            }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
              { scriptId: myScripts[0].id, userId: interaction.user.id, cooldownMs: ms },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset cooldown for **${myScripts[0].name}** set to **${formatDuration(ms)}**.`
            }).catch(() => {});
          }

          cooldownTempData.set(interaction.user.id, { ms });
          setTimeout(() => cooldownTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("cooldownhwid_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to set cooldown **${formatDuration(ms)}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ cooldownhwid failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set cooldown." }).catch(() => {});
        }
      }

      if (commandName === "resethwiduser") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("resethwiduser")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          const keys = readKeys();
          const myScriptIds = myScripts.map(s => s.id);
          const targetKeys = keys.filter(k =>
            String(k.userId) === String(targetUser.id) &&
            myScriptIds.includes(k.scriptId) &&
            k.hwid
          );

          if (targetKeys.length === 0) {
            return interaction.editReply({
              content: `❌ <@${targetUser.id}> doesn't have any HWID-bound keys for your scripts.`
            }).catch(() => {});
          }

          if (targetKeys.length === 1) {
            const tk = targetKeys[0];
            const scriptName = myScripts.find(s => s.id === tk.scriptId)?.name || tk.scriptId;
            await axios.post(`${CONFIG.apiBase}/api/hwid/reset`,
              { userId: targetUser.id, scriptId: tk.scriptId },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset for <@${targetUser.id}> on script **${scriptName}**.`
            }).catch(() => {});
          }

          resetHwidUserTempData.set(interaction.user.id, { targetUserId: targetUser.id });
          setTimeout(() => resetHwidUserTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const options = targetKeys.slice(0, 25).map(k => {
            const scriptName = myScripts.find(s => s.id === k.scriptId)?.name || k.scriptId;
            return new StringSelectMenuOptionBuilder()
              .setLabel(scriptName.length > 50 ? scriptName.slice(0, 47) + "..." : scriptName)
              .setValue(k.scriptId);
          });
          const select = new StringSelectMenuBuilder()
            .setCustomId("resethwiduser_select").setPlaceholder("Select a script...").addOptions(options);

          return interaction.editReply({
            content: `Select which script's HWID to reset for <@${targetUser.id}>:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ resethwiduser failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (commandName === "blacklist") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const reason = interaction.options.getString("reason") || "No reason provided";
          if (!targetUser) {
            return interaction.editReply({ content: "❌ Select a user to blacklist." }).catch(() => {});
          }

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const myScripts = guildScripts.map(entry => entry.script);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ This server has no active script panels to blacklist users from." }).catch(() => {});
          }

          async function applyBlacklist(scriptId, scriptName) {
            const bl = readBlacklist();
            if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUser.id) && String(b.scriptId || "") === String(scriptId))) {
              return `❌ <@${targetUser.id}> is already blacklisted from **${scriptName}**.`;
            }
            bl.push({
              type: "user",
              userId: String(targetUser.id),
              username: targetUser.username,
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            await writeBlacklist(bl);
            // Revoke keys only for this script
            await persistKeys(readKeys().filter(k =>
              !(String(k.userId) === String(targetUser.id) && String(k.scriptId) === String(scriptId))
            ));
            return `🚫 **<@${targetUser.id}>** has been blacklisted from **${scriptName}**.\nAccess to this script only has been revoked.`;
          }

          if (myScripts.length === 1) {
            const msg = await applyBlacklist(myScripts[0].id, myScripts[0].name);
            const posted = await postConfiguredGuildMessage(interaction, msg);
            return interaction.editReply({
              content: posted ? "✅ Blacklist complete. The notice was sent to the configured whitelist channel." : msg
            }).catch(() => {});
          }

          // Private dropdown to pick which script
          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklist_pick:${targetUser.id}:${Buffer.from(reason).toString("base64url").slice(0, 45)}:${interaction.guildId}`)
            .setPlaceholder("Select a script to blacklist from...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script to blacklist <@${targetUser.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist user." }).catch(() => {});
        }
      }

      if (commandName === "blacklistrole") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("blacklistrole")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const role = interaction.options.getRole("role");
          const checkedRole = validateRoleOption(interaction, role);
          if (!checkedRole.ok) return interaction.editReply({ content: checkedRole.error }).catch(() => {});
          const reason = interaction.options.getString("reason") || "No reason provided";

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const myScripts = guildScripts.map(entry => entry.script);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const bl = readBlacklist();
            if (bl.some(b => b.type === "role" && String(b.roleId) === String(role.id) && String(b.scriptId || "") === String(scriptId))) {
              return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
            }
            bl.push({
              type: "role",
              roleId: String(role.id),
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            await writeBlacklist(bl);
            const revoked = await revokeRoleScriptKeys(interaction.guild, role.id, scriptId);
            return interaction.editReply({
              content: `🚫 **<@&${role.id}> has been blacklisted from script **${myScripts[0].name}**!**\n${revoked.removed} existing key(s) revoked for ${revoked.members} member(s) with this role.${revoked.fetchFailed ? " Full member fetch failed; only cached members were checked. Enable Server Members Intent for complete revocation." : ""}`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklistrole_select:${role.id}:${Buffer.from(reason).toString("base64url").slice(0, 35)}:${interaction.guildId}`)
            .setPlaceholder("Select a script...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to blacklist role <@&${role.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (commandName === "unblacklist") {
        if (!interaction.guild) return interaction.reply({ content: "❌ Use this command in a server.", ephemeral: true }).catch(() => {});
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const targetRole = interaction.options.getRole("role");
          if (!!targetUser === !!targetRole) {
            return interaction.editReply({ content: "❌ Select exactly one user or role to unblacklist." }).catch(() => {});
          }
          if (targetRole) {
            const checked = validateRoleOption(interaction, targetRole);
            if (!checked.ok) return interaction.editReply({ content: checked.error }).catch(() => {});
          }
          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          const currentGuildScriptIds = new Set(guildScripts.map(entry => String(entry.script.id)));
          if (currentGuildScriptIds.size === 0) {
            return interaction.editReply({ content: "❌ This server has no active script panels." }).catch(() => {});
          }

          const blacklist = readBlacklist();
          const matches = entry => {
            if (!entry.scriptId || !currentGuildScriptIds.has(String(entry.scriptId))) return false;
            if (targetUser) return entry.type !== "role" && String(entry.userId) === String(targetUser.id);
            return entry.type === "role" && String(entry.roleId) === String(targetRole.id);
          };
          const removed = blacklist.filter(matches).length;
          if (removed === 0) {
            const subject = targetUser ? `<@${targetUser.id}>` : `<@&${targetRole.id}>`;
            return interaction.editReply({ content: `ℹ️ ${subject} is not blacklisted from this server's scripts.` }).catch(() => {});
          }

          await writeBlacklist(blacklist.filter(entry => !matches(entry)));
          const subject = targetUser ? `<@${targetUser.id}>` : `<@&${targetRole.id}>`;
          return interaction.editReply({
            content: `✅ ${subject} has been unblacklisted from this server's scripts. (${removed} blacklist entr${removed === 1 ? "y" : "ies"} removed)`
          }).catch(() => {});
        } catch (err) {
          console.error("unblacklist error:", err);
          return interaction.editReply({ content: "❌ Failed to unblacklist the user." }).catch(() => {});
        }
      }


      if (commandName === "keydrop") {
        if (!interaction.guild) return interaction.reply({ content: "❌ Use this command in a server.", ephemeral: true }).catch(() => {});
        const type = interaction.options.getString("type", true);
        if (type !== "script") {
          return interaction.reply({ content: "❌ Only Script Access key drops are available here. Premium and Ultra keys come from the redeem page.", ephemeral: true }).catch(() => {});
        }
        const authorized = type === "script"
          ? hasPermission(interaction.member, interaction.guildId)
          : isOwnerId(interaction.user.id);
        if (!authorized) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const amount = interaction.options.getInteger("amount", true);
          const days = interaction.options.getInteger("days") ?? 0;
          const channel = interaction.options.getChannel("channel", true);
          if (!Number.isInteger(amount) || amount < 1 || amount > 50 || !Number.isInteger(days) || days < 0 || days > 3650) {
            return interaction.editReply({ content: "❌ Choose 1–50 keys and a duration from 0–3650 days." }).catch(() => {});
          }
          const channelError = await validateKeyDropChannel(interaction, channel);
          if (channelError) return interaction.editReply({ content: channelError }).catch(() => {});

          if (type !== "script") {
            const plan = type === "ultra" ? "ultra" : "premium";
            const planLabel = plan === "ultra" ? "Ultra Buyer" : "Buyer";
            const durationMs = days === 0 ? null : days * 86400000;
            const response = await axios.post(`${CONFIG.apiBase}/api/premiumkey/create`, {
              durationMs,
              amount,
              createdBy: interaction.user.id,
              plan,
              keyDropChannelId: String(channel.id),
              keyDropGuildId: String(interaction.guildId)
            }, { headers: internalHeaders, timeout: 8000 });
            const generated = Array.isArray(response.data?.keys) ? response.data.keys : [];
            if (generated.length !== amount) {
              return interaction.editReply({ content: "❌ The server did not return the requested Premium key count." }).catch(() => {});
            }
            const durationLabel = days === 0 ? "Lifetime" : `${days} day(s)`;
            return publishKeyDrop(interaction, {
              channel,
              keys: generated,
              label: planLabel,
              fileName: `keydrop-unsent-${plan}.txt`,
              messageForKey: key => `🎁 **${planLabel} key drop**\nKey: \`${key}\`\nDuration: ${durationLabel}\nRedeem at ${CONFIG.apiBase}/redeem`
            });
          }

          const guildScripts = await getPanelScriptsForGuild(interaction.guild);
          if (guildScripts.length === 0) {
            return interaction.editReply({ content: "❌ This server has no active script panels. A script owner must run /setpanel here first." }).catch(() => {});
          }
          const availableScripts = guildScripts.map(entry => entry.script);
          const select = new StringSelectMenuBuilder()
            .setCustomId(`keydrop_pick:${amount}:${days}:${channel.id}:${interaction.user.id}:${interaction.guildId}`)
            .setPlaceholder("Select a script configured in this server...")
            .addOptions(scriptSelectOptions(availableScripts));
          return interaction.editReply({
            content: `Select a script for **${amount}** access key(s). They will be posted publicly in <#${channel.id}>, one every 5 seconds. Duration: **${days === 0 ? "Lifetime" : `${days} day(s)}`}**.`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("keydrop setup failed:", describeAxiosError(err));
          return interaction.editReply({ content: "❌ Failed to prepare the key drop." }).catch(() => {});
        }
      }

      if (commandName === "turnbotoff") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ Owner only.", ephemeral: true }).catch(() => {});
        }
        if (isBotTurnedOff()) {
          return interaction.reply({ content: "The bot is already turned off.", ephemeral: true }).catch(() => {});
        }
        if (!writeBotState({ turnedOff: true, by: interaction.user.id, at: new Date().toISOString() })) {
          return interaction.reply({ content: "❌ Could not save the bot state. Try again.", ephemeral: true }).catch(() => {});
        }
        try { await interaction.client.user.setPresence({ activities: [], status: "invisible" }); } catch {}
        console.log(`⏻ Bot turned OFF by ${interaction.user.id}`);
        return interaction.reply({ content: "🔴 Bot turned off. I ignore everything until an owner runs /turnboton.", ephemeral: true }).catch(() => {});
      }

      if (commandName === "turnboton") {
        if (!isOwnerId(interaction.user.id)) {
          return interaction.reply({ content: "❌ Owner only.", ephemeral: true }).catch(() => {});
        }
        if (!isBotTurnedOff()) {
          return interaction.reply({ content: "The bot is already on.", ephemeral: true }).catch(() => {});
        }
        writeBotState({ turnedOff: false, by: interaction.user.id, at: new Date().toISOString() });
        try { await interaction.client.user.setPresence({ activities: [], status: "online" }); } catch {}
        console.log(`⏻ Bot turned ON by ${interaction.user.id}`);
        return interaction.reply({ content: "🟢 Bot is back on.", ephemeral: true }).catch(() => {});
      }

      if (commandName === "massgenkey") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const days = interaction.options.getInteger("days");
          const amount = interaction.options.getInteger("amount");
          if (!Number.isInteger(amount) || amount < 1 || amount > 500) {
            return interaction.editReply({ content: "❌ Choose between 1 and 500 keys." }).catch(() => {});
          }
          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server." }).catch(() => {});
          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const keys = readKeys().slice();
            const generated = [];
            const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
            for (let i = 0; i < amount; i++) {
              const key = generateKey();
              keys.push({ key, hwid: null, userId: null, username: null, scriptId, redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: interaction.user.id });
              generated.push(key);
            }
            await persistKeys(keys);
            const file = new AttachmentBuilder(Buffer.from(generated.join("\n") + "\n", "utf8"), { name: `the-lab-${amount}-keys.txt` });
            return interaction.editReply({ content: `✅ **${amount} key(s)** generated for **${myScripts[0].name}**. Your TXT file is attached below.`, files: [file] }).catch(() => {});
          }
          const select = new StringSelectMenuBuilder()
            .setCustomId(`massgenkey_select:${days}:${amount}:${interaction.user.id}:${interaction.guildId}`)
            .setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({ content: `Select a script to generate ${amount} key(s) for:`, components: [new ActionRowBuilder().addComponents(select)] }).catch(() => {});
        } catch (err) {
          console.error("massgenkey failed:", err);
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }

      if (commandName === "genkey") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const days = interaction.options.getInteger("days");
          const amount = interaction.options.getInteger("amount") || 1;
          if (amount > 50) return interaction.editReply({ content: "❌ Maximum 50 keys per generation." }).catch(() => {});

          const myScripts = await getOwnedPanelScriptsForGuild(interaction.guild, interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts with panels in this server." }).catch(() => {});

          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const keys = readKeys().slice();
            const generated = [];
            const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
            for (let i = 0; i < amount; i++) {
              const key = generateKey();
              keys.push({ key, hwid: null, userId: null, username: null, scriptId, redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: interaction.user.id });
              generated.push(key);
            }
            await persistKeys(keys);
            return interaction.editReply({
              content: `✅ **${amount} key(s)** generated for **${myScripts[0].name}**!\n\n${generated.map(k => `\`${k}\``).join("\n")}`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`genkey_select:${days}:${amount}:${interaction.user.id}:${interaction.guildId}`)
            .setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to generate ${amount} key(s) for:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }

      if (commandName === "revoke") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const key = interaction.options.getString("key");
          const targetUser = interaction.options.getUser("user");
          if (!key && !targetUser) return interaction.editReply({ content: "❌ Provide a key or user to revoke!" }).catch(() => {});

          const guildEntries = await getPanelScriptsForGuild(interaction.guild);
          const guildScriptIds = new Set(guildEntries.map(entry => String(entry.script.id)));
          if (guildScriptIds.size === 0) return interaction.editReply({ content: "❌ This server has no active script panels." }).catch(() => {});
          const keys = readKeys();
          let removed = 0;

          if (key) {
            const matching = keys.find(k => String(k.key || "").toLowerCase() === key.toLowerCase().trim());
            if (!matching || !guildScriptIds.has(String(matching.scriptId))) {
              return interaction.editReply({ content: "❌ Key not found among this server's scripts." }).catch(() => {});
            }
            const newKeys = keys.filter(k => k !== matching);
            removed = keys.length - newKeys.length;
            await persistKeys(newKeys);
          } else {
            const newKeys = keys.filter(k => !(String(k.userId) === String(targetUser.id) && guildScriptIds.has(String(k.scriptId))));
            removed = keys.length - newKeys.length;
            await persistKeys(newKeys);
          }

          return interaction.editReply({ content: `✅ Successfully revoked ${removed} key(s)!` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to revoke." }).catch(() => {});
        }
      }

      if (commandName === "resethwid") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const rawRole = interaction.options.getRole("role");
          if ((targetUser && rawRole) || (!targetUser && !rawRole)) {
            return interaction.editReply({ content: "❌ Select either a user or a role, not both." }).catch(() => {});
          }

          let targetIds = new Set();
          let targetLabel = "the selected users";
          if (targetUser) {
            targetIds.add(String(targetUser.id));
            targetLabel = `<@${targetUser.id}>`;
          } else {
            const checked = validateRoleOption(interaction, rawRole);
            if (!checked.ok) return interaction.editReply({ content: checked.error }).catch(() => {});
            await interaction.guild.members.fetch().catch(() => {});
            for (const member of checked.role.members.values()) {
              if (!member.user.bot) targetIds.add(String(member.id));
            }
            targetLabel = `members of **${checked.role.name}**`;
          }

          const keys = readKeys();
          let matchingKeys = 0;
          let resetCount = 0;
          const updatedKeys = keys.map(k => {
            if (targetIds.has(String(k.userId))) {
              matchingKeys++;
              if (k.hwid) {
                resetCount++;
                return { ...k, hwid: null, lastHwidReset: new Date().toISOString() };
              }
            }
            return k;
          });

          if (matchingKeys === 0) return interaction.editReply({ content: `❌ No keys were found for ${targetLabel}.` }).catch(() => {});
          if (resetCount === 0) return interaction.editReply({ content: `ℹ️ No HWIDs are currently registered for ${targetLabel}.` }).catch(() => {});
          await persistKeys(updatedKeys);
          return interaction.editReply({ content: `✅ HWID reset for ${targetLabel}! (${resetCount} key(s), ${targetIds.size} member(s) checked)` }).catch(() => {});
        } catch (err) {
          console.error("resethwid failed:", err);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (commandName === "listkeys") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const keys = readKeys();
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const scriptMap = {};
          myScripts.forEach(s => { scriptMap[s.id] = s.name; });

          const myKeys = keys.filter(k => k.createdBy === interaction.user.id);
          if (myKeys.length === 0) return interaction.editReply({ content: "📭 You haven't generated any keys yet." }).catch(() => {});

          let list = "🔑 **YOUR GENERATED KEYS**\n\n";
          let used = 0, unused = 0;

          myKeys.sort((a, b) => (scriptMap[a.scriptId] || "").localeCompare(scriptMap[b.scriptId] || ""))
            .slice(0, 25).forEach(k => {
              const scriptName = scriptMap[k.scriptId] || "❓ Script deleted";
              if (k.userId) used++; else unused++;
              list += `**${scriptName}**\n`;
              list += `  • Key: \`${k.key}\`\n`;
              list += `  • Status: ${k.userId ? `✅ Used by <@${k.userId}>` : "⏳ Unused"}\n`;
              list += `  • HWID: ${k.hwid ? "🔒 Bound" : "🔓 Free"}\n`;
              list += `  • Expiry: ${k.expiry ? new Date(k.expiry).toLocaleDateString() : "♾️ Lifetime"}\n\n`;
            });

          list += `📊 **Total**: ${myKeys.length} | Used: ${used} | Unused: ${unused}`;
          if (list.length > 2000) list = list.slice(0, 1990) + "\n... (truncated)";

          return interaction.editReply({ content: list }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to list keys." }).catch(() => {});
        }
      }

      if (commandName === "userinfo") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const member = await interaction.guild.members.fetch(targetUser.id);
          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(targetUser.id));
          const cfg = readConfig()[interaction.guildId] || {};
          const hasBuyerRole = member.roles.cache.some(r => {
            const buyerRoles = Object.values(cfg.buyerRoles || {});
            return buyerRoles.includes(r.id) || r.id === cfg.buyerRole;
          });

          const userIsPrem = await checkPremium(targetUser.id);

          const embed = new EmbedBuilder()
            .setTitle(`👤 User Info: ${targetUser.username}`)
            .setThumbnail(targetUser.displayAvatarURL())
            .setColor(0xFFD700)
            .addFields(
              { name: "📛 User", value: `<@${targetUser.id}>`, inline: true },
              { name: "🆔 ID", value: targetUser.id, inline: true },
              { name: "🚫 Blacklist", value: isBlacklisted(targetUser.id) ? "❌ Yes" : "✅ No", inline: true },
              { name: "👑 Premium", value: userIsPrem ? "✅ Yes" : "🆓 Free", inline: true },
              { name: "🎭 Buyer Role", value: hasBuyerRole ? "✅ Has" : "❌ Doesn't have", inline: true },
              { name: "🔑 Key Count", value: String(userKeys.length), inline: true },
              { name: "🖥️ HWID", value: userKeys.some(k => k.hwid) ? "🔒 Bound" : "🔓 Not bound", inline: true }
            )
            .setFooter({ text: "VALUTMOR ✦" })
            .setTimestamp();

          return interaction.editReply({ embeds: [embed] }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to get user info." }).catch(() => {});
        }
      }
    }

    // Safety net: a panel button that matched nothing above must never fail silently
    if (interaction.isButton() && !interaction.replied && !interaction.deferred) {
      console.warn(`[interaction] Unhandled button id=${interaction.customId} guild=${interaction.guildId}`);
      return interaction.reply({ content: "❌ This panel button is not recognized. Ask the owner to run /setpanel again.", ephemeral: true }).catch(() => {});
    }

  } catch (err) {
    console.error("❌ Unhandled interaction error:", err);
    try {
      if (interaction.deferred) await interaction.editReply({ content: "❌ An error occurred. Please try again later." });
      else if (!interaction.replied) await interaction.reply({ content: "❌ An error occurred. Please try again later.", ephemeral: true });
    } catch {}
  }
}

process.on("unhandledRejection", (error) => {
  console.error("❌ Unhandled rejection:", error);
});

// ==================== START ALL BOTS ====================
async function startAllBots() {
  console.log(`🚀 Starting ${BOTS.length} bot(s)...`);
  console.log(`📦 Loading shared data from server (PostgreSQL) before login...`);
  await initStoreFromServer();
  if (!storeHydrated) {
    throw new Error("Shared data could not be loaded; refusing to start before the database is ready.");
  }
  // Soft refresh cache periodically (does not wipe — only replaces after successful pull)
  setInterval(async () => {
    if (!storeHydrated) {
      await initStoreFromServer();
      return;
    }
    try {
      for (const name of ["keys", "botconfig", "blacklist", "premium", "hwid_cooldowns"]) {
        const data = await pullStore(name);
        if (name === "keys" && Array.isArray(data)) {
          storeCache.keys = data.map((k) => ({
            ...k,
            key: String(k.key || "").toLowerCase().trim(),
            scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
            userId: k.userId != null ? String(k.userId) : k.userId,
          }));
        } else if (data != null) {
          storeCache[name] = data;
        }
      }
    } catch (e) {
      console.warn("Periodic store refresh failed:", e.message);
    }
  }, 5 * 60 * 1000);

  for (const botConfig of BOTS) {
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
    });
    clients.push(client);
    attachClientHandlers(client, botConfig);

    // Attach the big interactionCreate handler (defined below in original code)
    // We re-bind it after the handler is defined by moving the listener registration here is hard;
    // so we will register it right after the original client.on("interactionCreate"...) is replaced.
    client.login(botConfig.token).catch(err => {
      console.error(`❌ [${botConfig.name}] Login failed:`, err.message);
    });
  }
}

// Note: interactionCreate is still attached later; we will fix that next.
startAllBots().catch((err) => {
  console.error("❌ Fatal bot startup error:", err.message || err);
  process.exitCode = 1;
});
