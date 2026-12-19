use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use symphonia::core::formats::FormatReader;
use symphonia::core::io::MediaSource;
use symphonia::core::units::TimeBase;

use crate::AudioError;

const MAX_INIT_BYTES: usize = 1024 * 1024;

struct Segment {
    byte_offset: u64,
    tick: u64,
}

pub(super) struct SegmentIndex {
    init: Vec<u8>,
    timescale: u32,
    duration: u64,
    segments: Vec<Segment>,
}

impl SegmentIndex {
    pub(super) fn read(source: &mut dyn MediaSource) -> Option<Self> {
        let total = source.byte_len()?;
        let mut init = Vec::new();
        let mut has_ftyp = false;
        let mut has_moov = false;
        loop {
            let mut header = [0; 8];
            source.read_exact(&mut header).ok()?;
            match &header[4..] {
                b"moof" | b"mdat" => return None,
                b"ftyp" => has_ftyp = true,
                b"moov" => has_moov = true,
                _ => {}
            }

            let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
            let atom_start = init.len();
            let end = atom_start
                .checked_add(size)
                .filter(|&end| end <= MAX_INIT_BYTES)?;
            if size < header.len() || end as u64 > total {
                return None;
            }
            init.extend_from_slice(&header);
            let payload_start = init.len();
            init.resize(end, 0);
            source.read_exact(&mut init[payload_start..]).ok()?;
            if &header[4..] == b"sidx" {
                return (has_ftyp && has_moov)
                    .then(|| Self::from_atom(init, payload_start, total))
                    .flatten();
            }
        }
    }

    fn from_atom(init: Vec<u8>, payload_start: usize, total: u64) -> Option<Self> {
        let payload = init.get(payload_start..)?;
        let timescale = u32::from_be_bytes(payload.get(8..12)?.try_into().ok()?);
        let (first_offset, entries_start) = match *payload.first()? {
            0 if payload.get(12..16)? == [0; 4] => (
                u64::from(u32::from_be_bytes(payload.get(16..20)?.try_into().ok()?)),
                24,
            ),
            1 if payload.get(12..20)? == [0; 8] => (
                u64::from_be_bytes(payload.get(20..28)?.try_into().ok()?),
                32,
            ),
            _ => return None,
        };
        let count = usize::from(u16::from_be_bytes(
            payload
                .get(entries_start - 2..entries_start)?
                .try_into()
                .ok()?,
        ));
        let mut entries = payload.get(entries_start..)?.chunks_exact(12);
        if timescale == 0 || count == 0 || entries.len() != count || !entries.remainder().is_empty()
        {
            return None;
        }
        // Keep all original byte offsets, including any absolute offsets in tfhd.
        if (1..8).contains(&first_offset) {
            return None;
        }
        let mut byte_offset = (init.len() as u64).checked_add(first_offset)?;
        let mut duration = 0;
        let mut segments = Vec::with_capacity(count);
        for entry in &mut entries {
            let size = u32::from_be_bytes(entry[..4].try_into().unwrap());
            let ticks = u32::from_be_bytes(entry[4..8].try_into().unwrap());
            let sap = u32::from_be_bytes(entry[8..12].try_into().unwrap());
            let starts_with_sap = (sap & 0x8000_0000) != 0;
            let sap_delta_time = sap & 0x0fff_ffff;
            if !(8..0x8000_0000).contains(&size)
                || ticks == 0
                || !starts_with_sap
                || sap_delta_time != 0
            {
                return None;
            }
            segments.push(Segment {
                byte_offset,
                tick: duration,
            });
            byte_offset = byte_offset.checked_add(u64::from(size))?;
            duration = duration.checked_add(u64::from(ticks))?;
        }
        // A leading sidx can cover just a portion of a file. Only use a complete
        // index so duration and seek still describe the whole source.
        (byte_offset == total).then_some(Self {
            init,
            timescale,
            duration,
            segments,
        })
    }
}

struct SharedSource {
    source: Mutex<Box<dyn MediaSource>>,
    total: u64,
}

