//! 播放引擎：解码线程 + 声卡输出。
//!
//! 声卡回调在自己的线程上，解码在另一个线程上，中间是一个无锁环形缓冲。
//! 位置由回调按帧数推进，是全应用唯一的时间真值。

use std::collections::VecDeque;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{channel, sync_channel, Receiver, Sender, SyncSender, TryRecvError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::Duration;

use cpal::traits::HostTrait;
use ringbuf::traits::{Observer, Producer};
#[cfg(test)]
use ringbuf::{
    traits::{Consumer, Split},
    HeapRb,
};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::{Error, SeekErrorKind};
use symphonia::core::formats::{FormatOptions, FormatReader, Packet, SeekMode, SeekTo, SeekedTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{Time, TimeBase};

use crate::effects::{LEVEL, VOICE};
use crate::indexed_mp4::{IndexedMp4, SegmentIndex};
use crate::output::{Output, OutputControls};
use crate::stretch::{TimeStretch, MAX_SAMPLE_RATE, MIN_SAMPLE_RATE};
use crate::AudioError;
use crate::{Clock, Media, PlaybackSpeed, SharedClock};

fn validate_sample_rate(rate: u32) -> Result<u32, AudioError> {
    if (MIN_SAMPLE_RATE..=MAX_SAMPLE_RATE).contains(&rate) {
        Ok(rate)
    } else {
        Err(AudioError::Decode(format!(
            "不支持的采样率：{rate} Hz（允许范围 {MIN_SAMPLE_RATE}..={MAX_SAMPLE_RATE} Hz）"
        )))
    }
}

#[derive(Clone, Copy)]
enum StartPosition {
    Start,
    Exact(u64),
    Resume(u64),
}

impl StartPosition {
    fn initial_clock_ms(self) -> u64 {
        match self {
            Self::Start => 0,
            Self::Exact(ms) | Self::Resume(ms) => ms,
        }
    }
}

enum Cmd {
    Connect {
        rebuild: bool,
        device: fn() -> Option<cpal::Device>,
        done: Sender<Result<(), AudioError>>,
    },
    Load {
        media: Media,
        measure_duration: bool,
        start: StartPosition,
    },
    Replace {
        audio: PreparedAudio,
        paused: bool,
        done: Sender<Result<(), AudioError>>,
    },
    Play,
    Seek(u64, Option<SeekReceipt>),
    SeekResume(u64),
    /// 播放倍速，0.5..=2.0。
    SetSpeed(PlaybackSpeed),
    Stop,
    Ping,
    Shutdown,
}

/// 按「真的送到声卡的样本数」推进时钟。
///
/// 不能按输出缓冲长度推进：缓冲空了（歌播完或网络卡住）时那里面是静音，
/// 推进它会让位置一路涨到远超时长——实测一首 2:17 的歌被存成了 42:02。
/// 音频侧追迹。只在设置 `BILIMUSIC_AUDIO_TRACE` 时打印，
/// 平时安静；排查「位置不动」这类问题时打开就能看到解码线程为什么停。
fn trace(message: &str) {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    if *ENABLED.get_or_init(|| std::env::var_os("BILIMUSIC_AUDIO_TRACE").is_some()) {
        eprintln!("[audio] {message}");
    }
}

pub(crate) fn advance_played(clock: &Clock, written_samples: usize, channels: usize) {
    if channels == 0 {
        return;
    }
    let frames = (written_samples / channels) as u64;
    if frames > 0 {
        clock.advance(frames);
    }
}

/// 当前这一次加载的播放生命周期。
///
/// `started` 只有在声卡真的取走第一批样本后才成立；`ended` 只有在解码器
/// 已经读完、环形缓冲也排空后才成立。两个条件都不看墙钟或位置数字。
#[derive(Default)]
pub(crate) struct Lifecycle {
    duration_ms: AtomicU64,
    armed: AtomicBool,
    started: AtomicBool,
    end: AtomicU8,
    failed: AtomicBool,
    paused: AtomicBool,
}

#[repr(u8)]
enum End {
    Open,
    Draining,
    Finished,
    Observed,
}

impl Lifecycle {
    fn reset_load(&self) {
        self.duration_ms.store(0, Ordering::Release);
        self.armed.store(false, Ordering::Release);
        self.started.store(false, Ordering::Release);
        self.clear_eof();
        self.failed.store(false, Ordering::Release);
    }

    fn clear_eof(&self) {
        self.end.store(End::Open as u8, Ordering::Release);
    }

    fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }

    fn mark_started(&self, written: usize) {
        if written > 0 && self.armed.load(Ordering::Acquire) && !self.is_paused() {
            self.started.store(true, Ordering::Release);
        }
    }

    fn arm(&self) {
        self.armed.store(true, Ordering::Release);
    }

    fn mark_eof(&self) {
        self.transition_end(End::Open, End::Draining);
    }

    /// 声卡回调在每次 pop 之后调用。返回值表示这一次真的播完了。
    pub(crate) fn on_output(&self, written: usize) -> bool {
        if written > 0 {
            self.mark_started(written);
            return false;
        }
        self.transition_end(End::Draining, End::Finished)
    }

    fn mark_failed(&self) {
        self.failed.store(true, Ordering::Release);
    }

    fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }

    fn failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    fn is_ended(&self) -> bool {
        self.end.load(Ordering::Acquire) >= End::Finished as u8
    }

    fn peek_ended(&self) -> bool {
        self.end.load(Ordering::Acquire) == End::Finished as u8
    }

    fn take_ended(&self) -> bool {
        self.transition_end(End::Finished, End::Observed)
    }

    fn transition_end(&self, from: End, to: End) -> bool {
        self.end
            .compare_exchange(from as u8, to as u8, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

#[derive(Clone, Debug)]
struct EngineHandle {
    tx: Sender<Cmd>,
    thread: thread::Thread,
}

impl EngineHandle {
    fn send(&self, cmd: Cmd) -> Result<(), std::sync::mpsc::SendError<Cmd>> {
        let result = self.tx.send(cmd);
        if result.is_ok() {
            self.thread.unpark();
        }
        result
    }
}

pub struct Player {
    connecting: Mutex<()>,
    output: Mutex<Option<EngineHandle>>,
    available: Arc<AtomicBool>,
    clock: SharedClock,
    volume_bits: Arc<AtomicU32>,
    effects: Arc<AtomicU8>,
    lifecycle: Arc<Lifecycle>,
}

impl Default for Player {
    fn default() -> Self {
        Self {
            connecting: Mutex::default(),
            output: Mutex::default(),
            available: Arc::default(),
            clock: Arc::default(),
            volume_bits: Arc::new(AtomicU32::new(0.7f32.to_bits())),
            effects: Arc::default(),
            lifecycle: Arc::default(),
        }
    }
}

fn default_output() -> Option<cpal::Device> {
    cpal::default_host().default_output_device()
}

impl Player {
    pub fn start() -> Result<Player, AudioError> {
        let player = Self::default();
        player.connect_output()?;
        Ok(player)
    }

    pub fn connect_output(&self) -> Result<(), AudioError> {
        self.connect(default_output).map(|_| ())
    }

    pub fn reconnect_output(&self) -> Receiver<Result<(), AudioError>> {
        self.reconnect_with(default_output)
    }

    fn lock_output(&self) -> std::sync::MutexGuard<'_, Option<EngineHandle>> {
        self.output.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn reconnect_with(
        &self,
        device: fn() -> Option<cpal::Device>,
    ) -> Receiver<Result<(), AudioError>> {
        if let Some(handle) = self.lock_output().as_ref() {
            return request_output(handle, true, device);
        }
        let (done, ready) = channel();
        let _ = done.send(Ok(()));
        ready
    }

    fn connect(&self, device: fn() -> Option<cpal::Device>) -> Result<EngineHandle, AudioError> {
        let _connecting = self.connecting.lock().unwrap_or_else(|e| e.into_inner());
        let existing = self.lock_output().clone();
        if let Some(handle) = existing {
            if handle.send(Cmd::Ping).is_err() {
                *self.lock_output() = None;
                self.available.store(false, Ordering::Release);
            } else if !self.available.load(Ordering::Acquire) {
                match request_output(&handle, false, device).recv() {
                    Ok(Ok(())) => return Ok(handle),
                    Ok(Err(error)) => return Err(error),
                    Err(_) => {
                        *self.lock_output() = None;
                        self.available.store(false, Ordering::Release);
                    }
                }
            } else {
                return Ok(handle);
            }
        }
        let (tx, rx) = channel();
        let (ready_tx, ready_rx) = channel();
        let controls = OutputControls {
            clock: self.clock.clone(),
            volume: self.volume_bits.clone(),
            effects: self.effects.clone(),
            lifecycle: self.lifecycle.clone(),
        };
        let available = self.available.clone();
        let join = std::thread::Builder::new()
            .name("bilimusic-audio".into())
            .spawn(move || run_engine(rx, controls, available, device(), ready_tx))
            .map_err(|e| AudioError::Device(e.to_string()))?;
        let handle = EngineHandle {
            tx,
            thread: join.thread().clone(),
        };
        ready_rx
            .recv()
            .map_err(|e| AudioError::Device(e.to_string()))??;
        let mut output = self.lock_output();
        *output = Some(handle.clone());
        let _ = handle.send(Cmd::SetSpeed(self.clock.speed()));
        Ok(handle)
    }

    fn send(&self, cmd: Cmd) {
        if let Some(handle) = self.lock_output().as_ref() {
            let _ = handle.send(cmd);
        }
    }

    pub fn clock(&self) -> SharedClock {
        self.clock.clone()
    }

    /// 立即把共享时钟归零。切歌开始到新流加载完成之间，旧时钟还会被
    /// 上层快照读到，先归零才不会把上一条的位置显示到新视频上。
    pub fn reset_clock(&self) {
        self.clock.reset(self.clock.sample_rate());
    }

    /// 取走「自然播放到结尾」标记。
    pub fn take_ended(&self) -> bool {
        self.lifecycle.take_ended()
    }

    /// 只看不清，供「是不是卡住」的判断用。
    pub fn peek_ended(&self) -> bool {
        self.lifecycle.peek_ended()
    }

    /// 当前这一次加载是否已经开始向声卡输出样本。
    pub fn is_started(&self) -> bool {
        self.lifecycle.is_started()
    }

    pub fn is_paused(&self) -> bool {
        self.lifecycle.is_paused()
    }

    pub fn ready_while_paused(&self) -> bool {
        self.lifecycle.armed.load(Ordering::Acquire) && self.lifecycle.is_paused()
    }

    /// 解码器是否没打开成功。用于把 loading 从永久等待里救出来。
    pub fn load_failed(&self) -> bool {
        self.lifecycle.failed()
    }

    pub fn duration_ms(&self) -> u64 {
        self.lifecycle.duration_ms.load(Ordering::Acquire)
    }

    pub fn device_rate(&self) -> u32 {
        self.clock.sample_rate()
    }

    pub fn load(&self, media: Media) -> Result<(), AudioError> {
        self.load_source(media, false, StartPosition::Start, default_output)
    }

    pub fn load_local(&self, media: Media) -> Result<(), AudioError> {
        self.load_source(media, true, StartPosition::Start, default_output)
    }

    /// 加载本地音频并在解码器打开后原子定位；`skip_near_end` 为真且位置落在片尾 1 秒内时从头播。
    pub fn load_local_at(
        &self,
        media: Media,
        position_ms: u64,
        skip_near_end: bool,
    ) -> Result<(), AudioError> {
        let start = if position_ms == 0 {
            StartPosition::Start
        } else if skip_near_end {
            StartPosition::Resume(position_ms)
        } else {
            StartPosition::Exact(position_ms)
        };
        self.load_source(media, true, start, default_output)
    }

    fn load_source(
        &self,
        media: Media,
        measure_duration: bool,
        start: StartPosition,
        device: fn() -> Option<cpal::Device>,
    ) -> Result<(), AudioError> {
        let handle = self.connect(device)?;
        self.lifecycle.reset_load();
        self.clock.seek_to_ms(start.initial_clock_ms());
        handle
            .send(Cmd::Load {
                media,
                measure_duration,
                start,
            })
            .map_err(|_| AudioError::Device("音频线程已退出".into()))
    }
    pub fn load_prepared(&self, audio: PreparedAudio, paused: bool) -> Result<(), AudioError> {
        let handle = self.connect(default_output)?;
        let (done, ready) = channel();
        handle
            .send(Cmd::Replace { audio, paused, done })
            .map_err(|_| AudioError::Device("音频线程已退出".into()))?;
        ready.recv().map_err(|error| AudioError::Device(error.to_string()))?
    }

    pub fn play(&self) {
        self.lifecycle.set_paused(false);
        self.send(Cmd::Play);
    }
    pub fn pause(&self) {
        self.lifecycle.set_paused(true);
        self.clock.set_playing(false);
    }
    pub fn stop(&self) {
        self.lifecycle.set_paused(false);
        self.lifecycle.reset_load();
        self.send(Cmd::Stop);
    }
    pub fn seek(&self, position_ms: u64) {
        self.send(Cmd::Seek(position_ms, None));
    }
    /// 续播定位：若目标落在真实时长最后 1 秒以内，则忽略定位从头播放。
    pub fn seek_resume(&self, position_ms: u64) {
        self.send(Cmd::SeekResume(position_ms));
    }
    pub fn seek_with_receipt(&self, position_ms: u64) -> Receiver<Result<(), AudioError>> {
        let (done, finished) = channel();
        self.send(Cmd::Seek(position_ms, Some(done)));
        finished
    }
    /// 设置播放倍速。0.5 到 2.0，超范围会被夹住。
    pub fn set_speed(&self, speed: f64) {
        let speed = PlaybackSpeed::new(speed);
        let mut output = self.lock_output();
        self.clock.set_playback_speed(speed);
        if let Some(handle) = output.as_ref() {
            if handle.send(Cmd::SetSpeed(speed)).is_err() {
                *output = None;
                self.available.store(false, Ordering::Release);
            }
        }
    }

    pub fn set_audio_effects(&self, normalize: bool, voice: bool) {
        let flags = u8::from(normalize) * LEVEL | u8::from(voice) * VOICE;
        self.effects.store(flags, Ordering::Relaxed);
    }

    pub fn set_volume(&self, v: f32) {
        if !v.is_finite() {
            return;
        }
        self.volume_bits
            .store(v.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    }
    pub fn volume(&self) -> f32 {
        f32::from_bits(self.volume_bits.load(Ordering::Relaxed))
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.send(Cmd::Shutdown);
    }
}

fn request_output(
    handle: &EngineHandle,
    rebuild: bool,
    device: fn() -> Option<cpal::Device>,
) -> Receiver<Result<(), AudioError>> {
    let (done, ready) = channel();
    let _ = handle.send(Cmd::Connect {
        rebuild,
        device,
        done,
    });
    ready
}

struct Session {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn symphonia::core::codecs::Decoder>,
    track_id: u32,
    sample_rate: u32,
    time_base: TimeBase,
    duration_ms: u64,
    index: Option<IndexedMp4>,
    timestamp_offset: u64,
}

impl Session {
    fn next_packet(&mut self) -> symphonia::core::errors::Result<Packet> {
        let mut packet = self.format.next_packet()?;
        packet.ts = packet.ts.saturating_add(self.timestamp_offset);
        Ok(packet)
    }

    fn read_pcm(&mut self) -> Result<Option<PcmChunk>, AudioError> {
        self.read_pcm_into(None)
    }

    fn read_pcm_into(
        &mut self,
        mut reusable: Option<SampleBuffer<f32>>,
    ) -> Result<Option<PcmChunk>, AudioError> {
        loop {
            let packet = match self.next_packet() {
                Ok(packet) => packet,
                Err(Error::IoError(error)) if error.kind() == io::ErrorKind::UnexpectedEof => {
                    return Ok(None);
                }
                Err(error) => return Err(AudioError::Decode(error.to_string())),
            };
            if packet.track_id() != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(decoded) => {
                    let spec = *decoded.spec();
                    let sample_rate = validate_sample_rate(spec.rate)?;
                    let channels = spec.channels.count();
                    let required = decoded.frames().saturating_mul(channels);
                    let mut samples = match reusable.take() {
                        Some(buf) if buf.capacity() >= required => buf,
                        _ => SampleBuffer::new(decoded.capacity() as u64, spec),
                    };
                    samples.copy_interleaved_ref(decoded);
                    return Ok(Some(PcmChunk {
                        samples,
                        channels,
                        sample_rate,
                    }));
                }
                Err(Error::DecodeError(_)) => {}
                Err(error) => return Err(AudioError::Decode(error.to_string())),
            }
        }
    }

    fn first_pcm(&mut self) -> Result<Option<PcmChunk>, AudioError> {
        while let Some(chunk) = self.read_pcm()? {
            if !chunk.samples.samples().is_empty() {
                return Ok(Some(chunk));
            }
        }
        Ok(None)
    }

    fn seek(&mut self, ms: u64) -> Result<SeekedTo, AudioError> {
        let time = Time::from(ms as f64 / 1000.0);
        let mut replacement = None;
        let (target, offset) = if let Some(index) = &self.index {
            let ts = self.time_base.calc_timestamp(time);
            let (segment, offset) = index.segment_at(ts);
            if offset != self.timestamp_offset {
                replacement = Some(index.open_at(segment)?);
            }
            (
                SeekTo::TimeStamp {
                    ts: ts - offset,
                    track_id: self.track_id,
                },
                offset,
            )
        } else {
            (
                SeekTo::Time {
                    time,
                    track_id: Some(self.track_id),
                },
                0,
            )
        };
        let mut seeked = replacement
            .as_mut()
            .unwrap_or(&mut self.format)
            .seek(SeekMode::Accurate, target)
            .map_err(|error| match &error {
                Error::SeekError(SeekErrorKind::OutOfRange) => AudioError::SeekOutOfRange(error.to_string()),
                Error::IoError(io) if io.kind() == io::ErrorKind::UnexpectedEof => {
                    AudioError::SeekOutOfRange(error.to_string())
                }
                _ => AudioError::Decode(error.to_string()),
            })?;
        if let Some(format) = replacement {
            self.format = format;
        }
        self.timestamp_offset = offset;
        self.decoder.reset();
        seeked.required_ts += offset;
        seeked.actual_ts += offset;
        Ok(seeked)
    }
}

pub fn probe_audio(media: Media) -> Result<(), AudioError> {
    open_decoder(media, false).map(|_| ())
}

pub(super) fn probe_format(
    source: Box<dyn MediaSource>,
) -> Result<Box<dyn FormatReader>, AudioError> {
    let mss = MediaSourceStream::new(source, Default::default());
    let mut hint = Hint::new();
    hint.with_extension("m4a");
    symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map(|probed| probed.format)
        .map_err(|e| AudioError::Open(e.to_string()))
}

fn open_format(
    mut source: Box<dyn MediaSource>,
    measure_duration: bool,
) -> Result<(Box<dyn FormatReader>, Option<IndexedMp4>), AudioError> {
    if !measure_duration && source.is_seekable() {
        if let Some(index) = SegmentIndex::read(source.as_mut()) {
            let indexed = IndexedMp4::new(source, index);
            if let Ok(format) = indexed.open_at(0) {
                if let [track] = format.tracks() {
                    if track
                        .codec_params
                        .time_base
                        .is_some_and(|base| indexed.matches(base))
                    {
                        return Ok((format, Some(indexed)));
                    }
                }
            }
            source = indexed.into_source();
        }
        source
            .seek(SeekFrom::Start(0))
            .map_err(|e| AudioError::Open(e.to_string()))?;
    }
    Ok((probe_format(source)?, None))
}

fn open_decoder(media: Media, measure_duration: bool) -> Result<Session, AudioError> {
    open_decoder_with_rewind(media, measure_duration, true)
}

fn open_decoder_with_rewind(
    media: Media,
    measure_duration: bool,
    rewind_on_open: bool,
) -> Result<Session, AudioError> {
    let (mut format, index) = open_format(media.into_inner(), measure_duration)?;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .ok_or(AudioError::NoTrack)?;
    let track_id = track.id;
    let params = &track.codec_params;
    let sample_rate = match params.sample_rate {
        Some(rate) => validate_sample_rate(rate)?,
        None => 48_000,
    };
    let time_base = params
        .time_base
        .filter(|tb| tb.numer > 0 && tb.denom > 0)
        .unwrap_or_else(|| TimeBase::new(1, sample_rate));
    let mut frames = params.n_frames.unwrap_or(0);
    let decoder = symphonia::default::get_codecs()
        .make(params, &DecoderOptions::default())
        .map_err(|e| AudioError::Decode(e.to_string()))?;

    let scan_packets = measure_duration && frames == 0;
    if scan_packets {
        while let Ok(packet) = format.next_packet() {
            if packet.track_id() == track_id {
                frames = frames.max(packet.ts().saturating_add(packet.dur()));
            }
        }
    }
    let duration_ms = index
        .as_ref()
        .map(|index| index.duration_ms())
        .unwrap_or_else(|| duration_ms_from_frames(frames, time_base));

    // 没有前置 moov 的媒体会读到文件尾来初始化。仅在扫过包或即将从 0ms 读非索引媒体时回卷，
    // 避免带 sidx 索引或即将 seek 到非零位置的打开多做一次无效 seek。
    if scan_packets || (rewind_on_open && index.is_none()) {
        let rewind = format.seek(
            SeekMode::Accurate,
            SeekTo::Time {
                time: Time::from(0.0),
                track_id: Some(track_id),
            },
        );
        if scan_packets {
            rewind.map_err(|e| AudioError::Open(e.to_string()))?;
        }
    }

    Ok(Session {
        format,
        decoder,
        track_id,
        sample_rate,
        time_base,
        duration_ms,
        index,
        timestamp_offset: 0,
    })
}

pub struct PreparedAudio {
    session: Session,
    first: PcmChunk,
    position_ms: u64,
    cancelled: Arc<AtomicBool>,
}

impl PreparedAudio {
    pub fn open(media: Media, position_ms: u64) -> Result<Self, AudioError> {
        let (source, cancelled) = DecodeSource::wrap(media);
        let mut session = open_decoder_with_rewind(source, false, position_ms == 0)?;
        let past_end = session.duration_ms > 0 && position_ms >= session.duration_ms;
        let first = if position_ms == 0 {
            session.first_pcm()?
        } else {
            match session.seek(position_ms) {
                Ok(_) => session.first_pcm()?,
                Err(AudioError::SeekOutOfRange(_)) if past_end || session.duration_ms == 0 => None,
                Err(error) => return Err(error),
            }
        };
        let (first, position_ms) = match first {
            Some(first) => (first, position_ms),
            None if past_end || (position_ms > 0 && session.duration_ms == 0) => {
                session.seek(0)?;
                (session.first_pcm()?.ok_or(AudioError::NoTrack)?, 0)
            }
            None => return Err(AudioError::NoTrack),
        };
        session.sample_rate = validate_sample_rate(first.sample_rate)?;
        Ok(Self { session, first, position_ms, cancelled })
    }

    pub fn position_ms(&self) -> u64 {
        self.position_ms
    }
}

struct PcmChunk {
    samples: SampleBuffer<f32>,
    channels: usize,
    sample_rate: u32,
}

type SeekReceipt = Sender<Result<(), AudioError>>;

enum DecodeCommand {
    Read,
    Seek(u64),
    SeekResume(u64),
}

enum DecodeEvent {
    Opened { sample_rate: u32, duration_ms: u64, position_ms: u64 },
    Pcm(Option<PcmChunk>),
    Seeked(Result<u64, AudioError>),
}

struct DecodeSource {
    source: Box<dyn MediaSource>,
    cancelled: Arc<AtomicBool>,
}

impl DecodeSource {
    fn wrap(media: Media) -> (Media, Arc<AtomicBool>) {
        let cancelled = Arc::new(AtomicBool::new(false));
        let source = Media(Box::new(Self { source: media.into_inner(), cancelled: cancelled.clone() }));
        (source, cancelled)
    }

    fn check_cancelled(&self) -> io::Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err(io::Error::other("音频解码已取消"));
        }
        Ok(())
    }
}

impl Read for DecodeSource {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.check_cancelled()?;
        self.source.read(buf)
    }
}

