use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use cpal::traits::{DeviceTrait, StreamTrait};
use ringbuf::traits::{Consumer, Split};
use ringbuf::{HeapProd, HeapRb};

use crate::effects::{OutputEffects, Ramp};
use crate::player::{advance_played, Lifecycle, LinearResampler};
use crate::{AudioError, SharedClock};

pub(crate) struct OutputControls {
    pub(crate) clock: SharedClock,
    pub(crate) volume: Arc<AtomicU32>,
    pub(crate) effects: Arc<AtomicU8>,
    pub(crate) lifecycle: Arc<Lifecycle>,
}

#[repr(u8)]
enum Flush {
    Running,
    Fading,
    Flushed,
}

pub(crate) struct Output {
    _stream: cpal::Stream,
    pub(crate) channels: usize,
    pub(crate) producer: HeapProd<f32>,
    pub(crate) resampler: LinearResampler,
    flush: Arc<AtomicU8>,
    failed: Arc<AtomicBool>,
}

impl Output {
    pub(crate) fn open(
        device: Option<cpal::Device>,
        controls: &OutputControls,
    ) -> Result<Self, AudioError> {
        let device = device.ok_or_else(|| {
            AudioError::Device("没有可用的输出设备，请连接耳机或扬声器后重试".into())
        })?;
        let config = device
            .default_output_config()
            .map_err(|error| AudioError::Device(error.to_string()))?;
        let rate = config.sample_rate();
        let channels = config.channels() as usize;
        let (producer, mut consumer) = HeapRb::<f32>::new(rate as usize * channels * 4).split();
        let flush = Arc::new(AtomicU8::new(Flush::Running as u8));
        let failed = Arc::new(AtomicBool::new(false));
        let cb_failed = failed.clone();
        let cb_flush = flush.clone();
        let clock = controls.clock.clone();
        let volume = controls.volume.clone();
        let effects = controls.effects.clone();
        let lifecycle = controls.lifecycle.clone();
        let mut mixer = OutputMixer::new(
            rate,
            channels,
            f32::from_bits(volume.load(Ordering::Relaxed)),
        );
        let stream = device
            .build_output_stream(
                config.config(),
                move |out: &mut [f32], _| {
                    let flush = cb_flush.load(Ordering::Acquire);
                    let volume = f32::from_bits(volume.load(Ordering::Relaxed));
                    let playing = clock.is_playing()
                        && !lifecycle.is_paused()
                        && flush == Flush::Running as u8;
                    let written = mixer.render(
                        out,
                        &mut consumer,
                        playing,
                        volume,
                        effects.load(Ordering::Relaxed),
                    );
                    advance_played(&clock, written, channels);
                    if playing && lifecycle.on_output(written) {
                        clock.set_playing(false);
                    }
                    let rms = if written == 0 {
                        0.0
                    } else {
                        (out[..written].iter().map(|s| s * s).sum::<f32>() / written as f32).sqrt()
                    };
                    clock.set_level(rms);
                    if flush == Flush::Fading as u8 && mixer.transport.remaining() == 0 {
                        consumer.clear();
                        mixer.effects.reset();
                        cb_flush.store(Flush::Flushed as u8, Ordering::Release);
                    }
                },
                move |error| {
                    if !cb_failed.swap(true, Ordering::AcqRel) {
                        eprintln!("音频输出错误: {error}");
                    }
                },
                None,
            )
            .map_err(|error| AudioError::Device(error.to_string()))?;
        stream
            .play()
            .map_err(|error| AudioError::Device(error.to_string()))?;
        controls.clock.set_sample_rate(rate);
        Ok(Self {
            _stream: stream,
            channels,
            producer,
            resampler: LinearResampler::new(rate as f64, channels),
            flush,
            failed,
        })
    }

    pub(crate) fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    pub(crate) fn flush(&self) {
        self.flush.store(Flush::Fading as u8, Ordering::Release);
        for _ in 0..150 {
            if self.flush.load(Ordering::Acquire) == Flush::Flushed as u8 || self.failed() {
                return;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        self.failed.store(true, Ordering::Release);
    }

    pub(crate) fn release(&self) {
        if !self.failed() {
            self.flush.store(Flush::Running as u8, Ordering::Release);
        }
    }
}

struct OutputMixer {
    transport: Ramp,
    volume: Ramp,
    effects: OutputEffects,
    channels: usize,
}

impl OutputMixer {
    fn new(rate: u32, channels: usize, volume: f32) -> Self {
        Self {
            transport: Ramp::new(0.0, rate, 12),
            volume: Ramp::new(volume, rate, 12),
            effects: OutputEffects::new(rate, channels),
            channels,
        }
    }

    fn render(
        &mut self,
        output: &mut [f32],
        consumer: &mut impl Consumer<Item = f32>,
        playing: bool,
        volume: f32,
        effects: u8,
    ) -> usize {
        self.transport.set(f32::from(playing));
        self.volume.set(volume);
        let limit = if playing {
            output.len()
        } else {
            output.len().min(self.transport.remaining() * self.channels)
        };
        let written = consumer.pop_slice(&mut output[..limit]);
        self.effects.process(&mut output[..written], effects, 1.0);
        for frame in output[..written].chunks_exact_mut(self.channels) {
            let gain = self.transport.next() * self.volume.next();
            for sample in frame {
                *sample *= gain;
            }
        }
        output[written..].fill(0.0);
        if !playing {
            for _ in (written..limit).step_by(self.channels) {
                self.transport.next();
            }
        }
        written
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::effects::{LEVEL, VOICE};
    use ringbuf::traits::{Observer, Producer};

    #[test]
    fn 暂停恢复音量调整和静音平滑过渡() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8192).split();
        producer.push_slice(&[0.5; 8192]);
        let mut mixer = OutputMixer::new(48_000, 1, 1.0);
        let mut output = [0.0; 960];
        let mut last = 0.0_f32;
        for (play, volume, end) in [
            (true, 1.0, 0.5),
            (false, 1.0, 0.0),
            (false, 1.0, 0.0),
            (true, 1.0, 0.5),
            (true, 0.3, 0.15),
            (true, 0.0, 0.0),
            (true, 1.0, 0.5),
        ] {
            let before = consumer.occupied_len();
            let written = mixer.render(&mut output, &mut consumer, play, volume, 0);
            if !play {
                assert!(before - consumer.occupied_len() <= 576);
                assert_eq!(written, before - consumer.occupied_len());
            }
            for sample in output {
                assert!((sample - last).abs() < 0.002);
                last = sample;
            }
            assert!((last - end).abs() < 0.00001);
        }
    }

    #[test]
    fn 音效开关平滑过渡且能随时反向() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8192).split();
        producer.push_slice(&[0.5; 8192]);
        let mut mixer = OutputMixer::new(48_000, 1, 1.0);
        let mut output = [0.0; 480];
        let mut last = 0.0_f32;
        for mode in [
            0,
            0,
            VOICE,
            VOICE | LEVEL,
            VOICE | LEVEL,
            VOICE | LEVEL,
            0,
            0,
            0,
        ] {
            mixer.render(&mut output, &mut consumer, true, 1.0, mode);
            for sample in output {
                assert!((sample - last).abs() < 0.002, "{sample} after {last}");
                last = sample;
            }
        }
        assert_eq!(last, 0.5);
    }
}
