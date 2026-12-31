#!/usr/bin/env node
// Host checks for the Day 35 Grok Bot adapter, with no board and no external network.
// Usage: node tests/check_grok_bot.mjs
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADAPTER_DIR = path.resolve(HERE, "..", "adapters", "grok-bot");
const FORD_BIN = path.join(ADAPTER_DIR, "bin", "ford");
const STT_BIN = path.join(ADAPTER_DIR, "bin", "agent-dial-stt");
const load = (rel) => import(pathToFileURL(path.join(ADAPTER_DIR, rel)).href);

const {
  resolvePaths,
  loadConfig,
  declaredCaps,
  sessionId,
  DEFAULT_CONFIG,
} = await load("lib/config.mjs");
const { redact, formatOutgoing } = await load("lib/redact.mjs");
const { wavFromPcm16, pcmStats, cleanTranscript } = await load("lib/stt.mjs");
const { createAdapter } = await load("adapter.mjs");

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); checks++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 3000, step = 15 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const val = fn();
    if (val) return val;
    await sleep(step);
  }
  return fn();
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "agent-dial-grok-test-"));
const DIAL_HOME = path.join(TMP, "dial-home");
const GROK_HOME = path.join(TMP, "grok-home");
const HUB_SOCK = path.join(DIAL_HOME, "hub.sock");
fs.mkdirSync(DIAL_HOME, { recursive: true, mode: 0o700 });

const TEST_ENV = {
  ...process.env,
  AGENT_DIAL_HOME: DIAL_HOME,
  AGENT_DIAL_SOCKET: HUB_SOCK,
  AGENT_DIAL_GROK_HOME: GROK_HOME,
  AGENT_DIAL_GROK_WEBHOOK_URL: "",
  AGENT_DIAL_GROK_WEBHOOK_KEY: "",
  BOT_DEVICE_WEBHOOK_URL: "",
  BOT_DEVICE_WEBHOOK_KEY: "",
  AGENT_DIAL_GROK_INBOX_ONLY: "",
  AGENT_DIAL_DETAIL: "",
};

async function runFord(args, env = TEST_ENV) {
  return execFileAsync(process.execPath, [FORD_BIN, ...args], { env, timeout: 10000 });
}

// ---- 1. Redaction against shared Day 35 redaction_cases.json ----
for (const c of JSON.parse(fs.readFileSync(path.join(HERE, "redaction_cases.json"), "utf8"))) {
  const out = redact(c.in);
  if (c.equals) eq(out, c.equals, `over-redacted: ${c.in}`);
  else ok(!out.includes(c.must_not_contain), `leaked: ${c.in} -> ${out}`);
}
eq(formatOutgoing("summary", "Sensitive detail", { env: { AGENT_DIAL_DETAIL: "0" } }), "Done", "AGENT_DIAL_DETAIL=0 summary");
eq(formatOutgoing("activity", "$ npm test", { fallback: "working", env: { AGENT_DIAL_DETAIL: "0" } }), "working", "AGENT_DIAL_DETAIL=0 activity");

// ---- 2. Session id prefix & dormant vs active capability gating ----
eq(sessionId({ agent_id: "ford" }), "grok-bot:ford", "default session id");
ok(sessionId({ agent_id: "a".repeat(80) + "tail" }).length === 47, "session id capped at 47");
ok(sessionId({ agent_id: "a".repeat(80) + "tail" }).endsWith("tail"), "session id keeps tail on overflow");
eq(declaredCaps(DEFAULT_CONFIG), ["answer"], "dormant mode declares only answer");
eq(
  declaredCaps({ ...DEFAULT_CONFIG, webhook: { ...DEFAULT_CONFIG.webhook, url: "https://example.test/hook", key: "k" } }),
  ["answer", "prompt", "stop"],
  "webhook configured declares answer, prompt, stop",
);
eq(declaredCaps({ ...DEFAULT_CONFIG, inbox_only: true }), ["answer", "prompt", "stop"], "inbox_only opts into prompt and stop");

