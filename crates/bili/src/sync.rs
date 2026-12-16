//! 账号同步、发现内容、动态、观看元信息与直播番剧接口。
//!
//! 公开类型与常量全部从这里统一 re-export，调用方保持 `bilimusic_bili::sync::*` 不变。

mod bangumi;
mod discovery;
mod dynamic_content;
mod dynamics;
mod favorites;
mod player_meta;

pub use bangumi::{BangumiDay, BangumiEpisode, BangumiItem, LiveRoom};
pub(crate) use discovery::track_from_item;
pub use discovery::{
    AuthorCard, DiscoveryRegion, Followed, PreciousItem, UserHit, WeeklyIssue, WeeklyIssuePage,
    FOLLOW_PAGE_SIZE,
};
pub use dynamic_content::{DynamicAttachment, DynamicDecoration, DynamicNode};
#[cfg(test)]
use dynamics::dynamic_item;
use dynamics::dynamic_mid;
pub use dynamics::{DynamicItem, DynamicKind, DynamicPage};
pub use favorites::{FavFolder, FavTrackPage, WatchLaterEntry, DEFAULT_FOLDER};
pub use player_meta::{
    SubtitleCue, SubtitleTrack, SummaryPoint, SummarySection, VideoChapter, VideoMeta, VideoShots,
    VideoSummary,
};
