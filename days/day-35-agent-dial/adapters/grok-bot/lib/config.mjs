// Shared paths, config loading, and helpers for the Day 35 Grok Bot adapter.
// Zero runtime dependencies; secrets stay in ~/.agent-dial/grok-bot/config.json (mode 0600).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HARNESS = "grok-bot";
export const STATES = ["idle", "thinking", "working", "waiting", "blocked", "done", "offline"];
export const STATE_ALIASES = { tool: "working", error: "blocked" };

export const DEFAULT_CONFIG = {
  agent_id: "ford",
  agent_name: "Ford",
  webhook: {
    url: "",                       // Grok Bot routine "POST to" URL
    key: "",                       // routine sender key (secret; never logged or printed)
    auth_header: "Authorization",  // documented: Authorization: Bearer <key>
    auth_scheme: "Bearer",
    x_automation_key: true,        // also send X-Automation-Key for compatibility
    timeout_ms: 8000,
  },
  // Device events that wake the Grok Bot routine when a webhook is configured.
  wake_kinds: ["reply", "voice", "stop"],
  max_wakes_per_hour: 20,
  // When false and no webhook is configured, the adapter stays dormant: it declares only
  // ["answer"] (logged to inbox.jsonl) so the dial hides Voice and refuses Stop rather than
  // pretending to wake a deleted routine. Set true to test voice/stop into inbox.jsonl offline.
  inbox_only: false,
  stt: {
    engine: "whisper-cpp",          // whisper-cpp | command | none
    model: "large-v3-turbo-q5_0",   // name in models/ (ggml-<name>.bin) or absolute path
    language: "en",
    threads: 4,
    whisper_bin: "",                // default: Homebrew whisper-cli or PATH
    command: [],                    // engine "command": ["/path/tool", "{wav}", "{lang}"]
    timeout_ms: 60000,
  },
};

export function resolvePaths(env = process.env) {
  const dialHome = env.AGENT_DIAL_HOME || path.join(os.homedir(), ".agent-dial");
  const home = env.AGENT_DIAL_GROK_HOME || env.BOT_DEVICE_HOME || path.join(dialHome, "grok-bot");
  return {
    dialHome,
    hubSocket: env.AGENT_DIAL_SOCKET || path.join(dialHome, "hub.sock"),
    deviceRecord: path.join(dialHome, "device.json"),
    home,
    configPath: path.join(home, "config.json"),
    statePath: path.join(home, "state.json"),
    inboxPath: path.join(home, "inbox.jsonl"),
    queuePath: path.join(home, "queue.jsonl"),
    socketPath: env.AGENT_DIAL_GROK_SOCKET || path.join(home, "adapter.sock"),
    pidPath: path.join(home, "adapter.pid"),
    logPath: path.join(home, "adapter.log"),
    modelsDir: path.join(home, "models"),
    legacyModelsDir: path.join(os.homedir(), ".bot-device", "models"),
  };
}

export function ensureHome(paths = resolvePaths()) {
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(paths.home, 0o700); } catch {}
  return paths;
}

export function loadConfig(paths = resolvePaths(), env = process.env) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(paths.configPath, "utf8")); } catch {}
  const cfg = {
    ...DEFAULT_CONFIG,
    ...file,
    webhook: { ...DEFAULT_CONFIG.webhook, ...(file.webhook || {}) },
    stt: { ...DEFAULT_CONFIG.stt, ...(file.stt || {}) },
    wake_kinds: Array.isArray(file.wake_kinds) ? [...file.wake_kinds] : [...DEFAULT_CONFIG.wake_kinds],
  };
  if (env.AGENT_DIAL_GROK_AGENT_ID) cfg.agent_id = env.AGENT_DIAL_GROK_AGENT_ID;
  if (env.AGENT_DIAL_GROK_AGENT_NAME) cfg.agent_name = env.AGENT_DIAL_GROK_AGENT_NAME;
  if (env.AGENT_DIAL_GROK_WEBHOOK_URL) cfg.webhook.url = env.AGENT_DIAL_GROK_WEBHOOK_URL;
  else if (env.BOT_DEVICE_WEBHOOK_URL) cfg.webhook.url = env.BOT_DEVICE_WEBHOOK_URL;
  if (env.AGENT_DIAL_GROK_WEBHOOK_KEY) cfg.webhook.key = env.AGENT_DIAL_GROK_WEBHOOK_KEY;
  else if (env.BOT_DEVICE_WEBHOOK_KEY) cfg.webhook.key = env.BOT_DEVICE_WEBHOOK_KEY;
  if (env.AGENT_DIAL_GROK_INBOX_ONLY === "1" || env.AGENT_DIAL_GROK_INBOX_ONLY === "true") cfg.inbox_only = true;
  else if (env.AGENT_DIAL_GROK_INBOX_ONLY === "0" || env.AGENT_DIAL_GROK_INBOX_ONLY === "false") cfg.inbox_only = false;
  if (env.AGENT_DIAL_STT_ENGINE) cfg.stt.engine = env.AGENT_DIAL_STT_ENGINE;
  else if (env.BOT_DEVICE_STT_ENGINE) cfg.stt.engine = env.BOT_DEVICE_STT_ENGINE;
  if (env.AGENT_DIAL_STT_MODEL) cfg.stt.model = env.AGENT_DIAL_STT_MODEL;
  else if (env.BOT_DEVICE_STT_MODEL) cfg.stt.model = env.BOT_DEVICE_STT_MODEL;
  return cfg;
}

export function isWebhookConfigured(cfg) {
  return Boolean(cfg?.webhook?.url && cfg?.webhook?.key);
}

// Per Day 35 SPEC: declare only capabilities the active configuration can keep.
// When dormant (no webhook), keep `answer` so `ford ask` -> `ford inbox` works locally,
// while hiding Voice (`prompt`) and refusing Stop (`stop`) on the dial.
export function declaredCaps(cfg) {
  if (isWebhookConfigured(cfg) || cfg?.inbox_only) return ["answer", "prompt", "stop"];
  return ["answer"];
}

// Prefix session id with `grok-bot:` and keep the tail if it would exceed 47 chars (SPEC).
export function sessionId(cfg) {
  const prefix = `${HARNESS}:`;
  const raw = String(cfg?.agent_id || "ford").replace(/[^!-~]/g, "").replace(/\s+/g, "-") || "ford";
  const maxSuffix = 47 - prefix.length;
  return prefix + (raw.length > maxSuffix ? raw.slice(-maxSuffix) : raw);
}

export function normalizeState(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (STATES.includes(s)) return s;
  if (s in STATE_ALIASES) return STATE_ALIASES[s];
  return null;
}

// Strip control characters and cap by Unicode codepoint count.
export function clean(s, maxLen) {
  const stripped = String(s ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (maxLen == null) return stripped;
  const chars = Array.from(stripped);
  return chars.length > maxLen ? chars.slice(0, maxLen).join("") : stripped;
}

export function loadDeviceRecord(paths = resolvePaths()) {
  try {
    const rec = JSON.parse(fs.readFileSync(paths.deviceRecord, "utf8"));
    if (rec && rec.token && (rec.ip || rec.host) && rec.port) return rec;
  } catch {}
  return null;
}
