use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, SampleFormat, SizedSample};
use ringbuf::traits::{Consumer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};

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
        if rate == 0 || channels == 0 {
            return Err(AudioError::Device("输出设备采样率或声道数无效".into()));
        }
        let ring_len = (rate as usize)
            .checked_mul(channels)
            .and_then(|v| v.checked_mul(4))
            .filter(|&n| n > 0)
            .ok_or_else(|| AudioError::Device("输出设备缓冲区参数溢出".into()))?;
        let sample_format = config.sample_format();
        let (producer, consumer) = HeapRb::<f32>::new(ring_len).split();
        let flush = Arc::new(AtomicU8::new(Flush::Running as u8));
        let failed = Arc::new(AtomicBool::new(false));
        let mut runner = StreamRunner {
            mixer: OutputMixer::new(
                rate,
                channels,
                f32::from_bits(controls.volume.load(Ordering::Relaxed)),
            ),
            consumer,
            clock: controls.clock.clone(),
            volume: controls.volume.clone(),
            effects: controls.effects.clone(),
            lifecycle: controls.lifecycle.clone(),
            flush: flush.clone(),
            channels,
        };
        let stream_config = config.config();
        let scratch_len = (rate as usize).saturating_mul(channels).div_euclid(10).max(channels);
        let error_cb = stream_error_callback(Arc::clone(&failed));
        let stream = match sample_format {
            SampleFormat::F32 => device
                .build_output_stream(
                    stream_config,
                    move |out: &mut [f32], _| {
                        let written = runner.fill_f32(out);
                        // `out[written..]` is already zero-filled by `OutputMixer::render`.
                        for sample in &mut out[..written] {
                            *sample = if sample.is_finite() {
                                sample.clamp(-1.0, 1.0)
                            } else {
                                0.0
                            };
                        }
                    },
                    error_cb,
                    None,
                )
                .map_err(|error| AudioError::Device(error.to_string()))?,
            SampleFormat::I8 => build_converted_stream::<i8>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::U8 => build_converted_stream::<u8>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::I16 => build_converted_stream::<i16>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::U16 => build_converted_stream::<u16>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::I24 => build_converted_stream::<cpal::I24>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::U24 => build_converted_stream::<cpal::U24>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::I32 => build_converted_stream::<i32>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::U32 => build_converted_stream::<u32>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::I64 => build_converted_stream::<i64>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::U64 => build_converted_stream::<u64>(&device, stream_config, runner, error_cb, scratch_len)?,
            SampleFormat::F64 => build_converted_stream::<f64>(&device, stream_config, runner, error_cb, scratch_len)?,
            other => {
                return Err(AudioError::Device(format!(
                    "不支持的输出采样格式：{other:?}"
                )));
            }
        };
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

struct StreamRunner {
    mixer: OutputMixer,
    consumer: HeapCons<f32>,
    clock: SharedClock,
    volume: Arc<AtomicU32>,
    effects: Arc<AtomicU8>,
    lifecycle: Arc<Lifecycle>,
    flush: Arc<AtomicU8>,
    channels: usize,
}

impl StreamRunner {
    fn fill_f32(&mut self, out: &mut [f32]) -> usize {
        let flush = self.flush.load(Ordering::Acquire);
        let volume = f32::from_bits(self.volume.load(Ordering::Relaxed));
        let playing = self.clock.is_playing()
            && !self.lifecycle.is_paused()
            && flush == Flush::Running as u8;
        let written = self.mixer.render(
            out,
            &mut self.consumer,
            playing,
            volume,
            self.effects.load(Ordering::Relaxed),
        );
        advance_played(&self.clock, written, self.channels);
        if playing && self.lifecycle.on_output(written) {
            self.clock.set_playing(false);
        }
        let rms = if written == 0 {
            0.0
        } else {
            let sum_sq: f32 = out[..written]
                .iter()
                .filter(|s| s.is_finite())
                .map(|s| s * s)
                .sum();
            let value = (sum_sq / written as f32).sqrt();
            if value.is_finite() {
                value
            } else {
                0.0
            }
        };
        self.clock.set_level(rms);
        if flush == Flush::Fading as u8 && self.mixer.transport.remaining() == 0 {
            self.consumer.clear();
            self.mixer.effects.reset();
            self.flush.store(Flush::Flushed as u8, Ordering::Release);
        }
        written
    }
}

