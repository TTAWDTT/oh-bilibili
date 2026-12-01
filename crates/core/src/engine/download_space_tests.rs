#[test]
fn download_space_uses_actual_files_and_renamed_audio_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("library.sqlite");
    let library = Library::open(&db).unwrap();
    for (key, name) in [
        ("BVSPACE", "课程.m4a"),
        ("BVSPACE_p2", "另一集.m4a"),
        ("BVUNHEARD", "未听.m4a"),
    ] {
        let path = dir.path().join(name);
        std::fs::write(&path, audio_fixture()).unwrap();
        library
            .save_download(&track(key), path.to_str(), "done", None)
            .unwrap();
    }
    let one = library.upsert_track(&track("BVSPACE")).unwrap();
    library.push_history(one, 6_000, Some((2, 80_000))).unwrap();
    let opened = library.upsert_track(&track("BVUNHEARD")).unwrap();
    library.push_history(opened, 0, None).unwrap();
    drop(library);
    let engine = Engine::open(&db).unwrap();
    engine.restore_downloads();
    let space = engine.download_space().unwrap();
    assert_eq!(space.heard, ["BVSPACE_p2"]);
    assert_eq!(
        space.sizes.values().sum::<u64>(),
        3 * audio_fixture().len() as u64
    );
    assert!(engine.rename_download("BVSPACE_p2", "../越界").is_err());
    assert!(engine.rename_download("BVSPACE_p2", "课程").is_err());
    engine
        .rename_download("BVSPACE_p2", "我的课后练习")
        .unwrap();
    assert!(!dir.path().join("另一集.m4a").exists());
    let renamed = dir.path().join("我的课后练习.m4a");
    assert_eq!(std::fs::read(&renamed).unwrap(), audio_fixture());
    drop(engine);
    let engine = Engine::open(&db).unwrap();
    engine.restore_downloads();
    let saved = engine
        .downloads()
        .into_iter()
        .find(|d| d.key == "BVSPACE_p2")
        .unwrap();
    assert_eq!(saved.path.as_deref(), renamed.to_str());
    assert_eq!(saved.state, "done");
    for key in engine.download_space().unwrap().heard {
        engine.download_delete_audio(&key).unwrap();
    }
    assert!(!renamed.exists());
    assert!(dir.path().join("课程.m4a").exists());
    assert!(dir.path().join("未听.m4a").exists());
}

#[test]
fn download_space_retains_newest_publications_and_leaves_unrelated_files() {
    use crate::engine::download_space::DownloadPolicy;
    use crate::season_follow;
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("library.sqlite");
    let lib = Library::open(&db).unwrap();
    let mut episodes = Vec::new();
    for (key, date) in [("BVNEW", 30), ("BVOLD", 10), ("BVMID", 20)] {
        let path = dir.path().join(format!("{key}.m4a"));
        std::fs::write(&path, audio_fixture()).unwrap();
        lib.save_download(&track(key), path.to_str(), "done", None)
            .unwrap();
        episodes.push(crate::wire::SeasonEpisodeView {
            key: key.into(),
            title: key.into(),
            cover: None,
            duration_ms: 1000,
            views: None,
            current: false,
            published_at: Some(date),
        });
    }
    std::fs::write(dir.path().join("私人文件.m4a"), "私人文件").unwrap();
    let season = crate::wire::SeasonView {
        id: 8,
        title: "播客".into(),
        work_count: Some(3),
        episodes,
    };
    let mut follows = Vec::new();
    season_follow::upsert(&mut follows, &season, "UP", None, "BVNEW", 1_000).unwrap();
    season_follow::save(&lib, &follows).unwrap();
    let engine = Engine::open(&db).unwrap();
    engine.restore_downloads();
    engine
        .set_download_policy(DownloadPolicy {
            limit_mib: 1,
            keep_recent: 2,
        })
        .unwrap();
    assert_eq!(engine.download_space().unwrap().sizes.len(), 2);
    assert!(!dir.path().join("BVOLD.m4a").exists());
    assert!(dir.path().join("BVNEW.m4a").exists());
    assert!(dir.path().join("BVMID.m4a").exists());
    assert!(dir.path().join("私人文件.m4a").exists());
    drop(engine);
    assert_eq!(
        Engine::open(&db)
            .unwrap()
            .download_policy()
            .unwrap()
            .keep_recent,
        2
    );
}

#[cfg(unix)]
#[tokio::test]
async fn download_space_enforces_remaining_limit_for_parallel_writes() {
    use crate::engine::download_space::DownloadPolicy;
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("library.sqlite");
    let engine = Engine::open(&db).unwrap();
    engine
        .set_download_policy(DownloadPolicy {
            limit_mib: 1,
            keep_recent: 0,
        })
        .unwrap();
    let fixture = dir.path().join("sample.m4a");
    let mut bytes = audio_fixture().to_vec();
    bytes.resize(700_000, 0);
    std::fs::write(&fixture, bytes).unwrap();
    let helper = dir.path().join("yt-dlp");
    std::fs::write(
        &helper,
        r#"#!/bin/sh
set -eu
for word in "$@"; do last="$word"; done
name="${last##*/}.m4a"
cp "$(dirname "$0")/sample.m4a" "$name"
printf '"%s"\n' "$name"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    for key in ["BVAUDIO1", "BVAUDIO2"] {
        engine.remember(&track(key));
        engine
            .enqueue_download_in(
                &TrackKey::from_provider(key),
                helper.clone(),
                dir.path().to_owned(),
            )
            .unwrap();
    }
    wait_for(|| {
        engine
            .downloads()
            .iter()
            .all(|d| matches!(d.state.as_str(), "done" | "failed"))
    })
    .await;
    let downloads = engine.downloads();
    assert_eq!(downloads.iter().filter(|d| d.state == "done").count(), 1);
    let failed = downloads.iter().find(|d| d.state == "failed").unwrap();
    assert!(failed.error.as_deref().unwrap().contains("空间不足"));
    assert!(!dir.path().join(format!("{}.m4a", failed.key)).exists());
    assert_eq!(
        engine.download_space().unwrap().sizes.values().sum::<u64>(),
        700_000
    );
    assert!(std::fs::read_dir(dir.path()).unwrap().all(|file| !file
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".oh-bilibili-")));
}