// ---- 3. Mock Day 35 hub & local stub webhook server ----
function startMockHub(socketPath) {
  const received = [];
  const clients = new Set();
  const server = net.createServer((sock) => {
    clients.add(sock);
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) received.push(JSON.parse(line));
      }
    });
    sock.on("close", () => clients.delete(sock));
    sock.on("error", () => clients.delete(sock));
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () => resolve({
      server,
      received,
      clients,
      take(type) {
        const hits = received.filter((m) => m.t === type);
        for (let i = received.length - 1; i >= 0; i--) {
          if (received[i].t === type) received.splice(i, 1);
        }
        return hits;
      },
      send(msg) {
        const line = JSON.stringify(msg) + "\n";
        for (const c of clients) c.write(line);
      },
      async close() {
        for (const c of clients) c.destroy();
        await new Promise((r) => server.close(() => r()));
        try { fs.unlinkSync(socketPath); } catch {}
      },
    }));
  });
}

let webhookStatus = 200;
const webhookHits = [];
const webhookServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    webhookHits.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body || "{}") });
    res.writeHead(webhookStatus, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: webhookStatus < 400 }));
  });
});
await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
const webhookUrl = `http://127.0.0.1:${webhookServer.address().port}/webhook`;

let mockHub = await startMockHub(HUB_SOCK);
const adapter = createAdapter({ env: TEST_ENV, reconnectMs: 60, wifiActivePollMs: 40, wifiIdlePollMs: 80 });
await adapter.start();

// Dormant handshake on mock hub.
const hello1 = await waitFor(() => mockHub.take("hello")[0]);
eq([hello1.id, hello1.name, hello1.harness, hello1.caps], ["grok-bot:ford", "Ford", "grok-bot", ["answer"]], "dormant hello");

// CLI info reports dormant status cleanly.
const info1 = JSON.parse((await runFord(["info"])).stdout);
eq([info1.harness, info1.session, info1.transport, info1.dormant, info1.webhook, info1.caps],
  ["grok-bot", "grok-bot:ford", "hub", true, "not configured", ["answer"]], "dormant info");

// ford status -> Day 35 messages, redacted.
await runFord(["status", "working", "running GITHUB_TOKEN=ghp_secret999 tests"]);
const ts1 = await waitFor(() => mockHub.take("turn.started")[0]);
eq(ts1.id, "grok-bot:ford", "turn.started id");
ok(!ts1.text.includes("ghp_secret999"), "status activity is redacted");

await runFord(["status", "done", "all green"]);
const sum1 = await waitFor(() => mockHub.take("summary")[0]);
eq(sum1.text, "all green", "status done with detail emits summary");

await runFord(["status", "idle"]);
ok(await waitFor(() => mockHub.take("turn.done")[0]), "status idle emits turn.done");

await runFord(["status", "blocked", "missing API_KEY=hunter2"]);
const err1 = await waitFor(() => mockHub.take("turn.error")[0]);
ok(!err1.message.includes("hunter2"), "blocked error is redacted");

await runFord(["say", "Quiet note", "--quiet"]);
const qsum = await waitFor(() => mockHub.take("summary")[0]);
eq([qsum.text, qsum.quiet], ["Quiet note", true], "say --quiet sets quiet");

await runFord(["say", "Wake up", "--urgent"]);
const usum = await waitFor(() => mockHub.take("summary")[0]);
eq([usum.text, usum.quiet], ["Wake up", false], "say --urgent clears quiet");

// Dormant ask -> dial answer logged to inbox.jsonl with no_webhook, deduplicated.
await runFord(["ask", "Ship it?", "--choices", "Yes,No", "--id", "q_dormant"]);
const dq = await waitFor(() => mockHub.take("question")[0]);
eq([dq.id, dq.requestId, dq.questions[0].key, dq.questions[0].q, dq.questions[0].options],
  ["grok-bot:ford", "q_dormant", "choice", "Ship it?", ["Yes", "No"]], "ask question frame");

