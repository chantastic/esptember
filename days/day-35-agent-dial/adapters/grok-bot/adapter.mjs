#!/usr/bin/env node
// Day 35 Grok Bot adapter daemon.
//
// Bridges one-shot Grok Bot CLI calls (bin/ford) and asynchronous Grok Bot webhook wakes
// onto Agent Dial's hub (~/.agent-dial/hub.sock) or direct Wi-Fi (/v1/exchange).
//
//   Ford (shell) -> bin/ford -> ~/.agent-dial/grok-bot/adapter.sock -> adapter -> Agent Dial hub -> Stopwatch
//   Stopwatch -> hub (answer | turn.send | turn.stop) -> adapter -> POST webhook (wakes Ford) + inbox.jsonl
//
// Zero external dependencies. Dormant by default when no webhook is configured.
import fs from "node:fs";
import net from "node:net";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HARNESS,
  resolvePaths,
  ensureHome,
  loadConfig,
  isWebhookConfigured,
  declaredCaps,
  sessionId,
  normalizeState,
  clean,
  loadDeviceRecord,
} from "./lib/config.mjs";
import { redact, formatOutgoing } from "./lib/redact.mjs";
import { deliverEvent } from "./lib/webhook.mjs";
import { transcribe } from "./lib/stt.mjs";

