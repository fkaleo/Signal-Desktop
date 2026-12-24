// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { detectors } from '../services/voiceNote/manifest.std.ts';
import { AUDIO_MPEG } from '../types/MIME.std.ts';
import { DurationInSeconds } from '../util/durations/index.std.ts';
import { getLocalAttachmentUrl } from '../util/getLocalAttachmentUrl.std.ts';
import { eligible } from '../services/voiceNote/eligible.std.ts';
import { createTranscriber } from '../services/voiceNote/transcribe.node.ts';
import {
  forLanguage,
  isModelHost,
  missing,
} from '../services/voiceNote/models.node.ts';

describe('voice note transcription', () => {
  const audio = {
    contentType: AUDIO_MPEG,
    size: 123,
    flags: 1,
    version: 2,
    localKey: 'local',
    path: 'voice',
    fileName: 'note.mp3',
  } as const;
  const url = getLocalAttachmentUrl(audio);
  const incoming = { type: 'incoming', attachments: [audio] } as const;
  const outgoing = { ...incoming, type: 'outgoing' } as const;

  it('allows received and successfully sent local voice notes', () => {
    assert.isTrue(eligible(incoming, undefined, url));
    assert.isTrue(eligible(outgoing, 'sent', url));
    assert.isTrue(eligible(outgoing, 'viewed', url));
    for (const status of [
      'error',
      'partial-sent',
      'sending',
      'paused',
      undefined,
    ] as const) {
      assert.isFalse(eligible(outgoing, status, url));
    }
  });

  it('rejects protected, erased and replaced messages', () => {
    for (const field of [
      'isErased',
      'isViewOnce',
      'messageTimer',
      'deletedForEveryone',
    ]) {
      assert.isFalse(eligible({ ...incoming, [field]: true }, undefined, url));
    }
    assert.isFalse(
      eligible(
        incoming,
        undefined,
        getLocalAttachmentUrl({ ...audio, path: 'other' })
      )
    );
    assert.isFalse(eligible(incoming, undefined, 'https://example.com'));
  });

  it('rejects files, partial downloads, copied attachments and plaintext', () => {
    for (const patch of [
      { flags: 0 },
      { version: 1 as const },
      { pending: true },
      { isCorrupted: true },
      { error: true },
      { backfillError: true },
      { copied: true },
      { localKey: undefined },
    ]) {
      const attachment = { ...audio, ...patch };
      assert.isFalse(
        eligible(
          { type: 'incoming', attachments: [attachment] },
          undefined,
          getLocalAttachmentUrl(attachment)
        )
      );
    }
  });

  it('requires a running unexpired timer on disappearing messages', () => {
    const timed = {
      ...incoming,
      expireTimer: DurationInSeconds.fromSeconds(60),
    };
    assert.isFalse(eligible(timed, undefined, url));
    assert.isFalse(
      eligible(
        { ...timed, expirationStartTimestamp: Date.now() - 60000 },
        undefined,
        url
      )
    );
    assert.isTrue(
      eligible(
        { ...timed, expirationStartTimestamp: Date.now() },
        undefined,
        url
      )
    );
  });

  it('limits redirects to the model host and HTTPS CDN', () => {
    assert.isTrue(isModelHost(new URL('https://huggingface.co/')));
    assert.isTrue(isModelHost(new URL('https://cas-bridge.xethub.hf.co/')));
    for (const host of [
      'http://huggingface.co',
      'https://hf.co.example.org',
      'https://evil-hf.co',
      'https://user@huggingface.co',
      'https://huggingface.co:8443',
    ]) {
      assert.isFalse(isModelHost(new URL(host)));
    }
  });

  describe('model cache', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'voice-note-'));
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('maps detected languages to shared packs and rejects unsupported languages', async () => {
      assert.strictEqual(
        (await forLanguage(dir, 'en'))?.file,
        'en-es-it-pt.tzf.gz'
      );
      assert.strictEqual(
        await forLanguage(dir, 'fr-FR'),
        await forLanguage(dir, 'de')
      );
      assert.strictEqual((await forLanguage(dir, 'fr'))?.file, 'fr-de.tzf.gz');
      assert.isUndefined(await forLanguage(dir, 'other'));
      assert.isUndefined(await forLanguage(dir, 'e'));
    });

    it('rejects corrupt files even at the expected length', async () => {
      const [model] = detectors;
      await writeFile(join(dir, model.sha256), Buffer.alloc(model.bytes));
      assert.deepEqual(await missing(dir, [model]), [model]);
    });

    it('requires consent for all missing detectors before decoding or creating a cache', async () => {
      const transcribe = createTranscriber(dir, 'unused');
      const result = await transcribe({
        signal: new AbortController().signal,
        approved: [detectors[0]],
        progress: () => assert.fail('unexpected progress'),
        decode: () => assert.fail('unexpected decode'),
      });
      assert.deepEqual(result, { state: 'consent', models: detectors });
      assert.deepEqual(await readdir(dir), []);
    });

    it('drops canceled work even after approval', async () => {
      const transcribe = createTranscriber(dir, 'unused');
      const stopped = new Error('stopped');
      try {
        await transcribe({
          signal: AbortSignal.abort(stopped),
          approved: detectors,
          progress: () => assert.fail(),
          decode: () => assert.fail(),
        });
        assert.fail('expected cancellation');
      } catch (error) {
        assert.strictEqual(error, stopped);
      }
      assert.deepEqual(await readdir(dir), []);
    });
  });
});
