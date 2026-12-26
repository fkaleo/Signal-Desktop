<!-- Copyright 2026 Signal Messenger, LLC -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Local voice notes on Apple Silicon

This experimental package uses Signal Desktop's staging defaults. Use a fresh
profile and public test audio only. Never copy an existing Signal profile,
register a real number or link an account for fixture testing.

In an accepted conversation, choose **Transcribe** on a downloaded voice
note. Approve the two detectors and then the language pack if missing.
Hugging Face and its CDN see the requested files, IP address and timing.
Models are pinned by revision, size and SHA-256. Only the compressed models
are cached in `voice-models.noindex` under the test profile. With the app
closed, removing that directory resets the downloads.

The normal attachment protocol reads the encrypted note on demand.
Mediabunny demuxes packets and WebCodecs decodes compressed audio. Each
pass reopens the note and waits for each pipe write before pulling more
samples. The helper uses TinyASR's sinc filter with overlapping filter
support to produce continuous 16 kHz mono. No plaintext file is created.
There is no speech service, transcript database, synchronization or change to playback.
Hide the text, leave the row, replace the attachment or delete or expire the
message to discard the result. Detection can be wrong, especially for short
or mixed-language notes.

### Streaming and limits

Silero scans for speech, including after long silence. TinyLID uses up to
30 seconds of padded speech. The recognition pass keeps the file decoder's
sentence boundaries, context, word joining and final punctuation. TinyASR
0.1.0's live Session only trims audio when words freeze, so it retains
unbounded silence. `tinyasr-stream.patch` adds incremental input to the
native file iterator instead. It waits for the original 20-second horizon
and lookahead, retains left context and the end-of-turn window, and drops
the interior of leading silence that the recognizer already skips.
The helper returns only final words. The UI discards them on failure.

Progress estimates how much audio has entered each pass. There is no
per-note transcription size or duration limit. Signal's attachment limits
and platform codec support still apply. The decoder accepts 8–192 kHz,
up to eight channels, a stable sample rate, individual source reads up to
2 MiB and decoded blocks up to one second. A two-minute idle watchdog
stops a stuck pass. Model weights, decoder buffers and context use memory.
Container indexes and the final transcript can grow with duration. Signal's
separate waveform and playback paths are unchanged.

## Private build

Use the Node and pnpm versions in package.json, Apple Clang, Xcode, and a
native Rust toolchain supporting edition 2024 (tested with 1.89.0).
From the repository root at a clean commit, run

```sh
umask 077
export CC=/usr/bin/clang CXX=/usr/bin/clang++
pnpm install --frozen-lockfile
pnpm run generate
pnpm run check:types
pnpm exec mocha ts/test-node/voiceNoteTranscription_test.node.ts ts/test-node/util/waveformBuilder_test.std.ts
bash scripts/voice-notes/build-engine.sh
node scripts/voice-notes/package.mts
out=release/signal-voicelab
app="$out/mac-arm64/Signal-VoiceLab.app"
codesign --verify --deep --strict "$app"
dmg="$out/Signal-VoiceLab-$(git rev-parse --short HEAD)-arm64.dmg"
hdiutil create -fs HFS+ -format UDZO -volname Signal-VoiceLab -srcfolder "$out/mac-arm64" "$dmg"
hdiutil verify "$dmg"
shasum -a 256 "$dmg"
```

The standard build does not include the helper. This package is ad-hoc
signed for local development, with no notarization or publishing step.
Gatekeeper can reject it. Do not override macOS protections.

Before launch, verify the executable and helper names, bundle IDs under
`com.fkaleo.signal-voicelab`, absence of URL schemes, and packaged config.
The only config files should be default.json and production.json, using
staging defaults, no storagePath, storageProfile `VoiceLab`, updates disabled,
protocol registration disabled and secure storage required. The resolved
profile must be a private directory at
`~/Library/Application Support/Signal-VoiceLab` with its own session cache
and single-instance lock. Electron uses the product name for the Keychain
service `Signal-VoiceLab Safe Storage`. Re-signing can invalidate access.
The optional `--qa` packaging switch reserves a separate name, bundle ID,
profile and Keychain service for instrumented fixture builds.

## Dependencies

[The Android experiment](https://github.com/fkaleo/Signal-Android/pull/1)
uses the same [TinyASR 0.1.0](https://crates.io/crates/tinyasr/0.1.0) crate
and [pinned models](https://huggingface.co/TelegramMessenger/TinyASR/tree/7a22af6ecb5b28aab96afb92be6b528b079a4d7d).
The source crate is checksum verified and built offline with no external
Cargo dependencies. The crate and weights are GPLv3-or-later. Section 13 of
[GPLv3](https://www.gnu.org/licenses/gpl-3.0.html#section13) and
[AGPLv3](https://www.gnu.org/licenses/agpl-3.0.html#section13) permits
combination under the respective licenses, including the AGPL network
source requirements where applicable. Silero VAD is MIT licensed.
The package includes both license texts and [notices](notices.txt).
Preserve attribution and provide corresponding source including the native
code and build instructions for any distribution.
