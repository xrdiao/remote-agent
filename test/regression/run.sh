#!/usr/bin/env bash
# Offline regression suite: each fixture runs against this checkout in an isolated HOME.
# usage: test/regression/run.sh [name-filter]
set -uo pipefail
umask 077
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
repo=${RA_REGRESSION_TREE:-$(cd -- "$here/../.." && pwd -P)}
node_bin=${NODE_BIN:-$(command -v node)}
suites=()
for f in "$here"/*.test.mjs; do
  [[ -f "$f" ]] || continue
  name=$(basename "$f" .test.mjs)
  case "$name" in fixture-guard|frozen-fixture) continue ;; esac
  [[ -n "${1:-}" && "$name" != *"$1"* ]] && continue
  suites+=("$f")
done
if [[ ${#suites[@]} -eq 0 ]]; then
  printf "No regression suites matched filter: %s\n" "${1:-<all>}" >&2
  exit 1
fi

# Test entrypoints must not inherit the running service's installed Core.
core_bin=$(realpath -m -- "${RA_TEST_RUST_CORE_BIN:-$repo/bin/ra-core}")
if [[ ! -x $core_bin ]]; then
  printf "Missing executable Rust core at %s. Build ra-core or set RA_TEST_RUST_CORE_BIN.\n" "$core_bin" >&2
  exit 1
fi

core_identity=$("$node_bin" --input-type=module - "$repo" "$core_bin" <<'NODE'
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, binary] = process.argv.slice(2);
const { expectedRustBuild } = await import(pathToFileURL(path.resolve(root, 'lib/rust-provenance.mjs')));
const { commit } = await expectedRustBuild(root, binary);
const actual = execFileSync(binary, ['--build-commit'], { encoding: 'utf8', timeout: 3000 }).trim();
if (actual !== commit) throw Error('rust_core_build_commit_mismatch: source ' + commit + ', binary ' + actual);
console.log(JSON.stringify({ binary, build_commit: actual, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex') }));
NODE
) || exit 1

out_root=${RA_REGRESSION_OUT:-$here/.out}
mkdir -p -- "$out_root" || exit 1
out=$(mktemp -d "$out_root/run-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX") || exit 1
printf '%s\n' "$core_identity" > "$out/core-identity.json"
printf 'Rust Core: %s\nTAP output: %s\n' "$core_identity" "$out"
sdk=$(ls "$repo"/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs 2>/dev/null | head -1)
total_pass=0; total_fail=0; total_skipped=0; failed=()
for f in "${suites[@]}"; do
  name=$(basename "$f" .test.mjs)
  h=$(mktemp -d "$here/.test-XXXXXXXX") || exit 1
  mkdir -p "$h/claude-config/sessions"
  printf '%s\n' '#!/bin/sh' 'test "$#" -eq 2 && test "$1" = agents && test "$2" = --json || exit 126' "echo \"error: unknown option '--json'\" >&2" 'exit 1' > "$h/protected-claude"; chmod 755 "$h/protected-claude"
  guard=(--import "$here/fixture-guard.mjs"); args=("$repo"); extra=()
  # Let subprocesses use this same Node without inheriting the service PATH.
  mkdir -p "$h/node-bin" && ln -s "$(realpath -- "$node_bin")" "$h/node-bin/node" || exit 1
  case "$name" in
    claude-parity|fusion-peer-tools) guard=() ;;  # writes its own devices.json; the guard replaces the device store
    claude-profile) args=("$repo" "$sdk" /usr/share) ;;
    orca-isolation)
      # The integration fixture clones both branches into its own temporary repository.
      if git -C "$repo" show-ref --verify --quiet refs/heads/dev && git -C "$repo" show-ref --verify --quiet refs/heads/main; then
        # Orca validates each isolated merge with npm run check.
        npm_bin=$(command -v npm) || { echo 'Orca integration requires npm' >&2; exit 1; }
        ln -s "$(realpath -- "$npm_bin")" "$h/node-bin/npm" || exit 1
        extra=(RA_ISOLATION_TEST_CORE="$core_bin" RA_ISOLATION_TEST_REPOSITORY="$repo")
      fi ;;
    fusion-provider) extra=(RA_MCP_TASKS_DIR="$h/tasks") ;;
  esac
  env -i PATH="$h/node-bin:/usr/bin:/bin" LANG=C.UTF-8 HOME="$h" USERPROFILE="$h" TMPDIR="$h" \
    CANDIDATE="$repo" RA_QA_CANDIDATE="$repo" CURSOR_QA_CANDIDATE="$repo" RA_QA_FIXTURE_ROOT="$here" RA_MCP_TEST_ROOT="$h" \
    CLAUDE_CONFIG_DIR="$h/claude-config" RA_CLAUDE_BIN="$h/protected-claude" SDK_ENTRY="$sdk" RA_CLAUDE_SDK_ENTRY="$sdk" \
    RA_RUST_CORE_BIN="$core_bin" "${extra[@]}" \
    timeout -k 5 300 "$node_bin" "${guard[@]}" "$f" "${args[@]}" > "$out/$name.tap" 2>&1
  rc=$?
  p=$(awk '/^# pass /{print $3}' "$out/$name.tap" | tail -1); x=$(awk '/^# fail /{print $3}' "$out/$name.tap" | tail -1)
  skipped=$(awk '/^# skipped /{print $3}' "$out/$name.tap" | tail -1)
  total_skipped=$((total_skipped+${skipped:-0}))
  if [[ ${skipped:-0} -gt 0 ]]; then
    grep -E '^ok .*# SKIP' "$out/$name.tap" | sed "s/^/SKIPPED $name: /"
  fi
  p=${p:-0}; x=${x:-0}; [[ $rc -ne 0 && $x -eq 0 ]] && x=1
  total_pass=$((total_pass+p)); total_fail=$((total_fail+x))
  printf '%-22s pass=%-3s fail=%-3s rc=%s\n' "$name" "$p" "$x" "$rc"
  [[ $x -gt 0 ]] && failed+=("$name")
  rm -rf -- "$h"
done
printf 'TOTAL pass=%s fail=%s skipped=%s\n' "$total_pass" "$total_fail" "$total_skipped"
[[ ${#failed[@]} -eq 0 ]] || { printf 'FAILED: %s\n' "${failed[*]}"; exit 1; }