mockHub.send({ t: "answer", id: "grok-bot:ford", requestId: "q_dormant", answers: { choice: "Yes" } });
mockHub.send({ t: "answer", id: "grok-bot:ford", requestId: "q_dormant", answers: { choice: "No" } }); // duplicate
const paths = resolvePaths(TEST_ENV);
await waitFor(() => fs.existsSync(paths.inboxPath));
await sleep(40);
const inboxLines1 = fs.readFileSync(paths.inboxPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
eq(inboxLines1.length, 1, "duplicate answer deduplicated");
eq([inboxLines1[0].kind, inboxLines1[0].message_id, inboxLines1[0].question, inboxLines1[0].text, inboxLines1[0].delivered],
  ["reply", "q_dormant", "Ship it?", "Yes", "no_webhook"], "dormant answer saved to inbox");
eq(webhookHits.length, 0, "no webhook POST while dormant");
const inboxOut = (await runFord(["inbox"])).stdout;
ok(inboxOut.includes("q_dormant") && inboxOut.includes("[no_webhook]"), "ford inbox formats entries");

// unsay and clear emit question.close.
await runFord(["ask", "One?", "--choices", "A,B", "--id", "q_u1"]);
await runFord(["ask", "Two?", "--choices", "C,D", "--id", "q_u2"]);
await waitFor(() => mockHub.received.filter((m) => m.t === "question").length >= 2);
mockHub.take("question");
await runFord(["unsay", "q_u1"]);
const close1 = await waitFor(() => mockHub.take("question.close")[0]);
eq(close1.requestId, "q_u1", "unsay closes one question");
await runFord(["clear"]);
const close2 = await waitFor(() => mockHub.take("question.close")[0]);
eq(close2.requestId, "q_u2", "clear closes remaining questions");

// ---- 4. Configure webhook live -> reload upgrades capabilities without restart ----
const TEST_KEY = "test-sender-key-never-leak";
fs.writeFileSync(
  paths.configPath,
  JSON.stringify({
    ...DEFAULT_CONFIG,
    webhook: { ...DEFAULT_CONFIG.webhook, url: webhookUrl, key: TEST_KEY },
    max_wakes_per_hour: 3,
  }, null, 2) + "\n",
  { mode: 0o600 },
);
const reloadOut = JSON.parse((await runFord(["reload"])).stdout);
eq([reloadOut.dormant, reloadOut.webhook, reloadOut.caps], [false, "configured", ["answer", "prompt", "stop"]], "reload activates webhook");
const hello2 = await waitFor(() => mockHub.take("hello")[0]);
eq(hello2.caps, ["answer", "prompt", "stop"], "live hello advertises prompt and stop");
const infoText = (await runFord(["info"])).stdout;
ok(!infoText.includes(TEST_KEY), "info never leaks webhook key");
eq(fs.statSync(paths.configPath).mode & 0o777, 0o600, "config file is mode 0600");

// Active webhook delivery on ask --wait + answer.
const waitProc = runFord(["ask", "Deploy now?", "--choices", "Ship,Hold", "--id", "q_live", "--wait", "5"]);
const lq = await waitFor(() => mockHub.take("question")[0]);
eq(lq.requestId, "q_live", "blocking ask sends question");
mockHub.send({ t: "answer", id: "grok-bot:ford", requestId: "q_live", answers: { choice: "Ship" } });
eq((await waitProc).stdout.trim(), "Ship", "ask --wait returns dial choice");
const hit1 = await waitFor(() => webhookHits[0]);
eq(hit1.headers.authorization, `Bearer ${TEST_KEY}`, "webhook sends Bearer auth");
eq(hit1.headers["x-automation-key"], TEST_KEY, "webhook sends X-Automation-Key");
eq([hit1.body.source, hit1.body.harness, hit1.body.kind, hit1.body.message_id, hit1.body.question, hit1.body.text],
  ["agent-dial", "grok-bot", "reply", "q_live", "Deploy now?", "Ship"], "webhook reply payload");

// Voice note (turn.send) -> webhook POST + immediate turn.started back to hub to clear sparkles.
mockHub.send({ t: "turn.send", id: "grok-bot:ford", text: "Check the staging logs" });
const hit2 = await waitFor(() => webhookHits[1]);
eq([hit2.body.kind, hit2.body.text, hit2.body.transcript], ["voice", "Check the staging logs", "Check the staging logs"], "webhook voice payload");
const voiceTurn = await waitFor(() => mockHub.take("turn.started")[0]);
eq(voiceTurn.text, "Check the staging logs", "turn.send emits turn.started to release dial sparkles");

// Stop (turn.stop) -> webhook POST with kind=stop (3rd wake hits the 3/hr budget).
mockHub.send({ t: "turn.stop", id: "grok-bot:ford" });
const hit3 = await waitFor(() => webhookHits[2]);
eq([hit3.body.kind, hit3.body.text], ["stop", "Stop"], "webhook stop payload");

// 4th wake within the hour is rate-limited and toasts on voice.
mockHub.send({ t: "turn.send", id: "grok-bot:ford", text: "One more note" });
const rlErr = await waitFor(() => mockHub.take("turn.error")[0]);
ok(rlErr.message.toLowerCase().includes("rate limit"), "rate-limited voice emits turn.error");
eq(webhookHits.length, 3, "rate-limited event does not call webhook");

// Failed webhook HTTP status -> logged as failed_http_500 and emits turn.error.
fs.writeFileSync(
  paths.configPath,
  JSON.stringify({
    ...DEFAULT_CONFIG,
    webhook: { ...DEFAULT_CONFIG.webhook, url: webhookUrl, key: TEST_KEY },
    max_wakes_per_hour: 20,
  }, null, 2) + "\n",
  { mode: 0o600 },
);
webhookStatus = 500;
mockHub.send({ t: "turn.send", id: "grok-bot:ford", text: "Retry later" });
const failErr = await waitFor(() => mockHub.take("turn.error")[0]);
ok(failErr.message.toLowerCase().includes("failed"), "failed webhook emits turn.error");
const lastInbox = fs.readFileSync(paths.inboxPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
eq(lastInbox.delivered, "failed_http_500", "failed webhook status recorded in inbox");
webhookStatus = 200;

// ---- 5. Hub reconnect resyncs working status and pending questions ----
await runFord(["status", "working", "compiling"]);
await runFord(["ask", "Keep going?", "--choices", "Yes,Stop", "--id", "q_resync"]);
await waitFor(() => mockHub.take("question")[0]);
mockHub.take("turn.started");
await mockHub.close();
await sleep(80);
mockHub = await startMockHub(HUB_SOCK);
const rh = await waitFor(() => mockHub.take("hello")[0]);
const rt = await waitFor(() => mockHub.take("turn.started")[0]);
const rq = await waitFor(() => mockHub.take("question")[0]);
eq(rh.id, "grok-bot:ford", "resync sends hello");
eq(rt.text, "compiling", "resync replays working status");
eq(rq.requestId, "q_resync", "resync replays pending question");

// status offline emits bye.
await runFord(["clear"]);
await runFord(["status", "offline"]);
const byeMsg = await waitFor(() => mockHub.take("bye")[0]);
eq(byeMsg.id, "grok-bot:ford", "status offline sends bye");

await adapter.stop();

// ---- 6. Offline CLI queuing (queue.jsonl) drained on startup ----
const qOut1 = (await runFord(["status", "working", "queued work"])).stdout;
const qOut2 = (await runFord(["ask", "Queued?", "--choices", "Yes,No", "--id", "q_queued"])).stdout;
ok(qOut1.includes("queued") && qOut2.includes("queued"), "CLI queues safely when adapter is stopped");
const adapter2 = createAdapter({ env: TEST_ENV, reconnectMs: 60 });
await adapter2.start();
const qt = await waitFor(() => mockHub.take("turn.started")[0]);
const qq = await waitFor(() => mockHub.take("question")[0]);
eq([qt.text, qq.requestId], ["queued work", "q_queued"], "adapter drains queue.jsonl onto hub");
await adapter2.stop();
await mockHub.close();

// ---- 7. Direct Wi-Fi fallback (/v1/exchange) ----
const wifiToken = "a".repeat(64);
const wifiReceived = [];
let wifiOutbound = [];
const wifiServer = http.createServer((req, res) => {
  if (req.url !== "/v1/exchange" || req.headers.authorization !== `Bearer ${wifiToken}`) {
    res.writeHead(401);
    res.end();
    return;
  }
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const payload = JSON.parse(body || "{}");
    wifiReceived.push(...(payload.messages || []));
    const cmds = wifiOutbound.splice(0, wifiOutbound.length);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, commands: cmds }));
  });
});
await new Promise((resolve) => wifiServer.listen(0, "127.0.0.1", resolve));
fs.writeFileSync(
  path.join(DIAL_HOME, "device.json"),
  JSON.stringify({ id: "test-watch", ip: "127.0.0.1", host: "127.0.0.1", port: wifiServer.address().port, token: wifiToken }),
  { mode: 0o600 },
);

