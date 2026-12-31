// Local speech-to-text from bot-device, adapted for Day 35's AGENT_DIAL_STT hook.
// Engines:
//   "whisper-cpp"  local whisper.cpp (brew install whisper.cpp), Metal on Apple Silicon
//   "command"      any program: stt.command = ["/path/tool", "--in", "{wav}", "--lang", "{lang}"]
//   "none"         no transcription
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { resolvePaths } from "./config.mjs";

function run(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const detail = err.killed ? "timeout" : (stderr || err.message).toString().trim().split("\n").pop();
        reject(new Error(`${path.basename(bin)} failed: ${detail}`));
      } else {
        resolve(stdout.toString());
      }
    });
  });
}

// launchd and GUI shells run with a minimal PATH, so check Homebrew locations too.
export function findWhisper(cfg) {
  const candidates = [
    cfg?.stt?.whisper_bin,
    "/opt/homebrew/bin/whisper-cli",
    "/usr/local/bin/whisper-cli",
    ...(process.env.PATH || "").split(":").map((d) => path.join(d, "whisper-cli")),
  ].filter(Boolean);
  return candidates.find((p) => {
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  });
}

export function modelPath(cfg, paths = resolvePaths()) {
  const m = cfg?.stt?.model || "large-v3-turbo-q5_0";
  if (path.isAbsolute(m)) return m;
  const filename = m.endsWith(".bin") ? m : `ggml-${m}.bin`;
  const primary = path.join(paths.modelsDir, filename);
  if (fs.existsSync(primary)) return primary;
  const legacy = path.join(paths.legacyModelsDir, filename);
  if (fs.existsSync(legacy)) return legacy;
  return primary;
}

// Whisper emits non-speech tags such as [BLANK_AUDIO] and (music).
export function cleanTranscript(s) {
  return String(s ?? "").replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, " ").replace(/\s+/g, " ").trim();
}

const engines = {
  async "whisper-cpp"(wav, cfg, opts) {
    const bin = findWhisper(cfg);
    if (!bin) throw new Error("whisper-cli not found (brew install whisper.cpp)");
    const model = modelPath(cfg, opts.paths);
    if (!fs.existsSync(model)) throw new Error(`model missing: ${model}`);
    const lang = opts.lang || cfg.stt.language || "en";
    const out = await run(
      bin,
      ["-m", model, "-f", wav, "-l", lang, "-nt", "-np", "-sns", "-t", String(cfg.stt.threads || 4)],
      cfg.stt.timeout_ms || 60000,
    );
    return { text: cleanTranscript(out), engine: "whisper-cpp", model: path.basename(model) };
  },
  async command(wav, cfg, opts) {
    const [bin, ...args] = cfg.stt.command || [];
    if (!bin) throw new Error("stt.command is empty");
    const lang = opts.lang || cfg.stt.language || "en";
    const expanded = args.map((a) => a.replaceAll("{wav}", wav).replaceAll("{lang}", lang));
    const out = await run(bin, expanded, cfg.stt.timeout_ms || 60000);
    return { text: cleanTranscript(out), engine: "command" };
  },
  async none() {
    return { text: "", engine: "none" };
  },
};

export async function transcribe(wav, cfg, opts = {}) {
  const engine = engines[cfg?.stt?.engine];
  if (!engine) throw new Error(`unknown stt engine '${cfg?.stt?.engine}'`);
  const t0 = Date.now();
  const r = await engine(wav, cfg, opts);
  return { ...r, ms: Date.now() - t0 };
}

export function wavFromPcm16(pcm, rate = 16000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export function pcmStats(pcm) {
  let peak = 0, acc = 0;
  const n = pcm.length >> 1;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    acc += v * v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  const db = (x) => (x > 0 ? Math.round(20 * Math.log10(x / 32768) * 10) / 10 : -Infinity);
  return {
    samples: n,
    seconds: Math.round((n / 16000) * 100) / 100,
    peak_dbfs: db(peak),
    rms_dbfs: db(Math.sqrt(acc / Math.max(n, 1))),
  };
}