impl Seek for DecodeSource {
    fn seek(&mut self, target: SeekFrom) -> io::Result<u64> {
        self.check_cancelled()?;
        self.source.seek(target)
    }
}

impl MediaSource for DecodeSource {
    fn is_seekable(&self) -> bool {
        self.source.is_seekable()
    }

    fn byte_len(&self) -> Option<u64> {
        self.source.byte_len()
    }
}

enum DecoderInput {
    Media {
        source: Media,
        measure_duration: bool,
        start: StartPosition,
    },
    Ready(Session),
}

fn run_decoder(
    input: DecoderInput,
    commands: Receiver<DecodeCommand>,
    events: SyncSender<Result<DecodeEvent, AudioError>>,
    recycled: Receiver<SampleBuffer<f32>>,
    engine: thread::Thread,
) {
    let send = |event| {
        let sent = events.send(event).is_ok();
        engine.unpark();
        sent
    };
    let (mut session, mut advanced) = match input {
        DecoderInput::Ready(session) => (session, true),
        DecoderInput::Media {
            source,
            measure_duration,
            start,
        } => {
            let rewind_on_open = matches!(start, StartPosition::Start);
            let mut session = match open_decoder_with_rewind(source, measure_duration, rewind_on_open)
            {
                Ok(session) => session,
                Err(error) => {
                    send(Err(error));
                    return;
                }
            };
            let position_ms = match start {
                StartPosition::Start => 0,
                StartPosition::Exact(at) if at > 0 => match session.seek(at) {
                    Ok(_) => at,
                    Err(_) => {
                        let _ = session.seek(0);
                        0
                    }
                },
                StartPosition::Resume(at) if at > 0 => {
                    if session.duration_ms > 0 && at >= session.duration_ms.saturating_sub(1_000) {
                        if session.index.is_none() {
                            let _ = session.seek(0);
                        }
                        0
                    } else {
                        match session.seek(at) {
                            Ok(_) => at,
                            Err(_) => {
                                let _ = session.seek(0);
                                0
                            }
                        }
                    }
                }
                _ => 0,
            };
            if !send(Ok(DecodeEvent::Opened {
                sample_rate: session.sample_rate,
                duration_ms: session.duration_ms,
                position_ms,
            })) {
                return;
            }
            (session, position_ms > 0)
        }
    };
    for command in commands {
        let event = match command {
            DecodeCommand::Read => {
                advanced = true;
                let reusable = recycled.try_recv().ok();
                session.read_pcm_into(reusable).map(DecodeEvent::Pcm)
            }
            DecodeCommand::Seek(position_ms) => {
                advanced = true;
                Ok(DecodeEvent::Seeked(
                    session.seek(position_ms).map(|_| position_ms),
                ))
            }
            DecodeCommand::SeekResume(position_ms) => {
                let near_end = session.duration_ms > 0
                    && position_ms >= session.duration_ms.saturating_sub(1_000);
                if near_end {
                    let res = if advanced {
                        session.seek(0).map(|_| 0)
                    } else {
                        Ok(0)
                    };
                    advanced = false;
                    Ok(DecodeEvent::Seeked(res))
                } else {
                    match session.seek(position_ms) {
                        Ok(_) => {
                            advanced = position_ms > 0;
                            Ok(DecodeEvent::Seeked(Ok(position_ms)))
                        }
                        Err(AudioError::SeekOutOfRange(_)) => {
                            let res = session.seek(0).map(|_| 0);
                            advanced = false;
                            Ok(DecodeEvent::Seeked(res))
                        }
                        Err(error) => Ok(DecodeEvent::Seeked(Err(error))),
                    }
                }
            }
        };
        if !send(event) {
            break;
        }
    }
}

