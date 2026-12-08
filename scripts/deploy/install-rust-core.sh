#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

if [[ $# != 3 ]]; then
  printf 'Usage: %s SOURCE_CHECKOUT RA_CORE_ARTIFACT ARTIFACT_SHA256\n' "$0" >&2
  exit 2
fi
source_checkout=$1
artifact=$2
expected_sha=$3
commit=$(git -C "$source_checkout" rev-parse --verify 'HEAD^{commit}')
[[ $commit =~ ^[a-f0-9]{40}$ && $expected_sha =~ ^[a-f0-9]{64}$ ]]
test -f "$artifact" && test -x "$artifact"
[[ $(sha256sum <"$artifact") == "$expected_sha  -" ]]
[[ $("$artifact" --build-commit) == "$commit" ]] || {
  printf 'Rust core binary does not match source commit %s\n' "$commit" >&2
  exit 1
}

bin_dir="$HOME/.local/share/remote-agent/bin"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/ra-kernel.service.d"
destination="$bin_dir/ra-core-${commit:0:8}"
override="$unit_dir/95-core-implementation.conf"
install -d -m 700 -- "$bin_dir" "$unit_dir"
test ! -L "$destination" && test ! -L "$override"

binary_tmp=$(mktemp "$bin_dir/.ra-core.XXXXXX")
override_tmp=$(mktemp "$unit_dir/.core-implementation.XXXXXX")
trap 'rm -f -- "$binary_tmp" "$override_tmp"' EXIT
install -m 700 -- "$artifact" "$binary_tmp"
[[ $(sha256sum <"$binary_tmp") == "$expected_sha  -" ]]
if [[ -e "$destination" ]]; then
  [[ $(sha256sum <"$destination") == "$expected_sha  -" ]]
else
  mv -T -- "$binary_tmp" "$destination"
fi
printf '[Service]\nEnvironment="RA_CORE_IMPL=rust"\nEnvironment="RA_RUST_CORE_BIN=%%h/.local/share/remote-agent/bin/ra-core-%s"\n' "${commit:0:8}" >"$override_tmp"
mv -T -- "$override_tmp" "$override"
printf '%s\n' "$destination"
