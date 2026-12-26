// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import got from 'got';
import writeFileAtomic from 'write-file-atomic';

import { detectors, packs, REVISION } from './manifest.std.ts';
import type { Model } from './types.std.ts';
import { strictAssert } from '../../util/assert.std.ts';
import { MINUTE } from '../../util/durations/index.std.ts';

const unzip = promisify(gunzip);

export function isModelHost(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    (url.hostname === 'huggingface.co' || url.hostname.endsWith('.hf.co'))
  );
}

function valid(data: Buffer<ArrayBuffer>, model: Model): boolean {
  return (
    data.length === model.bytes &&
    createHash('sha256').update(data).digest('hex') === model.sha256
  );
}

async function cached(
  dir: string,
  model: Model
): Promise<Buffer<ArrayBuffer> | undefined> {
  const path = join(dir, model.sha256);
  try {
    if ((await stat(path)).size === model.bytes) {
      const data = await readFile(path);
      if (valid(data, model)) {
        return data;
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
  return undefined;
}

export async function forLanguage(
  dir: string,
  language: string
): Promise<Model | undefined> {
  const [code] = language.split('-');
  const candidates = packs.filter(
    ({ file }) => code && file.split('.')[0]?.split('-').includes(code)
  );
  // English, for example, is available in multiple multilingual packs.
  if (candidates.length > 1) {
    for (const pack of candidates) {
      // oxlint-disable-next-line no-await-in-loop
      if (await cached(dir, pack)) {
        return pack;
      }
    }
  }
  return candidates[0];
}

export async function missing(
  dir: string,
  models: ReadonlyArray<Model>
): Promise<Array<Model>> {
  const hits = await Promise.all(models.map(model => cached(dir, model)));
  return models.filter((_, i) => !hits[i]);
}

export async function load(
  dir: string,
  model: Model
): Promise<Buffer<ArrayBuffer>> {
  const data = await cached(dir, model);
  strictAssert(data, 'Invalid voice model');
  return unzip(data, { maxOutputLength: 64 * 1024 * 1024 });
}

// Only the pinned manifest selects a URL. No Signal headers, cookies, attachment
// identifiers, detected text or audio are available to the download request.
export async function download(
  dir: string,
  model: Model,
  signal: AbortSignal,
  progress: (downloadedBytes: number) => void
): Promise<void> {
  strictAssert(
    detectors.includes(model) || packs.includes(model),
    'Unknown voice model'
  );
  const url = `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${REVISION}/models/${model.file}`;
  const request = got.stream(url, {
    signal,
    decompress: false,
    headers: { 'accept-encoding': 'identity' },
    retry: { limit: 0 },
    timeout: { request: 3 * MINUTE },
    hooks: {
      beforeRedirect: [
        options => {
          strictAssert(
            options.url && isModelHost(options.url),
            'Unexpected model host'
          );
        },
      ],
    },
  });
  const data = Buffer.alloc(model.bytes);
  let offset = 0;
  let percent = 0;
  try {
    for await (const chunk of request) {
      strictAssert(
        Buffer.isBuffer(chunk) && offset + chunk.length <= data.length,
        'Oversized voice model'
      );
      chunk.copy(data, offset);
      offset += chunk.length;
      const next = Math.floor((offset * 100) / data.length);
      if (next !== percent) {
        percent = next;
        progress(offset);
      }
    }
  } finally {
    // Got streams retain their abort listener after EOF until destroyed.
    request.destroy();
  }
  signal.throwIfAborted();
  strictAssert(
    offset === data.length && valid(data, model),
    'Invalid voice model'
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(dir, model.sha256), data, { mode: 0o600 });
}