const wifiAdapter = createAdapter({ env: TEST_ENV, reconnectMs: 100, wifiActivePollMs: 40, wifiIdlePollMs: 60 });
await wifiAdapter.start();
const wHello = await waitFor(() => wifiReceived.find((m) => m.t === "hello"));
eq([wHello.id, wHello.ttl], ["grok-bot:ford", 30], "direct Wi-Fi registers session with ttl");
eq(wifiAdapter.getTransport(), "wifi", "transport reports wifi");
const beforeHits = webhookHits.length;
wifiOutbound.push({ t: "answer", id: "grok-bot:ford", requestId: "q_queued", answers: { choice: "Yes" } });
await waitFor(() => webhookHits.length > beforeHits);
eq(webhookHits.at(-1).body.message_id, "q_queued", "direct Wi-Fi command delivered to webhook");
await wifiAdapter.stop();
await new Promise((r) => wifiServer.close(() => r()));

// ---- 8. Local STT helpers + bin/agent-dial-stt ----
const pcm = Buffer.alloc(3200); // 100 ms at 16 kHz s16le
for (let i = 0; i < 1600; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 10000), i * 2);
const wav = wavFromPcm16(pcm, 16000);
eq([wav.subarray(0, 4).toString("ascii"), wav.subarray(8, 12).toString("ascii"), wav.length], ["RIFF", "WAVE", 44 + 3200], "wavFromPcm16 header");
const stats = pcmStats(pcm);
eq([stats.samples, stats.seconds], [1600, 0.1], "pcmStats duration");
ok(stats.peak_dbfs < 0 && stats.rms_dbfs < stats.peak_dbfs, "pcmStats dBFS");
eq(cleanTranscript("  [BLANK_AUDIO] hello   (music) *cough* dial  "), "hello dial", "cleanTranscript strips non-speech tags");

