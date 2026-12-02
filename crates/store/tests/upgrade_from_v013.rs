use bilimusic_store::{Library, WatchProgress};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::HashMap;

#[test]
fn upgraded_v013_library_retains_local_data_after_restart() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("library.sqlite");
    let old = Connection::open(&path).unwrap();
    old.pragma_update(None, "foreign_keys", false).unwrap();
    old.execute_batch(include_str!("fixtures/v013-library.sql"))
        .unwrap();
    let broken_links = old
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap();
    assert!(!broken_links);
    drop(old);

    let key = "BV1Upgrade01";
    let legacy: HashMap<String, WatchProgress> = serde_json::from_value(json!({
        (key): { "last_page": 2, "parts": [
            { "page": 1, "position_ms": 11000, "duration_ms": 90000, "finished": false },
            { "page": 2, "position_ms": 41000, "duration_ms": 90000, "finished": false }
        ]}
    }))
    .unwrap();
    let library = Library::open(&path).unwrap();
    library.import_watch_progress(&legacy).unwrap();
    drop(library);

    let library = Library::open(&path).unwrap();
    let history = library.history_with_time(10, None).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].track.key.as_opaque(), key);
    assert_eq!(
        (history[0].page_no, history[0].position_ms),
        (Some(2), 51000)
    );
    let records = library.watch_progress(&[key.into()]).unwrap();
    let parts = &records[key];
    assert_eq!(parts.last_page, Some(2));
    assert_eq!(
        parts
            .parts
            .iter()
            .map(|p| (p.page, p.position_ms))
            .collect::<Vec<_>>(),
        [(1, 11000), (2, 51000)]
    );

    let playlists = library.playlists().unwrap();
    assert_eq!(playlists.len(), 1);
    assert_eq!(playlists[0].name, "升级前的片单");
    let songs = library.playlist_tracks(playlists[0].id).unwrap();
    assert_eq!(
        songs
            .iter()
            .map(|item| item.key.as_opaque())
            .collect::<Vec<_>>(),
        ["BV1Upgrade02", key]
    );
    let queue: Value = serde_json::from_str(&library.load_queue().unwrap().unwrap()).unwrap();
    assert_eq!(queue["index"], 1);
    assert_eq!(queue["position_ms"], 51000);
    assert_eq!(queue["offline"], json!([false, true]));
    assert_eq!(queue["tracks"][0]["key"], "BV1Upgrade02");
    assert_eq!(queue["tracks"][1]["key"], key);
    assert_eq!(
        library.get_setting("listen_awake").unwrap().as_deref(),
        Some("1")
    );

    let downloads = library.downloads().unwrap();
    assert_eq!(downloads.len(), 1);
    assert_eq!(downloads[0].key.as_opaque(), key);
    assert_eq!(downloads[0].state, "done");
    assert_eq!(downloads[0].path.as_deref(), Some("upgrade-fixture.m4a"));
    assert_eq!(
        downloads[0].cover.as_deref(),
        Some("https://example.invalid/fixture.jpg")
    );
}
