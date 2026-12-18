use std::collections::HashMap;

use bilimusic_audio::Player;
use bilimusic_bili::SeasonRef;
use bilimusic_store::Library;
use serde::{Deserialize, Serialize};

use crate::wire::WireError;

const KEY: &str = "series_audio";

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct AudioProfile {
    pub speed: f32,
    pub normalize: bool,
    pub voice: bool,
}

impl Default for AudioProfile {
    fn default() -> Self {
        Self {
            speed: 1.0,
            normalize: false,
            voice: false,
        }
    }
}

impl AudioProfile {
    pub fn apply(&self, player: &Player) {
        player.set_audio_effects(self.normalize, self.voice);
        player.set_speed(self.speed as f64);
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct SeriesAudio {
    by_track: HashMap<String, String>,
    profiles: HashMap<String, AudioProfile>,
    #[serde(skip)]
    current: String,
    #[serde(skip)]
    pub holding_speed: bool,
}

impl SeriesAudio {
    pub fn load(library: &Library) -> Result<Self, WireError> {
        let saved = library.get_setting(KEY)?;
        let mut audio: Self = saved
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        for profile in audio.profiles.values_mut() {
            profile.speed = if profile.speed.is_finite() {
                profile.speed.clamp(0.5, 2.0)
            } else {
                1.0
            };
        }
        for followed in crate::season_follow::load(library).unwrap_or_default() {
            let scope = followed.id.to_string();
            for episode in followed.episodes {
                audio
                    .by_track
                    .entry(episode.key)
                    .or_insert_with(|| scope.clone());
            }
        }
        Ok(audio)
    }

    pub fn save(&self, library: &Library) -> Result<(), WireError> {
        let json =
            serde_json::to_string(self).map_err(|err| WireError::internal(err.to_string()))?;
        Ok(library.set_setting(KEY, &json)?)
    }

    pub fn select(&mut self, key: &str) {
        self.current = self.by_track.get(key).cloned().unwrap_or_default();
        self.holding_speed = false;
    }

    pub fn profile_for(&self, key: &str, parts: usize, season: Option<&SeasonRef>) -> AudioProfile {
        let scope = self
            .by_track
            .get(key)
            .map(String::as_str)
            .or_else(|| if season.is_none() && parts > 1 { Some(key) } else { None });
        let owned;
        let scope = match scope {
            Some(scope) => scope,
            None => match season {
                Some(season) => {
                    owned = season.id.to_string();
                    owned.as_str()
                }
                None => "",
            },
        };
        self.profiles
            .get(scope)
            .copied()
            .or_else(|| self.profiles.get("").copied())
            .unwrap_or_default()
    }

    pub fn remember_series(&mut self, key: &str, parts: usize, season: Option<&SeasonRef>) -> bool {
        let scope = match season {
            Some(season) => season.id.to_string(),
            None if parts > 1 => key.to_string(),
            None => return false,
        };
        let mut changed = false;
        let other = season
            .into_iter()
            .flat_map(|season| season.episodes.iter().map(|ep| ep.bvid.as_str()));
        for episode in std::iter::once(key).chain(other) {
            if self.by_track.get(episode) != Some(&scope) {
                self.by_track.insert(episode.to_string(), scope.clone());
                changed = true;
            }
        }
        changed
    }

    pub fn current(&self) -> AudioProfile {
        let mut profile = self.preferred();
        if self.holding_speed {
            profile.speed = 2.0;
        }
        profile
    }

    fn preferred(&self) -> AudioProfile {
        self.profiles
            .get(&self.current)
            .or_else(|| self.profiles.get(""))
            .copied()
            .unwrap_or_default()
    }

    pub fn update(&mut self, change: impl FnOnce(&mut AudioProfile)) {
        let mut profile = self.preferred();
        change(&mut profile);
        self.profiles.insert(self.current.clone(), profile);
    }

    pub fn import_speed(&mut self, speed: f32) {
        self.profiles.entry(String::new()).or_insert(AudioProfile {
            speed,
            ..Default::default()
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 长按两倍速不覆盖合集偏好() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::open(&dir.path().join("library.sqlite")).unwrap();
        let mut audio = SeriesAudio::load(&library).unwrap();
        audio.remember_series("video", 2, None);
        audio.select("video");
        audio.update(|p| p.speed = 1.25);
        audio.holding_speed = true;
        audio.update(|p| p.voice = true);
        audio.save(&library).unwrap();
        assert_eq!(audio.current().speed, 2.0);
        audio.holding_speed = false;
        assert_eq!(audio.current().speed, 1.25);
        let mut restored = SeriesAudio::load(&library).unwrap();
        restored.select("video");
        assert_eq!(restored.current(), audio.current());
    }

    #[test]
    fn 读取存档时把异常倍速限制在合法范围() {
        let dir = tempfile::tempdir().unwrap();
        let library = Library::open(&dir.path().join("library.sqlite")).unwrap();
        library
            .set_setting(
                KEY,
                r#"{"by_track":{"a":"zero","b":"neg","c":"huge"},"profiles":{"zero":{"speed":0.0,"normalize":false,"voice":false},"neg":{"speed":-1.0,"normalize":false,"voice":false},"huge":{"speed":99.0,"normalize":false,"voice":false}}}"#,
            )
            .unwrap();
        let mut audio = SeriesAudio::load(&library).unwrap();
        audio.select("a");
        assert_eq!(audio.current().speed, 0.5);
        audio.select("b");
        assert_eq!(audio.current().speed, 0.5);
        audio.select("c");
        assert_eq!(audio.current().speed, 2.0);
    }
}