const NON_FATAL_LOG_INTERVAL_NS: u64 = 10_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ErrorAction {
    Fatal,
    Underrun,
    DeviceChanged,
    RealtimeDenied,
}

fn classify_stream_error(kind: ErrorKind) -> ErrorAction {
    match kind {
        ErrorKind::Xrun => ErrorAction::Underrun,
        ErrorKind::DeviceChanged => ErrorAction::DeviceChanged,
        ErrorKind::RealtimeDenied => ErrorAction::RealtimeDenied,
        _ => ErrorAction::Fatal,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LogDecision {
    Suppress,
    Emit { suppressed_before: u64 },
}

/// Lock-free rate limiter safe to call from audio callbacks or property listeners.
struct RateLimiter {
    interval_ns: u64,
    origin: Instant,
    /// `elapsed_ns + 1` of the last emitted log (`0` means nothing emitted yet).
    last_emit_ns_plus_one: AtomicU64,
    suppressed: AtomicU64,
}

impl RateLimiter {
    fn new(interval_ns: u64) -> Self {
        Self {
            interval_ns,
            origin: Instant::now(),
            last_emit_ns_plus_one: AtomicU64::new(0),
            suppressed: AtomicU64::new(0),
        }
    }

    fn try_emit(&self, elapsed_ns: u64) -> LogDecision {
        let now_slot = elapsed_ns.saturating_add(1);
        loop {
            let prev = self.last_emit_ns_plus_one.load(Ordering::Acquire);
            if prev != 0 {
                let last_ns = prev - 1;
                if elapsed_ns.saturating_sub(last_ns) < self.interval_ns {
                    self.suppressed.fetch_add(1, Ordering::Relaxed);
                    return LogDecision::Suppress;
                }
            }
            if self
                .last_emit_ns_plus_one
                .compare_exchange_weak(prev, now_slot, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                let suppressed_before = self.suppressed.swap(0, Ordering::AcqRel);
                return LogDecision::Emit { suppressed_before };
            }
        }
    }
}

fn underrun_limiter() -> &'static RateLimiter {
    static LIMITER: OnceLock<RateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| RateLimiter::new(NON_FATAL_LOG_INTERVAL_NS))
}

fn device_change_limiter() -> &'static RateLimiter {
    static LIMITER: OnceLock<RateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| RateLimiter::new(NON_FATAL_LOG_INTERVAL_NS))
}

const FATAL_ERROR_MSG: &str = "音频输出错误";
const UNDERRUN_ERROR_MSG: &str = "音频输出缓冲波动（已保持播放）";
const DEVICE_CHANGED_ERROR_MSG: &str = "音频输出设备已切换";
const REALTIME_DENIED_ERROR_MSG: &str = "音频线程实时调度受限";

fn elapsed_ns_since_origin(limiter: &RateLimiter) -> u64 {
    limiter
        .origin
        .elapsed()
        .as_nanos()
        .min(u128::from(u64::MAX)) as u64
}

#[cfg(test)]
fn handle_stream_error(
    kind: ErrorKind,
    failed: &AtomicBool,
    realtime_warned: &AtomicBool,
    underruns: &RateLimiter,
    device_changes: &RateLimiter,
    elapsed_ns: u64,
) -> Option<(&'static str, u64)> {
    match classify_stream_error(kind) {
        ErrorAction::Fatal => (!failed.swap(true, Ordering::AcqRel)).then_some((FATAL_ERROR_MSG, 0)),
        ErrorAction::Underrun => match underruns.try_emit(elapsed_ns) {
            LogDecision::Emit { suppressed_before } => {
                Some((UNDERRUN_ERROR_MSG, suppressed_before))
            }
            LogDecision::Suppress => None,
        },
        ErrorAction::DeviceChanged => match device_changes.try_emit(elapsed_ns) {
            LogDecision::Emit { suppressed_before } => {
                Some((DEVICE_CHANGED_ERROR_MSG, suppressed_before))
            }
            LogDecision::Suppress => None,
        },
        ErrorAction::RealtimeDenied => {
            (!realtime_warned.swap(true, Ordering::AcqRel)).then_some((REALTIME_DENIED_ERROR_MSG, 0))
        }
    }
}