const wavFile = path.join(TMP, "sample.wav");
fs.writeFileSync(wavFile, wav);
const fakeSttScript = path.join(TMP, "fake-stt.mjs");
fs.writeFileSync(fakeSttScript, `console.log("[BLANK_AUDIO] heard " + process.argv[2] + " lang=" + process.argv[3]);\n`);
fs.writeFileSync(
  paths.configPath,
  JSON.stringify({
    ...DEFAULT_CONFIG,
    stt: { ...DEFAULT_CONFIG.stt, engine: "command", command: [process.execPath, fakeSttScript, "{wav}", "{lang}"] },
  }, null, 2) + "\n",
  { mode: 0o600 },
);
const sttRes = await execFileAsync(process.execPath, [STT_BIN, wavFile, "en"], { env: TEST_ENV });
eq(sttRes.stdout.trim(), `heard ${wavFile} lang=en`, "agent-dial-stt expands {wav} and {lang} and cleans transcript");
const trRes = await runFord(["transcribe", wavFile, "--lang", "en"]);
ok(trRes.stdout.includes(`heard ${wavFile} lang=en`) && trRes.stdout.includes("[command,"), "ford transcribe works offline");

// ---- 9. set-webhook.sh (save + --clear) and ford start/stop ----
const SET_WEBHOOK = path.join(ADAPTER_DIR, "scripts", "set-webhook.sh");
await new Promise((resolve, reject) => {
  const child = execFile("bash", [SET_WEBHOOK], { env: TEST_ENV }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${err.message}\n${stderr}`));
    else resolve(stdout);
  });
  child.stdin.write("https://example.test/grok-hook\nsuper-secret-key\n");
  child.stdin.end();
});
const savedCfg = loadConfig(paths, TEST_ENV);
eq([savedCfg.webhook.url, savedCfg.webhook.key], ["https://example.test/grok-hook", "super-secret-key"], "set-webhook.sh saves URL and key");
eq(fs.statSync(paths.configPath).mode & 0o777, 0o600, "set-webhook.sh writes mode 0600");

await execFileAsync("bash", [SET_WEBHOOK, "--clear"], { env: TEST_ENV });
const clearedCfg = loadConfig(paths, TEST_ENV);
eq([clearedCfg.webhook.url, clearedCfg.webhook.key], ["", ""], "set-webhook.sh --clear returns adapter to dormant");

const startOut = (await runFord(["start"])).stdout;
ok(startOut.includes("started") && startOut.includes("webhook: not configured"), "ford start launches daemon");
const stopOut = (await runFord(["stop"])).stdout;
ok(stopOut.includes("stopped"), "ford stop terminates daemon");

await new Promise((r) => webhookServer.close(() => r()));
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`agent-dial grok-bot adapter: ${checks} checks passed.`);