enum SeekRequest {
    Exact(u64),
    Resume(u64),
}

impl SeekRequest {
    fn into_command(self) -> DecodeCommand {
        match self {
            Self::Exact(ms) => DecodeCommand::Seek(ms),
            Self::Resume(ms) => DecodeCommand::SeekResume(ms),
        }
    }
}

struct QueuedSeek {
    request: SeekRequest,
    receipts: Vec<SeekReceipt>,
}

struct Track {
    commands: Sender<DecodeCommand>,
    events: Receiver<Result<DecodeEvent, AudioError>>,
    recycle: SyncSender<SampleBuffer<f32>>,
    cancelled: Arc<AtomicBool>,
    playback: Option<Playback>,
    reading: bool,
    in_flight_seek: Option<Vec<SeekReceipt>>,
    queued_seek: Option<QueuedSeek>,
}

impl Track {
    fn open(media: Media, measure_duration: bool, start: StartPosition) -> Result<Self, AudioError> {
        let (source, cancelled) = DecodeSource::wrap(media);
        Self::spawn(
            DecoderInput::Media {
                source,
                measure_duration,
                start,
            },
            cancelled,
        )
    }

    fn spawn(input: DecoderInput, cancelled: Arc<AtomicBool>) -> Result<Self, AudioError> {
        let (commands, requests) = channel();
        let (events, received) = sync_channel(1);
        let (recycle, recycled) = sync_channel(2);
        let engine = thread::current();
        thread::Builder::new()
            .name("bilimusic-decode".into())
            .spawn(move || run_decoder(input, requests, events, recycled, engine))
            .map_err(|error| AudioError::Decode(error.to_string()))?;
        Ok(Self {
            commands,
            events: received,
            recycle,
            cancelled,
            playback: None,
            reading: false,
            in_flight_seek: None,
            queued_seek: None,
        })
    }

    fn has_pending_seeks(&self) -> bool {
        self.in_flight_seek.is_some() || self.queued_seek.is_some()
    }

    fn enqueue_seek(&mut self, request: SeekRequest, done: Option<SeekReceipt>) {
        if self.in_flight_seek.is_some() {
            let mut receipts = self
                .queued_seek
                .take()
                .map(|queued| queued.receipts)
                .unwrap_or_default();
            if let Some(done) = done {
                receipts.push(done);
            }
            self.queued_seek = Some(QueuedSeek { request, receipts });
            return;
        }
        if self.commands.send(request.into_command()).is_ok() {
            let receipts = done.into_iter().collect();
            self.in_flight_seek = Some(receipts);
        } else {
            report_seek(done, Err(AudioError::NoTrack));
        }
    }

    fn seek(&mut self, position_ms: u64, done: Option<SeekReceipt>) {
        self.enqueue_seek(SeekRequest::Exact(position_ms), done);
    }

    fn seek_resume(&mut self, position_ms: u64) {
        self.enqueue_seek(SeekRequest::Resume(position_ms), None);
    }

    fn receive(
        &mut self,
        mut output: Option<&mut Output>,
        controls: &OutputControls,
        speed: PlaybackSpeed,
    ) -> Result<(), AudioError> {
        let clock = &controls.clock;
        let lifecycle = &controls.lifecycle;
        loop {
            let event = match self.events.try_recv() {
                Ok(event) => event?,
                Err(TryRecvError::Empty) => return Ok(()),
                Err(TryRecvError::Disconnected) => {
                    return Err(AudioError::Decode("音频解码线程已退出".into()));
                }
            };
            match event {
                DecodeEvent::Opened {
                    sample_rate,
                    duration_ms,
                    position_ms,
                } => {
                    if let Some(output) = &mut output {
                        output.resampler.set_source_rate(sample_rate as f64);
                    }
                    lifecycle.duration_ms.store(duration_ms, Ordering::Release);
                    clock.seek_to_ms(position_ms);
                    let mut playback = Playback::new(sample_rate, speed);
                    if position_ms > 0 {
                        playback.reset(clock.position_ns(), speed);
                    }
                    self.playback = Some(playback);
                    lifecycle.arm();
                    clock.set_playing(!lifecycle.is_paused());
                    trace("已加载并开始推进");
                }
                DecodeEvent::Pcm(chunk) => {
                    self.reading = false;
                    let playback = self.playback.as_mut().expect("decoder already opened");
                    if let Some(chunk) = chunk {
                        let PcmChunk {
                            samples,
                            channels,
                            sample_rate,
                        } = chunk;
                        if playback.append_samples(
                            samples.samples(),
                            channels,
                            sample_rate,
                            clock.position_ns(),
                            speed,
                        )? {
                            if let Some(output) = &mut output {
                                output.resampler.set_source_rate(playback.sample_rate as f64);
                            }
                        }
                        let _ = self.recycle.try_send(samples);
                    } else {
                        playback.eof = true;
                    }
                }
                DecodeEvent::Seeked(result) => {
                    let mut receipts = self.in_flight_seek.take().expect("requested decoder seek");
                    if let Some(mut next) = self.queued_seek.take() {
                        receipts.extend(next.receipts.drain(..));
                        if self.commands.send(next.request.into_command()).is_ok() {
                            self.in_flight_seek = Some(receipts);
                            continue;
                        }
                        report_seek_all(receipts, Err(AudioError::NoTrack));
                        continue;
                    }
                    let playback = self.playback.as_mut().expect("decoder already opened");
                    lifecycle.clear_eof();
                    match result {
                        Ok(actual_ms) => {
                            clock.seek_to_ms(actual_ms);
                            playback.reset(clock.position_ns(), speed);
                            clock.set_playing(!lifecycle.is_paused());
                            report_seek_all(receipts, Ok(()));
                        }
                        Err(error) => {
                            playback.rewind(clock.position_ns(), speed);
                            report_seek_all(receipts, Err(error));
                        }
                    }
                }
            }
        }
    }

    fn fill(&mut self, output: &mut Output, speed: PlaybackSpeed) -> Fill {
        if self.has_pending_seeks() {
            return Fill::Waiting;
        }
        let Some(playback) = self.playback.as_mut() else {
            return Fill::Waiting;
        };
        let fill = playback.fill(output, speed);
        let low_buffer = playback.channels > 0
            && playback.queued.is_empty()
            && !playback.eof
            && (playback.samples.len() / playback.channels) < (playback.sample_rate as usize / 2);
        if (matches!(fill, Fill::Waiting) || (matches!(fill, Fill::Progress) && low_buffer))
            && !self.reading
            && !playback.eof
        {
            self.reading = self.commands.send(DecodeCommand::Read).is_ok();
        }
        fill
    }
}

