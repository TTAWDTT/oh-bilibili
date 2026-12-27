pub(crate) const MIN_SAMPLE_RATE: u32 = 8_000;
pub(crate) const MAX_SAMPLE_RATE: u32 = 384_000;

pub(crate) struct TimeStretch {
    start: usize,
    emitted: usize,
    speed: f64,
    hop: usize,
    search: usize,
    overlap: Vec<f32>,
    output: Vec<f32>,
}

impl TimeStretch {
    pub(crate) fn new(start: usize, speed: f64, rate: u32) -> Self {
        let rate = rate.clamp(MIN_SAMPLE_RATE, MAX_SAMPLE_RATE);
        let speed = if speed.is_finite() {
            speed.clamp(0.5, 2.0)
        } else {
            1.0
        };
        Self {
            start,
            emitted: 0,
            speed,
            hop: (rate as usize / 100).max(1),
            search: rate as usize / 200,
            overlap: Vec::new(),
            output: Vec::new(),
        }
    }

    pub(crate) fn next<'a>(
        &'a mut self,
        input: &'a [f32],
        first: usize,
        channels: usize,
        eof: bool,
    ) -> Option<&'a [f32]> {
        if channels == 0 {
            return None;
        }
        let end = first + input.len() / channels;
        let nominal = self.start + (self.emitted as f64 * self.speed).round() as usize;
        if self.speed == 1.0 {
            let pos = nominal.max(first);
            let frames = self.hop.min(end.saturating_sub(pos));
            if frames == 0 {
                return None;
            }
            self.emitted = (pos - self.start) + frames;
            let from = (pos - first) * channels;
            return Some(&input[from..from + frames * channels]);
        }

        let frames = if eof {
            let total = (end.saturating_sub(self.start) as f64 / self.speed).round() as usize;
            self.hop.min(total.saturating_sub(self.emitted))
        } else if nominal + self.search + self.hop * 2 <= end {
            self.hop
        } else {
            0
        };
        if frames == 0 || first >= end {
            return None;
        }
        let high = nominal.saturating_add(self.search).clamp(first, end - 1);
        let low = nominal.saturating_sub(self.search).clamp(first, high);
        let center = nominal.clamp(low, high);
        let candidate = if self.overlap.is_empty() {
            center
        } else {
            best_overlap(input, first, channels, &self.overlap, low..=high, center)
        };
        let from = (candidate - first) * channels;
        let grain = &input[from..];
        self.output.clear();
        for i in 0..frames * channels {
            let next = grain.get(i).copied().unwrap_or(0.0);
            let blend = (i / channels) as f32 / self.hop as f32;
            self.output.push(match self.overlap.get(i) {
                Some(previous) => previous + (next - previous) * blend,
                None => next,
            });
        }
        let hop_samples = self.hop * channels;
        self.overlap.clear();
        self.overlap
            .extend(grain.iter().skip(hop_samples).take(hop_samples).copied());
        self.overlap.resize(hop_samples, 0.0);
        self.emitted += frames;
        Some(&self.output)
    }
}

fn best_overlap(
    input: &[f32],
    first: usize,
    channels: usize,
    overlap: &[f32],
    range: std::ops::RangeInclusive<usize>,
    center: usize,
) -> usize {
    let score = |candidate: usize| {
        let grain = &input[(candidate - first) * channels..];
        let mut cross = 0.0;
        let mut old_energy = 0.0;
        let mut new_energy = 0.0;
        for (i, frame) in overlap.chunks_exact(channels).enumerate().step_by(4) {
            for (channel, &previous) in frame.iter().enumerate() {
                let next = grain.get(i * channels + channel).copied().unwrap_or(0.0);
                cross += previous * next;
                old_energy += previous * previous;
                new_energy += next * next;
            }
        }
        cross / (old_energy * new_energy).sqrt().max(f32::EPSILON)
    };
    let mut best = center;
    let mut best_score = score(best);
    let mut consider = |candidate, best: &mut usize| {
        let next_score = score(candidate);
        if next_score > best_score
            || (next_score == best_score && candidate.abs_diff(center) < best.abs_diff(center))
        {
            *best = candidate;
            best_score = next_score;
        }
    };
    for candidate in range.clone().step_by(4) {
        consider(candidate, &mut best);
    }
    let low = best.saturating_sub(3).max(*range.start());
    let high = best.saturating_add(3).min(*range.end());
    for candidate in low..=high {
        consider(candidate, &mut best);
    }
    best
}

