use std::io::{Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use super::{open_decoder, Media};

const CLIP: &[u8] = include_bytes!("../tests/fixtures/fragmented.m4s");
const CLIP_TICKS: u32 = 239_608;

struct CountingMedia {
    data: Cursor<Vec<u8>>,
    bytes_read: Arc<AtomicUsize>,
}

impl Read for CountingMedia {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let count = self.data.read(buf)?;
        self.bytes_read.fetch_add(count, Ordering::Relaxed);
        Ok(count)
    }
}

impl Seek for CountingMedia {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.data.seek(pos)
    }
}

pub(super) fn bilibili_fixture(segments: u16) -> Vec<u8> {
    let moof = CLIP.windows(4).position(|word| word == b"moof").unwrap() - 4;
    let mut fragment = CLIP[moof..].to_vec();
    let field = |name: &[u8; 4]| fragment.windows(4).position(|word| word == name).unwrap() + 8;
    let sequence_number = field(b"mfhd");
    let decode_time = field(b"tfdt");
    let mut media = CLIP[..moof].to_vec();
    media.extend_from_slice(&(32 + u32::from(segments) * 12).to_be_bytes());
    media.extend_from_slice(b"sidx");
    for value in [0u32, 2, 48_000, 0, 0, u32::from(segments)] {
        media.extend_from_slice(&value.to_be_bytes());
    }
    for _ in 0..segments {
        for value in [fragment.len() as u32, CLIP_TICKS, 0x9000_0000] {
            media.extend_from_slice(&value.to_be_bytes());
        }
    }
    for n in 0..u32::from(segments) {
        fragment[sequence_number..sequence_number + 4].copy_from_slice(&(n + 1).to_be_bytes());
        fragment[decode_time..decode_time + 4].copy_from_slice(&(n * CLIP_TICKS).to_be_bytes());
        media.extend_from_slice(&fragment);
    }
    media
}

fn open_counted() -> (super::Session, Arc<AtomicUsize>, usize) {
    let data = bilibili_fixture(720);
    let size = data.len();
    let bytes_read = Arc::new(AtomicUsize::new(0));
    let start = Instant::now();
    let session = open_decoder(
        Media::new(CountingMedia {
            data: Cursor::new(data),
            bytes_read: bytes_read.clone(),
        }),
        false,
    )
    .unwrap();
    println!(
        "open: {} of {size} bytes in {:?}",
        bytes_read.load(Ordering::Relaxed),
        start.elapsed()
    );
    (session, bytes_read, size)
}

#[test]
fn indexed_bilibili_opens_without_reading_through_the_track() {
    let (mut session, bytes_read, size) = open_counted();
    let packet = session.next_packet().unwrap();
    assert_eq!(packet.ts(), 0);
    assert!(session.decoder.decode(&packet).is_ok());
    assert!(bytes_read.load(Ordering::Relaxed) < size / 100);
}

#[test]
fn indexed_bilibili_seeks_to_the_first_requested_packet() {
    let (mut session, bytes_read, size) = open_counted();
    bytes_read.store(0, Ordering::Relaxed);
    let start = Instant::now();
    let seeked = session.seek(3_300_000).unwrap();
    let packet = session.next_packet().unwrap();
    let read = bytes_read.load(Ordering::Relaxed);
    println!(
        "seek: {read} of {size} bytes in {:?}, packet at {}",
        start.elapsed(),
        packet.ts()
    );
    assert!(seeked.required_ts - seeked.actual_ts < packet.dur());
    assert_eq!(packet.ts(), seeked.actual_ts);
    assert!(session.decoder.decode(&packet).is_ok());
    assert!(read < size / 100);

    let boundary = 662 * u64::from(CLIP_TICKS);
    let mut last = packet;
    while last.ts() < boundary {
        let next = session.next_packet().unwrap();
        assert_eq!(next.ts(), last.ts() + last.dur());
        last = next;
    }
    assert_eq!(last.ts(), boundary);
    session.seek(0).unwrap();
    assert_eq!(session.next_packet().unwrap().ts(), 0);
}

#[test]
fn absent_or_incompatible_sidx_uses_the_standard_reader() {
    let mut different_time_base = bilibili_fixture(3);
    let sidx = different_time_base
        .windows(4)
        .position(|word| word == b"sidx")
        .unwrap();
    let mut nonzero_earliest_time = different_time_base.clone();
    different_time_base[sidx + 12..sidx + 16].copy_from_slice(&44_100u32.to_be_bytes());
    nonzero_earliest_time[sidx + 16..sidx + 20].copy_from_slice(&1u32.to_be_bytes());
    for source in [CLIP.to_vec(), different_time_base, nonzero_earliest_time] {
        let mut session = open_decoder(Media::new(Cursor::new(source)), false).unwrap();
        assert!(session.index.is_none());
        let seeked = session.seek(4_000).unwrap();
        let packet = session.next_packet().unwrap();
        assert_eq!(packet.ts(), seeked.actual_ts);
        assert!(session.decoder.decode(&packet).is_ok());
    }
}

#[test]
fn missing_fragment_within_duration_fails_instead_of_rewinding_to_zero() {
    let intact = bilibili_fixture(2);
    let ok_in_range = super::PreparedAudio::open(Media::new(Cursor::new(intact.clone())), 8_000).unwrap();
    assert_eq!(ok_in_range.position_ms(), 8_000);
    let ok_past_end = super::PreparedAudio::open(Media::new(Cursor::new(intact.clone())), 11_000).unwrap();
    assert_eq!(ok_past_end.position_ms(), 0);

    let mut broken = intact;
    let first_moof = broken.windows(4).position(|word| word == b"moof").unwrap() - 4;
    let second_moof = first_moof
        + 8
        + broken[first_moof + 8..]
            .windows(4)
            .position(|word| word == b"moof")
            .unwrap()
        - 4;
    let tail_len = (broken.len() - second_moof) as u32;
    broken[second_moof..second_moof + 4].copy_from_slice(&tail_len.to_be_bytes());
    broken[second_moof + 4..second_moof + 8].copy_from_slice(b"free");
    broken[second_moof + 8..].fill(0);

    assert!(super::PreparedAudio::open(Media::new(Cursor::new(broken.clone())), 0).is_ok());
    assert!(super::PreparedAudio::open(Media::new(Cursor::new(broken.clone())), 8_000).is_err());
    let past = super::PreparedAudio::open(Media::new(Cursor::new(broken)), 11_000).unwrap();
    assert_eq!(past.position_ms(), 0);
}
