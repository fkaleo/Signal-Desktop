// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import {
  ADTS,
  AudioSample,
  EncodedPacketSink,
  type InputAudioTrack,
  CustomSource,
  FLAC,
  Input,
  MP3,
  MP4,
  OGG,
  QTFF,
  WAVE,
  WEBM,
} from 'mediabunny';
import PQueue from 'p-queue';
import { strictAssert } from '../../util/assert.std.ts';
import { drop } from '../../util/drop.std.ts';
import type { AudioBlock } from './types.std.ts';

type Bytes = Uint8Array<ArrayBuffer>;

// Keep one authenticated attachment stream open for sequential reads. A seek
// (e.g. an MP4 index at the end) goes through Signal's normal range validator.
// The demuxer never gets a URL or permission to open other resources.
function attachmentSource(
  url: string,
  size: number,
  signal: AbortSignal
): CustomSource {
  strictAssert(url.startsWith('attachment://v2/'), 'Expected local voice note');
  strictAssert(
    Number.isSafeInteger(size) && size > 0,
    'Invalid voice note size'
  );
  const serial = new PQueue({ concurrency: 1 });
  let reader: ReadableStreamDefaultReader<Bytes> | undefined;
  let remaining: Bytes = new Uint8Array();
  let position = 0;
  async function close() {
    const pending = reader;
    reader = undefined;
    remaining = new Uint8Array();
    try {
      await pending?.cancel();
    } catch {
      // Cancellation races with expiry and attachment removal.
    }
  }

  async function read(start: number, end: number) {
    signal.throwIfAborted();
    // Bound individual metadata and packet allocations, not the recording.
    strictAssert(
      start >= 0 && start < end && end <= size && end - start <= 2 ** 21,
      'Invalid media range'
    );
    if (!reader || start !== position) {
      await close();
      signal.throwIfAborted();
      const response = await fetch(url, {
        signal,
        cache: 'no-store',
        redirect: 'error',
        headers: { Range: `bytes=${start}-` },
      });
      strictAssert(response.body, 'Missing voice note');
      reader = response.body.getReader();
      if (
        signal.aborted ||
        response.status !== 206 ||
        Number(response.headers.get('content-length')) !== size - start
      ) {
        await close();
        throw new Error('Invalid attachment response');
      }
      position = start;
    }
    const result = new Uint8Array(end - start);
    while (position < end) {
      signal.throwIfAborted();
      if (!remaining.length) {
        // oxlint-disable-next-line no-await-in-loop
        const chunk: ReadableStreamReadResult<Bytes> = await reader.read();
        strictAssert(!chunk.done, 'Incomplete voice note');
        const value: Bytes = chunk.value;
        strictAssert(
          value.length > 0 && value.length <= size - position,
          'Incomplete voice note'
        );
        remaining = value;
      }
      const count = Math.min(end - position, remaining.length);
      result.set(remaining.subarray(0, count), position - start);
      remaining = remaining.subarray(count);
      position += count;
    }
    return result;
  }

  return new CustomSource({
    getSize: () => size,
    maxCacheSize: 512 * 1024,
    prefetchProfile: 'fileSystem',
    read: (start, end) => serial.add(() => read(start, end)),
    dispose: () => drop(close()),
    handleUnhandledError: () => drop(close()),
  });
}

const PCM_FORMATS = new Map<string, 's16' | 'f32' | 'u8' | 's32'>([
  ['pcm-s16', 's16'],
  ['pcm-f32', 'f32'],
  ['pcm-u8', 'u8'],
  ['pcm-s32', 's32'],
]);

