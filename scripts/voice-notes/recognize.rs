// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

//! One short-lived process per pass. No paths, credentials or content in argv.
//! stdin: length-prefixed language (empty for detection), VAD, model and PCM.
//! stdout: only the detected language or plain text. Empty means no speech.
use std::io::{self, Read, Write};
use tinyasr::{DEFAULT_BEAM, Files, Models, Transcription, lid};

fn read(input: &mut impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let len = u32::from_le_bytes(size) as usize;
    if len > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; len];
    input.read_exact(&mut data)?;
    Ok(data)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = io::stdin().lock();
    let language = String::from_utf8(read(&mut input, 64)?)?;
    let vad = read(&mut input, 4 << 20)?;
    let model = read(&mut input, 64 << 20)?;
    let samples = read(&mut input, 300 * 16000 * 4)?;
    let audio: Vec<_> = samples
        .chunks_exact(4)
        .map(|s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]))
        .collect();
    drop(samples);
    let mut out = io::stdout().lock();
    if language.is_empty() {
        let mut detector = lid::Model::from_bytes(&model)?;
        detector.set_vad(&vad)?;
        let speech = detector.speech(&audio).ok_or("vad")?;
        if !speech.is_empty() {
            let scores = detector.predict(&speech, lid::Mode::Exact);
            let (code, _) = detector.top(&scores, 1)[0];
            write!(out, "{code}")?;
        }
    } else {
        let mut models = Models::load(Files {
            asr: &model,
            vad: &vad,
        })?;
        models.set_threads(2);
        let mut first = true;
        for word in Transcription::new(&models, &audio, &[&language], DEFAULT_BEAM).flatten() {
            if !first && !word.join {
                write!(out, " ")?;
            }
            write!(out, "{}", word.text)?;
            first = false;
        }
    }
    Ok(())
}

fn main() {
    if run().is_err() {
        std::process::exit(1);
    }
}
