#!/bin/sh
set -eu
output="${1:-/tmp/rw-v6-solver-bin/rw-guest-helper}"
mkdir -p "$(dirname "$output")"
rustc --edition 2021 --target x86_64-unknown-linux-musl -C linker=rust-lld \
    -C target-feature=+crt-static -C relocation-model=pic -O -o "$output" "$(dirname "$0")/main.rs"