// AudioSampleSink's packet iterator queues a second of wall-clock throughput.
// Offline decoding can read many minutes in that second. Pull packets singly
// instead and bound both the WebCodecs input queue and pending output.
async function* decodePackets(
  track: InputAudioTrack,
  size: number,
  signal: AbortSignal
): AsyncGenerator<AudioData | AudioSample> {
  const config = await track.getDecoderConfig();
  strictAssert(
    config != null &&
      config.numberOfChannels > 0 &&
      config.numberOfChannels <= 8 &&
      config.sampleRate >= 8000 &&
      config.sampleRate <= 192000,
    'Unsupported audio configuration'
  );
  const { codec, sampleRate, numberOfChannels } = config;
  const packets = new EncodedPacketSink(track);
  const pcm = PCM_FORMATS.get(codec);
  const queue: Array<AudioData> = [];
  let failed = false;
  let wake = Promise.withResolvers<void>();
  const notify = () => wake.resolve();
  const decoder = pcm
    ? undefined
    : new AudioDecoder({
        output(data) {
          // Some codecs emit an empty frame while priming the decoder.
          if (!data.numberOfFrames) {
            data.close();
          } else if (queue.length >= 16 || signal.aborted) {
            data.close();
            failed = true;
          } else {
            queue.push(data);
          }
          notify();
        },
        error() {
          failed = true;
          notify();
        },
      });
  const close = () => {
    if (decoder && decoder.state !== 'closed') {
      decoder.close();
    }
    notify();
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    if (decoder) {
      decoder.ondequeue = notify;
      decoder.configure(config);
    }
    let packet = await packets.getFirstPacket();
    let remaining = size;
    while (packet) {
      signal.throwIfAborted();
      // Reject corrupt indexes that repeat packets indefinitely.
      remaining -= Math.max(1, packet.byteLength);
      strictAssert(remaining >= 0, 'Invalid audio packet index');
      if (decoder) {
        decoder.decode(packet.toEncodedAudioChunk());
        while (queue.length || decoder.decodeQueueSize >= 4) {
          signal.throwIfAborted();
          strictAssert(!failed, 'Audio decoder failed');
          const data = queue.shift();
          if (data) {
            yield data;
          } else {
            wake = Promise.withResolvers<void>();
            // oxlint-disable-next-line no-await-in-loop
            await wake.promise;
          }
        }
        strictAssert(!failed, 'Audio decoder failed');
      } else {
        strictAssert(pcm, 'Invalid PCM format');
        yield new AudioSample({
          data: packet.data,
          timestamp: packet.timestamp,
          sampleRate,
          numberOfChannels,
          format: pcm,
        });
      }
      signal.throwIfAborted();
      // oxlint-disable-next-line no-await-in-loop
      packet = await packets.getNextPacket(packet);
    }
    await decoder?.flush();
    strictAssert(!failed, 'Audio decoder failed');
    while (queue.length) {
      const data = queue.shift();
      if (data) {
        yield data;
      }
    }
  } finally {
    signal.removeEventListener('abort', close);
    close();
    for (const data of queue) {
      data.close();
    }
  }
}

export async function* decodeVoiceNote(
  url: string,
  size: number,
  signal: AbortSignal
): AsyncGenerator<AudioBlock, void> {
  signal.throwIfAborted();
  const input = new Input({
    source: attachmentSource(url, size, signal),
    formats: [MP3, MP4, QTFF, OGG, ADTS, WEBM, WAVE, FLAC],
  });
  const dispose = () => input.dispose();
  signal.addEventListener('abort', dispose, { once: true });
  try {
    const track = await input.getPrimaryAudioTrack();
    strictAssert(track, 'Missing audio track');
    for await (const sample of decodePackets(track, size, signal)) {
      try {
        signal.throwIfAborted();
        const { sampleRate, numberOfChannels, numberOfFrames } = sample;
        strictAssert(
          Number.isInteger(sampleRate) &&
            sampleRate >= 8000 &&
            sampleRate <= 192000 &&
            numberOfChannels >= 1 &&
            numberOfChannels <= 8 &&
            numberOfFrames > 0 &&
            numberOfFrames <= sampleRate,
          'Invalid audio frame'
        );
        const samples = new Float32Array(numberOfFrames);
        sample.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
        if (numberOfChannels > 1) {
          const channel = new Float32Array(numberOfFrames);
          for (let i = 1; i < numberOfChannels; i += 1) {
            sample.copyTo(channel, { planeIndex: i, format: 'f32-planar' });
            for (let j = 0; j < samples.length; j += 1) {
              samples[j] = (samples[j] ?? 0) + (channel[j] ?? 0);
            }
          }
          channel.fill(0);
          for (let j = 0; j < samples.length; j += 1) {
            samples[j] = (samples[j] ?? 0) / numberOfChannels;
          }
        }
        try {
          yield { samples, sampleRate };
        } finally {
          samples.fill(0);
        }
      } finally {
        sample.close();
      }
    }
  } finally {
    signal.removeEventListener('abort', dispose);
    dispose();
  }
}
