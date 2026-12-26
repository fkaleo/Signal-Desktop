// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import * as sinon from 'sinon';
import { decodeVoiceNote } from '../services/voiceNote/decode.dom.ts';

describe('voice note stream', () => {
  it('pulls a long recording on demand and releases the reader and PCM on cancel', async () => {
    const rate = 44100;
    const size = 44 + 330 * rate * 2;
    const url = 'attachment://v2/fixture';
    const controller = new AbortController();
    let bytes = 0;
    let canceled = false;
    // Generate a mono PCM wave lazily, without materializing the recording.
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull(sink) {
        const block = new Uint8Array(Math.min(16384, size - bytes));
        if (!bytes) {
          const header = new DataView(block.buffer);
          header.setUint32(0, 0x52494646); // RIFF
          header.setUint32(4, size - 8, true);
          header.setUint32(8, 0x57415645); // WAVE
          header.setUint32(12, 0x666d7420); // fmt
          header.setUint32(16, 16, true);
          header.setUint16(20, 1, true);
          header.setUint16(22, 1, true);
          header.setUint32(24, rate, true);
          header.setUint32(28, rate * 2, true);
          header.setUint16(32, 2, true);
          header.setUint16(34, 16, true);
          header.setUint32(36, 0x64617461); // data
          header.setUint32(40, size - 44, true);
          header.setInt16(44, 16384, true);
        }
        sink.enqueue(block);
        bytes += block.length;
        if (bytes === size) {
          sink.close();
        }
      },
      cancel() {
        canceled = true;
      },
    });
    const fetch = sinon.stub(globalThis, 'fetch').resolves(
      new Response(stream, {
        status: 206,
        headers: { 'content-length': String(size) },
      })
    );
    const decoder = decodeVoiceNote(url, size, controller.signal);
    try {
      const first = await decoder.next();
      assert.isFalse(first.done);
      const { value } = first;
      assert.isOk(value);
      assert.strictEqual(value.sampleRate, rate);
      assert.isAbove(value.samples[0] ?? 0, 0);
      assert.isBelow(bytes, 512 * 1024);
      assert.isTrue(fetch.calledOnceWith(url));
      controller.abort();
      await decoder.return();
      assert.isTrue(canceled);
      assert.isTrue(value.samples.every(x => x === 0));
    } finally {
      controller.abort();
      fetch.restore();
    }
  });
});
