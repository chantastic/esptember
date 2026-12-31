// Redaction matching Day 35 SPEC.md "Failure behavior -> Redaction" and tests/redaction_cases.json.

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)/gi;
const KV_SECRET_RE = /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|auth)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`&;|]+)/gi;
const FLAG_SECRET_RE = /(--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|auth)[A-Za-z0-9_-]*)(\s+)(?:"[^"]*"|'[^']*'|[^\s"'`&;|]+)/gi;

export function redact(text) {
  const s = String(text ?? "");
  return s
    .replace(AUTH_SCHEME_RE, "$1 ***")
    .replace(KV_SECRET_RE, "$1$2***")
    .replace(FLAG_SECRET_RE, "$1$2***");
}

export function formatOutgoing(kind, text, { fallback = "", env = process.env } = {}) {
  if (env.AGENT_DIAL_DETAIL === "0") {
    if (kind === "summary") return "Done";
    if (kind === "activity") return fallback || "working";
    if (kind === "error") return fallback || "Blocked";
  }
  return redact(text);
}
