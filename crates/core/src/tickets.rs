//! 谁能被本机代理转发的唯一决定处。
//!
//! 早先代理收 `?u=<完整地址>` 并按域名白名单放行。DASH 分段来自二十多个
//! 主机，其中一半是第三方 PCDN，域名清单必然漏，而且那个入口能代理
//! bilivideo 上的任意资源。改成票据之后，前端只能拿到不透明句柄。

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 普通票据的有效期，也是观看清单允许的最长闲置时间。
pub const TTL: Duration = Duration::from_secs(1800);
/// 票据表最大条目数，超出时按最早铸造顺序淘汰，防止无界增长。
pub const MAX_TICKETS: usize = 2048;

/// 票据指向的东西。媒体字节要去远端取，清单是我们自己生成的文本。
#[derive(Debug, Clone)]
pub enum Payload {
    Url(String),
    Doc(String),
}

#[derive(Debug, Clone)]
struct Ticket {
    payload: Payload,
    minted_at: Instant,
    watch: Option<u64>,
}

#[derive(Default)]
pub struct Tickets {
    book: Mutex<TicketBook>,
}

#[derive(Default)]
struct TicketBook {
    live: HashMap<String, Ticket>,
    order: VecDeque<String>,
    last_watch_read: Option<(u64, Instant)>,
}

impl TicketBook {
    fn clear_expired(&mut self, now: Instant) {
        let before = self.live.len();
        let last_read = self.last_watch_read;
        self.live.retain(|_, ticket| {
            let since = last_read.filter(|(generation, _)| ticket.watch == Some(*generation))
                .map_or(ticket.minted_at, |(_, at)| at.max(ticket.minted_at));
            now.saturating_duration_since(since) < TTL
        });
        if self.live.len() < before {
            self.order.retain(|handle| self.live.contains_key(handle));
        }
    }

    fn evict_to_capacity(&mut self, max_tickets: usize) {
        if max_tickets == 0 {
            self.live.clear();
            self.order.clear();
            return;
        }
        while self.live.len() >= max_tickets {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.live.remove(&oldest);
        }
    }
}

impl Tickets {
    pub fn new() -> Tickets {
        Tickets::default()
    }

    /// 铸造一张指向远端地址的票。
    pub fn mint(&self, url: impl Into<String>) -> String {
        self.mint_payload(Payload::Url(url.into()), None)
    }

    /// 铸造一张指向本机文本的票。DASH 清单走这条路，
    /// 因为清单是我们拼出来的，不在任何 CDN 上。
    pub fn mint_doc(&self, doc: impl Into<String>) -> String {
        self.mint_payload(Payload::Doc(doc.into()), None)
    }

    pub(crate) fn mint_payload(&self, payload: Payload, watch: Option<u64>) -> String {
        self.mint_payload_at(payload, watch, Instant::now(), MAX_TICKETS)
    }

    fn mint_payload_at(
        &self,
        payload: Payload,
        watch: Option<u64>,
        now: Instant,
        max_tickets: usize,
    ) -> String {
        let mut book = self.book.lock().unwrap_or_else(|e| e.into_inner());
        book.clear_expired(now);
        book.evict_to_capacity(max_tickets);
        let handle = format!("t{}", uuid::Uuid::new_v4().simple());
        book.live.insert(handle.clone(), Ticket { payload, minted_at: now, watch });
        book.order.push_back(handle.clone());
        handle
    }

    /// 代理收到请求时兑换。未知或过期返回 None，调用方回 404。
    pub fn redeem(&self, handle: &str) -> Option<Payload> {
        self.redeem_for_watch(handle, None)
    }

    pub(crate) fn redeem_for_watch(&self, handle: &str, watch: Option<u64>) -> Option<Payload> {
        self.redeem_at(handle, watch, Instant::now())
    }

    fn redeem_at(&self, handle: &str, watch: Option<u64>, now: Instant) -> Option<Payload> {
        let mut book = self.book.lock().unwrap_or_else(|e| e.into_inner());
        book.clear_expired(now);
        let ticket = book.live.get(handle)?;
        let payload = ticket.payload.clone();
        // 同一清单的画质共用活动时间，播到一半才切的档位也要能读。
        if let Some(active) = watch.filter(|generation| ticket.watch == Some(*generation)) {
            book.last_watch_read = Some((active, now));
        }
        Some(payload)
    }