export function createAdapter({
  env = process.env,
  fetchImpl = fetch,
  now = () => Date.now(),
  reconnectMs = 5000,
  wifiActivePollMs = 1000,
  wifiIdlePollMs = 5000,
} = {}) {
  const paths = ensureHome(resolvePaths(env));
  const clientId = `grok-bot-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  let eventSeq = 0;

  let logStream = null;
  function log(...parts) {
    if (!logStream) return;
    logStream.write(`${new Date(now()).toISOString()} ${parts.join(" ")}\n`);
  }

  // ---- persistent state ----
  let state = {
    status: { state: "idle", detail: "", ts: now() },
    pending: [],
    seenRequestIds: [],
    wakes: [],
  };
  try {
    const loaded = JSON.parse(fs.readFileSync(paths.statePath, "utf8"));
    state = { ...state, ...loaded };
  } catch {}

  let saveTimer = null;
  function saveStateNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    ensureHome(paths);
    const tmp = `${paths.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, paths.statePath);
  }
  function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { saveStateNow(); } catch {}
    }, 50);
  }

  // ---- transport state (hub socket first, direct Wi-Fi fallback) ----
  let closed = false;
  let hubSock = null;
  let transport = "disconnected"; // "hub" | "wifi" | "disconnected"
  let reconnectTimer = null;
  let wifiTimer = null;
  let wifiInFlight = false;
  let wifiQueue = [];
  let wifiRegistered = false;
  let lastHelloSig = "";
  let sessionActive = false;

  const askWaiters = new Map(); // requestId -> Set<{ resolve, timer }>

  function newQuestionId() {
    return "m" + now().toString(36) + crypto.randomBytes(2).toString("hex");
  }
  function newEid() {
    return `e${now()}-${++eventSeq}`;
  }

  function currentConfig() {
    return loadConfig(paths, env);
  }

  function helloMessage(cfg, { direct = false } = {}) {
    const msg = {
      t: "hello",
      id: sessionId(cfg),
      name: clean(cfg.agent_name || "Ford", 39) || "Ford",
      harness: HARNESS,
      caps: declaredCaps(cfg),
    };
    if (direct) msg.ttl = 30;
    return msg;
  }

  function sendToDial(msg) {
    if (hubSock && !hubSock.destroyed) {
      hubSock.write(JSON.stringify(msg) + "\n");
      return true;
    }
    if (transport === "wifi") {
      wifiQueue.push(msg);
      scheduleWifiPoll(10);
      return true;
    }
    return false;
  }

  function ensureHello(cfg, { force = false } = {}) {
    const direct = transport === "wifi";
    const msg = helloMessage(cfg, { direct });
    const sig = JSON.stringify([msg.id, msg.name, msg.caps, direct]);
    if (!force && sessionActive && sig === lastHelloSig) return false;
    if (!sendToDial(msg)) return false;
    lastHelloSig = sig;
    sessionActive = true;
    return true;
  }

  function questionFrame(cfg, item) {
    return {
      t: "question",
      id: sessionId(cfg),
      requestId: item.id,
      questions: [{
        key: "choice",
        q: clean(redact(item.text), 199),
        multi: Boolean(item.multi),
        options: item.choices.slice(0, 6).map((c) => clean(redact(c), 79)),
      }],
    };
  }

  function resyncDial() {
    const cfg = currentConfig();
    if (state.status.state === "offline" && state.pending.length === 0) return;
    ensureHello(cfg, { force: true });
    if (state.status.state === "working" || state.status.state === "thinking") {
      const detail = formatOutgoing("activity", state.status.detail || state.status.state, {
        fallback: state.status.state,
        env,
      });
      sendToDial({ t: "turn.started", id: sessionId(cfg), text: clean(detail, 60) });
    }
    for (const item of state.pending) {
      sendToDial(questionFrame(cfg, item));
    }
  }

  // ---- hub socket link ----
  function scheduleReconnect(delay = reconnectMs) {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectTransport();
    }, delay);
  }

  function connectTransport() {
    if (closed || hubSock) return;
    if (fs.existsSync(paths.hubSocket)) {
      const s = net.createConnection(paths.hubSocket);
      s.setEncoding("utf8");
      let buf = "";
      s.on("connect", () => {
        if (closed) { s.destroy(); return; }
        clearTimeout(wifiTimer);
        wifiTimer = null;
        wifiRegistered = false;
        wifiQueue = [];
        hubSock = s;
        transport = "hub";
        lastHelloSig = "";
        log("connected to hub", paths.hubSocket);
        resyncDial();
      });
      s.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            handleDialCommand(JSON.parse(line));
          } catch {
            log("ignored malformed hub line");
          }
        }
        if (buf.length > 65536) buf = "";
      });
      s.on("close", () => {
        if (hubSock === s) {
          hubSock = null;
          transport = "disconnected";
          sessionActive = false;
          log("hub disconnected");
        }
        scheduleReconnect();
      });
      s.on("error", () => {
        if (hubSock === s) {
          hubSock = null;
          transport = "disconnected";
          sessionActive = false;
        }
        // Hub socket missing or refusing: try direct Wi-Fi if paired.
        tryDirectWifi();
        scheduleReconnect();
      });
      return;
    }
    tryDirectWifi();
    scheduleReconnect();
  }

  // ---- direct Wi-Fi fallback (/v1/exchange) ----
  function isBusy() {
    return state.pending.length > 0 || state.status.state === "working" || state.status.state === "thinking";
  }

  function scheduleWifiPoll(delay) {
    if (closed || hubSock || wifiTimer) return;
    wifiTimer = setTimeout(() => {
      wifiTimer = null;
      pollWifi();
    }, delay);
  }

  function tryDirectWifi() {
    if (closed || hubSock) return;
    const rec = loadDeviceRecord(paths);
    if (!rec) {
      if (transport === "wifi") {
        transport = "disconnected";
        wifiRegistered = false;
      }
      return;
    }
    scheduleWifiPoll(0);
  }

  async function pollWifi() {
    if (closed || hubSock || wifiInFlight) return;
    // Prefer the hub if it appeared since the last poll.
    if (fs.existsSync(paths.hubSocket)) {
      connectTransport();
      return;
    }
    const rec = loadDeviceRecord(paths);
    if (!rec) {
      transport = "disconnected";
      wifiRegistered = false;
      return;
    }
    wifiInFlight = true;
    const messages = wifiQueue.splice(0, wifiQueue.length);
    const cfg = currentConfig();
    if (!wifiRegistered && !(state.status.state === "offline" && state.pending.length === 0)) {
      messages.unshift(helloMessage(cfg, { direct: true }));
      if (state.status.state === "working" || state.status.state === "thinking") {
        const detail = formatOutgoing("activity", state.status.detail || state.status.state, {
          fallback: state.status.state,
          env,
        });
        messages.push({ t: "turn.started", id: sessionId(cfg), text: clean(detail, 60) });
      }
      for (const item of state.pending) messages.push(questionFrame(cfg, item));
    }
    const url = `http://${rec.ip || rec.host}:${rec.port}/v1/exchange`;
    try {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rec.token}`,
        },
        body: JSON.stringify({ client: clientId, messages }),
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json();
      transport = "wifi";
      wifiRegistered = true;
      sessionActive = true;
      lastHelloSig = JSON.stringify([sessionId(cfg), clean(cfg.agent_name || "Ford", 39) || "Ford", declaredCaps(cfg), true]);
      if (Array.isArray(body?.commands)) {
        for (const cmd of body.commands) await handleDialCommand(cmd);
      }
    } catch {
      transport = "disconnected";
      wifiRegistered = false;
      // Re-queue unsent non-hello messages up to a small cap.
      const keep = messages.filter((m) => m.t !== "hello");
      if (keep.length) wifiQueue = [...keep, ...wifiQueue].slice(-16);
    } finally {
      wifiInFlight = false;
      if (!closed && !hubSock) {
        scheduleWifiPoll(isBusy() ? wifiActivePollMs : wifiIdlePollMs);
      }
    }
  }

  // ---- dial -> Grok Bot (webhook + inbox) ----
  function resolveWaiters(requestId, payload) {
    const set = askWaiters.get(requestId);
    if (!set) return;
    askWaiters.delete(requestId);
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve(payload);
    }
  }

  async function handleDialCommand(msg) {
    if (!msg || typeof msg.t !== "string") return;
    const cfg = currentConfig();
    const sid = sessionId(cfg);
    if (msg.id && msg.id !== sid) return;

    if (msg.t === "answer") {
      const requestId = clean(msg.requestId, 79);
      if (requestId && state.seenRequestIds.includes(requestId)) return;
      if (requestId) state.seenRequestIds = [...state.seenRequestIds, requestId].slice(-200);

      const original = requestId ? state.pending.find((p) => p.id === requestId) : null;
      if (requestId) state.pending = state.pending.filter((p) => p.id !== requestId);

      const rawAnswers = msg.answers && typeof msg.answers === "object" ? msg.answers : {};
      const answers = {};
      for (const [k, v] of Object.entries(rawAnswers)) {
        if (typeof v === "string") answers[clean(k, 79)] = clean(v, 280);
      }
      const chosen = typeof answers.choice === "string"
        ? answers.choice
        : (Object.values(answers)[0] ?? "");

      const record = {
        source: "agent-dial",
        v: 1,
        harness: HARNESS,
        agent: cfg.agent_id,
        session: sid,
        kind: "reply",
        eid: newEid(),
        message_id: requestId || null,
        question: original?.text ?? null,
        choices: original?.choices ?? null,
        text: chosen,
        answers,
        ts: new Date(now()).toISOString(),
      };
      saveState();
      const { delivered } = await deliverEvent(record, {
        cfg, state, paths, saveState, fetchImpl, now, log,
      });
      resolveWaiters(requestId, { ok: true, id: requestId, text: chosen, answers, delivered });
      ensureHello(cfg);
      return;
    }

    if (msg.t === "turn.send") {
      const transcript = clean(msg.text, 1000);
      if (!transcript) return;
      const record = {
        source: "agent-dial",
        v: 1,
        harness: HARNESS,
        agent: cfg.agent_id,
        session: sid,
        kind: "voice",
        eid: newEid(),
        message_id: null,
        question: null,
        choices: null,
        text: transcript,
        transcript,
        ts: new Date(now()).toISOString(),
      };
      const { delivered } = await deliverEvent(record, {
        cfg, state, paths, saveState, fetchImpl, now, log,
      });
      // Resolve the dial's voice routing sparkles immediately (SPEC: sparkles wait for turn.started).
      if (delivered === "webhook") {
        state.status = { state: "working", detail: transcript.slice(0, 80), ts: now() };
        saveState();
        const line = clean(formatOutgoing("activity", transcript, { fallback: "Voice note", env }), 60);
        sendToDial({ t: "turn.started", id: sid, text: line });
      } else if (delivered === "no_webhook") {
        sendToDial({ t: "turn.started", id: sid, text: "Saved to inbox" });
        sendToDial({ t: "summary", id: sid, text: "Saved to inbox (no webhook)", quiet: true });
      } else if (delivered === "rate_limited") {
        sendToDial({ t: "turn.error", id: sid, message: "Webhook rate limit reached" });
      } else {
        sendToDial({ t: "turn.error", id: sid, message: "Webhook delivery failed" });
      }
      ensureHello(cfg);
      return;
    }

    if (msg.t === "turn.stop") {
      state.status = { state: "idle", detail: "", ts: now() };
      saveState();
      const record = {
        source: "agent-dial",
        v: 1,
        harness: HARNESS,
        agent: cfg.agent_id,
        session: sid,
        kind: "stop",
        eid: newEid(),
        message_id: null,
        question: null,
        choices: null,
        text: "Stop",
        ts: new Date(now()).toISOString(),
      };
      await deliverEvent(record, {
        cfg, state, paths, saveState, fetchImpl, now, log,
      });
      ensureHello(cfg);
    }
  }

  // ---- Ford CLI -> dial ----
  function apply(msg, reply) {
    const cfg = currentConfig();
    const sid = sessionId(cfg);

    switch (msg?.t) {
      case "status": {
        const st = normalizeState(msg.state);
        if (!st) return reply({ ok: false, error: `invalid state: ${clean(msg.state, 20)}` });
        const detail = clean(msg.detail, 160);
        state.status = { state: st, detail, ts: now() };
        saveState();
        if (st === "offline") {
          const delivered = sendToDial({ t: "bye", id: sid });
          sessionActive = false;
          lastHelloSig = "";
          return reply({ ok: true, state: st, delivered, transport });
        }
        ensureHello(cfg);
        let delivered = false;
        if (st === "working" || st === "thinking") {
          const line = clean(formatOutgoing("activity", detail || st, { fallback: st, env }), 60);
          delivered = sendToDial({ t: "turn.started", id: sid, text: line });
        } else if (st === "blocked") {
          const message = clean(formatOutgoing("error", detail || "Blocked", { fallback: "Blocked", env }), 160);
          delivered = sendToDial({ t: "turn.error", id: sid, message });
        } else if ((st === "done" || st === "waiting") && detail) {
          const text = clean(formatOutgoing("summary", detail, { env }), 160);
          delivered = sendToDial({ t: "summary", id: sid, text, quiet: false });
        } else {
          delivered = sendToDial({ t: "turn.done", id: sid });
        }
        return reply({ ok: true, state: st, delivered, transport });
      }

      case "say": {
        const rawText = clean(msg.text, 500);
        if (!rawText) return reply({ ok: false, error: "text required" });
        ensureHello(cfg);
        const text = clean(formatOutgoing("summary", rawText, { env }), 160);
        const quiet = Boolean(msg.quiet && !msg.urgent);
        const delivered = sendToDial({ t: "summary", id: sid, text, quiet });
        return reply({ ok: true, delivered, transport });
      }

      case "ask": {
        const rawText = clean(msg.text, 280);
        if (!rawText) return reply({ ok: false, error: "question text required" });
        const choices = (Array.isArray(msg.choices) ? msg.choices : [])
          .map((c) => clean(c, 79))
          .filter(Boolean)
          .slice(0, 6);
        if (!choices.length) return reply({ ok: false, error: "at least one choice required" });
        const id = /^[A-Za-z0-9_:-]{1,79}$/.test(msg.id ?? "") ? msg.id : newQuestionId();
        const item = {
          id,
          text: rawText,
          choices,
          multi: Boolean(msg.multi),
          urgent: Boolean(msg.urgent),
          ts: new Date(now()).toISOString(),
        };
        state.pending = [...state.pending.filter((p) => p.id !== id), item].slice(-8);
        state.seenRequestIds = state.seenRequestIds.filter((seen) => seen !== id);
        saveState();
        ensureHello(cfg);
        const delivered = sendToDial(questionFrame(cfg, item));
        const waitMs = Number(msg.wait_ms || 0);
        if (waitMs > 0) {
          let set = askWaiters.get(id);
          if (!set) { set = new Set(); askWaiters.set(id, set); }
          const entry = {
            resolve: (result) => reply(result),
            timer: setTimeout(() => {
              set.delete(entry);
              if (set.size === 0) askWaiters.delete(id);
              reply({ ok: false, id, error: "timed out waiting for answer" });
            }, waitMs),
          };
          set.add(entry);
          return;
        }
        return reply({ ok: true, id, delivered, transport });
      }

      case "unsay": {
        const id = clean(msg.id, 79);
        if (!id) return reply({ ok: false, error: "id required" });
        state.pending = state.pending.filter((p) => p.id !== id);
        saveState();
        resolveWaiters(id, { ok: false, id, error: "withdrawn" });
        const delivered = sendToDial({ t: "question.close", id: sid, requestId: id });
        return reply({ ok: true, id, delivered, transport });
      }

      case "clear": {
        const ids = state.pending.map((p) => p.id);
        state.pending = [];
        saveState();
        for (const id of ids) {
          resolveWaiters(id, { ok: false, id, error: "cleared" });
          sendToDial({ t: "question.close", id: sid, requestId: id });
        }
        return reply({ ok: true, cleared: ids.length, transport });
      }

      case "reload": {
        const refreshed = ensureHello(cfg, { force: true });
        return reply({
          ok: true,
          reloaded: refreshed,
          caps: declaredCaps(cfg),
          dormant: !isWebhookConfigured(cfg),
          webhook: isWebhookConfigured(cfg) ? "configured" : "not configured",
          transport,
        });
      }

      case "info": {
        const hourAgo = now() - 3_600_000;
        return reply({
          ok: true,
          pid: process.pid,
          harness: HARNESS,
          session: sid,
          name: clean(cfg.agent_name || "Ford", 39) || "Ford",
          transport,
          caps: declaredCaps(cfg),
          dormant: !isWebhookConfigured(cfg),
          inbox_only: Boolean(cfg.inbox_only),
          webhook: isWebhookConfigured(cfg) ? "configured" : "not configured",
          status: state.status,
          pending: state.pending.map(({ id, text, choices, multi }) => ({ id, text, choices, multi })),
          wakes_last_hour: (state.wakes || []).filter((t) => t > hourAgo).length,
          max_wakes_per_hour: cfg.max_wakes_per_hour,
          stt: { engine: cfg.stt.engine, model: cfg.stt.model, language: cfg.stt.language },
          home: paths.home,
          hub_socket: paths.hubSocket,
        });
      }

      case "transcribe": {
        transcribe(String(msg.path || ""), cfg, { lang: msg.lang, paths })
          .then((r) => reply({ ok: true, ...r }), (e) => reply({ ok: false, error: e.message }));
        return;
      }

      default:
        return reply({ ok: false, error: `unknown command ${clean(msg?.t, 20)}` });
    }
  }

  function drainQueue() {
    let text = "";
    try {
      text = fs.readFileSync(paths.queuePath, "utf8");
      fs.unlinkSync(paths.queuePath);
    } catch {
      return 0;
    }
    let count = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        apply(JSON.parse(line), () => {});
        count++;
      } catch {}
    }
    if (count) log("applied", count, "queued command(s)");
    return count;
  }

  // ---- local CLI socket server ----
  let server = null;

  function handleClient(sock) {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          sock.write('{"ok":false,"error":"bad json"}\n');
          continue;
        }
        apply(msg, (res) => {
          if (!sock.destroyed) sock.write(JSON.stringify(res) + "\n");
        });
      }
      if (buf.length > 65536) sock.destroy();
    });
    sock.on("error", () => {});
  }

  async function start() {
    ensureHome(paths);
    logStream = fs.createWriteStream(paths.logPath, { flags: "a", mode: 0o600 });
    try { fs.unlinkSync(paths.socketPath); } catch {}
    server = net.createServer(handleClient);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(paths.socketPath, () => {
        fs.chmodSync(paths.socketPath, 0o600);
        fs.writeFileSync(paths.pidPath, String(process.pid), { mode: 0o600 });
        resolve();
      });
    });
    log("adapter listening", paths.socketPath, "pid", process.pid);
    drainQueue();
    connectTransport();
    return instance;
  }

  async function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(reconnectTimer);
    clearTimeout(wifiTimer);
    reconnectTimer = null;
    wifiTimer = null;
    for (const [id] of askWaiters) resolveWaiters(id, { ok: false, id, error: "adapter stopped" });
    if (hubSock) {
      try { hubSock.destroy(); } catch {}
      hubSock = null;
    }
    try { saveStateNow(); } catch {}
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }
    try { fs.unlinkSync(paths.socketPath); } catch {}
    try { fs.unlinkSync(paths.pidPath); } catch {}
    if (logStream) {
      await new Promise((resolve) => logStream.end(resolve));
      logStream = null;
    }
  }

  const instance = {
    paths,
    start,
    stop,
    apply,
    handleDialCommand,
    drainQueue,
    connectTransport,
    pollWifi,
    getState: () => state,
    getTransport: () => transport,
  };
  return instance;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const paths = ensureHome(resolvePaths());
  const probe = net.createConnection(paths.socketPath);
  probe.on("connect", () => {
    probe.end();
    console.error("grok-bot adapter already running");
    process.exit(0);
  });
  probe.on("error", async () => {
    const adapter = createAdapter();
    await adapter.start();
    const shutdown = async () => {
      await adapter.stop();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
}