fn stream_error_callback(failed: Arc<AtomicBool>) -> impl FnMut(cpal::Error) + Send + 'static {
    let realtime_warned = AtomicBool::new(false);
    move |error: cpal::Error| {
        // Avoid querying `Instant::elapsed()` or initializing limiters for Fatal/RealtimeDenied.
        let emitted = match classify_stream_error(error.kind()) {
            ErrorAction::Fatal => {
                (!failed.swap(true, Ordering::AcqRel)).then_some((FATAL_ERROR_MSG, 0))
            }
            ErrorAction::RealtimeDenied => (!realtime_warned.swap(true, Ordering::AcqRel))
                .then_some((REALTIME_DENIED_ERROR_MSG, 0)),
            ErrorAction::Underrun => {
                let limiter = underrun_limiter();
                match limiter.try_emit(elapsed_ns_since_origin(limiter)) {
                    LogDecision::Emit { suppressed_before } => {
                        Some((UNDERRUN_ERROR_MSG, suppressed_before))
                    }
                    LogDecision::Suppress => None,
                }
            }
            ErrorAction::DeviceChanged => {
                let limiter = device_change_limiter();
                match limiter.try_emit(elapsed_ns_since_origin(limiter)) {
                    LogDecision::Emit { suppressed_before } => {
                        Some((DEVICE_CHANGED_ERROR_MSG, suppressed_before))
                    }
                    LogDecision::Suppress => None,
                }
            }
        };
        if let Some((prefix, suppressed_before)) = emitted {
            if suppressed_before > 0 {
                eprintln!("{prefix}（此前已合并 {suppressed_before} 次）: {error}");
            } else {
                eprintln!("{prefix}: {error}");
            }
        }
    }
}

