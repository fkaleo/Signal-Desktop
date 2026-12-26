// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { AxoSymbol } from '@signalapp/axo/AxoSymbol';
import type { LocalizerType } from '../../types/Util.std.ts';
import type {
  Model,
  Progress,
  Result,
  Transcribe,
} from '../../services/voiceNote/types.std.ts';
import { drop } from '../../util/drop.std.ts';
import { strictAssert } from '../../util/assert.std.ts';

const RATE = 16000;
const MAX_SECONDS = 300;
const MAX_BYTES = 16 * 1024 * 1024;

function modelName(i18n: LocalizerType, model: Model): string {
  if (model.file === 'silero_vad.onnx.gz') {
    return i18n('icu:VoiceNote--speechModel');
  }
  if (model.file === 'tinylid.bin.gz') {
    return i18n('icu:VoiceNote--languageModel');
  }
  const intl = i18n.getIntl();
  const languages = model.file.replace(/\.tzf\.gz$/, '').split('-');
  return intl.formatList(
    languages.map(
      code => intl.formatDisplayName(code, { type: 'language' }) ?? code
    )
  );
}

async function decode(
  url: string,
  size: number,
  signal: AbortSignal
): Promise<Float32Array<ArrayBuffer> | undefined> {
  strictAssert(url.startsWith('attachment://v2/'), 'Expected local voice note');
  const response = await fetch(url, {
    signal,
    cache: 'no-store',
    redirect: 'error',
  });
  strictAssert(response.ok, 'Missing voice note');
  const raw = await response.arrayBuffer();
  strictAssert(raw.byteLength === size, 'Incomplete voice note');
  signal.throwIfAborted();
  const context = new OfflineAudioContext(1, 1, RATE);
  const audio = await context.decodeAudioData(raw);
  signal.throwIfAborted();
  if (audio.length > RATE * MAX_SECONDS) {
    return undefined;
  }
  if (audio.numberOfChannels === 1) {
    return audio.getChannelData(0);
  }
  const pcm = new Float32Array(audio.length);
  for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
    const samples = audio.getChannelData(channel);
    for (let i = 0; i < audio.length; i += 1) {
      pcm[i] = (pcm[i] ?? 0) + (samples[i] ?? 0) / audio.numberOfChannels;
    }
    samples.fill(0);
  }
  return pcm;
}

type Props = {
  i18n: LocalizerType;
  url: string;
  size: number;
  duration: number;
  expires?: number;
  transcribe: Transcribe;
};

