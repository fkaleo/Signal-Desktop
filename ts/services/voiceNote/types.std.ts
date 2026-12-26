// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

export type Model = Readonly<{ file: string; bytes: number; sha256: string }>;

export type Progress =
  | { state: 'detect' | 'recognize'; seconds?: number }
  | { state: 'downloading'; model: Model; fractionComplete: number };

export type Result =
  | { state: 'consent'; models: ReadonlyArray<Model> }
  | { state: 'done'; text: string }
  | {
      state: 'noSpeech' | 'unsupported' | 'failed' | 'downloadFailed';
    };

export type AudioBlock = Readonly<{
  samples: Float32Array<ArrayBuffer>;
  sampleRate: number;
}>;

export type Transcribe = (options: {
  signal: AbortSignal;
  approved: ReadonlyArray<Model>;
  progress: (value: Progress) => void;
  decode: (signal: AbortSignal) => AsyncIterable<AudioBlock>;
}) => Promise<Result>;