impl Drop for Track {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

fn report_seek(done: Option<SeekReceipt>, result: Result<(), AudioError>) {
    if let Some(done) = done {
        let _ = done.send(result);
    } else if let Err(error) = result {
        eprintln!("seek 失败: {error}");
    }
}

fn report_seek_all(mut receipts: Vec<SeekReceipt>, result: Result<(), AudioError>) {
    let Some(last) = receipts.pop() else {
        if let Err(error) = result {
            eprintln!("seek 失败: {error}");
        }
        return;
    };
    for done in receipts {
        let item = match &result {
            Ok(()) => Ok(()),
            Err(error) => Err(clone_audio_error(error)),
        };
        let _ = done.send(item);
    }
    let _ = last.send(result);
}

fn clone_audio_error(error: &AudioError) -> AudioError {
    match error {
        AudioError::Device(msg) => AudioError::Device(msg.clone()),
        AudioError::Open(msg) => AudioError::Open(msg.clone()),
        AudioError::Decode(msg) => AudioError::Decode(msg.clone()),
        AudioError::SeekOutOfRange(msg) => AudioError::SeekOutOfRange(msg.clone()),
        AudioError::NoTrack => AudioError::NoTrack,
    }
}

fn run_engine(
    rx: Receiver<Cmd>,
    controls: OutputControls,
    available: Arc<AtomicBool>,
    device: Option<cpal::Device>,
    ready: Sender<Result<(), AudioError>>,
) {
    let mut output = match Output::open(device, &controls) {
        Ok(output) => {
            available.store(true, Ordering::Release);
            let _ = ready.send(Ok(()));
            Some(output)
        }
        Err(error) => {
            available.store(false, Ordering::Release);
            let _ = ready.send(Err(error));
            return;
        }
    };
    let clock = &controls.clock;
    let lifecycle = &controls.lifecycle;
    let mut track: Option<Track> = None;
    let mut speed = clock.speed();

    loop {
        let mut flushed = false;
        let mut needs_release = false;
        loop {
            let cmd = match rx.try_recv() {
                Ok(cmd) => cmd,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return,
            };
            let flush = matches!(
                cmd,
                Cmd::Load { .. } | Cmd::Seek(..) | Cmd::SeekResume(..) | Cmd::Stop
            ) || matches!(cmd, Cmd::SetSpeed(next) if next != speed);
            if flush && !flushed {
                if let Some(output) = &output {
                    output.flush();
                }
                flushed = true;
                needs_release = true;
            }
            match cmd {
                Cmd::Connect {
                    rebuild,
                    device,
                    done,
                } => {
                    let result = if rebuild || output.is_none() {
                        let result = rebuild_output(
                            &mut output,
                            &controls,
                            &available,
                            device,
                            track.as_mut().and_then(|track| track.playback.as_mut()),
                            speed,
                        );
                        if result.is_ok() {
                            flushed = false;
                            needs_release = false;
                        }
                        result
                    } else {
                        Ok(())
                    };
                    let _ = done.send(result);
                }
                Cmd::Load {
                    media,
                    measure_duration,
                    start,
                } => {
                    lifecycle.reset_load();
                    clock.set_playing(false);
                    track = match Track::open(media, measure_duration, start) {
                        Ok(track) => Some(track),
                        Err(error) => {
                            eprintln!("打开媒体失败: {error}");
                            lifecycle.mark_failed();
                            None
                        }
                    };
                }
                Cmd::Replace { audio, paused, done } => {
                    let rebuild_error = if output.is_none() || output.as_ref().is_some_and(Output::failed) {
                        rebuild_output(
                            &mut output,
                            &controls,
                            &available,
                            default_output,
                            None,
                            speed,
                        )
                        .err()
                    } else {
                        None
                    };
                    if rebuild_error.is_none() && output.is_some() {
                        flushed = false;
                        needs_release = false;
                    }
                    let result = output.as_mut().filter(|output| !output.failed())
                        .ok_or_else(|| {
                            rebuild_error.unwrap_or_else(|| AudioError::Device("声卡输出不可用".into()))
                        })
                        .and_then(|output| {
                            let PreparedAudio { session, first, position_ms, cancelled } = audio;
                            let sample_rate = validate_sample_rate(session.sample_rate)?;
                            let _ = validate_sample_rate(first.sample_rate)?;
                            let duration_ms = session.duration_ms;
                            let mut playback = Playback::new(sample_rate, speed);
                            let start_ns = position_ms.saturating_mul(1_000_000);
                            playback.reset(start_ns, speed);
                            playback.append(first, start_ns, speed)?;
                            let mut replacement = Track::spawn(DecoderInput::Ready(session), cancelled)?;
                            if !flushed {
                                output.flush();
                                flushed = true;
                            }
                            if output.failed() {
                                return Err(AudioError::Device("声卡输出不可用".into()));
                            }
                            lifecycle.reset_load();
                            lifecycle.set_paused(paused);
                            lifecycle.duration_ms.store(duration_ms, Ordering::Release);
                            clock.seek_to_ms(position_ms);
                            output.resampler.set_source_rate(playback.sample_rate as f64);
                            replacement.playback = Some(playback);
                            track = Some(replacement);
                            lifecycle.arm();
                            clock.set_playing(!paused);
                            output.release();
                            flushed = false;
                            needs_release = false;
                            Ok(())
                        });
                    let _ = done.send(result);
                }
                Cmd::SetSpeed(next) if next != speed => {
                    speed = next;
                    clock.set_playback_speed(speed);
                    if !lifecycle.is_ended() {
                        if let Some(playback) =
                            track.as_mut().and_then(|track| track.playback.as_mut())
                        {
                            lifecycle.clear_eof();
                            playback.rewind(clock.position_ns(), speed);
                        }
                    }
                }
                Cmd::SetSpeed(_) => {}
                Cmd::Play => {
                    if output.is_none() {
                        if rebuild_output(
                            &mut output,
                            &controls,
                            &available,
                            default_output,
                            track.as_mut().and_then(|track| track.playback.as_mut()),
                            speed,
                        )
                        .is_ok()
                        {
                            flushed = false;
                            needs_release = false;
                        }
                    }
                    if output.is_some() && !lifecycle.is_paused() && !lifecycle.is_ended() {
                        clock.set_playing(true);
                    } else {
                        clock.set_playing(false);
                    }
                }
                Cmd::Seek(ms, done) => {
                    if let Some(track) = &mut track {
                        track.seek(ms, done);
                    } else {
                        report_seek(done, Err(AudioError::NoTrack));
                    }
                }
                Cmd::SeekResume(ms) => {
                    if let Some(track) = &mut track {
                        track.seek_resume(ms);
                    }
                }
                Cmd::Stop => {
                    lifecycle.reset_load();
                    track = None;
                    clock.set_playing(false);
                    clock.seek_to_ms(0);
                }
                Cmd::Ping => {}
                Cmd::Shutdown => return,
            }
        }
        if needs_release {
            if let Some(output) = &mut output {
                if let Some(playback) = track.as_ref().and_then(|track| track.playback.as_ref()) {
                    output
                        .resampler
                        .set_source_rate(playback.sample_rate as f64);
                }
                output.release();
            }
        }

        if output.as_ref().is_some_and(Output::failed)
            && rebuild_output(
                &mut output,
                &controls,
                &available,
                default_output,
                track.as_mut().and_then(|track| track.playback.as_mut()),
                speed,
            )
            .is_err()
        {
            clock.set_playing(false);
        }

        if let Some(current) = &mut track {
            if let Err(error) = current.receive(output.as_mut(), &controls, speed) {
                if current.playback.is_none() {
                    eprintln!("打开媒体失败: {error}");
                } else {
                    trace(&format!("解码错误 {error}，位置 {}ms", clock.position_ms()));
                }
                if !lifecycle.is_started() {
                    lifecycle.mark_failed();
                }
                clock.set_playing(false);
                track = None;
            }
        }

        if !clock.is_playing() || lifecycle.is_paused() {
            thread::park_timeout(Duration::from_millis(8));
            continue;
        }
        let (Some(output), Some(current)) = (output.as_mut(), track.as_mut()) else {
            thread::park_timeout(Duration::from_millis(8));
            continue;
        };

        match current.fill(output, speed) {
            Fill::Progress => {}
            Fill::Full => thread::park_timeout(Duration::from_millis(4)),
            Fill::Waiting => thread::park_timeout(Duration::from_millis(8)),
            Fill::End => {
                lifecycle.mark_eof();
                thread::park_timeout(Duration::from_millis(8));
            }
        }
    }
}

fn rebuild_output(
    output: &mut Option<Output>,
    controls: &OutputControls,
    available: &AtomicBool,
    device: fn() -> Option<cpal::Device>,
    playback: Option<&mut Playback>,
    speed: PlaybackSpeed,
) -> Result<(), AudioError> {
    if let Some(previous) = output.take() {
        previous.flush();
    }
    available.store(false, Ordering::Release);
    controls.clock.set_level(0.0);
    let playback = playback.filter(|_| !controls.lifecycle.is_ended());
    let mut replacement = Output::open(device(), controls)?;
    if let Some(playback) = playback {
        controls.lifecycle.clear_eof();
        playback.rewind(controls.clock.position_ns(), speed);
        replacement
            .resampler
            .set_source_rate(playback.sample_rate as f64);
    }
    *output = Some(replacement);
    available.store(true, Ordering::Release);
    Ok(())
}

enum Fill {
    Progress,
    Waiting,
    Full,
    End,
}

fn duration_ms_from_frames(frames: u64, time_base: TimeBase) -> u64 {
    if time_base.denom == 0 || time_base.numer == 0 {
        return 0;
    }
    let num = u128::from(frames)
        .saturating_mul(u128::from(time_base.numer))
        .saturating_mul(1000);
    let den = u128::from(time_base.denom);
    (num.saturating_add(den / 2) / den).min(u128::from(u64::MAX)) as u64
}

struct FormatSegment {
    sample_rate: u32,
    channels: usize,
    samples: Vec<f32>,
    first_frame: usize,
    origin_ns: u64,
}

impl FormatSegment {
    fn end_ns(&self) -> u64 {
        let frames = if self.channels > 0 {
            self.first_frame + self.samples.len() / self.channels
        } else {
            self.first_frame
        };
        let duration_ns = ((frames as u128 * 1_000_000_000) / u128::from(self.sample_rate.max(1)))
            .min(u128::from(u64::MAX)) as u64;
        self.origin_ns.saturating_add(duration_ns)
    }
}

struct Playback {
    sample_rate: u32,
    samples: Vec<f32>,
    channels: usize,
    first_frame: usize,
    origin_ns: u64,
    eof: bool,
    stretch: TimeStretch,
    queued: VecDeque<FormatSegment>,
}

impl Playback {
    fn new(sample_rate: u32, speed: PlaybackSpeed) -> Self {
        Self {
            sample_rate,
            samples: Vec::new(),
            channels: 0,
            first_frame: 0,
            origin_ns: 0,
            eof: false,
            stretch: TimeStretch::new(0, speed.ratio(), sample_rate),
            queued: VecDeque::new(),
        }
    }

    fn reset(&mut self, origin_ns: u64, speed: PlaybackSpeed) {
        self.samples.clear();
        self.queued.clear();
        self.first_frame = 0;
        self.origin_ns = origin_ns;
        self.eof = false;
        self.rewind(origin_ns, speed);
    }

    fn frame_at(&self, position_ns: u64) -> usize {
        let elapsed = position_ns.saturating_sub(self.origin_ns);
        ((elapsed as u128 * self.sample_rate as u128) / 1_000_000_000) as usize
    }

    fn rewind(&mut self, position_ns: u64, speed: PlaybackSpeed) {
        let start = self.frame_at(position_ns).max(self.first_frame);
        self.stretch = TimeStretch::new(start, speed.ratio(), self.sample_rate);
    }

    fn fill(&mut self, output: &mut Output, speed: PlaybackSpeed) -> Fill {
        self.fill_into(
            &mut output.resampler,
            &mut output.producer,
            output.channels,
            speed,
        )
    }

