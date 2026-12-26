// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import frMessages from '../../../../_locales/fr/messages.json';
import { VoiceNoteTranscript } from '../../../components/conversation/VoiceNoteTranscript.dom.tsx';
import type { Result } from '../../../services/voiceNote/types.std.ts';
import { setupI18n } from '../../../util/setupI18n.dom.tsx';

describe('VoiceNoteTranscript', () => {
  it('localizes a shared pack and keeps download details separate from consent', async () => {
    const bubble = document.createElement('div');
    const root = createRoot(bubble);
    const model = { file: 'fr-de.tzf.gz', bytes: 32_300_000, sha256: 'test' };
    const pending = Promise.withResolvers<Result>();
    const i18n = setupI18n('fr', frMessages);
    try {
      act(() => {
        root.render(
          <VoiceNoteTranscript
            i18n={i18n}
            url="attachment://v2/test"
            size={1}
            duration={1}
            transcribe={async ({ approved, progress }) => {
              if (!approved.includes(model)) {
                return { state: 'consent', models: [model] };
              }
              progress({ state: 'downloading', model, fractionComplete: 0.42 });
              return pending.promise;
            }}
          />
        );
      });
      const toggle = bubble.querySelector('button');
      assert.isOk(toggle);
      await act(async () => toggle.click());
      const status = bubble.querySelector('[role="status"]');
      const disclosure = bubble.querySelector('details');
      const summary = bubble.querySelector('summary');
      const download = bubble.querySelector<HTMLButtonElement>(
        '.VoiceNoteTranscript__action'
      );
      assert.isOk(status);
      assert.isOk(disclosure);
      assert.isOk(summary);
      assert.isOk(download);
      assert.match(status.textContent, /32,3\sMo/);
      assert.include(status.textContent, 'français et allemand');
      assert.include(status.textContent, 'Hugging Face');
      assert.notInclude(status.textContent, 'adresse IP');
      assert.isFalse(disclosure.open);
      assert.strictEqual(
        summary.textContent,
        i18n('icu:VoiceNote--downloadDetails')
      );
      act(() => summary.click());
      assert.isTrue(disclosure.open);
      assert.include(disclosure.textContent, 'adresse IP');
      assert.strictEqual(download.textContent, 'Télécharger et continuer');
      await act(async () => download.click());
      assert.isNull(bubble.querySelector('details'));
      assert.match(status.textContent, /42\s%/);
      assert.include(status.textContent, 'français et allemand');
      await act(async () => pending.resolve({ state: 'downloadFailed' }));
      assert.include(bubble.textContent, 'Réessayer');
    } finally {
      act(() => root.unmount());
    }
  });

  it('reports progress on a long note and discards late words after cancellation', async () => {
    const bubble = document.createElement('div');
    const root = createRoot(bubble);
    const pending = Promise.withResolvers<Result>();
    let job: AbortSignal | undefined;
    try {
      act(() => {
        root.render(
          <VoiceNoteTranscript
            i18n={setupI18n('fr', frMessages)}
            url="attachment://v2/test"
            size={32 * 1024 * 1024}
            duration={600}
            transcribe={({ signal, progress }) => {
              job = signal;
              progress({ state: 'recognize', seconds: 360 });
              return pending.promise;
            }}
          />
        );
      });
      const toggle = bubble.querySelector('button');
      assert.isOk(toggle);
      act(() => toggle.click());
      assert.match(bubble.textContent, /60\s%/);
      act(() => toggle.click());
      assert.isTrue(job?.aborted);
      await act(async () => pending.resolve({ state: 'done', text: 'late' }));
      assert.strictEqual(bubble.textContent, '');
      assert.strictEqual(toggle.ariaExpanded, 'false');
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps wrapped lines separate inside a message bubble', async () => {
    const bubble = document.createElement('div');
    bubble.className = 'module-message__container-outer';
    bubble.style.width = 'max-content';
    bubble.style.minWidth = '160px';
    document.body.appendChild(bubble);
    const root = createRoot(bubble);
    const text = 'A voice note long enough to wrap across several lines.';

    try {
      act(() => {
        root.render(
          <VoiceNoteTranscript
            i18n={window.SignalContext.i18n}
            url="attachment://v2/test"
            size={1}
            duration={1}
            transcribe={async () => ({ state: 'done', text })}
          />
        );
      });
      const toggle = bubble.querySelector('button');
      assert.isOk(toggle);
      const { i18n } = window.SignalContext;
      assert.strictEqual(toggle.ariaLabel, i18n('icu:VoiceNote--transcribe'));
      assert.strictEqual(toggle.ariaExpanded, 'false');
      const collapsedWidth = bubble.offsetWidth;
      await act(async () => {
        toggle.click();
      });

      assert.strictEqual(bubble.offsetWidth, collapsedWidth);
      const status = bubble.querySelector('[role="status"]');
      assert.isOk(status);
      assert.strictEqual(status.textContent, text);
      const range = document.createRange();
      range.selectNodeContents(status);
      const [first, second] = range.getClientRects();
      assert.isOk(first);
      assert.isOk(second);
      assert.isAtLeast(second.top, first.bottom);
      assert.strictEqual(toggle.ariaLabel, i18n('icu:VoiceNote--collapse'));
      assert.strictEqual(toggle.ariaExpanded, 'true');
      act(() => toggle.click());
      assert.strictEqual(status.textContent, '');
      assert.strictEqual(toggle.ariaExpanded, 'false');
    } finally {
      act(() => root.unmount());
      bubble.remove();
    }
  });
});
