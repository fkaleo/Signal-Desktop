// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

export type Model = Readonly<{ file: string; bytes: number; sha256: string }>;

export type Progress =
  | { state: 'detect' | 'recognize' }
  | { state: 'downloading'; model: Model; fractionComplete: number };

export type Result =
  | { state: 'consent'; models: ReadonlyArray<Model> }
  | { state: 'done'; text: string }
  | {
      state:
        | 'noSpeech'
        | 'unsupported'
        | 'tooLong'
        | 'failed'
        | 'downloadFailed';
    };

export type Transcribe = (options: {
  signal: AbortSignal;
  approved: ReadonlyArray<Model>;
  progress: (value: Progress) => void;
  decode: () => Promise<Float32Array<ArrayBuffer> | undefined>;
}) => Promise<Result>;
