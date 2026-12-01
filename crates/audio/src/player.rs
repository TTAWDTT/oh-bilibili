//! 播放引擎：解码线程 + 声卡输出。
//!
//! 声卡回调在自己的线程上，解码在另一个线程上，中间是一个无锁环形缓冲。
//! 位置由回调按帧数推进，是全应用唯一的时间真值。

use std::borrow::Cow;
use std::io::SeekFrom;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cpal::traits::HostTrait;
use ringbuf::traits::{Observer, Producer};
#[cfg(test)]
use ringbuf::{
    traits::{Consumer, Split},
    HeapRb,
};
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::formats::{FormatOptions, FormatReader, Packet, SeekMode, SeekTo, SeekedTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{Time, TimeBase};

use crate::effects::{LEVEL, VOICE};
use crate::indexed_mp4::{IndexedMp4, SegmentIndex};
use crate::output::{Output, OutputControls};
use crate::stretch::TimeStretch;
use crate::AudioError;
use crate::{Clock, Media, PlaybackSpeed, SharedClock};

enum Cmd {
    Connect {
        rebuild: bool,
        device: fn() -> Option<cpal::Device>,
        done: Sender<Result<(), AudioError>>,
    },
    Load {
        media: Media,
        measure_duration: bool,
    },
    Play,
    Seek(u64, Option<Sender<Result<(), AudioError>>>),
    /// 播放倍速，0.5..=2.0。
    SetSpeed(PlaybackSpeed),
    Stop,
    Shutdown,
}

/// 按「真的送到声卡的样本数」推进时钟。
///
/// 不能按输出缓冲长度推进：缓冲空了（歌播完或网络卡住）时那里面是静音，
/// 推进它会让位置一路涨到远超时长——实测一首 2:17 的歌被存成了 42:02。
/// 音频侧追迹。只在设置 `BILIMUSIC_AUDIO_TRACE` 时打印，
/// 平时安静；排查「位置不动」这类问题时打开就能看到解码线程为什么停。
fn trace(message: &str) {
    if std::env::var_os("BILIMUSIC_AUDIO_TRACE").is_some() {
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

pub struct Player {
    output: Mutex<Option<Sender<Cmd>>>,
    available: Arc<AtomicBool>,
    clock: SharedClock,
    volume_bits: Arc<AtomicU32>,
    effects: Arc<AtomicU8>,
    lifecycle: Arc<Lifecycle>,
}

impl Default for Player {
    fn default() -> Self {
        Self {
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

    fn reconnect_with(
        &self,
        device: fn() -> Option<cpal::Device>,
    ) -> Receiver<Result<(), AudioError>> {
        if let Some(tx) = self.output.lock().unwrap().as_ref() {
            return request_output(tx, true, device);
        }
        let (done, ready) = channel();
        let _ = done.send(Ok(()));
        ready
    }

    fn connect(&self, device: fn() -> Option<cpal::Device>) -> Result<Sender<Cmd>, AudioError> {
        let mut output = self.output.lock().unwrap();
        if let Some(tx) = output.as_ref() {
            if !self.available.load(Ordering::Acquire) {
                request_output(tx, false, device)
                    .recv()
                    .map_err(|error| AudioError::Device(error.to_string()))??;
            }
            return Ok(tx.clone());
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
        std::thread::Builder::new()
            .name("bilimusic-audio".into())
            .spawn(move || run_engine(rx, controls, available, device(), ready_tx))
            .map_err(|e| AudioError::Device(e.to_string()))?;
        ready_rx
            .recv()
            .map_err(|e| AudioError::Device(e.to_string()))??;
        *output = Some(tx.clone());
        Ok(tx)
    }

    fn send(&self, cmd: Cmd) {
        if let Some(tx) = self.output.lock().unwrap().as_ref() {
            let _ = tx.send(cmd);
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
        self.load_source(media, false, default_output)
    }

    pub fn load_local(&self, media: Media) -> Result<(), AudioError> {
        self.load_source(media, true, default_output)
    }

    fn load_source(
        &self,
        media: Media,
        measure_duration: bool,
        device: fn() -> Option<cpal::Device>,
    ) -> Result<(), AudioError> {
        let tx = self.connect(device)?;
        self.lifecycle.reset_load();
        tx.send(Cmd::Load {
            media,
            measure_duration,
        })
        .map_err(|_| AudioError::Device("音频线程已退出".into()))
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
    pub fn seek_with_receipt(&self, position_ms: u64) -> Receiver<Result<(), AudioError>> {
        let (done, finished) = channel();
        self.send(Cmd::Seek(position_ms, Some(done)));
        finished
    }
    /// 设置播放倍速。0.5 到 2.0，超范围会被夹住。
    pub fn set_speed(&self, speed: f64) {
        let speed = PlaybackSpeed::new(speed);
        if let Some(tx) = self.output.lock().unwrap().as_ref() {
            let _ = tx.send(Cmd::SetSpeed(speed));
        } else {
            self.clock.set_playback_speed(speed);
        }
    }

    pub fn set_audio_effects(&self, normalize: bool, voice: bool) {
        let flags = u8::from(normalize) * LEVEL | u8::from(voice) * VOICE;
        self.effects.store(flags, Ordering::Relaxed);
    }

    pub fn set_volume(&self, v: f32) {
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
    tx: &Sender<Cmd>,
    rebuild: bool,
    device: fn() -> Option<cpal::Device>,
) -> Receiver<Result<(), AudioError>> {
    let (done, ready) = channel();
    let _ = tx.send(Cmd::Connect {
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
        packet.ts += self.timestamp_offset;
        Ok(packet)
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
            .map_err(|e| AudioError::Decode(e.to_string()))?;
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
    let (mut format, index) = open_format(media.into_inner(), measure_duration)?;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .ok_or(AudioError::NoTrack)?;
    let track_id = track.id;
    let params = &track.codec_params;
    let sample_rate = params.sample_rate.unwrap_or(48_000);
    let time_base = params
        .time_base
        .unwrap_or_else(|| TimeBase::new(1, sample_rate));
    let mut frames = params.n_frames.unwrap_or(0);
    let decoder = symphonia::default::get_codecs()
        .make(params, &DecoderOptions::default())
        .map_err(|e| AudioError::Decode(e.to_string()))?;

    let scan_packets = measure_duration && frames == 0;
    if scan_packets {
        while let Ok(packet) = format.next_packet() {
            if packet.track_id() == track_id {
                frames = frames.max(packet.ts() + packet.dur());
            }
        }
    }
    let time = time_base.calc_time(frames);
    let duration_ms = index
        .as_ref()
        .map(|index| index.duration_ms())
        .unwrap_or_else(|| time.seconds * 1000 + (time.frac * 1000.0).round() as u64);

    // 没有前置 moov 的媒体会读到文件尾来初始化。回卷后才能取首包。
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
            let _ = ready.send(Err(error));
            return;
        }
    };
    let clock = &controls.clock;
    let lifecycle = &controls.lifecycle;
    let mut playback: Option<Playback> = None;
    let mut speed = clock.speed();

    loop {
        while let Ok(cmd) = rx.try_recv() {
            let flush = matches!(cmd, Cmd::Load { .. } | Cmd::Seek(..) | Cmd::Stop)
                || matches!(cmd, Cmd::SetSpeed(next) if next != speed);
            if flush {
                if let Some(output) = &output {
                    output.flush();
                }
            }
            match cmd {
                Cmd::Connect {
                    rebuild,
                    device,
                    done,
                } => {
                    let result = if rebuild || output.is_none() {
                        rebuild_output(
                            &mut output,
                            &controls,
                            &available,
                            device,
                            playback.as_mut(),
                            speed,
                        )
                    } else {
                        Ok(())
                    };
                    let _ = done.send(result);
                }
                Cmd::Load {
                    media,
                    measure_duration,
                } => {
                    lifecycle.reset_load();
                    match open_decoder(media, measure_duration) {
                        Ok(session) => {
                            lifecycle
                                .duration_ms
                                .store(session.duration_ms, Ordering::Release);
                            clock.seek_to_ms(0);
                            playback = Some(Playback::new(session, speed));
                            lifecycle.arm();
                            clock.set_playing(!lifecycle.is_paused());
                            trace("已加载并开始推进");
                        }
                        Err(error) => {
                            eprintln!("打开媒体失败: {error}");
                            lifecycle.mark_failed();
                            clock.set_playing(false);
                            playback = None;
                        }
                    }
                }
                Cmd::SetSpeed(next) if next != speed => {
                    speed = next;
                    clock.set_playback_speed(speed);
                    if let Some(playback) = playback.as_mut().filter(|_| !lifecycle.is_ended()) {
                        lifecycle.clear_eof();
                        playback.rewind(clock.position_ns(), speed);
                    }
                }
                Cmd::SetSpeed(_) => {}
                Cmd::Play => {
                    if output.is_none() {
                        let _ = rebuild_output(
                            &mut output,
                            &controls,
                            &available,
                            default_output,
                            playback.as_mut(),
                            speed,
                        );
                    }
                    if !lifecycle.is_paused() && !lifecycle.is_ended() {
                        clock.set_playing(true);
                    }
                }
                Cmd::Seek(ms, done) => {
                    let result = if let Some(playback) = playback.as_mut() {
                        match playback.session.seek(ms) {
                            Ok(_) => {
                                clock.seek_to_ms(ms);
                                playback.reset(clock.position_ns(), speed);
                                lifecycle.clear_eof();
                                clock.set_playing(!lifecycle.is_paused());
                                Ok(())
                            }
                            Err(error) => {
                                lifecycle.clear_eof();
                                playback.rewind(clock.position_ns(), speed);
                                Err(error)
                            }
                        }
                    } else {
                        Err(AudioError::NoTrack)
                    };
                    if let Some(done) = done {
                        let _ = done.send(result);
                    } else if let Err(error) = result {
                        eprintln!("seek 失败: {error}");
                    }
                }
                Cmd::Stop => {
                    lifecycle.reset_load();
                    playback = None;
                    clock.set_playing(false);
                    clock.seek_to_ms(0);
                }
                Cmd::Shutdown => return,
            }
            if flush {
                if let Some(output) = &mut output {
                    if let Some(playback) = &playback {
                        output
                            .resampler
                            .set_source_rate(playback.session.sample_rate as f64);
                    }
                    output.release();
                }
            }
        }

        if output.as_ref().is_some_and(Output::failed) {
            let _ = rebuild_output(
                &mut output,
                &controls,
                &available,
                default_output,
                playback.as_mut(),
                speed,
            );
        }

        if !clock.is_playing() || lifecycle.is_paused() {
            std::thread::sleep(Duration::from_millis(8));
            continue;
        }
        let (Some(output), Some(current)) = (output.as_mut(), playback.as_mut()) else {
            std::thread::sleep(Duration::from_millis(8));
            continue;
        };

        match current.fill(output, clock.position_ns()) {
            Ok(Fill::Progress) => {}
            Ok(Fill::Full) => std::thread::sleep(Duration::from_millis(4)),
            Ok(Fill::End) => {
                lifecycle.mark_eof();
                std::thread::sleep(Duration::from_millis(8));
            }
            Err(error) => {
                trace(&format!("解码错误 {error}，位置 {}ms", clock.position_ms()));
                if !lifecycle.is_started() {
                    lifecycle.mark_failed();
                }
                clock.set_playing(false);
                playback = None;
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
    if playback.is_some() {
        controls.lifecycle.clear_eof();
    }
    let mut replacement = Output::open(device(), controls)?;
    if let Some(playback) = playback {
        playback.rewind(controls.clock.position_ns(), speed);
        replacement.resampler.set_source_rate(playback.session.sample_rate as f64);
    }
    *output = Some(replacement);
    available.store(true, Ordering::Release);
    Ok(())
}

enum Fill {
    Progress,
    Full,
    End,
}

struct Playback {
    session: Session,
    samples: Vec<f32>,
    channels: usize,
    first_frame: usize,
    origin_ns: u64,
    eof: bool,
    stretch: TimeStretch,
}

impl Playback {
    fn new(session: Session, speed: PlaybackSpeed) -> Self {
        let rate = session.sample_rate;
        Self {
            session,
            samples: Vec::new(),
            channels: 0,
            first_frame: 0,
            origin_ns: 0,
            eof: false,
            stretch: TimeStretch::new(0, speed.ratio(), rate),
        }
    }

    fn reset(&mut self, origin_ns: u64, speed: PlaybackSpeed) {
        self.samples.clear();
        self.first_frame = 0;
        self.origin_ns = origin_ns;
        self.eof = false;
        self.rewind(origin_ns, speed);
    }

    fn frame_at(&self, position_ns: u64) -> usize {
        let elapsed = position_ns.saturating_sub(self.origin_ns);
        ((elapsed as u128 * self.session.sample_rate as u128) / 1_000_000_000) as usize
    }

    fn rewind(&mut self, position_ns: u64, speed: PlaybackSpeed) {
        let start = self.frame_at(position_ns).max(self.first_frame);
        self.stretch = TimeStretch::new(start, speed.ratio(), self.session.sample_rate);
    }

    fn fill(
        &mut self,
        output: &mut Output,
        position_ns: u64,
    ) -> Result<Fill, symphonia::core::errors::Error> {
        let resampler = &mut output.resampler;
        if !resampler.flush_pending(&mut output.producer)
            || output.producer.vacant_len() < output.channels * 512
        {
            return Ok(Fill::Full);
        }
        if self.channels > 0 {
            if let Some(samples) =
                self.stretch
                    .next(&self.samples, self.first_frame, self.channels, self.eof)
            {
                resampler.push(samples, self.channels, &mut output.producer);
                return Ok(Fill::Progress);
            }
        }
        if self.eof {
            return Ok(Fill::End);
        }
        let packet = match self.session.next_packet() {
            Ok(packet) => packet,
            Err(symphonia::core::errors::Error::IoError(ref error))
                if error.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                self.eof = true;
                return Ok(Fill::Progress);
            }
            Err(error) => return Err(error),
        };
        if packet.track_id() != self.session.track_id {
            return Ok(Fill::Progress);
        }
        match self.session.decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let mut samples = symphonia::core::audio::SampleBuffer::<f32>::new(
                    decoded.capacity() as u64,
                    spec,
                );
                samples.copy_interleaved_ref(decoded);
                self.channels = spec.channels.count();
                self.samples.extend_from_slice(samples.samples());
            }
            Err(symphonia::core::errors::Error::DecodeError(_)) => return Ok(Fill::Progress),
            Err(error) => return Err(error),
        }
        let keep = self
            .frame_at(position_ns)
            .saturating_sub(self.session.sample_rate as usize / 50);
        if keep.saturating_sub(self.first_frame) >= 8192 {
            let frames = (keep - self.first_frame).min(self.samples.len() / self.channels);
            self.samples.drain(..frames * self.channels);
            self.first_frame += frames;
        }
        Ok(Fill::Progress)
    }
}

pub(crate) struct LinearResampler {
    source_rate: f64,
    device_rate: f64,
    device_channels: usize,
    pos: f64,
    tail: Vec<f32>,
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
            pending: Vec::new(),
        }
    }

    fn set_source_rate(&mut self, rate: f64) {
        self.source_rate = rate;
        self.pos = 0.0;
        self.tail.clear();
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
        let samples = self.resample(samples, source_channels);
        let written = producer.push_slice(&samples);
        self.pending.extend_from_slice(&samples[written..]);
    }

    fn resample<'a>(&mut self, samples: &'a [f32], source_channels: usize) -> Cow<'a, [f32]> {
        if self.source_rate <= 0.0 || self.device_channels == 0 {
            return Cow::Borrowed(&[]);
        }
        let samples = self.map_channels(samples, source_channels);
        if (self.source_rate - self.device_rate).abs() < 0.5 {
            return samples;
        }
        let step = self.source_rate / self.device_rate;

        let mut combined = std::mem::take(&mut self.tail);
        combined.extend_from_slice(&samples);
        let total = combined.len() / self.device_channels;

        let mut out = Vec::with_capacity(((total as f64 / step) as usize + 2) * self.device_channels);
        let mut pos = self.pos;
        while (pos.floor() as usize) + 1 < total {
            let i = pos.floor() as usize;
            let frac = (pos - i as f64) as f32;
            for c in 0..self.device_channels {
                let a = combined[i * self.device_channels + c];
                let b = combined[(i + 1) * self.device_channels + c];
                out.push(a + (b - a) * frac);
            }
            pos += step;
        }
        // 留下最后一个完整帧给下一批用，保证跨包连续。
        let consumed_frames = (pos.floor() as usize).min(total);
        self.tail = combined[consumed_frames * self.device_channels..].to_vec();
        self.pos = pos - consumed_frames as f64;
        Cow::Owned(out)
    }

    fn map_channels<'a>(&self, samples: &'a [f32], source_channels: usize) -> Cow<'a, [f32]> {
        if source_channels == self.device_channels {
            return Cow::Borrowed(samples);
        }

        let frames = samples.chunks_exact(source_channels);
        let mut mapped = Vec::with_capacity(frames.len() * self.device_channels);
        let copied_channels = source_channels.min(self.device_channels);
        for frame in frames {
            mapped.extend_from_slice(&frame[..copied_channels]);
            let fill = if source_channels == 1 { frame[0] } else { 0.0 };
            mapped.resize(mapped.len() + self.device_channels - copied_channels, fill);
        }
        Cow::Owned(mapped)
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
}

#[cfg(test)]
mod output_tests {
    use super::*;
    use std::io::Cursor;

    fn fixture() -> Media {
        Media::new(Cursor::new(include_bytes!("../tests/fixtures/fragmented.m4s").as_slice()))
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
        let err = player.load_source(fixture(), false, || None).unwrap_err();
        assert!(err.to_string().contains("没有可用的输出设备"));
        assert_eq!(player.device_rate(), 0);
        assert_eq!(player.volume(), 0.35);
        assert_eq!(player.clock().position_ms(), 0);
        assert!(!player.clock().is_playing());
    }

    #[test]
    #[ignore = "需要真实声卡输出"]
    fn 接入输出设备后可按原设置重试播放() {
        let player = Player::default();
        player.set_volume(0.0);
        player.set_audio_effects(true, true);
        player.set_speed(1.5);
        player.pause();
        assert!(player.load_source(fixture(), false, || None).is_err());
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
    use super::Lifecycle;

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
}
