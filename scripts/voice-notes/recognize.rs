// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

//! One process per pass. No paths, credentials or content in argv or stderr.
//! Length-prefixed language, VAD and model, then source rate and bounded
//! length-prefixed mono f32le blocks. Only a zero-length block signals EOF.
use std::io::{self, Read, Write};
use tinyasr::{DEFAULT_BEAM, Files, Models, Transcription, Vad, VadState, lid};

const RATE: usize = 16_000;

fn number(input: &mut impl Read) -> io::Result<usize> {
    let mut bytes = [0; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes) as usize)
}

fn read(input: &mut impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let len = number(input)?;
    if len > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; len];
    input.read_exact(&mut data)?;
    Ok(data)
}

// Reuse TinyASR's sinc filter. Keep real samples on both sides, with
// boundaries aligned to an integral number of input AND output frames.
// No filter reset, rounding drift or artificial silence between blocks.
fn decode(
    input: &mut impl Read,
    mut consume: impl FnMut(&[f32], bool) -> io::Result<()>,
) -> io::Result<()> {
    let rate = number(input)?;
    let invalid = io::ErrorKind::InvalidData;
    if !(8000..=192000).contains(&rate) {
        return Err(invalid.into());
    }
    let halo = if rate % 10 == 0 { rate / 10 } else { rate };
    let mut pcm = Vec::new();
    let mut left = 0;
    loop {
        let bytes = read(input, rate * 4)?;
        if bytes.len() % 4 != 0 {
            return Err(invalid.into());
        }
        for sample in bytes.chunks_exact(4) {
            let v = f32::from_le_bytes(sample.try_into().unwrap());
            if !v.is_finite() {
                return Err(invalid.into());
            }
            pcm.push(v);
        }
        while pcm.len() >= left + rate + halo {
            let block = lid::resample(&pcm[..left + rate + halo], rate as u32, RATE as u32);
            let first = left * RATE / rate;
            consume(&block[first..first + RATE], false)?;
            pcm.drain(..left + rate - halo);
            left = halo;
        }
        if bytes.is_empty() {
            if pcm.is_empty() {
                return Err(invalid.into());
            }
            let block = lid::resample(&pcm, rate as u32, RATE as u32);
            return consume(&block[left * RATE / rate..], true);
        }
    }
}

// The same Silero state, hysteresis and padded ranges as TinyLID's
// speech_ranges. TinyLID consumes only the first 30 s of *speech*.
// Retain enough history for a new onset to qualify, even across reads.
fn detect(input: &mut impl Read, vad: &[u8]) -> Result<Vec<f32>, &'static str> {
    const CHUNK: usize = 512;
    const PAD: usize = RATE / 5;
    const MIN_VOICE: usize = RATE / 4;
    const MAX: usize = 30 * RATE;
    let vad = Vad::from_onnx(vad)?;
    let mut state = VadState::new();
    let mut speech = Vec::new();
    let mut buf = Vec::new();
    let (mut start, mut quiet) = (None, None);
    let (mut base, mut at, mut next, mut through) = (0, 0, 0, 0);
    decode(input, |samples, last| {
        if speech.len() == MAX {
            return Ok(());
        }
        buf.extend_from_slice(samples);
        while at + CHUNK <= base + buf.len() {
            let i = at - base;
            let p = vad.chunk(&mut state, &buf[i..i + CHUNK]);
            if start.is_none() && p > 0.5 {
                start = Some(at);
            }
            if let Some(s) = start {
                if p > 0.35 {
                    quiet = None;
                } else if at + CHUNK - *quiet.get_or_insert(at) >= RATE / 10 {
                    start = None;
                }
                let end = quiet.unwrap_or(at + CHUNK);
                if end - s >= MIN_VOICE {
                    next = next.max(s.saturating_sub(PAD));
                    through = end + PAD;
                }
            }
            at += CHUNK;
            let stop = through.min(at);
            if next < stop {
                let count = (stop - next).min(MAX - speech.len());
                speech.extend_from_slice(&buf[next - base..next - base + count]);
                next += count;
                if speech.len() == MAX {
                    break;
                }
            }
        }
        // VAD ignores a partial final frame, but keep it in the trailing pad.
        if last && next < through && speech.len() < MAX {
            let end = through.min(base + buf.len()).min(next + MAX - speech.len());
            speech.extend_from_slice(&buf[next - base..end - base]);
        }
        let drop = at
            .saturating_sub(PAD + MIN_VOICE + CHUNK)
            .saturating_sub(base);
        buf.drain(..drop);
        base += drop;
        Ok(())
    })
    .map_err(|_| "input")?;
    Ok(speech)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = io::stdin().lock();
    let language = String::from_utf8(read(&mut input, 64)?)?;
    let vad = read(&mut input, 4 << 20)?;
    let model = read(&mut input, 64 << 20)?;
    let mut out = io::stdout().lock();
    if language.is_empty() {
        let speech = detect(&mut input, &vad)?;
        if !speech.is_empty() {
            let detector = lid::Model::from_bytes(&model)?;
            let scores = detector.predict(&speech, lid::Mode::Exact);
            let (code, _) = detector.top(&scores, 1)[0];
            write!(out, "{code}")?;
        }
    } else {
        let mut models = Models::load(Files {
            asr: &model,
            vad: &vad,
        })?;
        drop(model);
        models.set_threads(2);
        let mut file = Transcription::new(&models, &[], &[&language], DEFAULT_BEAM);
        let mut first = true;
        decode(&mut input, |pcm, last| {
            for word in file.push_pcm(pcm, last) {
                if !first && !word.join {
                    write!(out, " ")?;
                }
                write!(out, "{}", word.text)?;
                first = false;
            }
            out.flush()
        })?;
    }
    Ok(())
}

fn main() {
    if run().is_err() {
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampling_matches_one_pass_across_packet_edges() {
        for rate in [8000u32, 16000, 44100, 48000] {
            let samples: Vec<f32> = (0..rate * 3 + 117)
                .map(|i| (i as f32 * 0.07).sin())
                .collect();
            let mut input = rate.to_le_bytes().to_vec();
            for block in samples.chunks(947) {
                input.extend_from_slice(&(block.len() as u32 * 4).to_le_bytes());
                for sample in block {
                    input.extend_from_slice(&sample.to_le_bytes());
                }
            }
            input.extend_from_slice(&0u32.to_le_bytes());
            let mut actual = Vec::new();
            let mut finishes = 0;
            decode(&mut input.as_slice(), |pcm, last| {
                actual.extend_from_slice(pcm);
                finishes += usize::from(last);
                Ok(())
            })
            .unwrap();
            let expected = lid::resample(&samples, rate, RATE as u32);
            assert_eq!(finishes, 1);
            assert_eq!(actual.len(), expected.len());
            assert!(
                actual
                    .iter()
                    .zip(expected)
                    .all(|(a, b)| (a - b).abs() < 1e-6)
            );
        }
    }

    #[test]
    fn rejects_truncated_unaligned_oversize_and_nonfinite_blocks() {
        for data in [
            vec![4],
            vec![4, 0],
            vec![1, 0, 0],
            vec![64004],
            vec![4, f32::NAN.to_bits(), 0],
        ] {
            let bytes: Vec<u8> = std::iter::once(16_000u32)
                .chain(data)
                .flat_map(u32::to_le_bytes)
                .collect();
            assert!(decode(&mut bytes.as_slice(), |_, _| Ok(())).is_err());
        }
    }
}
