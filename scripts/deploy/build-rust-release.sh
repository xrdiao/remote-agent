#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

candidate=false
if [[ ${1:-} == --candidate ]]; then
  candidate=true
  shift
fi
if [[ $# != 1 ]]; then
  printf 'Usage: %s [--candidate] DESTINATION_TAR_GZ\n' "$0" >&2
  exit 2
fi
repo=$(git -C "$(dirname -- "$0")" rev-parse --show-toplevel)
destination="$(cd -- "$(dirname -- "$1")" && pwd -P)/$(basename -- "$1")"
[[ ! -e "$destination" && ! -L "$destination" ]]
work=$(mktemp -d)
archive=$(mktemp "$(dirname -- "$destination")/.ra-release.XXXXXX")
trap 'rm -rf -- "$work"; rm -f -- "$archive"' EXIT

cd "$repo"
if $candidate; then
  node scripts/deploy/rust-release-manifest.mjs --candidate-snapshot "$work/package" >"$work/ra-release.json"
else
  node scripts/deploy/rust-release-manifest.mjs >"$work/ra-release.json"
fi
read -r RA_CORE_RELEASE_MANIFEST_SHA256 _ < <(sha256sum <"$work/ra-release.json")
revision=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).commit)' "$work/ra-release.json")
if ! $candidate; then
  mkdir "$work/package"
  git archive "$revision" | tar -xf - -C "$work/package"
fi
checkout_metadata=$(git rev-parse --absolute-git-dir)
export RA_CORE_RELEASE_MANIFEST_SHA256
export CARGO_TARGET_DIR="$work/target"
(
  cd "$work/package"
  export GIT_DIR="$checkout_metadata" GIT_WORK_TREE="$PWD"
  cargo build --release --locked --manifest-path crates/ra-core/Cargo.toml
  cargo build --release --locked --features node --manifest-path crates/ra-hub/Cargo.toml
)
[[ $("$CARGO_TARGET_DIR/release/ra-core" --build-commit) == "$revision" ]]
[[ $("$CARGO_TARGET_DIR/release/ra-core" --release-manifest-sha256) == "$RA_CORE_RELEASE_MANIFEST_SHA256" ]]

install -m 600 "$work/ra-release.json" "$work/package/ra-release.json"
install -D -m 700 "$CARGO_TARGET_DIR/release/ra-core" "$work/package/bin/ra-core"
install -D -m 700 "$CARGO_TARGET_DIR/release/libra_hub.so" "$work/package/bin/ra-hub.node"
(cd "$work/package" && node --input-type=module -e 'import { hubNative } from "./server/hub/native.mjs"; hubNative();')
node --input-type=module -e 'import { expectedRustBuild } from "./lib/rust-provenance.mjs";
const root = process.argv[1]; await expectedRustBuild(root, root + "/bin/ra-core");' "$work/package"
tar -czf "$archive" -C "$work/package" .
mv -T -- "$archive" "$destination"
sha256sum "$destination"
