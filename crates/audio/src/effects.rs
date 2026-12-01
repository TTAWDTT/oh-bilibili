use std::f32::consts::TAU;

pub(crate) struct OutputEffects {
    rate: f32,
    bands: Vec<[f32; 2]>,
    cutoff: [f32; 2],
    gain: Option<f32>,
    mode: u8,
}

impl OutputEffects {
    pub(crate) fn new(rate: u32, channels: usize) -> Self {
        let rate = rate as f32;
        Self {
            rate,
            bands: vec![[0.0; 2]; channels],
            cutoff: [280.0, 3800.0].map(|hz| 1.0 - (-TAU * hz / rate).exp()),
            gain: None,
            mode: 0,
        }
    }

    pub(crate) fn reset(&mut self) {
        self.bands.fill([0.0; 2]);
        self.gain = None;
    }

    pub(crate) fn process(&mut self, samples: &mut [f32], mode: u8, volume: f32) {
        if mode != self.mode {
            self.reset();
            self.mode = mode;
        }
        let gain = if mode == 0 || samples.is_empty() {
            volume
        } else {
            volume * self.shape_and_level(samples, mode)
        };
        for sample in samples {
            *sample *= gain;
        }
    }

    fn shape_and_level(&mut self, samples: &mut [f32], mode: u8) -> f32 {
        let channels = self.bands.len();
        let mut energy = 0.0;
        let mut peak = 0.0_f32;
        for frame in samples.chunks_mut(channels) {
            for (sample, band) in frame.iter_mut().zip(&mut self.bands) {
                if mode & VOICE != 0 {
                    band[0] += self.cutoff[0] * (*sample - band[0]);
                    band[1] += self.cutoff[1] * (*sample - band[1]);
                    *sample = 0.80 * *sample + 0.60 * (band[1] - band[0]);
                }
                energy += *sample * *sample;
                peak = peak.max(sample.abs());
            }
        }
        let mut gain = 1.0_f32;
        if mode & LEVEL != 0 {
            let rms = (energy / samples.len() as f32).sqrt();
            if rms > 0.003 {
                let target = (0.15 / rms).clamp(0.25, 3.0);
                let previous = self.gain.unwrap_or(target);
                let seconds = samples.len() as f32 / (channels as f32 * self.rate);
                let tau = if previous > target { 0.08 } else { 0.9 };
                self.gain = Some(target + (previous - target) * (-seconds / tau).exp());
            }
            gain = self.gain.unwrap_or(1.0);
        }
        if peak * gain > 1.0 {
            1.0 / peak
        } else {
            gain
        }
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
}
