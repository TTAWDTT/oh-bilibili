use std::f32::consts::TAU;

pub(crate) struct Ramp {
    gain: f32,
    target: f32,
    remaining: usize,
    frames: usize,
}

impl Ramp {
    pub(crate) fn new(gain: f32, rate: u32, ms: u32) -> Self {
        Self {
            gain,
            target: gain,
            remaining: 0,
            frames: (rate as usize * ms as usize / 1000).max(1),
        }
    }

    pub(crate) fn set(&mut self, target: f32) {
        if self.target != target {
            self.target = target;
            self.remaining = if self.gain == target { 0 } else { self.frames };
        }
    }

    pub(crate) fn next(&mut self) -> f32 {
        if self.remaining > 0 {
            self.gain += (self.target - self.gain) / self.remaining as f32;
            self.remaining -= 1;
        }
        self.gain
    }

    pub(crate) fn current(&self) -> f32 {
        self.gain
    }

    pub(crate) fn remaining(&self) -> usize {
        self.remaining
    }
}

pub(crate) struct OutputEffects {
    rate: f32,
    bands: Vec<[f32; 2]>,
    cutoff: [f32; 2],
    gain: Option<f32>,
    voice: Ramp,
    level: Ramp,
}

impl OutputEffects {
    pub(crate) fn new(rate: u32, channels: usize) -> Self {
        Self {
            rate: rate as f32,
            bands: vec![[0.0; 2]; channels],
            cutoff: [280.0, 3800.0].map(|hz| 1.0 - (-TAU * hz / rate as f32).exp()),
            gain: None,
            voice: Ramp::new(0.0, rate, 25),
            level: Ramp::new(0.0, rate, 25),
        }
    }

    pub(crate) fn reset(&mut self) {
        self.bands.fill([0.0; 2]);
        self.gain = None;
    }

    pub(crate) fn process(&mut self, samples: &mut [f32], mode: u8, volume: f32) {
        if samples.is_empty() {
            return;
        }
        let channels = self.bands.len();
        if channels == 0 {
            return;
        }
        self.voice.set(f32::from(mode & VOICE != 0));
        self.level.set(f32::from(mode & LEVEL != 0));
        let effects_active = mode != 0 || self.voice.remaining() > 0 || self.level.remaining() > 0;
        if !effects_active {
            for sample in samples {
                if sample.is_finite() {
                    *sample *= volume;
                } else {
                    *sample = 0.0;
                }
            }
            return;
        }
        let mut energy = 0.0;
        let mut frames_iter = samples.chunks_exact_mut(channels);
        for frame in &mut frames_iter {
            let voice = self.voice.next();
            for (sample, band) in frame.iter_mut().zip(&mut self.bands) {
                let x = if sample.is_finite() {
                    sample.clamp(-4.0, 4.0)
                } else {
                    0.0
                };
                *sample = x;
                band[0] += self.cutoff[0] * (x - band[0]);
                band[1] += self.cutoff[1] * (x - band[1]);
                let filtered = 0.8 * x + 0.6 * (band[1] - band[0]);
                let mixed = x + (filtered - x) * voice;
                *sample = if mixed.is_finite() { mixed } else { 0.0 };
                energy += *sample * *sample;
            }
        }
        for sample in frames_iter.into_remainder() {
            *sample = if sample.is_finite() {
                sample.clamp(-4.0, 4.0)
            } else {
                0.0
            };
        }

        if mode & VOICE == 0 && self.voice.remaining() == 0 {
            self.bands.fill([0.0; 2]);
        }
        let rms = (energy / samples.len() as f32).sqrt();
        let previous = self.gain.unwrap_or_else(|| normalization(rms));
        let next = if rms > 0.003 {
            let target = normalization(rms);
            let seconds = samples.len() as f32 / (channels as f32 * self.rate);
            let tau = if previous > target { 0.08 } else { 0.9 };
            target + (previous - target) * (-seconds / tau).exp()
        } else {
            previous
        };
        self.gain = Some(next);
        let frames = (samples.len() / channels).max(1) as f32;
        let mut last_gain = (1.0 + (previous - 1.0) * self.level.current()) * volume;
        let mut output_frames = samples.chunks_exact_mut(channels);
        for (i, frame) in (&mut output_frames).enumerate() {
            let normalized = previous + (next - previous) * (i + 1) as f32 / frames;
            let gain = (1.0 + (normalized - 1.0) * self.level.next()) * volume;
            last_gain = gain;
            for sample in frame {
                let out = *sample * gain;
                *sample = if out.is_finite() {
                    out.clamp(-1.0, 1.0)
                } else {
                    0.0
                };
            }
        }
        for sample in output_frames.into_remainder() {
            let out = *sample * last_gain;
            *sample = if out.is_finite() {
                out.clamp(-1.0, 1.0)
            } else {
                0.0
            };
        }
    }
}

