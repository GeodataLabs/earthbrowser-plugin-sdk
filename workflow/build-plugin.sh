#!/usr/bin/env bash
#
# EarthBrowser
#
# Created by Matt Giger on December 6, 2026
# Copyright (c) 2026 Geodata Labs
#
# The build job of .github/workflows/build.yml (WASM_PLUGINS_PLAN.md,
# Submission pipeline): compiles a plugin from a checkout into
# <out>/dist/plugin.wasm and archives what it was built from into
# <out>/dist/source.tar.gz. Runs the same on a laptop with Docker.
#
#   build-plugin.sh <repository checkout> <folder holding plugin.json> <out dir>
#
# The author's code (build scripts, proc macros) runs only in the second
# container, which has no network, a read-only view of the source, and
# nothing of the runner's but the output folder. Dependencies are fetched
# before that, by Cargo alone, from the lockfile.

set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: build-plugin.sh <repository checkout> <plugin folder> <out dir>" >&2
  exit 2
fi

sdk=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$1" && pwd)
folder=${2%/}
folder=${folder#./}
[ -n "$folder" ] || folder=.
mkdir -p "$3"
out=$(cd "$3" && pwd)

fail() {
  echo "error: $*" >&2
  exit 1
}

# The folder is the caller's input: a plain relative path inside the checkout
if [ "$folder" != . ]; then
  [[ "$folder" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] || fail "path must be a folder in the repository, such as plugins/quakes"
  case "/$folder/" in */../*|*/./*) fail "path must not contain . or .. parts" ;; esac
fi
[ -f "$repo/$folder/plugin.json" ] || fail "there is no plugin.json in $folder"
[ -f "$repo/$folder/Cargo.toml" ] || fail "there is no Cargo.toml beside plugin.json in $folder (only Rust plugins build so far)"

# Cargo reads .cargo/config.toml from the plugin's folder upward, and such a
# file can name programs for Cargo to run while it still has the network
# (credential providers) or swap where dependencies come from. The build's
# settings are this script's
dir=$folder
while :; do
  for name in config config.toml; do
    [ ! -e "$repo/$dir/.cargo/$name" ] || fail "$dir/.cargo/$name is not allowed: the build uses its own Cargo settings"
  done
  [ "$dir" != . ] || break
  dir=$(dirname "$dir")
done

# One toolchain for every plugin, whatever the repository's rust-toolchain says
rust=$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$sdk/rust-toolchain.toml")
[ -n "$rust" ] || fail "no toolchain version in $sdk/rust-toolchain.toml"
image=${EB_BUILD_IMAGE:-rust:$rust}
target=wasm32-unknown-unknown

rm -rf "$out/target" "$out/vendor" "$out/dist"
mkdir -p "$out/dist"

# Named volumes start as copies of the image's toolchain and Cargo home, so
# the target added and the crates fetched in the first container are there
# in the second
cargo_home="eb-plugin-cargo-$$"
rustup_home="eb-plugin-rustup-$$"
cleanup() {
  docker volume rm -f "$cargo_home" "$rustup_home" >/dev/null 2>&1 || true
}
trap cleanup EXIT

run() {
  docker run --rm \
    -v "$repo":/src:ro -v "$out":/out \
    -v "$cargo_home":/usr/local/cargo -v "$rustup_home":/usr/local/rustup \
    -e RUSTUP_TOOLCHAIN="$rust" -e CARGO_TARGET_DIR=/out/target -e CARGO_TERM_COLOR=never \
    -w "/src/$folder" "$@"
}

echo "== Fetching the toolchain target and the locked dependencies"
run "$image" sh -euc "
  rustup target add $target
  cargo fetch --locked
  cargo vendor --locked --versioned-dirs /out/vendor >/dev/null
"

echo "== Building with the network off"
run --network none --memory 6g --pids-limit 4096 "$image" \
  cargo build --release --locked --offline --target "$target"

modules=("$out/target/$target/release"/*.wasm)
[ -e "${modules[0]}" ] || fail "the build made no .wasm: the crate needs crate-type = [\"cdylib\"]"
[ ${#modules[@]} -eq 1 ] || fail "the build made ${#modules[@]} modules; a plugin is one"

# What was built: the tracked files at the commit, and every dependency's source
git -C "$repo" archive --format=tar --prefix=source/ -o "$out/dist/source.tar" HEAD
run --network none "$image" sh -euc "
  cp '/out/target/$target/release/$(basename "${modules[0]}")' /out/dist/plugin.wasm
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -rf /out/dist/source.tar -C /out vendor
  gzip -n -9 /out/dist/source.tar
  chmod -R a+rwX /out/dist
"
[ "$(uname)" != Linux ] || sudo chown -R "$(id -u):$(id -g)" "$out"

echo "== Built"
ls -l "$out/dist"
