use super::Engine;

#[derive(Default)]
pub struct OutputRoute {
    headphones: bool,
}

impl OutputRoute {
    fn changed(&mut self, headphones: Option<bool>) -> bool {
        let Some(headphones) = headphones else {
            return false;
        };
        let left = self.headphones && !headphones;
        self.headphones = headphones;
        left
    }

    pub fn apply(&mut self, route: Option<bool>, engine: &Engine) {
        if self.changed(route) && matches!(engine.snapshot().phase.as_str(), "playing" | "loading")
        {
            engine.pause();
        }
        engine.reconnect_output();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headphones_pause_on_fallback_and_never_on_reconnect() {
        let mut route = OutputRoute::default();
        for (event, pause) in [
            (Some(false), false),
            (Some(false), false),
            (Some(true), false),
            (None, false),
            (Some(false), true),
            (Some(false), false),
            (Some(true), false),
        ] {
            assert_eq!(route.changed(event), pause);
        }
    }

    #[test]
    #[ignore = "需要实际声卡输出"]
    fn disconnect_pauses_real_local_audio_and_reconnect_keeps_progress() {
        use bilimusic_model::Track;
        use std::time::{Duration, Instant};
        let dir = std::env::temp_dir().join(format!("oh-bili-device-audio-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("library.sqlite");
        let file = dir.join("fixture.m4a");
        std::fs::write(
            &file,
            include_bytes!("../../tests/fixtures/local-playback.m4a"),
        )
        .unwrap();
        let track: Track = serde_json::from_value(serde_json::json!({
            "key":"BVdevice", "title":"测试", "artist":"测试", "duration_ms":3400
        }))
        .unwrap();
        let library = bilimusic_store::Library::open(&db).unwrap();
        library
            .save_download(&track, file.to_str(), "done", None)
            .unwrap();
        drop(library);
        let engine = Engine::new(&db).unwrap();
        engine.set_volume(0.0);
        let mut route = OutputRoute::default();
        assert_eq!(engine.play_local(&track.key).unwrap().phase, "loading");
        route.apply(Some(true), &engine);
        route.apply(Some(false), &engine);
        let paused_deadline = Instant::now() + Duration::from_secs(6);
        while engine.snapshot().phase != "paused" {
            assert!(
                Instant::now() < paused_deadline,
                "耳机在声音起播前断开后没有进入暂停"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        route.apply(Some(true), &engine);
        assert_eq!(engine.snapshot().position_ms, 0);
        assert_eq!(engine.toggle().phase, "playing");
        let deadline = Instant::now() + Duration::from_secs(6);
        while engine.snapshot().phase != "playing" || engine.snapshot().position_ms < 100 {
            assert!(Instant::now() < deadline, "实际本地文件没有开始播放");
            std::thread::sleep(Duration::from_millis(20));
        }
        route.apply(Some(false), &engine);
        assert_eq!(engine.snapshot().phase, "paused");
        let at = engine.snapshot().position_ms;
        route.apply(Some(true), &engine);
        std::thread::sleep(Duration::from_millis(220));
        assert_eq!(engine.snapshot().phase, "paused");
        assert_eq!(engine.snapshot().position_ms, at);
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