    fn fill_into(
        &mut self,
        resampler: &mut LinearResampler,
        producer: &mut ringbuf::HeapProd<f32>,
        output_channels: usize,
        speed: PlaybackSpeed,
    ) -> Fill {
        if !resampler.flush_pending(producer) || producer.vacant_len() < output_channels * 512 {
            return Fill::Full;
        }
        loop {
            if self.channels > 0 {
                let drain = self.eof || !self.queued.is_empty();
                if let Some(samples) =
                    self.stretch
                        .next(&self.samples, self.first_frame, self.channels, drain)
                {
                    resampler.push(samples, self.channels, producer);
                    return Fill::Progress;
                }
            }
            let Some(next) = self.queued.pop_front() else {
                break;
            };
            self.sample_rate = next.sample_rate;
            self.channels = next.channels;
            self.samples = next.samples;
            self.first_frame = next.first_frame;
            self.origin_ns = next.origin_ns;
            self.stretch = TimeStretch::new(next.first_frame, speed.ratio(), next.sample_rate);
            resampler.set_source_rate(self.sample_rate as f64);
        }
        if self.eof {
            Fill::End
        } else {
            Fill::Waiting
        }
    }

    fn decoded_end_ns(&self) -> u64 {
        if let Some(tail) = self.queued.back() {
            return tail.end_ns();
        }
        let frames = if self.channels > 0 {
            self.first_frame + self.samples.len() / self.channels
        } else {
            self.first_frame
        };
        let duration_ns = ((frames as u128 * 1_000_000_000) / u128::from(self.sample_rate.max(1)))
            .min(u128::from(u64::MAX)) as u64;
        self.origin_ns.saturating_add(duration_ns)
    }

    fn append(&mut self, chunk: PcmChunk, position_ns: u64, speed: PlaybackSpeed) -> Result<bool, AudioError> {
        self.append_samples(
            chunk.samples.samples(),
            chunk.channels,
            chunk.sample_rate,
            position_ns,
            speed,
        )
    }

    fn append_samples(
        &mut self,
        incoming: &[f32],
        channels: usize,
        sample_rate: u32,
        position_ns: u64,
        speed: PlaybackSpeed,
    ) -> Result<bool, AudioError> {
        let target_rate = validate_sample_rate(sample_rate)?;
        if channels == 0 {
            return Ok(false);
        }
        if !self.queued.is_empty() {
            if let Some(tail) = self.queued.back_mut() {
                if tail.sample_rate == target_rate && tail.channels == channels {
                    tail.samples.extend_from_slice(incoming);
                    return Ok(false);
                }
            }
            let origin_ns = self.decoded_end_ns();
            self.queued.push_back(FormatSegment {
                sample_rate: target_rate,
                channels,
                samples: incoming.to_vec(),
                first_frame: 0,
                origin_ns,
            });
            return Ok(false);
        }
        let rate_changed = target_rate != self.sample_rate;
        let channels_changed = self.channels > 0 && channels != self.channels;
        if rate_changed || channels_changed {
            let decoded_ns = self.decoded_end_ns();
            if !self.samples.is_empty() {
                self.queued.push_back(FormatSegment {
                    sample_rate: target_rate,
                    channels,
                    samples: incoming.to_vec(),
                    first_frame: 0,
                    origin_ns: decoded_ns,
                });
                return Ok(false);
            }
            if rate_changed {
                self.sample_rate = target_rate;
            }
            self.first_frame = 0;
            self.origin_ns = decoded_ns;
            self.stretch = TimeStretch::new(0, speed.ratio(), self.sample_rate);
        }
        self.channels = channels;
        self.samples.extend_from_slice(incoming);
        let keep = self
            .frame_at(position_ns)
            .saturating_sub(self.sample_rate as usize / 50);
        if keep.saturating_sub(self.first_frame) >= 8192 {
            let frames = (keep - self.first_frame).min(self.samples.len() / self.channels);
            self.samples.drain(..frames * self.channels);
            self.first_frame += frames;
        }
        Ok(rate_changed)
    }
}

pub(crate) struct LinearResampler {
    source_rate: f64,
    device_rate: f64,
    device_channels: usize,
    pos: f64,
    tail: Vec<f32>,
    mapped: Vec<f32>,
    out: Vec<f32>,
    pending: Vec<f32>,
}

impl LinearResampler {
    pub(crate) fn new(device_rate: f64, device_channels: usize) -> LinearResampler {
        LinearResampler {
            source_rate: device_rate,
            device_rate,
            device_channels,
            pos: 0.0,
            tail: Vec::new(),
            mapped: Vec::new(),
            out: Vec::new(),
            pending: Vec::new(),
        }
    }

    fn set_source_rate(&mut self, rate: f64) {
        self.source_rate = rate;
        self.pos = 0.0;
        self.tail.clear();
        self.mapped.clear();
        self.out.clear();
        self.pending.clear();
    }

    fn flush_pending(&mut self, producer: &mut impl Producer<Item = f32>) -> bool {
        if !self.pending.is_empty() {
            let written = producer.push_slice(&self.pending);
            self.pending.drain(..written);
        }
        self.pending.is_empty()
    }

    fn push(
        &mut self,
        samples: &[f32],
        source_channels: usize,
        producer: &mut impl Producer<Item = f32>,
    ) {
        let valid_range = f64::from(MIN_SAMPLE_RATE)..=f64::from(MAX_SAMPLE_RATE);
        if !self.source_rate.is_finite()
            || !self.device_rate.is_finite()
            || !valid_range.contains(&self.source_rate)
            || !valid_range.contains(&self.device_rate)
            || self.device_channels == 0
        {
            return;
        }
        let input = if source_channels == self.device_channels {
            samples
        } else {
            self.fill_mapped(samples, source_channels);
            &self.mapped
        };
        if (self.source_rate - self.device_rate).abs() < 0.5 {
            let written = producer.push_slice(input);
            self.pending.extend_from_slice(&input[written..]);
            return;
        }
        let ch = self.device_channels;
        let step = self.source_rate / self.device_rate;
        self.tail.extend_from_slice(input);
        let total = self.tail.len() / ch;
        self.out.clear();
        self.out
            .reserve(((total as f64 / step) as usize + 2) * ch);
        let mut pos = self.pos;
        match ch {
            2 => loop {
                let i = pos as usize;
                if i + 1 >= total {
                    break;
                }
                let frac = (pos - i as f64) as f32;
                let base = i * 2;
                let a0 = self.tail[base];
                let a1 = self.tail[base + 1];
                let b0 = self.tail[base + 2];
                let b1 = self.tail[base + 3];
                self.out.push(a0 + (b0 - a0) * frac);
                self.out.push(a1 + (b1 - a1) * frac);
                pos += step;
            },
            1 => loop {
                let i = pos as usize;
                if i + 1 >= total {
                    break;
                }
                let frac = (pos - i as f64) as f32;
                let a = self.tail[i];
                let b = self.tail[i + 1];
                self.out.push(a + (b - a) * frac);
                pos += step;
            },
            _ => loop {
                let i = pos as usize;
                if i + 1 >= total {
                    break;
                }
                let frac = (pos - i as f64) as f32;
                let base = i * ch;
                let next = base + ch;
                for c in 0..ch {
                    let a = self.tail[base + c];
                    let b = self.tail[next + c];
                    self.out.push(a + (b - a) * frac);
                }
                pos += step;
            },
        }
        // 留下最后一个完整帧给下一批用，保证跨包连续。
        let consumed_frames = (pos as usize).min(total);
        let consumed_samples = consumed_frames * ch;
        if consumed_samples > 0 {
            self.tail.drain(..consumed_samples);
        }
        self.pos = pos - consumed_frames as f64;
        let written = producer.push_slice(&self.out);
        self.pending.extend_from_slice(&self.out[written..]);
    }

    fn fill_mapped(&mut self, samples: &[f32], source_channels: usize) {
        self.mapped.clear();
        let frames = samples.chunks_exact(source_channels);
        self.mapped.reserve(frames.len() * self.device_channels);
        if self.device_channels == 1 && source_channels >= 2 {
            let scale = 1.0 / source_channels as f32;
            for frame in frames {
                self.mapped.push(frame.iter().copied().sum::<f32>() * scale);
            }
            return;
        }
        let copied_channels = source_channels.min(self.device_channels);
        for frame in frames {
            self.mapped.extend_from_slice(&frame[..copied_channels]);
            let fill = if source_channels == 1 { frame[0] } else { 0.0 };
            self.mapped
                .resize(self.mapped.len() + self.device_channels - copied_channels, fill);
        }
    }
}

#[cfg(test)]
#[path = "indexed_playback_tests.rs"]
mod indexed_playback_tests;

#[cfg(test)]
mod duration_tests {
    use super::{open_decoder, Media};

    /// fMP4 的 moov 里没有总时长，只能把每个音频包的时长加起来。
    /// 夹具是从真实 DASH 音频里截出的一段分片，入库以免依赖本地 testdata/。
    #[test]
    fn 分片文件没有容器时长时按音频包计算() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fragmented.m4s");
        let file = std::fs::File::open(path).unwrap();
        let session = open_decoder(Media::new(file), true).unwrap();
        assert!(session.duration_ms > 0, "分片时长应由音频包算出");
        assert!(
            (4_000..=6_000).contains(&session.duration_ms),
            "单个分片应在 4 到 6 秒之间，实际 {}",
            session.duration_ms
        );
    }
}

#[cfg(test)]
mod resampler_tests {
    use super::{Consumer, HeapRb, LinearResampler, Split};

    #[test]
    fn 单声道每帧应写入双声道() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8).split();
        let mut resampler = LinearResampler::new(48_000.0, 2);

        resampler.push(&[0.25, -0.5, 0.75], 1, &mut producer);

        let mut output = [0.0; 8];
        assert_eq!(consumer.pop_slice(&mut output), 6);
        assert_eq!(output[..6], [0.25, 0.25, -0.5, -0.5, 0.75, 0.75]);
    }

    #[test]
    fn 双声道缩混为单声道时平均左右声道() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8).split();
        let mut resampler = LinearResampler::new(48_000.0, 1);

        resampler.push(&[0.2, 0.8, -0.4, 0.4, 0.0, 1.0], 2, &mut producer);

        let mut output = [0.0; 8];
        assert_eq!(consumer.pop_slice(&mut output), 3);
        assert!((output[0] - 0.5).abs() < 1e-6);
        assert!((output[1] - 0.0).abs() < 1e-6);
        assert!((output[2] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn 双声道保持每帧的左右样本() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8).split();
        let mut resampler = LinearResampler::new(48_000.0, 2);
        let input = [0.25, -0.5, 0.75, -1.0];

        resampler.push(&input, 2, &mut producer);

        let mut output = [0.0; 8];
        assert_eq!(consumer.pop_slice(&mut output), 4);
        assert_eq!(output[..4], input);
    }

    #[test]
    fn 单声道重采样跨包保持连续() {
        let (mut producer, mut consumer) = HeapRb::<f32>::new(12).split();
        let mut resampler = LinearResampler::new(48_000.0, 2);
        resampler.set_source_rate(24_000.0);

        resampler.push(&[0.25, -0.75], 1, &mut producer);
        resampler.push(&[0.75], 1, &mut producer);

        let mut output = [0.0; 12];
        assert_eq!(consumer.pop_slice(&mut output), 8);
        assert_eq!(
            output[..8],
            [0.25, 0.25, -0.25, -0.25, -0.75, -0.75, 0.0, 0.0]
        );
    }

    #[test]
    fn 环形缓冲部分写入后保留重采样余量() {
        const CAPACITY: usize = 4096;
        const SAMPLES: usize = 4454;
        let input: Vec<f32> = (0..1024).map(|sample| sample as f32 / 1024.0).collect();
        let (mut producer, mut consumer) = HeapRb::<f32>::new(CAPACITY).split();
        let mut resampler = LinearResampler::new(48_000.0, 2);
        resampler.set_source_rate(22_050.0);
        resampler.push(&input, 1, &mut producer);

        let mut output = vec![0.0; SAMPLES];
        let first = consumer.pop_slice(&mut output[..256]);
        assert_eq!(first, 256);
        assert!(
            !resampler.flush_pending(&mut producer),
            "重试后仍应保留写不下的样本"
        );
        let written = first + consumer.pop_slice(&mut output[first..]);
        assert!(resampler.flush_pending(&mut producer));
        assert_eq!(
            written + consumer.pop_slice(&mut output[written..]),
            SAMPLES
        );

        let (mut producer, mut consumer) = HeapRb::<f32>::new(SAMPLES).split();
        resampler.set_source_rate(22_050.0);
        resampler.push(&input, 1, &mut producer);
        let mut expected = vec![0.0; SAMPLES];
        assert_eq!(consumer.pop_slice(&mut expected), SAMPLES);
        assert_eq!(output, expected);
    }

    #[test]
    fn 连续重采样复用内部缓冲区不重复扩容() {
        let input: Vec<f32> = (0..960).map(|i| ((i as f32) * 0.01).sin()).collect();
        let (mut producer, mut consumer) = HeapRb::<f32>::new(8192).split();
        let mut resampler = LinearResampler::new(48_000.0, 2);
        resampler.set_source_rate(44_100.0);

        let mut sink = [0.0f32; 8192];
        // 前两次调用建立跨包 1 帧余量，此后稳态下应零扩容、零重新分配。
        for _ in 0..2 {
            resampler.push(&input, 2, &mut producer);
            consumer.pop_slice(&mut sink);
        }
        let tail_ptr = resampler.tail.as_ptr();
        let out_ptr = resampler.out.as_ptr();
        let tail_cap = resampler.tail.capacity();
        let out_cap = resampler.out.capacity();

        for _ in 0..64 {
            resampler.push(&input, 2, &mut producer);
            consumer.pop_slice(&mut sink);
        }
        assert_eq!(resampler.tail.as_ptr(), tail_ptr);
        assert_eq!(resampler.tail.capacity(), tail_cap);
        assert_eq!(resampler.out.as_ptr(), out_ptr);
        assert_eq!(resampler.out.capacity(), out_cap);
    }
}