export function VoiceNoteTranscript({
  i18n,
  url,
  size,
  duration,
  expires,
  transcribe,
}: Props): JSX.Element | null {
  const [view, setView] = useState<Progress | Result | 'expired'>();
  const region = useId();
  const panel = useRef<HTMLDivElement>(null);
  const job = useRef<AbortController | undefined>(undefined);

  // Unmount synchronously invalidates work, including queued jobs and consent.
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function checkExpiry() {
      if (expires == null) {
        return;
      }
      const remaining = expires - Date.now();
      if (remaining <= 0) {
        job.current?.abort();
        setView('expired');
      } else {
        timer = setTimeout(checkExpiry, Math.min(remaining, 0x7fffffff));
      }
    }
    checkExpiry();
    return () => {
      clearTimeout(timer);
      job.current?.abort();
    };
  }, [expires]);

  if (view === 'expired') {
    return null;
  }

  async function start() {
    if (view === 'expired' || (expires != null && expires <= Date.now())) {
      return;
    }
    if (duration > MAX_SECONDS || size > MAX_BYTES) {
      setView({ state: 'tooLong' });
      return;
    }
    job.current?.abort();
    job.current = new AbortController();
    const { signal } = job.current;
    const update = (value: Progress | Result) => {
      if (!signal.aborted && (expires == null || expires > Date.now())) {
        setView(value);
      }
    };
    update({ state: 'detect' });
    try {
      update(
        await transcribe({
          signal,
          approved: view?.state === 'consent' ? view.models : [],
          progress: update,
          decode: () => decode(url, size, signal),
        })
      );
    } catch {
      // Neither decoder errors (which may contain the local URL) nor helper
      // output belong in logs, message attributes or the global store.
      update({ state: 'failed' });
    }
    if (job.current?.signal === signal) {
      job.current = undefined;
    }
  }

  let content: string | undefined;
  let action: string | undefined;
  switch (view?.state) {
    case undefined:
      break;
    case 'consent': {
      const intl = i18n.getIntl();
      const bytes = view.models.reduce((sum, model) => sum + model.bytes, 0);
      content = i18n('icu:VoiceNote--consent', {
        models: intl.formatList(
          view.models.map(model => modelName(i18n, model))
        ),
        size: intl.formatNumber(bytes / 1_000_000, {
          style: 'unit',
          unit: 'megabyte',
          maximumFractionDigits: 1,
        }),
      });
      action = i18n('icu:VoiceNote--download');
      break;
    }
    case 'done':
      content = view.text;
      break;
    case 'downloading':
      content = i18n('icu:VoiceNote--downloading', {
        model: modelName(i18n, view.model),
        fractionComplete: view.fractionComplete,
      });
      break;
    case 'detect':
      content = i18n('icu:VoiceNote--detect');
      break;
    case 'recognize':
      content = i18n('icu:VoiceNote--recognize');
      break;
    case 'failed':
      content = i18n('icu:VoiceNote--failed');
      action = i18n('icu:VoiceNote--retry');
      break;
    case 'downloadFailed':
      content = i18n('icu:VoiceNote--downloadFailed');
      action = i18n('icu:VoiceNote--retry');
      break;
    case 'tooLong':
      content = i18n('icu:VoiceNote--tooLong');
      break;
    case 'unsupported':
      content = i18n('icu:VoiceNote--unsupported');
      break;
    case 'noSpeech':
      content = i18n('icu:VoiceNote--noSpeech');
      break;
    default:
      throw new Error('Unexpected voice note state');
  }

  const busy =
    view?.state === 'detect' ||
    view?.state === 'recognize' ||
    view?.state === 'downloading';
  const cancel = busy || view?.state === 'consent';
  let label = i18n('icu:VoiceNote--transcribe');
  let symbol: AxoSymbol.Name = 'text-square';
  if (cancel) {
    label = i18n('icu:cancel');
    symbol = 'x';
  } else if (view) {
    label = i18n('icu:VoiceNote--collapse');
    symbol = 'chevron-up';
  }

  function toggle() {
    const node = panel.current;
    node?.getAnimations().forEach(animation => animation.cancel());
    if (!view) {
      drop(start());
      return;
    }
    job.current?.abort();
    if (
      node &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      // Animate the space, discarding the text and aborting work immediately.
      node.animate([{ height: `${node.offsetHeight}px` }, { height: '0px' }], {
        duration: 150,
        easing: 'ease-out',
      });
    }
    setView(undefined);
  }

  return (
    // Keep selection and button events from toggling the parent audio player.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className="VoiceNoteTranscript"
      role="group"
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
    >
      <button
        type="button"
        className="VoiceNoteTranscript__toggle"
        aria-controls={region}
        aria-label={label}
        aria-expanded={view != null}
        title={label}
        onClick={toggle}
      >
        <AxoSymbol.Icon symbol={symbol} size={18} label={null} />
      </button>
      <div id={region} ref={panel} className="VoiceNoteTranscript__panel">
        <div role="status" dir="auto">
          {content}
        </div>
        {view?.state === 'consent' && (
          <details className="VoiceNoteTranscript__privacy">
            <summary>{i18n('icu:VoiceNote--downloadDetails')}</summary>
            {i18n('icu:VoiceNote--privacy')}
          </details>
        )}
        {action && (
          <button
            type="button"
            className="VoiceNoteTranscript__action"
            onClick={() => drop(start())}
          >
            {action}
          </button>
        )}
      </div>
    </div>
  );
}