    pub fn len(&self) -> usize {
        self.book.lock().map(|book| book.live.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 铸出的票能换回原地址() {
        let t = Tickets::new();
        let h = t.mint("https://example.invalid/a.m4s");
        assert!(matches!(t.redeem(&h), Some(Payload::Url(ref u)) if u == "https://example.invalid/a.m4s"));
    }

    #[test]
    fn 每张票都不一样() {
        let t = Tickets::new();
        let a = t.mint("https://example.invalid/a");
        let b = t.mint("https://example.invalid/b");
        assert_ne!(a, b);
        assert!(matches!(t.redeem(&a), Some(Payload::Url(ref u)) if u == "https://example.invalid/a"));
        assert!(matches!(t.redeem(&b), Some(Payload::Url(ref u)) if u == "https://example.invalid/b"));
    }

    #[test]
    fn 没铸过的票换不出东西() {
        let t = Tickets::new();
        assert!(t.redeem("t999").is_none());
        assert!(t.redeem("").is_none());
        assert!(t.redeem("https://evil.invalid/x").is_none(), "地址当票用必须失败");
    }

    #[test]
    fn 清单也能铸票并且能换回全文() {
        let t = Tickets::new();
        let h = t.mint_doc("<MPD/>");
        assert!(matches!(t.redeem(&h), Some(Payload::Doc(ref d)) if d == "<MPD/>"));
    }

    #[test]
    fn 过期的票换不出来() {
        let t = Tickets::new();
        let h = t.mint("https://example.invalid/a");
        let later = Instant::now() + TTL + Duration::from_secs(1);
        assert!(t.redeem_at(&h, None, later).is_none());
        assert_eq!(t.len(), 0, "过期项应该被清掉");
    }
    #[test]
    fn 播放到第58分钟还能读取画面和切换画质() {
        let t = Tickets::new();
        let watch = Some(7);
        let video = t.mint_payload(Payload::Url("https://example.invalid/360.m4s".into()), watch);
        let hd = t.mint_payload(Payload::Url("https://example.invalid/1080.m4s".into()), watch);
        let manifest = t.mint_payload(Payload::Doc("<MPD/>".into()), watch);
        let ordinary = t.mint("https://example.invalid/mv");
        let start = Instant::now();
        let at = |min| start + Duration::from_secs(min * 60);
        for min in [0u64, 15, 29, 31, 45, 58] {
            assert!(matches!(t.redeem_at(&video, watch, at(min)), Some(Payload::Url(_))));
        }
        assert!(matches!(t.redeem_at(&hd, watch, at(58)), Some(Payload::Url(url)) if url.ends_with("/1080.m4s")));
        assert!(matches!(t.redeem_at(&manifest, watch, at(58)), Some(Payload::Doc(_))));
        assert!(t.redeem_at(&ordinary, watch, at(58)).is_none());
        assert!(t.redeem_at(&video, watch, at(88)).is_none());
        assert_eq!(t.len(), 0);
    }

    #[test]
    fn 票据句柄随机且带_t_前缀() {
        let first = Tickets::new().mint("https://example.invalid/a");
        let second = Tickets::new().mint("https://example.invalid/a");
        assert!(first.starts_with('t'));
        assert_eq!(first.len(), 33);
        assert!(first[1..].bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(first, second, "不同实例铸出的首张票也不能可预测重复");
    }

    #[test]
    fn 离开观看或读别的票不为旧清单续期() {
        let t = Tickets::new();
        let video = t.mint_payload(Payload::Url("https://example.invalid/old".into()), Some(7));
        let other = t.mint_doc("其他清单");
        let start = Instant::now();
        let at = |min: u64| start + Duration::from_secs(min * 60);
        assert!(t.redeem_at(&video, Some(7), at(5)).is_some());
        assert!(t.redeem_at(&other, Some(7), at(20)).is_some());
        assert!(t.redeem_at(&video, None, at(25)).is_some());
        assert!(t.redeem_at(&video, Some(8), at(30)).is_some());
        assert!(t.redeem_at(&video, Some(7), at(35)).is_none());
    }

    #[test]
    fn 票据超过上限时按最早铸造顺序淘汰() {
        let t = Tickets::new();
        let total = MAX_TICKETS + 5;
        let handles: Vec<String> = (0..total)
            .map(|i| t.mint(format!("https://example.invalid/{i}")))
            .collect();
        assert_eq!(t.len(), MAX_TICKETS);
        for evicted in &handles[..5] {
            assert!(t.redeem(evicted).is_none(), "最早铸造的票据应已被淘汰");
        }
        assert!(matches!(
            t.redeem(&handles[5]),
            Some(Payload::Url(ref url)) if url == "https://example.invalid/5"
        ));
        assert!(matches!(
            t.redeem(handles.last().unwrap()),
            Some(Payload::Url(ref url)) if url == &format!("https://example.invalid/{}", total - 1)
        ));
        let book = t.book.lock().unwrap();
        assert_eq!(book.order.len(), MAX_TICKETS);
    }

    #[test]
    fn 铸票淘汰前先清理已过期票据() {
        let t = Tickets::new();
        let start = Instant::now();
        let expired = t.mint_payload_at(
            Payload::Url("https://example.invalid/expired".into()),
            None,
            start,
            2,
        );
        let kept = t.mint_payload_at(
            Payload::Url("https://example.invalid/kept".into()),
            None,
            start + Duration::from_secs(600),
            2,
        );
        let later = start + TTL + Duration::from_secs(1);
        let fresh = t.mint_payload_at(
            Payload::Url("https://example.invalid/fresh".into()),
            None,
            later,
            2,
        );
        assert_eq!(t.len(), 2);
        assert!(t.redeem_at(&expired, None, later).is_none());
        assert!(t.redeem_at(&kept, None, later).is_some());
        assert!(t.redeem_at(&fresh, None, later).is_some());
        let book = t.book.lock().unwrap();
        assert_eq!(book.order.len(), 2);
    }
}