#[cfg(test)]
mod output_tests {
    use super::*;
    use std::io::{self, Cursor, Read, Seek};
    use std::time::Instant;

    const CLIP: &[u8] = include_bytes!("../tests/fixtures/fragmented.m4s");

    fn fixture() -> Media {
        Media::new(Cursor::new(CLIP))
    }

    #[test]
    fn 超出音轨时长的续播从头准备音频() {
        let clip = include_bytes!("../../core/tests/fixtures/local-playback.m4a");
        for (requested, expected) in [(400, 400), (5000, 0), (60000, 0)] {
            let prepared = PreparedAudio::open(Media::new(Cursor::new(clip)), requested).unwrap();
            assert_eq!(prepared.position_ms(), expected);
            assert!(!prepared.first.samples.samples().is_empty());
        }
    }

    #[test]
    fn 空音轨和损坏文件无法准备音频() {
        let empty = b"RIFF\x24\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\0\0\0\0";
        assert!(matches!(
            PreparedAudio::open(Media::new(Cursor::new(empty)), 0),
            Err(AudioError::NoTrack)
        ));
        for bytes in [empty.as_slice(), b"", b"not audio"] {
            assert!(PreparedAudio::open(Media::new(Cursor::new(bytes)), 5000).is_err());
        }
        let mut corrupted = include_bytes!("../../core/tests/fixtures/local-playback.m4a").to_vec();
        corrupted[7000..].fill(0);
        for requested in [3000, 3900] {
            assert!(matches!(
                PreparedAudio::open(Media::new(Cursor::new(corrupted.clone())), requested),
                Err(AudioError::NoTrack)
            ));
        }
    }

    struct StalledMedia {
        data: Cursor<Vec<u8>>,
        gate: Option<(Sender<()>, Mutex<Receiver<()>>)>,
        dropped: Sender<()>,
    }

