// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import pLimit from 'p-limit';

import { detectors } from './manifest.std.ts';
import { download, forLanguage, load, missing } from './models.node.ts';
import type { Model, Result, Transcribe } from './types.std.ts';
import { strictAssert } from '../../util/assert.std.ts';
import { MINUTE } from '../../util/durations/index.std.ts';

const serialize = pLimit(1);

function u32(value: number): Buffer<ArrayBuffer> {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}

// Each pass reopens the protected source. Only one write is outstanding, so a
// slow recognizer stops the decoder and ultimately the attachment reader.
async function infer(
  helper: string,
  options: Parameters<Transcribe>[0],
  language: string,
  vad: Buffer<ArrayBuffer>,
  model: Buffer<ArrayBuffer>
): Promise<string> {
  options.signal.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const child = spawn(helper, [], {
    env: {},
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const { stdin, stdout } = child;
  const stop = () => controller.abort();
  const idle = setTimeout(stop, 2 * MINUTE);
  const canceled = Promise.withResolvers<never>();
  const abort = () => {
    stdin.destroy();
    child.kill('SIGKILL');
    canceled.reject(new Error('Voice recognition stopped'));
  };
  signal.addEventListener('abort', abort, { once: true });
  stdin.on('error', stop);
  child.on('error', stop);
  const closed = new Promise<boolean>(resolve => {
    child.once('close', code => {
      if (code !== 0) {
        stop();
      }
      resolve(code === 0);
    });
  });

  async function write(bytes: Buffer<ArrayBuffer>) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      stdin.write(bytes, error => {
        if (error) {
          reject(error);
          return;
        }
        if (!signal.aborted) {
          idle.refresh();
        }
        resolve();
      });
    });
  }

  const stage = language ? 'recognize' : 'detect';
  let seconds = 0;
  async function send() {
    for (const bytes of [Buffer.from(language), vad, model]) {
      // oxlint-disable-next-line no-await-in-loop
      await write(u32(bytes.length));
      // oxlint-disable-next-line no-await-in-loop
      await write(bytes);
    }
    let rate: number | undefined;
    let frames = 0;
    for await (const { sampleRate, samples } of options.decode(signal)) {
      if (!rate) {
        rate = sampleRate;
        await write(u32(rate));
      }
      strictAssert(
        rate === sampleRate && samples.length > 0 && samples.length <= rate,
        'Invalid PCM block'
      );
      await write(u32(samples.byteLength));
      await write(
        Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
      );
      frames += samples.length;
      if (!signal.aborted && frames >= (seconds + 1) * rate) {
        seconds = Math.floor(frames / rate);
        options.progress({ state: stage, seconds });
      }
    }
    strictAssert(frames > 0, 'No audio frames');
    stdin.end(u32(0));
  }

  let text = '';
  stdout.setEncoding('utf8');
  stdout.on('error', stop);
  stdout.on('data', (chunk: string) => {
    if (text.length + chunk.length > (language ? (seconds + 1) * 4096 : 64)) {
      stop();
      return;
    }
    text += chunk;
  });
  try {
    const [ok] = await Promise.race([
      Promise.all([closed, send()]),
      canceled.promise,
    ]);
    signal.throwIfAborted();
    strictAssert(ok, 'Voice recognition failed');
    return text.trim();
  } finally {
    clearTimeout(idle);
    if (!stdin.writableEnded) {
      stop();
    }
    signal.removeEventListener('abort', abort);
    await closed;
  }
}

export function createTranscriber(
  userData: string,
  helper: string
): Transcribe {
  const dir = join(userData, 'voice-models.noindex');
  return options =>
    serialize(async (): Promise<Result> => {
      const { signal, approved, progress } = options;
      async function prepare(
        models: ReadonlyArray<Model>
      ): Promise<Result | undefined> {
        signal.throwIfAborted();
        const needed = await missing(dir, models);
        signal.throwIfAborted();
        if (!needed.every(model => approved.includes(model))) {
          return { state: 'consent', models: needed };
        }
        // Each consent covers one batch. Keep its progress continuous when
        // switching from language identification to speech detection.
        const total = needed.reduce((sum, model) => sum + model.bytes, 0);
        let completed = 0;
        try {
          for (const model of needed) {
            signal.throwIfAborted();
            const previous = completed;
            const report = (bytes: number) =>
              progress({
                state: 'downloading',
                model,
                fractionComplete: (previous + bytes) / total,
              });
            report(0);
            // oxlint-disable-next-line no-await-in-loop
            await download(dir, model, signal, report);
            completed += model.bytes;
          }
        } catch {
          return { state: 'downloadFailed' };
        }
        return undefined;
      }

      const prompt = await prepare(detectors);
      if (prompt) {
        return prompt;
      }
      signal.throwIfAborted();
      progress({ state: 'detect' });
      const vad = await load(dir, detectors[1]);
      const language = await infer(
        helper,
        options,
        '',
        vad,
        await load(dir, detectors[0])
      );
      signal.throwIfAborted();
      if (!language || language === 'nospeech') {
        return { state: 'noSpeech' };
      }
      const pack = await forLanguage(dir, language);
      if (!pack) {
        return { state: 'unsupported' };
      }
      const consent = await prepare([pack]);
      if (consent) {
        return consent;
      }
      signal.throwIfAborted();
      progress({ state: 'recognize' });
      const text = await infer(
        helper,
        options,
        language,
        vad,
        await load(dir, pack)
      );
      return text ? { state: 'done', text } : { state: 'noSpeech' };
    });
}
