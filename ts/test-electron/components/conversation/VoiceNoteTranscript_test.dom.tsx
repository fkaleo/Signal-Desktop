// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { VoiceNoteTranscript } from '../../../components/conversation/VoiceNoteTranscript.dom.tsx';

describe('VoiceNoteTranscript', () => {
  it('keeps wrapped lines separate inside a message bubble', async () => {
    const bubble = document.createElement('div');
    bubble.className = 'module-message__container-outer';
    bubble.style.width = '160px';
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
      await act(async () => {
        bubble.querySelector('button')?.click();
      });

      const status = bubble.querySelector('[role="status"]');
      assert.isOk(status);
      assert.strictEqual(status.textContent, text);
      const range = document.createRange();
      range.selectNodeContents(status);
      const [first, second] = range.getClientRects();
      assert.isOk(first);
      assert.isOk(second);
      assert.isAtLeast(second.top, first.bottom);
    } finally {
      act(() => root.unmount());
      bubble.remove();
    }
  });
});
