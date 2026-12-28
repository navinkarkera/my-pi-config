#!/usr/bin/env bash
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
agent_repo="$(cd "$here/../.." && pwd)"
pilot_root="$(cd "$agent_repo/.." && pwd)"

proof_ext="$agent_repo/extensions/pi-nvim.ts"
proof_fixture="$here/fixtures/proof-extension.ts"
proof_lua="$here/embedded_proof.lua"
child_probe="$here/child_tui_probe.py"

pi_bin="${PROOF_PI_BIN:-$(command -v pi-bolt || true)}"
if [ -z "$pi_bin" ]; then
  echo "pi-bolt not found on PATH (or set PROOF_PI_BIN)" >&2
  exit 1
fi
python_bin="${PROOF_PYTHON:-$(command -v python3 || true)}"
if [ -z "$python_bin" ]; then
  echo "python3 not found on PATH (or set PROOF_PYTHON)" >&2
  exit 1
fi
if ! command -v nvim >/dev/null 2>&1; then
  echo "nvim not found on PATH" >&2
  exit 1
fi

auth_source="${PROOF_AUTH_JSON:-$HOME/.pi/agent/auth.json}"
if [ ! -r "$auth_source" ]; then
  echo "approved auth copy not readable: $auth_source (set PROOF_AUTH_JSON to an isolated auth.json)" >&2
  exit 1
fi

out="${PROOF_OUT:-$pilot_root/evidence/embedded-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$out"
chmod 700 "$out"

runtime_root="$(mktemp -d "${TMPDIR:-/tmp}/plan-008-proof-XXXXXX")"
chmod 700 "$runtime_root"
cleanup() {
  rm -rf "$runtime_root"
}
trap cleanup EXIT

runtime_agent="$runtime_root/pi-agent"
mkdir -m 700 "$runtime_agent"
cp "$auth_source" "$runtime_agent/auth.json"
chmod 600 "$runtime_agent/auth.json"
printf '%s\n' '{"lastChangelogVersion":"1.11.0"}' > "$runtime_agent/settings.json"
chmod 600 "$runtime_agent/settings.json"

project="$runtime_root/project"
mkdir -p "$project"
if command -v git >/dev/null 2>&1; then
  git -C "$project" init -q
fi
printf 'disposable proof project\n' > "$project/README.md"

runtime_dir="$runtime_root/run"
mkdir -m 700 "$runtime_dir"

export PROOF_OUT="$out"
export PROOF_RUNTIME="$runtime_dir"
export PROOF_RUNTIME_AGENT="$runtime_agent"
export PROOF_PROJECT="$project"
export PROOF_EXT="$proof_ext"
export PROOF_FIXTURE="$proof_fixture"
export PROOF_CHILD_PROBE="$child_probe"
export PROOF_PYTHON="$python_bin"
export PROOF_PI_BIN="$pi_bin"
export PROOF_MODEL="${PROOF_MODEL:-opencode-go/deepseek-v4.1-flash}"
export PROOF_REPLY_TIMEOUT_MS="${PROOF_REPLY_TIMEOUT_MS:-25000}"

echo "evidence: $out"
set +e
nvim --headless -u NONE -n -i NONE -c "lua dofile('$proof_lua')"
status=$?
set -e
echo "result: exit $status, evidence at $out"
exit "$status"
