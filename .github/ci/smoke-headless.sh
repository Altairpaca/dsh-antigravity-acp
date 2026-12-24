#!/usr/bin/env bash
set -euo pipefail

# Exercise the packed plugin through the real profile loader, with no account or live agy.
root=$(cd "$(dirname "$0")/../.." && pwd)
dsh=${1:?pass the absolute path to a DSH executable}
tarball=${2:?pass the absolute path to the packed plugin}
[[ -x "$dsh" && -f "$tarball" ]] || exit 2
scratch=$(mktemp -d)
trap 'rm -rf -- "${scratch:?}"' EXIT
export HOME="$scratch/home" DSH_HOME="$scratch/dsh"
export XDG_DATA_HOME="$HOME/.local/share" XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$HOME" "$scratch/work"
export MOCK_ACP_SERVER="$root/tests/mock-acp-server.ts"
export MOCK_ACP_LOG="$scratch/requests.jsonl"
cat > "$scratch/agy" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  acp) shift; exec node "$MOCK_ACP_SERVER" "$@" ;;
  --version) echo "1.6.0" ;;
  usage) echo '{"status":"SUCCESS","command":{"name":"usage"},"data":{"groups":[]}}' ;;
  login) echo "Signed in as mock@example.invalid (Google OAuth)." ;;
  *) echo "Unexpected mock invocation: $1" >&2; exit 2 ;;
esac
MOCK
chmod +x "$scratch/agy"
cd "$scratch/work"
"$dsh" --profile headless --dump-config >/dev/null
"$dsh" plugin --profile headless add "$tarball" --ignore-scripts
cat > "$scratch/model.yml" <<YAML
- id: agent-default-model
  config:
    provider: antigravity
    model: gemini-3-pro
- id: antigravity
  config:
    binaryPath: "$scratch/agy"
YAML
"$dsh" --profile headless --patch "$scratch/model.yml" --dump-config > "$scratch/config.yml"
grep -Fq '@altairpaca/dsh-antigravity' "$scratch/config.yml"
timeout 90s "$dsh" --profile headless --patch "$scratch/model.yml" --json "ci-ping" > "$scratch/events.jsonl"
node --input-type=module - "$scratch/events.jsonl" <<'CHECK'
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
const events = readFileSync(process.argv[2], "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const final = events.filter(event => event.type === "final")
assert.equal(final.length, 1)
assert.equal(final[0].reason.kind, "completed")
assert.equal(final[0].text, "Echo(1): ci-ping")
console.log("Packed ACP round trip passed.")
CHECK