fn build_converted_stream<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    mut runner: StreamRunner,
    error_cb: impl FnMut(cpal::Error) + Send + 'static,
    initial_capacity: usize,
) -> Result<cpal::Stream, AudioError>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = runner.channels.max(1);
    let scratch_len = (initial_capacity / channels * channels).max(channels);
    let mut scratch = vec![0.0; scratch_len];
    device
        .build_output_stream(
            config,
            move |out: &mut [T], _| {
                for out_chunk in out.chunks_mut(scratch.len()) {
                    let slice = &mut scratch[..out_chunk.len()];
                    let written = runner.fill_f32(slice);
                    for (dst, &src) in out_chunk[..written].iter_mut().zip(slice[..written].iter()) {
                        let sample = if src.is_finite() {
                            src.clamp(-1.0, 1.0)
                        } else {
                            0.0
                        };
                        *dst = T::from_sample(sample);
                    }
                    out_chunk[written..].fill(T::from_sample(0.0));
                }
            },
            error_cb,
            None,
        )
        .map_err(|error| AudioError::Device(error.to_string()))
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
        let channels = self.channels.max(1);
        let raw_limit = if playing {
            output.len()
        } else {
            output
                .len()
                .min(self.transport.remaining().saturating_mul(channels))
        };
        let limit = raw_limit - raw_limit % channels;
        let written = consumer.pop_slice(&mut output[..limit]);
        self.effects.process(&mut output[..written], effects, 1.0);
        let mut last_gain = self.transport.current() * self.volume.current();
        if self.transport.remaining() == 0 && self.volume.remaining() == 0 {
            if last_gain == 0.0 {
                output[..written].fill(0.0);
            } else if last_gain != 1.0 {
                for sample in &mut output[..written] {
                    *sample *= last_gain;
                }
            }
        } else {
            let mut frames = output[..written].chunks_exact_mut(channels);
            for frame in &mut frames {
                let gain = self.transport.next() * self.volume.next();
                last_gain = gain;
                for sample in frame {
                    *sample *= gain;
                }
            }
            for sample in frames.into_remainder() {
                *sample *= last_gain;
            }
        }
        output[written..].fill(0.0);
        if !playing {
            for _ in (written..limit).step_by(channels) {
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

    #[test]
    fn 缓冲欠载不标记流失败且合并重复日志() {
        let failed = AtomicBool::new(false);
        let realtime_warned = AtomicBool::new(false);
        let underruns = RateLimiter::new(10_000_000_000);
        let device_changes = RateLimiter::new(10_000_000_000);

        // 首次 Xrun 输出日志但不标记失败，避免重建正常声卡流。
        assert_eq!(
            handle_stream_error(ErrorKind::Xrun, &failed, &realtime_warned, &underruns, &device_changes, 0),
            Some(("音频输出缓冲波动（已保持播放）", 0))
        );
        assert!(!failed.load(Ordering::Acquire));

        // 窗口内的连续 Xrun 被抑制并累计次数。
        for t_ns in [1_000_000_000, 3_000_000_000, 9_999_999_999] {
            assert_eq!(
                handle_stream_error(ErrorKind::Xrun, &failed, &realtime_warned, &underruns, &device_changes, t_ns),
                None
            );
        }
        assert!(!failed.load(Ordering::Acquire));

        // 超过间隔后重新输出，并带上被合并的次数。
        assert_eq!(
            handle_stream_error(ErrorKind::Xrun, &failed, &realtime_warned, &underruns, &device_changes, 10_000_000_000),
            Some(("音频输出缓冲波动（已保持播放）", 3))
        );
        assert!(!failed.load(Ordering::Acquire));

        // 自动切换设备与实时调度受限也不触发重建。
        assert_eq!(
            handle_stream_error(ErrorKind::DeviceChanged, &failed, &realtime_warned, &underruns, &device_changes, 0),
            Some(("音频输出设备已切换", 0))
        );
        assert_eq!(
            handle_stream_error(ErrorKind::RealtimeDenied, &failed, &realtime_warned, &underruns, &device_changes, 0),
            Some(("音频线程实时调度受限", 0))
        );
        assert_eq!(
            handle_stream_error(ErrorKind::RealtimeDenied, &failed, &realtime_warned, &underruns, &device_changes, 20_000_000_000),
            None
        );
        assert!(!failed.load(Ordering::Acquire));

        // 致命错误仍立即标记失败并只打印一次。
        assert_eq!(
            handle_stream_error(ErrorKind::DeviceNotAvailable, &failed, &realtime_warned, &underruns, &device_changes, 11_000_000_000),
            Some(("音频输出错误", 0))
        );
        assert!(failed.load(Ordering::Acquire));
        assert_eq!(
            handle_stream_error(ErrorKind::StreamInvalidated, &failed, &realtime_warned, &underruns, &device_changes, 12_000_000_000),
            None
        );
    }

    #[test]
    fn 致命流错误分类覆盖常见断流场景() {
        assert_eq!(classify_stream_error(ErrorKind::Xrun), ErrorAction::Underrun);
        assert_eq!(classify_stream_error(ErrorKind::DeviceChanged), ErrorAction::DeviceChanged);
        assert_eq!(classify_stream_error(ErrorKind::RealtimeDenied), ErrorAction::RealtimeDenied);
        for fatal in [
            ErrorKind::DeviceNotAvailable,
            ErrorKind::StreamInvalidated,
            ErrorKind::HostUnavailable,
            ErrorKind::DeviceBusy,
            ErrorKind::PermissionDenied,
            ErrorKind::BackendError,
        ] {
            assert_eq!(classify_stream_error(fatal), ErrorAction::Fatal);
        }
    }
}
