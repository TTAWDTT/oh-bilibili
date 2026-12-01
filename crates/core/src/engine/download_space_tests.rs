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
    engine
        .library
        .set_history_position("BVSPACE", 5_000, Some((1, 80_000)))
        .unwrap();
    let both = engine.download_space().unwrap().heard;
    assert!(both.contains(&"BVSPACE".into()) && both.contains(&"BVSPACE_p2".into()));
    engine.library.delete_history("BVSPACE").unwrap();
    assert!(engine.download_space().unwrap().heard.is_empty());
    engine
        .library
        .push_history(one, 6_000, Some((2, 80_000)))
        .unwrap();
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
    let undated = follows[0].episodes[0].published_at.take();
    season_follow::save(&lib, &follows).unwrap();
    engine
        .set_download_policy(DownloadPolicy {
            limit_mib: 1,
            keep_recent: 2,
        })
        .unwrap();
    assert_eq!(
        engine.downloads().len(),
        3,
        "没有可靠日期的目录保留全部文件"
    );
    follows[0].episodes[0].published_at = undated;
    season_follow::save(&lib, &follows).unwrap();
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

#[cfg(unix)]
#[tokio::test]
async fn download_space_applies_quota_changed_during_transfer() {
    change_policy_before_file_is_written(true).await
}
#[cfg(unix)]
#[tokio::test]
async fn download_space_applies_retention_changed_during_transfer() {
    change_policy_before_file_is_written(false).await
}
#[cfg(unix)]
async fn change_policy_before_file_is_written(limit: bool) {
    use crate::engine::download_space::DownloadPolicy;
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let helper = d.path().join("fake-yt");
    std::fs::write(
        &helper,
        r#"#!/bin/sh
set -eu
tmp="$(dirname "$0")"
touch "$tmp/started"
while [ ! -f "$tmp/proceed" ]; do sleep .05; done
cp "$tmp/track.m4s" BVA.m4a
printf '"BVA.m4a"\n'
"#,
    )
    .unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut bytes = audio_fixture().to_vec();
    bytes.resize(1_200_000, 0);
    std::fs::write(d.path().join("track.m4s"), bytes).unwrap();
    let engine = Engine::open(&d.path().join("db.sqlite")).unwrap();
    let old = track("BVREVIEWOLD");
    engine.remember(&old);
    let episodes = [("BVREVIEWOLD", 10), ("BVREVIEWNEW", 20)]
        .map(|(k, t)| crate::wire::SeasonEpisodeView {
            key: k.into(),
            title: k.into(),
            cover: None,
            duration_ms: 1000,
            views: None,
            current: false,
            published_at: Some(t),
        })
        .to_vec();
    let season = crate::wire::SeasonView {
        id: 119,
        title: "课".into(),
        work_count: Some(2),
        episodes,
    };
    let mut follows = vec![];
    crate::season_follow::upsert(&mut follows, &season, "UP", None, "BVREVIEWNEW", 1000).unwrap();
    crate::season_follow::save(&engine.library, &follows).unwrap();
    engine
        .enqueue_download_in(&old.key, helper, d.path().to_owned())
        .unwrap();
    wait_for(|| d.path().join("started").exists()).await;
    engine
        .set_download_policy(DownloadPolicy {
            limit_mib: if limit { 1 } else { 0 },
            keep_recent: if limit { 0 } else { 1 },
        })
        .unwrap();
    std::fs::write(d.path().join("proceed"), "go").unwrap();
    wait_for(|| {
        engine
            .downloads()
            .iter()
            .all(|d| d.state != "running" && d.state != "queued")
    })
    .await;
    assert!(
        !d.path().join("BVA.m4a").exists(),
        "changed policy allowed {} into final directory",
        if limit {
            "over quota file"
        } else {
            "old episode"
        }
    );
}
#[cfg(unix)]
#[tokio::test]
async fn download_space_prevents_another_track_claiming_a_renamed_file() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let db = d.path().join("fixture.sqlite");
    let src = d.path().join("onlyA.m4a");
    std::fs::write(&src, audio_fixture()).unwrap();
    Library::open(&db)
        .unwrap()
        .save_download(&track("BVA"), src.to_str(), "done", None)
        .unwrap();
    let engine = Engine::open(&db).unwrap();
    engine.restore_downloads();
    engine.rename_download("BVA", "访谈 [BVB]").unwrap();
    let helper = d.path().join("fake-yt");
    std::fs::write(
        &helper,
        r#"#!/bin/sh
set -eu
name='访谈 [BVB].m4a'
if [ ! -f "$name" ]; then cp "$(dirname "$0")/访谈 [BVB].m4a" "$name"; fi
printf '"%s"\n' "$name"
"#,
    )
    .unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let b = track("BVB");
    engine.remember(&b);
    engine
        .enqueue_download_in(&b.key, helper, d.path().to_owned())
        .unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while engine
            .downloads()
            .iter()
            .any(|d| d.state == "running" || d.state == "queued")
        {
            tokio::time::sleep(Duration::from_millis(75)).await;
        }
    })
    .await
    .unwrap();
    let entries = engine.downloads();
    let first = entries.iter().find(|f| f.key == "BVA").unwrap();
    let second = entries.iter().find(|f| f.key == "BVB").unwrap();
    assert!(
        second.state != "done" || second.path != first.path,
        "two download records now own the same file"
    );
    assert_eq!(
        std::fs::read(d.path().join("访谈 [BVB].m4a")).unwrap(),
        audio_fixture()
    );
}