fn normalization(rms: f32) -> f32 {
    if rms > 0.003 {
        (0.15 / rms).clamp(0.25, 3.0)
    } else {
        1.0
    }
}

pub(crate) const LEVEL: u8 = 1;
pub(crate) const VOICE: u8 = 2;

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(frequency: f32, amplitude: f32) -> Vec<f32> {
        (0..48_000)
            .map(|i| (TAU * frequency * i as f32 / 48_000.0).sin() * amplitude)
            .collect()
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
    }

    #[test]
    fn 音量一致缩小素材响度差并保住峰值() {
        let mut processor = OutputEffects::new(48_000, 1);
        let mut quiet = tone(1000.0, 0.08);
        let mut loud = tone(1000.0, 0.8);
        for clip in [&mut quiet, &mut loud] {
            processor.reset();
            for block in clip.chunks_mut(480) {
                processor.process(block, LEVEL, 1.0);
            }
        }
        assert!((rms(&quiet) - rms(&loud)).abs() < 0.01);
        let mut peak = [0.005; 480];
        peak[0] = 0.99;
        processor.process(&mut peak, LEVEL | VOICE, 1.0);
        assert!(peak.iter().all(|value| value.abs() <= 1.0));
    }

    #[test]
    fn 打开音效时静音和睡眠渐弱仍作用于最终输出() {
        let source = tone(1200.0, 0.35);
        let render = |volume| {
            let mut audio = source.clone();
            OutputEffects::new(48_000, 1).process(&mut audio, LEVEL | VOICE, volume);
            audio
        };
        let full = rms(&render(1.0));
        assert!(full > 0.1);
        assert!((rms(&render(0.25)) / full - 0.25).abs() < 0.001);
        assert!(render(0.0).iter().all(|&sample| sample == 0.0));
    }

    #[test]
    fn 人声优先保留声道且关闭音效不改变样本() {
        let mut processor = OutputEffects::new(48_000, 2);
        let bass = tone(80.0, 0.5);
        let speech = tone(1600.0, 0.5);
        let original: Vec<_> = bass
            .iter()
            .zip(&speech)
            .flat_map(|(&l, &r)| [l, r])
            .collect();
        let mut audio = original.clone();
        processor.process(&mut audio, 0, 1.0);
        assert_eq!(audio, original);
        processor.process(&mut audio, VOICE, 1.0);
        let (left, right): (Vec<_>, Vec<_>) = audio.chunks_exact(2).map(|f| (f[0], f[1])).unzip();
        assert!(rms(&right) / rms(&left) > 1.45);
        processor.process(&mut audio, 0, 1.0);
        let mut silence = [0.0; 32];
        processor.process(&mut silence, LEVEL | VOICE, 1.0);
        assert_eq!(silence, [0.0; 32]);
    }

    #[test]
    fn 非有限输入样本不会污染人声滤波器和自动增益状态() {
        let mut processor = OutputEffects::new(48_000, 2);
        let mut poisoned = [f32::NAN; 16];
        processor.process(&mut poisoned, LEVEL | VOICE, 1.0);
        assert!(poisoned.iter().all(|sample| sample.is_finite()));

        let wave = tone(1200.0, 0.3);
        let mut audio: Vec<_> = wave.iter().flat_map(|&s| [s, s]).collect();
        processor.process(&mut audio, LEVEL | VOICE, 1.0);
        assert!(audio.iter().all(|sample| sample.is_finite()));
        assert!(rms(&audio) > 0.05);

        let mut extreme = [f32::MAX, -f32::MAX, f32::NAN, f32::INFINITY, 0.25, -0.25];
        processor.reset();
        processor.process(&mut extreme, LEVEL, 1.0);
        assert!(
            extreme.iter().all(|sample| sample.is_finite() && sample.abs() <= 1.0),
            "{extreme:?}"
        );
        let mut follow = vec![0.1; 128];
        processor.process(&mut follow, VOICE | LEVEL, 1.0);
        assert!(follow.iter().all(|sample| sample.is_finite() && sample.abs() <= 1.0));

        let mut bypass_processor = OutputEffects::new(48_000, 1);
        let mut bypass = [f32::NAN, f32::INFINITY, 0.5];
        bypass_processor.process(&mut bypass, 0, 0.5);
        assert_eq!(bypass, [0.0, 0.0, 0.25]);
    }
}
