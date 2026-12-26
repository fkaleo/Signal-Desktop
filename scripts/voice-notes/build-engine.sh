#!/bin/bash
# Copyright 2026 Signal Messenger, LLC
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
cd "$(dirname "$0")"
test "$(uname -sm)" = "Darwin arm64"
out="$PWD/../../release/tinyasr"
mkdir -p "$out"
crate="$out/tinyasr-0.1.0.crate"
if ! test -f "$crate"; then
  curl -fsSL https://static.crates.io/crates/tinyasr/tinyasr-0.1.0.crate -o "$crate.part"
  mv "$crate.part" "$crate"
fi
echo "535bb570b41437c9e33f180bcd2a36182c0c6a312b115cfb6cdaa7f48ab85a22  $crate" | shasum -a 256 -c -
tar -xzf "$crate" -C "$out"
src="$out/tinyasr-0.1.0"
patch -d "$src" -p1 < tinyasr-stream.patch
cp "$src/LICENSE" "$out/tinyasr-GPL-3.0.txt"
cargo build --manifest-path "$src/Cargo.toml" --locked --offline --release
rustc --edition=2024 -C panic=abort -O --extern tinyasr="$src/target/release/libtinyasr.rlib" \
  recognize.rs -o "$out/voice-note-asr"
