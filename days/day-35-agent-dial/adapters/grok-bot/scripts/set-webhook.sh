#!/usr/bin/env bash
# Save a Grok Bot webhook routine's URL and sender key into ~/.agent-dial/grok-bot/config.json (mode 0600).
# The key is read hidden and never printed. If the adapter is running, it reloads capabilities immediately.
#   scripts/set-webhook.sh            prompt for URL and key
#   scripts/set-webhook.sh --clear    remove them (adapter returns to dormant mode)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--clear" ]]; then
  URL=""
  KEY=""
else
  read -r -p "Webhook URL (routine panel: \"POST to\"): " URL
  read -r -s -p "Sender key (routine panel: \"key\"; hidden): " KEY
  echo
  [[ "$URL" == https://* && -n "$KEY" ]] || { echo "need an https URL and a key" >&2; exit 2; }
fi

URL="$URL" KEY="$KEY" node --input-type=module -e '
  const { resolvePaths, ensureHome, DEFAULT_CONFIG } = await import(process.argv[1]);
  const fs = await import("node:fs");
  const paths = ensureHome(resolvePaths());
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(paths.configPath, "utf8")); } catch { cfg = structuredClone(DEFAULT_CONFIG); }
  cfg.webhook = { ...DEFAULT_CONFIG.webhook, ...(cfg.webhook || {}), url: process.env.URL, key: process.env.KEY };
  fs.writeFileSync(paths.configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(paths.configPath, 0o600);
  console.log(process.env.URL ? "webhook saved to " + paths.configPath : "webhook cleared (adapter dormant)");
' "$ROOT/lib/config.mjs"

"$ROOT/bin/ford" reload >/dev/null 2>&1 || true
