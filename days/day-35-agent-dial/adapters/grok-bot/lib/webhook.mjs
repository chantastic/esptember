// Grok Bot routine webhook delivery and append-only inbox logging.
// Preserves bot-device's delivery semantics: single try, hourly wake budget,
// Authorization: Bearer + optional X-Automation-Key, and always logs to inbox.jsonl.
import fs from "node:fs";
import { ensureHome, isWebhookConfigured } from "./config.mjs";

export async function postWebhook(w, record, fetchImpl = fetch) {
  const headers = {
    "content-type": "application/json",
    "user-agent": "agent-dial-grok-bot/1",
  };
  headers[w.auth_header || "Authorization"] = w.auth_scheme ? `${w.auth_scheme} ${w.key}` : w.key;
  if (w.x_automation_key) headers["X-Automation-Key"] = w.key;
  try {
    const r = await fetchImpl(w.url, {
      method: "POST",
      headers,
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(w.timeout_ms || 8000),
    });
    return r.ok ? "webhook" : `failed_http_${r.status}`;
  } catch (e) {
    return `failed_${e?.name === "TimeoutError" ? "timeout" : "network"}`;
  }
}

export async function deliverEvent(record, {
  cfg,
  state,
  paths,
  saveState = () => {},
  fetchImpl = fetch,
  now = () => Date.now(),
  log = () => {},
}) {
  ensureHome(paths);
  let delivered;
  if (!cfg.wake_kinds.includes(record.kind)) {
    delivered = "logged";
  } else if (!isWebhookConfigured(cfg)) {
    delivered = "no_webhook";
  } else {
    const t = now();
    const hourAgo = t - 3_600_000;
    state.wakes = (state.wakes || []).filter((ts) => ts > hourAgo);
    if (state.wakes.length >= (cfg.max_wakes_per_hour ?? 20)) {
      delivered = "rate_limited";
    } else {
      state.wakes.push(t);
      saveState();
      delivered = await postWebhook(cfg.webhook, record, fetchImpl);
    }
  }
  const entry = { ...record, delivered };
  fs.appendFileSync(paths.inboxPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  try { fs.chmodSync(paths.inboxPath, 0o600); } catch {}
  log("event", record.kind, record.eid, record.message_id ?? "-", "->", delivered);
  return { delivered, entry };
}
