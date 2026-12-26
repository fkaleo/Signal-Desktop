// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import pLimit from 'p-limit';

import { detectors } from './manifest.std.ts';
import { download, forLanguage, load, missing } from './models.node.ts';
import type { Model, Result, Transcribe } from './types.std.ts';
import { strictAssert } from '../../util/assert.std.ts';
import { MINUTE } from '../../util/durations/index.std.ts';

const serialize = pLimit(1);

function infer(
  helper: string,
  signal: AbortSignal,
  language: string,
  vad: Buffer<ArrayBuffer>,
  model: Buffer<ArrayBuffer>,
  pcm: Float32Array<ArrayBuffer>
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      helper,
      { signal, env: {}, timeout: 5 * MINUTE },
      (error, stdout) => {
        if (error) {
          reject(new Error('Recognition failed'));
        } else {
          resolve(stdout.trim());
        }
      }
    );
    const { stdin } = child;
    strictAssert(stdin, 'No voice helper pipe');
    stdin.on('error', () => child.kill());
    for (const bytes of [
      Buffer.from(language),
      vad,
      model,
      Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
    ]) {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(bytes.length);
      stdin.write(size);
      stdin.write(bytes);
    }
    stdin.end();
  });
}

export function createTranscriber(
  userData: string,
  helper: string
): Transcribe {
  const dir = join(userData, 'voice-models.noindex');
  return ({ signal, approved, progress, decode }) =>
    serialize(async (): Promise<Result> => {
      async function prepare(
        models: ReadonlyArray<Model>
      ): Promise<Result | undefined> {
        signal.throwIfAborted();
        const needed = await missing(dir, models);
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
      const pcm = await decode();
      if (!pcm) {
        return { state: 'tooLong' };
      }
      try {
        signal.throwIfAborted();
        const [lid, vad] = await Promise.all([
          load(dir, detectors[0]),
          load(dir, detectors[1]),
        ]);
        const language = await infer(helper, signal, '', vad, lid, pcm);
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
          signal,
          language,
          vad,
          await load(dir, pack),
          pcm
        );
        return text ? { state: 'done', text } : { state: 'noSpeech' };
      } finally {
        pcm.fill(0);
      }
    });
}