    impl Read for StalledMedia {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let until_stall = (CLIP.len() * 3 / 4).saturating_sub(self.data.position() as usize);
            if let Some((waiting, release)) = self.gate.as_mut() {
                if until_stall > 0 {
                    let count = buf.len().min(until_stall);
                    return self.data.read(&mut buf[..count]);
                }
                let _ = waiting.send(());
                let _ = release.get_mut().unwrap().recv();
                self.gate = None;
            }
            self.data.read(buf)
        }
    }

    impl Seek for StalledMedia {
        fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
            self.data.seek(position)
        }
    }

    impl Drop for StalledMedia {
        fn drop(&mut self) {
            let _ = self.dropped.send(());
        }
    }

    fn load_stalled(player: &Player) -> (Sender<()>, Receiver<()>) {
        let (waiting, blocked) = channel();
        let (resume, release) = channel();
        let (dropped, closed) = channel();
        player
            .load(Media::new(StalledMedia {
                data: Cursor::new(super::indexed_playback_tests::bilibili_fixture(2)),
                gate: Some((waiting, Mutex::new(release))),
                dropped,
            }))
            .unwrap();
        blocked.recv_timeout(Duration::from_secs(3)).unwrap();
        wait_until(Duration::from_secs(3), || {
            player.clock().position_ms() >= 100
        });
        (resume, closed)
    }

    #[track_caller]
    fn wait_until(timeout: Duration, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + timeout;
        while !ready() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 读包阻塞时切倍速和重连声卡仍能从原进度播放() {
        let player = Player::start().unwrap();
        player.set_volume(0.0);
        let (resume, _closed) = load_stalled(&player);

        let speed_changed_at = player.clock().position_ms();
        let speed_requested = Instant::now();
        player.set_speed(1.5);
        wait_until(Duration::from_millis(250), || {
            player.clock().speed().ratio() == 1.5
        });
        let speed_elapsed = speed_requested.elapsed();
        assert!(speed_elapsed < Duration::from_millis(250));
        wait_until(Duration::from_millis(300).saturating_sub(speed_elapsed), || {
            player.clock().position_ms() >= speed_changed_at + 100
        });
        let buffered_play_elapsed = speed_requested.elapsed();
        assert!(buffered_play_elapsed < Duration::from_millis(300));

        player.pause();
        let paused_at = player.clock().position_ms();
        let reconnect_requested = Instant::now();
        player
            .reconnect_output()
            .recv_timeout(Duration::from_millis(450))
            .unwrap()
            .unwrap();
        let reconnect_elapsed = reconnect_requested.elapsed();
        assert!(reconnect_elapsed < Duration::from_millis(450));
        eprintln!(
            "读包阻塞时切倍速 {speed_elapsed:?}，缓冲续播 {buffered_play_elapsed:?}，重连声卡 {reconnect_elapsed:?}"
        );
        let reconnected_at = player.clock().position_ms();
        assert!(reconnected_at >= paused_at && reconnected_at - paused_at < 50);
        assert!(player.ready_while_paused());
        assert!(!player.clock().is_playing());

        player.play();
        wait_until(Duration::from_millis(300), || {
            player.clock().position_ms() >= reconnected_at + 100
        });
        resume.send(()).unwrap();
        wait_until(Duration::from_secs(8), || player.peek_ended());
        let duration = crate::decode_all(fixture()).unwrap().duration_ms() * 2;
        assert!(player.clock().position_ms().abs_diff(duration) < 120);
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 读包阻塞时可停止或换曲且旧媒体会释放() {
        let player = Player::start().unwrap();
        player.set_volume(0.0);
        let (resume, closed) = load_stalled(&player);
        let seek = player.seek_with_receipt(5500);
        assert!(matches!(
            seek.recv_timeout(Duration::from_millis(40)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));

        player.stop();
        wait_until(Duration::from_millis(250), || {
            !player.clock().is_playing() && player.clock().position_ms() == 0
        });
        assert!(matches!(
            seek.recv_timeout(Duration::from_millis(250)),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        ));
        resume.send(()).unwrap();
        closed.recv_timeout(Duration::from_millis(500)).unwrap();

        let (resume, closed) = load_stalled(&player);
        player.pause();
        player.load_local(fixture()).unwrap();
        wait_until(Duration::from_millis(450), || player.ready_while_paused());
        let duration = player.duration_ms();
        assert!((4000..=6000).contains(&duration));
        assert_eq!(player.clock().position_ms(), 0);

        resume.send(()).unwrap();
        closed.recv_timeout(Duration::from_millis(500)).unwrap();
        player.play();
        wait_until(Duration::from_millis(450), || {
            player.clock().position_ms() >= 100
        });
        assert_eq!(player.duration_ms(), duration);

        let (resume, closed) = load_stalled(&player);
        let (dropped, drop_completed) = channel();
        thread::spawn(move || {
            drop(player);
            let _ = dropped.send(());
        });
        drop_completed.recv_timeout(Duration::from_millis(250)).unwrap();
        resume.send(()).unwrap();
        closed.recv_timeout(Duration::from_millis(500)).unwrap();
    }

    #[test]
    fn 初次播放前的设备切换不会打开声卡() {
        let player = Player::default();
        player
            .reconnect_with(|| panic!("尚未播放，不应查询默认设备"))
            .recv()
            .unwrap()
            .unwrap();
        assert_eq!(player.device_rate(), 0);
    }

    #[test]
    fn 播放时没有声卡会返回错误并保持原进度() {
        let player = Player::default();
        player.set_volume(0.35);
        let err = player
            .load_source(fixture(), false, StartPosition::Start, || None)
            .unwrap_err();
        assert!(err.to_string().contains("没有可用的输出设备"));
        assert_eq!(player.device_rate(), 0);
        assert_eq!(player.volume(), 0.35);
        assert_eq!(player.clock().position_ms(), 0);
        assert!(!player.clock().is_playing());
    }

    #[test]
    fn 续播定位接近片尾时回到开头_中段则正常定位() {
        let make_controls = || OutputControls {
            clock: Arc::default(),
            volume: Arc::new(AtomicU32::new(0.7f32.to_bits())),
            effects: Arc::default(),
            lifecycle: Arc::default(),
        };
        let open_at = |start: StartPosition| -> (Track, OutputControls, u64, u64) {
            let controls = make_controls();
            let mut track = Track::open(fixture(), true, start).unwrap();
            wait_until(Duration::from_secs(5), || {
                track
                    .receive(None, &controls, PlaybackSpeed::new(1.0))
                    .unwrap();
                controls.lifecycle.duration_ms.load(Ordering::Acquire) > 0
                    && track.playback.is_some()
            });
            let duration_ms = controls.lifecycle.duration_ms.load(Ordering::Acquire);
            let pos = controls.clock.position_ms();
            (track, controls, duration_ms, pos)
        };
        let read_first_samples = |track: &mut Track, controls: &OutputControls| -> Vec<f32> {
            track.commands.send(DecodeCommand::Read).unwrap();
            track.reading = true;
            wait_until(Duration::from_secs(5), || {
                track
                    .receive(None, controls, PlaybackSpeed::new(1.0))
                    .unwrap();
                !track.reading
            });
            track
                .playback
                .as_ref()
                .unwrap()
                .samples
                .iter()
                .take(64)
                .copied()
                .collect()
        };

        let (mut baseline, baseline_controls, duration_ms, base_pos) =
            open_at(StartPosition::Start);
        assert!(duration_ms >= 3_000, "fixture 时长应大于 3 秒，实际 {duration_ms}");
        assert_eq!(base_pos, 0);
        let frame_zero = read_first_samples(&mut baseline, &baseline_controls);
        assert_eq!(frame_zero.len(), 64);

        let (_, _, _, mid_pos) = open_at(StartPosition::Resume(1_500));
        assert_eq!(mid_pos, 1_500, "中段续播应保留定位");

        let (mut near_end, near_end_controls, _, near_end_pos) =
            open_at(StartPosition::Resume(duration_ms.saturating_sub(200)));
        assert_eq!(near_end_pos, 0, "接近片尾的打开续播必须回到 0ms");
        assert_eq!(read_first_samples(&mut near_end, &near_end_controls), frame_zero);

        let (_, _, _, past_end_pos) = open_at(StartPosition::Resume(duration_ms + 5_000));
        assert_eq!(past_end_pos, 0, "超过片尾的打开续播必须回到 0ms");

        // 已预读若干 PCM 块后再调用 seek_resume(接近片尾)，解码器必须真正回卷到第 0 帧
        let (mut advanced, adv_controls, _, _) = open_at(StartPosition::Start);
        for _ in 0..8 {
            let _ = read_first_samples(&mut advanced, &adv_controls);
        }
        advanced.seek_resume(duration_ms.saturating_sub(150));
        wait_until(Duration::from_secs(5), || {
            advanced
                .receive(None, &adv_controls, PlaybackSpeed::new(1.0))
                .unwrap();
            !advanced.has_pending_seeks()
        });
        assert_eq!(adv_controls.clock.position_ms(), 0);
        assert_eq!(
            read_first_samples(&mut advanced, &adv_controls),
            frame_zero,
            "已推进的解码器在接近片尾 seek_resume 后必须回卷到开头样本"
        );
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 接入输出设备后可按原设置重试播放() {
        let player = Player::default();
        player.set_volume(0.0);
        player.set_audio_effects(true, true);
        player.set_speed(1.5);
        player.pause();
        assert!(player
            .load_source(fixture(), false, StartPosition::Start, || None)
            .is_err());
        player.load(fixture()).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while !player.ready_while_paused() {
            assert!(std::time::Instant::now() < until);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(player.clock().position_ms(), 0);
        assert!(!player.clock().is_playing());
        assert_eq!(player.volume(), 0.0);
        assert_eq!(player.effects.load(Ordering::Relaxed), LEVEL | VOICE);
        assert_eq!(player.clock().speed().ratio(), 1.5);
        player.play();
        while player.clock().position_ms() < 100 {
            assert!(std::time::Instant::now() < until);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(player.is_started());
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 声卡暂时不可用后从原进度恢复() {
        let player = Player::default();
        player.set_volume(0.0);
        player.set_speed(1.5);
        player.set_audio_effects(true, false);
        player.load(fixture()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while player.clock().position_ms() < 220 {
            assert!(std::time::Instant::now() < deadline, "声卡没有输出");
            std::thread::sleep(Duration::from_millis(10));
        }

        player.pause();
        assert!(player.reconnect_with(|| None).recv().unwrap().is_err());
        let paused_at = player.clock().position_ms();
        player.reconnect_output().recv().unwrap().unwrap();
        assert_eq!(player.clock().position_ms(), paused_at);
        assert!(!player.clock().is_playing());
        assert_eq!(player.clock().speed().ratio(), 1.5);
        assert_eq!(player.volume(), 0.0);
        assert_eq!(player.effects.load(Ordering::Relaxed), LEVEL);

        player.play();
        while player.clock().position_ms() < paused_at + 100 {
            assert!(std::time::Instant::now() < deadline, "换声卡后播放没有继续");
            std::thread::sleep(Duration::from_millis(10));
        }
        let before = player.clock().position_ms();
        player.reconnect_output().recv().unwrap().unwrap();
        let after = player.clock().position_ms();
        assert!(
            after >= before && after - before < 100,
            "{before}ms -> {after}ms"
        );
        assert!(player.clock().is_playing());
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 播放中切倍速后按新倍速播完剩余音频() {
        let player = Player::default();
        player.set_volume(0.0);
        player.set_speed(0.5);
        player.load_local(fixture()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while player.clock().position_ms() < 500 {
            assert!(std::time::Instant::now() < deadline, "声卡没有输出");
            std::thread::sleep(Duration::from_millis(10));
        }

        let switch_at = player.clock().position_ms();
        let started = std::time::Instant::now();
        player.set_speed(2.0);
        while player.clock().speed().ratio() != 2.0 {
            assert!(
                started.elapsed() < Duration::from_millis(180),
                "切换倍速太慢"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let expected = Duration::from_millis((player.duration_ms() - switch_at) / 2);
        while !player.peek_ended() {
            assert!(
                started.elapsed() < expected + Duration::from_millis(400),
                "仍在播放旧倍速的缓冲"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(started.elapsed() >= expected.saturating_sub(Duration::from_millis(160)));
        assert!(player.clock().position_ms().abs_diff(player.duration_ms()) < 120);
    }
}

#[cfg(test)]
mod advance_played_tests {
    use super::advance_played;
    use crate::Clock;

    /// 缓冲空了就是没有声音在放，位置必须停住。
    #[test]
    fn 没有样本推进为零() {
        let clock = Clock::default();
        clock.reset(48_000);
        clock.set_playing(true);
        advance_played(&clock, 0, 2);
        assert_eq!(clock.position_ms(), 0);
    }

    /// 走了多少帧就推进多少毫秒，按声道数折算。
    #[test]
    fn 按实际帧数折算毫秒() {
        let clock = Clock::default();
        clock.reset(48_000);
        clock.set_playing(true);
        // 双声道，48000 个样本 = 24000 帧 = 500ms
        advance_played(&clock, 48_000, 2);
        assert_eq!(clock.position_ms(), 500);
    }

    /// 声道数为 0 是异常输入，不能除零panic。
    #[test]
    fn 声道为零不崩() {
        let clock = Clock::default();
        clock.reset(48_000);
        advance_played(&clock, 1000, 0);
        assert_eq!(clock.position_ms(), 0);
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::{Lifecycle, PcmChunk, Playback, SampleBuffer};
    use crate::PlaybackSpeed;
    use symphonia::core::audio::Signal;

    #[test]
    fn 首批样本前不算起播() {
        let lifecycle = Lifecycle::default();
        lifecycle.reset_load();
        lifecycle.arm();
        assert!(!lifecycle.is_started());
        assert!(!lifecycle.on_output(0));
        assert!(!lifecycle.is_started());
        lifecycle.on_output(960);
        assert!(lifecycle.is_started());
    }

    #[test]
    fn 换曲过程中旧缓冲不算新曲起播() {
        let lifecycle = Lifecycle::default();
        lifecycle.reset_load();
        lifecycle.on_output(960);
        assert!(!lifecycle.is_started(), "新曲还没 arm，旧样本不能起播");
        lifecycle.arm();
        lifecycle.on_output(960);
        assert!(lifecycle.is_started());
    }

    #[test]
    fn 解码结束后要等缓冲排空() {
        let lifecycle = Lifecycle::default();
        lifecycle.reset_load();
        lifecycle.arm();
        lifecycle.on_output(960);
        lifecycle.mark_eof();
        assert!(!lifecycle.peek_ended(), "还有缓冲时不能报结束");
        assert!(!lifecycle.on_output(960), "排空缓冲的最后一批仍是播放");
        assert!(!lifecycle.peek_ended());
        assert!(lifecycle.on_output(0), "缓冲真正空了才报结束");
        assert!(lifecycle.peek_ended());
    }

    #[test]
    fn 换曲会清掉上一轮的起播与结束() {
        let lifecycle = Lifecycle::default();
        lifecycle.reset_load();
        lifecycle.arm();
        lifecycle.on_output(960);
        lifecycle.mark_eof();
        lifecycle.on_output(0);
        assert!(lifecycle.peek_ended());
        lifecycle.reset_load();
        assert!(!lifecycle.is_started());
        assert!(!lifecycle.peek_ended());
        assert!(!lifecycle.failed());
    }

    #[test]
    fn 暂停时取走样本也不算起播() {
        let lifecycle = Lifecycle::default();
        lifecycle.reset_load();
        lifecycle.arm();
        lifecycle.set_paused(true);
        lifecycle.on_output(960);
        assert!(!lifecycle.is_started());
        lifecycle.set_paused(false);
        lifecycle.on_output(960);
        assert!(lifecycle.is_started());
    }

    #[test]
    fn 解码块采样率变化时同步播放采样率() {
        use symphonia::core::audio::{AudioBuffer, Channels, SignalSpec};
        let mut playback = Playback::new(48_000, PlaybackSpeed::new(1.0));
        let spec = SignalSpec::new(44_100, Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
        let mut audio = AudioBuffer::<f32>::new(64, spec);
        audio.render_silence(Some(64));
        let mut samples = SampleBuffer::<f32>::new(64, spec);
        samples.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(std::borrow::Cow::Owned(audio)));
        let chunk = PcmChunk {
            samples,
            channels: 2,
            sample_rate: 44_100,
        };
        assert!(playback.append(chunk, 0, PlaybackSpeed::new(1.0)).unwrap());
        assert_eq!(playback.sample_rate, 44_100);
    }

    #[test]
    fn 声道数中途切换时会保留旧样本并排队新片段() {
        use symphonia::core::audio::{AudioBuffer, Channels, SignalSpec};
        let mut playback = Playback::new(48_000, PlaybackSpeed::new(1.0));
        let mono_spec = SignalSpec::new(48_000, Channels::FRONT_LEFT);
        let mut mono_audio = AudioBuffer::<f32>::new(480, mono_spec);
        mono_audio.render_silence(Some(480));
        let mut mono_samples = SampleBuffer::<f32>::new(480, mono_spec);
        mono_samples.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(
            std::borrow::Cow::Owned(mono_audio),
        ));
        assert!(!playback
            .append(
                PcmChunk {
                    samples: mono_samples,
                    channels: 1,
                    sample_rate: 48_000,
                },
                0,
                PlaybackSpeed::new(1.0),
            )
            .unwrap());
        assert_eq!(playback.samples.len(), 480);

        let stereo_spec = SignalSpec::new(48_000, Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
        let mut stereo_audio = AudioBuffer::<f32>::new(64, stereo_spec);
        stereo_audio.render_silence(Some(64));
        let mut stereo_samples = SampleBuffer::<f32>::new(64, stereo_spec);
        stereo_samples.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(
            std::borrow::Cow::Owned(stereo_audio),
        ));
        assert!(!playback
            .append(
                PcmChunk {
                    samples: stereo_samples,
                    channels: 2,
                    sample_rate: 48_000,
                },
                0,
                PlaybackSpeed::new(1.0),
            )
            .unwrap());
        assert_eq!(playback.channels, 1);
        assert_eq!(playback.samples.len(), 480);
        assert_eq!(playback.queued.len(), 1);
        let queued = playback.queued.front().unwrap();
        assert_eq!(queued.channels, 2);
        assert_eq!(queued.samples.len(), 128);
        assert_eq!(queued.origin_ns, 10_000_000);

        // Drain the buffered mono segment and confirm transition into the queued stereo segment.
        let rb = super::HeapRb::<f32>::new(8192);
        let (mut producer, _consumer) = super::Split::split(rb);
        let mut resampler = super::LinearResampler::new(48_000.0, 2);
        assert!(matches!(
            playback.fill_into(&mut resampler, &mut producer, 2, PlaybackSpeed::new(1.0)),
            super::Fill::Progress
        ));
        assert_eq!(playback.channels, 1);
        assert!(matches!(
            playback.fill_into(&mut resampler, &mut producer, 2, PlaybackSpeed::new(1.0)),
            super::Fill::Progress
        ));
        assert_eq!(playback.channels, 2);
        assert_eq!(playback.samples.len(), 128);
        assert_eq!(playback.origin_ns, 10_000_000);
        assert!(playback.queued.is_empty());
    }

    #[test]
    fn 异常时间基准与超大帧数不会溢出或panic() {
        use super::TimeBase;
        assert_eq!(
            super::duration_ms_from_frames(48_000, TimeBase { numer: 1, denom: 0 }),
            0
        );
        assert_eq!(
            super::duration_ms_from_frames(48_000, TimeBase { numer: 0, denom: 48_000 }),
            0
        );
        assert_eq!(
            super::duration_ms_from_frames(u64::MAX, TimeBase::new(u32::MAX, 1)),
            u64::MAX
        );
        assert_eq!(
            super::duration_ms_from_frames(48_000, TimeBase::new(1, 48_000)),
            1000
        );
    }

    #[test]
    fn 采样率切换时在缓冲非空情况下保持原采样率直到排空() {
        use symphonia::core::audio::{AudioBuffer, Channels, SignalSpec};
        let mut playback = Playback::new(48_000, PlaybackSpeed::new(1.0));
        let spec48 = SignalSpec::new(48_000, Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
        let mut audio48 = AudioBuffer::<f32>::new(240, spec48);
        audio48.render_silence(Some(240));
        let mut samples48 = SampleBuffer::<f32>::new(240, spec48);
        samples48.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(
            std::borrow::Cow::Owned(audio48),
        ));
        assert!(!playback
            .append(
                PcmChunk {
                    samples: samples48,
                    channels: 2,
                    sample_rate: 48_000,
                },
                0,
                PlaybackSpeed::new(1.0),
            )
            .unwrap());

        let spec44 = SignalSpec::new(44_100, Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
        let mut audio44 = AudioBuffer::<f32>::new(128, spec44);
        audio44.render_silence(Some(128));
        let mut samples44 = SampleBuffer::<f32>::new(128, spec44);
        samples44.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(
            std::borrow::Cow::Owned(audio44),
        ));
        assert!(!playback
            .append(
                PcmChunk {
                    samples: samples44,
                    channels: 2,
                    sample_rate: 44_100,
                },
                0,
                PlaybackSpeed::new(1.0),
            )
            .unwrap());
        assert_eq!(playback.sample_rate, 48_000);
        assert_eq!(playback.queued.len(), 1);
        assert_eq!(playback.queued[0].sample_rate, 44_100);
        assert_eq!(playback.queued[0].origin_ns, 5_000_000);

        let rb = super::HeapRb::<f32>::new(8192);
        let (mut producer, _consumer) = super::Split::split(rb);
        let mut resampler = super::LinearResampler::new(48_000.0, 2);
        let _ = playback.fill_into(&mut resampler, &mut producer, 2, PlaybackSpeed::new(1.0));
        let _ = playback.fill_into(&mut resampler, &mut producer, 2, PlaybackSpeed::new(1.0));
        assert_eq!(playback.sample_rate, 44_100);
        assert_eq!(playback.origin_ns, 5_000_000);
        assert!(playback.queued.is_empty());
    }

    #[test]
    fn 音频线程意外退出后重新连接会清理失效通道() {
        let player = super::Player::default();
        let (dead_tx, dead_rx) = super::channel();
        drop(dead_rx);
        *player.lock_output() = Some(super::EngineHandle {
            tx: dead_tx,
            thread: std::thread::current(),
        });
        player.available.store(true, super::Ordering::Release);

        let err = player.connect(|| None).unwrap_err();
        assert!(
            matches!(err, super::AudioError::Device(ref msg) if msg.contains("没有可用的输出设备")),
            "失效通道应被清理并重新尝试打开设备，而不是永远卡死在 closed channel: {err:?}"
        );
        assert!(player.lock_output().is_none());
        assert!(!player.available.load(super::Ordering::Acquire));

        let (dead_tx2, dead_rx2) = super::channel();
        drop(dead_rx2);
        *player.lock_output() = Some(super::EngineHandle {
            tx: dead_tx2,
            thread: std::thread::current(),
        });
        player.set_speed(1.5);
        assert!(player.lock_output().is_none());
        assert_eq!(player.clock().speed().ratio(), 1.5);
    }

    #[test]
    fn 连续定位请求合并中间目标并通知所有回执() {
        use super::*;
        let controls = OutputControls {
            clock: Arc::default(),
            volume: Arc::new(AtomicU32::new(0.7f32.to_bits())),
            effects: Arc::default(),
            lifecycle: Arc::default(),
        };
        let (commands, requests) = channel();
        let (events, received) = sync_channel(2);
        let (recycle, _recycled) = sync_channel(2);
        let mut track = Track {
            commands,
            events: received,
            recycle,
            cancelled: Arc::new(AtomicBool::new(false)),
            playback: Some(Playback::new(48_000, PlaybackSpeed::new(1.0))),
            reading: false,
            in_flight_seek: None,
            queued_seek: None,
        };
        let (tx1, rx1) = channel();
        let (tx2, rx2) = channel();
        let (tx3, rx3) = channel();

        track.seek(1_000, Some(tx1));
        track.seek(2_000, Some(tx2));
        track.seek(3_000, Some(tx3));

        assert!(matches!(requests.try_recv(), Ok(DecodeCommand::Seek(1_000))));
        assert!(matches!(requests.try_recv(), Err(TryRecvError::Empty)));

        events.send(Ok(DecodeEvent::Seeked(Ok(1_000)))).unwrap();
        track
            .receive(None, &controls, PlaybackSpeed::new(1.0))
            .unwrap();
        // 中间完成不会提前更新时钟或解除等待，而是立即派发合并后的最后目标 3_000。
        assert_eq!(controls.clock.position_ms(), 0);
        assert!(track.has_pending_seeks());
        assert!(matches!(rx1.try_recv(), Err(TryRecvError::Empty)));
        assert!(matches!(rx2.try_recv(), Err(TryRecvError::Empty)));
        assert!(matches!(rx3.try_recv(), Err(TryRecvError::Empty)));
        assert!(matches!(requests.try_recv(), Ok(DecodeCommand::Seek(3_000))));

        events.send(Ok(DecodeEvent::Seeked(Ok(3_000)))).unwrap();
        track
            .receive(None, &controls, PlaybackSpeed::new(1.0))
            .unwrap();
        assert!(!track.has_pending_seeks());
        assert_eq!(controls.clock.position_ms(), 3_000);
        assert!(rx1.try_recv().unwrap().is_ok());
        assert!(rx2.try_recv().unwrap().is_ok());
        assert!(rx3.try_recv().unwrap().is_ok());
    }

    fn wav_with_sample_rate(sample_rate: u32, frames: u32) -> Vec<u8> {
        let channels: u16 = 1;
        let bits_per_sample: u16 = 16;
        let block_align = channels * (bits_per_sample / 8);
        let byte_rate = sample_rate.saturating_mul(u32::from(block_align));
        let data_size = frames.saturating_mul(u32::from(block_align));
        let riff_size = 36u32.saturating_add(data_size);
        let mut buf = Vec::with_capacity(44 + data_size as usize);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&riff_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&byte_rate.to_le_bytes());
        buf.extend_from_slice(&block_align.to_le_bytes());
        buf.extend_from_slice(&bits_per_sample.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_size.to_le_bytes());
        buf.resize(44 + data_size as usize, 0);
        buf
    }

    #[test]
    fn 异常采样率音频头在打开和探测时返回解码错误() {
        use std::io::Cursor;

        for bad_rate in [1, 7_999, 384_001, u32::MAX] {
            let wav = wav_with_sample_rate(bad_rate, 64);
            let err = super::open_decoder(super::Media::new(Cursor::new(wav.clone())), false)
                .err()
                .expect("越界采样率必须被拒绝");
            assert!(
                matches!(err, super::AudioError::Decode(_)),
                "rate={bad_rate} 应返回 AudioError::Decode，实际 {err:?}"
            );
            let probe_err = super::probe_audio(super::Media::new(Cursor::new(wav.clone())))
                .expect_err("probe_audio 应拒绝越界采样率");
            assert!(matches!(probe_err, super::AudioError::Decode(_)));
            let prepared_err = super::PreparedAudio::open(super::Media::new(Cursor::new(wav)), 0)
                .err()
                .expect("PreparedAudio 应拒绝越界采样率");
            assert!(matches!(prepared_err, super::AudioError::Decode(_)));
        }

        for good_rate in [super::MIN_SAMPLE_RATE, 48_000, super::MAX_SAMPLE_RATE] {
            let wav = wav_with_sample_rate(good_rate, 64);
            let session = super::open_decoder(super::Media::new(Cursor::new(wav)), false)
                .unwrap_or_else(|e| panic!("合法边界采样率 {good_rate} Hz 应允许打开: {e}"));
            assert_eq!(session.sample_rate, good_rate);
        }
    }

    #[test]
    fn 中途采样率越界切流返回解码错误且不污染播放状态() {
        use super::*;
        use symphonia::core::audio::{AudioBuffer, Channels, SignalSpec};

        let mut playback = Playback::new(48_000, PlaybackSpeed::new(1.0));
        for bad_rate in [0, 1, 7_999, 384_001, u32::MAX] {
            let err = playback
                .append_samples(&[0.0; 128], 2, bad_rate, 0, PlaybackSpeed::new(1.0))
                .expect_err("越界采样率应返回错误");
            assert!(matches!(err, AudioError::Decode(_)), "rate={bad_rate}: {err:?}");
            assert_eq!(playback.sample_rate, 48_000);
            assert!(playback.queued.is_empty());
        }

        // 通过 Track::receive 验证收到异常采样率 PCM 块时也返回 AudioError::Decode。
        let controls = OutputControls {
            clock: Arc::default(),
            volume: Arc::new(AtomicU32::new(0.7f32.to_bits())),
            effects: Arc::default(),
            lifecycle: Arc::default(),
        };
        let (commands, _requests) = channel();
        let (events, received) = sync_channel(2);
        let (recycle, _recycled) = sync_channel(2);
        let mut track = Track {
            commands,
            events: received,
            recycle,
            cancelled: Arc::new(AtomicBool::new(false)),
            playback: Some(Playback::new(48_000, PlaybackSpeed::new(1.0))),
            reading: true,
            in_flight_seek: None,
            queued_seek: None,
        };
        let spec = SignalSpec::new(48_000, Channels::FRONT_LEFT | Channels::FRONT_RIGHT);
        let mut audio = AudioBuffer::<f32>::new(64, spec);
        audio.render_silence(Some(64));
        let mut samples = SampleBuffer::<f32>::new(64, spec);
        samples.copy_interleaved_ref(symphonia::core::audio::AudioBufferRef::F32(
            std::borrow::Cow::Owned(audio),
        ));
        events
            .send(Ok(DecodeEvent::Pcm(Some(PcmChunk {
                samples,
                channels: 2,
                sample_rate: 1,
            }))))
            .unwrap();
        let err = track
            .receive(None, &controls, PlaybackSpeed::new(1.0))
            .expect_err("Track::receive 应拦截异常采样率");
        assert!(matches!(err, AudioError::Decode(_)), "{err:?}");
    }

    #[test]
    fn 重采样器拦截极端采样率不触发巨额预分配() {
        let (mut producer, mut consumer) = super::Split::split(super::HeapRb::<f32>::new(1024));
        let mut resampler = super::LinearResampler::new(48_000.0, 2);
        let input = vec![0.25f32; 8192];
        for bad_rate in [0.0, 1.0, 7_999.0, 384_001.0, f64::from(u32::MAX), f64::NAN, f64::INFINITY] {
            resampler.set_source_rate(bad_rate);
            resampler.push(&input, 2, &mut producer);
            assert_eq!(resampler.out.capacity(), 0, "rate={bad_rate} 不得预分配重采样输出");
            let mut sink = [0.0f32; 64];
            assert_eq!(super::Consumer::pop_slice(&mut consumer, &mut sink), 0);
        }
    }
}