#[cfg(test)]
mod tests {
    use super::TimeStretch;

    #[test]
    fn 保调倍速保持基频并改变播放时长() {
        let rate = 48_000;
        let samples: Vec<_> = (0..rate)
            .map(|i| (std::f32::consts::TAU * 440.0 * i as f32 / rate as f32).sin())
            .collect();
        for speed in [0.5, 1.0, 1.5, 2.0] {
            let mut stretch = TimeStretch::new(0, speed, rate);
            let mut played = Vec::new();
            for received in (1024..samples.len()).step_by(1024).chain([samples.len()]) {
                let eof = received == samples.len();
                while let Some(grain) = stretch.next(&samples[..received], 0, 1, eof) {
                    played.extend_from_slice(grain);
                }
            }
            assert_eq!(played.len(), (rate as f64 / speed).round() as usize);
            if speed == 1.0 {
                assert_eq!(played, samples);
            }
            let middle = &played[rate as usize / 20..played.len() - rate as usize / 20];
            let crossings = middle
                .windows(2)
                .filter(|s| s[0] <= 0.0 && s[1] > 0.0)
                .count();
            let hz = crossings as f64 * rate as f64 / middle.len() as f64;
            assert!((hz - 440.0).abs() < 3.0, "{speed}x: {hz} Hz");
        }
    }

    #[test]
    fn 边界缓冲和末尾排空不会下溢或越界() {
        let mut empty = TimeStretch::new(0, 1.5, 48_000);
        assert!(empty.next(&[], 0, 2, true).is_none());
        assert!(empty.next(&[0.1, 0.2], 0, 0, true).is_none());

        // nominal 超出 end 或落在 first 之前时安全夹紧，不发生 panic
        let mut past_end = TimeStretch::new(100, 2.0, 48_000);
        assert!(past_end.next(&[0.0; 20], 90, 2, true).is_none());

        let mut drained = TimeStretch::new(0, 0.5, 48_000);
        let buf = vec![0.25f32; 4096];
        while drained.next(&buf, 2000, 2, true).is_some() {}

        // 1.0 倍速下若 nominal 落后于 first，也应前移输出而非永久卡死。
        let mut normal = TimeStretch::new(0, 1.0, 48_000);
        let chunk = normal.next(&buf, 2000, 2, false);
        assert!(chunk.is_some_and(|s| !s.is_empty()));
    }

    #[test]
    fn 异常采样率与异常倍速被夹紧不会内存溢出() {
        let zero = TimeStretch::new(0, 1.5, 0);
        assert_eq!(zero.hop, super::MIN_SAMPLE_RATE as usize / 100);
        assert_eq!(zero.search, super::MIN_SAMPLE_RATE as usize / 200);

        let tiny = TimeStretch::new(0, 0.0, 1);
        assert_eq!(tiny.hop, super::MIN_SAMPLE_RATE as usize / 100);
        assert_eq!(tiny.speed, 0.5);

        let mut huge = TimeStretch::new(0, f64::NAN, u32::MAX);
        assert_eq!(huge.hop, super::MAX_SAMPLE_RATE as usize / 100);
        assert_eq!(huge.search, super::MAX_SAMPLE_RATE as usize / 200);
        assert_eq!(huge.speed, 1.0);
        let buf = vec![0.1f32; 8192];
        assert!(huge.next(&buf, 0, 2, true).is_some());

        let mut huge_stretched = TimeStretch::new(0, 1.5, u32::MAX);
        let grain = huge_stretched.next(&buf, 0, 2, true);
        assert!(grain.is_some());
        assert!(huge_stretched.overlap.len() <= (super::MAX_SAMPLE_RATE as usize / 100) * 2);
    }
}
