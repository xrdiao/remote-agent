#!/usr/bin/env bash
# Opt in explicitly. Opens real application windows and sends actual keyboard/mouse events.
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ ${1:-} == --real-display && -n ${DISPLAY:-} && -z ${WAYLAND_DISPLAY:-} ]] || {
    echo 'Use --real-display on an available X11 desktop.' >&2
    exit 2
}
export PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$PWD/server/visual"
fixtures="$PWD/test/regression/fixtures"
chrome=${CHROME_BIN:-/opt/google/chrome/chrome}
run_round() (
    profile=$(mktemp -d)
    "$chrome" --user-data-dir="$profile" --no-first-run --no-default-browser-check --disable-sync \
        --disable-background-networking --disable-extensions --password-store=basic --window-size=820,580 \
        --app="file://$fixtures/computer-use-live.html#$1" >"$profile/browser.log" 2>&1 &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf -- "$profile"' EXIT
    sleep 1.5
    kill -0 "$pid"
    /usr/bin/python3 -B "$fixtures/computer-use-${2:-live}.py" "$1"
)
run_round hold interruption
run_round keys
run_round mouse