pub(super) struct IndexedMp4 {
    media: Arc<SharedSource>,
    index: SegmentIndex,
}

impl IndexedMp4 {
    pub(super) fn new(source: Box<dyn MediaSource>, index: SegmentIndex) -> Self {
        let total = source.byte_len().expect("indexed MP4 has a known length");
        Self {
            media: Arc::new(SharedSource {
                source: Mutex::new(source),
                total,
            }),
            index,
        }
    }

    pub(super) fn into_source(self) -> Box<dyn MediaSource> {
        let media = Arc::into_inner(self.media).expect("no retained format while falling back");
        media.source.into_inner().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn duration_ms(&self) -> u64 {
        self.index.duration * 1000 / u64::from(self.index.timescale)
    }

    pub(super) fn matches(&self, time_base: TimeBase) -> bool {
        time_base.numer == 1 && time_base.denom == self.index.timescale
    }

    pub(super) fn segment_at(&self, ts: u64) -> (usize, u64) {
        let segment = self
            .index
            .segments
            .partition_point(|segment| segment.tick <= ts)
            - 1;
        (segment, self.index.segments[segment].tick)
    }

    pub(super) fn open_at(&self, segment: usize) -> Result<Box<dyn FormatReader>, AudioError> {
        let start = self.index.segments[segment].byte_offset;
        let mut prefix = self.index.init.clone();
        let gap = start - prefix.len() as u64;
        append_free_atom(&mut prefix, gap);

        let seekable = Arc::new(AtomicBool::new(false));
        let format = super::player::probe_format(Box::new(IndexedSource {
            prefix,
            start,
            seekable: seekable.clone(),
            position: 0,
            media: self.media.clone(),
        }))?;
        // Symphonia's streaming probe stops at sidx. Enable seeks for packet
        // access and for skipping the synthetic free atom after initialization.
        seekable.store(true, Ordering::Relaxed);
        Ok(format)
    }
}

struct IndexedSource {
    // The original init followed by, when seeking, a free atom in place of
    // preceding fragments. Bytes from the chosen fragment onward are unchanged.
    prefix: Vec<u8>,
    start: u64,
    seekable: Arc<AtomicBool>,
    position: u64,
    media: Arc<SharedSource>,
}

impl Read for IndexedSource {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = if self.position < self.prefix.len() as u64 {
            (&self.prefix[self.position as usize..]).read(buf)?
        } else if self.position < self.start {
            let count = (self.start - self.position).min(buf.len() as u64) as usize;
            buf[..count].fill(0);
            count
        } else {
            let mut source = self
                .media
                .source
                .lock()
                .map_err(|_| io::Error::other("MP4 source lock poisoned"))?;
            source.seek(SeekFrom::Start(self.position))?;
            source.read(buf)?
        };
        self.position += count as u64;
        Ok(count)
    }
}

impl Seek for IndexedSource {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.position = match pos {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
            SeekFrom::End(offset) => self.media.total.checked_add_signed(offset),
        }
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid MP4 offset"))?;
        Ok(self.position)
    }
}

impl MediaSource for IndexedSource {
    fn is_seekable(&self) -> bool {
        self.seekable.load(Ordering::Relaxed)
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.media.total)
    }
}

fn append_free_atom(prefix: &mut Vec<u8>, gap: u64) {
    if let Ok(size) = u32::try_from(gap) {
        if size != 0 {
            prefix.extend_from_slice(&size.to_be_bytes());
            prefix.extend_from_slice(b"free");
        }
    } else {
        prefix.extend_from_slice(b"\0\0\0\x01free");
        prefix.extend_from_slice(&gap.to_be_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn atom(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let len = (8 + payload.len()) as u32;
        let mut out = Vec::with_capacity(len as usize);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    fn sidx_entry(size: u32, ticks: u32, starts_with_sap: bool, sap_delta: u32) -> [u8; 12] {
        let mut entry = [0u8; 12];
        entry[..4].copy_from_slice(&size.to_be_bytes());
        entry[4..8].copy_from_slice(&ticks.to_be_bytes());
        let sap = (if starts_with_sap { 0x8000_0000 } else { 0 }) | (sap_delta & 0x0fff_ffff);
        entry[8..12].copy_from_slice(&sap.to_be_bytes());
        entry
    }

    fn sidx_v0(timescale: u32, first_offset: u32, entries: &[[u8; 12]]) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(&[0, 0, 0, 0]); // version 0 + flags
        payload.extend_from_slice(&1u32.to_be_bytes()); // ref_id
        payload.extend_from_slice(&timescale.to_be_bytes());
        payload.extend_from_slice(&0u32.to_be_bytes()); // earliest_presentation_time
        payload.extend_from_slice(&first_offset.to_be_bytes());
        payload.extend_from_slice(&0u16.to_be_bytes()); // reserved
        payload.extend_from_slice(&(entries.len() as u16).to_be_bytes());
        for entry in entries {
            payload.extend_from_slice(entry);
        }
        atom(b"sidx", &payload)
    }

    fn sidx_v1(timescale: u32, first_offset: u64, entries: &[[u8; 12]]) -> Vec<u8> {
        let mut payload = Vec::new();
        payload.extend_from_slice(&[1, 0, 0, 0]); // version 1 + flags
        payload.extend_from_slice(&1u32.to_be_bytes()); // ref_id
        payload.extend_from_slice(&timescale.to_be_bytes());
        payload.extend_from_slice(&0u64.to_be_bytes()); // earliest_presentation_time
        payload.extend_from_slice(&first_offset.to_be_bytes());
        payload.extend_from_slice(&0u16.to_be_bytes()); // reserved
        payload.extend_from_slice(&(entries.len() as u16).to_be_bytes());
        for entry in entries {
            payload.extend_from_slice(entry);
        }
        atom(b"sidx", &payload)
    }

    fn make_init(sidx: &[u8]) -> (Vec<u8>, usize) {
        let mut init = Vec::new();
        init.extend_from_slice(&atom(b"ftyp", b"isom"));
        init.extend_from_slice(&atom(b"moov", b""));
        let payload_start = init.len() + 8;
        init.extend_from_slice(sidx);
        (init, payload_start)
    }

    #[test]
    fn 解析_v1_sidx_与合法_first_offset() {
        let entry = sidx_entry(16, 48_000, true, 0);
        let (init, payload_start) = make_init(&sidx_v1(48_000, 12, &[entry]));
        let total = init.len() as u64 + 12 + 16;
        let idx = SegmentIndex::from_atom(init.clone(), payload_start, total).expect("valid v1 sidx");
        assert_eq!(idx.timescale, 48_000);
        assert_eq!(idx.duration, 48_000);
        assert_eq!(idx.segments.len(), 1);
        assert_eq!(idx.segments[0].byte_offset, init.len() as u64 + 12);
    }

    #[test]
    fn 拒绝缺失_sap_非零_sap_delta_与畸形_sidx() {
        let cases: Vec<(&str, Vec<u8>, u64)> = vec![
            (
                "starts_with_SAP=0",
                sidx_v0(48_000, 0, &[sidx_entry(16, 1000, false, 0)]),
                16,
            ),
            (
                "sap_delta!=0",
                sidx_v0(48_000, 0, &[sidx_entry(16, 1000, true, 5)]),
                16,
            ),
            (
                "first_offset in 1..8",
                sidx_v0(48_000, 4, &[sidx_entry(16, 1000, true, 0)]),
                20,
            ),
            (
                "size<8",
                sidx_v0(48_000, 0, &[sidx_entry(7, 1000, true, 0)]),
                7,
            ),
            (
                "size>=0x8000_0000",
                sidx_v0(48_000, 0, &[sidx_entry(0x8000_0000, 1000, true, 0)]),
                0x8000_0000,
            ),
            (
                "ticks==0",
                sidx_v0(48_000, 0, &[sidx_entry(16, 0, true, 0)]),
                16,
            ),
            (
                "timescale==0",
                sidx_v0(0, 0, &[sidx_entry(16, 1000, true, 0)]),
                16,
            ),
            ("count==0", sidx_v0(48_000, 0, &[]), 0),
            (
                "byte_offset!=total",
                sidx_v0(48_000, 0, &[sidx_entry(16, 1000, true, 0)]),
                17,
            ),
        ];
        for (label, sidx, tail) in cases {
            let (init, payload_start) = make_init(&sidx);
            let total = init.len() as u64 + tail;
            assert!(
                SegmentIndex::from_atom(init, payload_start, total).is_none(),
                "expected reject for {label}"
            );
        }

        // Trailing extra byte after entries must be rejected.
        let mut sidx = sidx_v0(48_000, 0, &[sidx_entry(16, 1000, true, 0)]);
        sidx.push(0);
        let new_len = sidx.len() as u32;
        sidx[..4].copy_from_slice(&new_len.to_be_bytes());
        let (init, payload_start) = make_init(&sidx);
        let total = init.len() as u64 + 16;
        assert!(SegmentIndex::from_atom(init, payload_start, total).is_none());

        // Missing moov or encountering moof before sidx must be rejected.
        let mut no_moov = atom(b"ftyp", b"isom");
        no_moov.extend_from_slice(&sidx_v0(48_000, 0, &[sidx_entry(16, 1000, true, 0)]));
        no_moov.extend_from_slice(&[0u8; 16]);
        assert!(SegmentIndex::read(&mut Cursor::new(no_moov)).is_none());

        let mut moof_first = atom(b"ftyp", b"isom");
        moof_first.extend_from_slice(&atom(b"moov", b""));
        moof_first.extend_from_slice(&atom(b"moof", b""));
        assert!(SegmentIndex::read(&mut Cursor::new(moof_first)).is_none());

        // Oversized init atom (> MAX_INIT_BYTES) must be rejected.
        let mut huge = Vec::new();
        huge.extend_from_slice(&((MAX_INIT_BYTES + 1) as u32).to_be_bytes());
        huge.extend_from_slice(b"free");
        huge.resize(MAX_INIT_BYTES + 16, 0);
        assert!(SegmentIndex::read(&mut Cursor::new(huge)).is_none());

        // byte_offset overflow must be rejected.
        let (init, payload_start) = make_init(&sidx_v1(48_000, u64::MAX - 4, &[sidx_entry(16, 1000, true, 0)]));
        assert!(SegmentIndex::from_atom(init, payload_start, u64::MAX).is_none());
    }

    #[test]
    fn 扩展_64位_free_头与_indexed_source_跨界读写及溢出() {
        let mut prefix = Vec::new();
        let gap = u64::from(u32::MAX) + 5;
        append_free_atom(&mut prefix, gap);
        assert_eq!(prefix.len(), 16);
        assert_eq!(&prefix[..8], b"\0\0\0\x01free");
        assert_eq!(u64::from_be_bytes(prefix[8..16].try_into().unwrap()), gap);

        let backing = b"0123456789ABCDEF".to_vec();
        let media = Arc::new(SharedSource {
            source: Mutex::new(Box::new(Cursor::new(backing))),
            total: 16,
        });
        let mut src = IndexedSource {
            prefix: b"HEAD".to_vec(),
            start: 8,
            seekable: Arc::new(AtomicBool::new(true)),
            position: 2,
            media,
        };
        let mut buf = [0u8; 4];
        assert_eq!(src.read(&mut buf).unwrap(), 2); // remaining prefix "AD"
        assert_eq!(&buf[..2], b"AD");
        assert_eq!(src.read(&mut buf).unwrap(), 4); // zero-filled gap [4..8]
        assert_eq!(buf, [0, 0, 0, 0]);
        assert_eq!(src.read(&mut buf).unwrap(), 4); // backing [8..12]
        assert_eq!(&buf, b"89AB");
        assert!(src.seek(SeekFrom::Current(-13)).is_err());
        src.seek(SeekFrom::Start(u64::MAX)).unwrap();
        assert!(src.seek(SeekFrom::Current(1)).is_err());
        assert!(src.seek(SeekFrom::End(-17)).is_err());
    }
}
