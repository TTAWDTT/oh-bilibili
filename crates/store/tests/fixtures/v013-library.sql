-- Synthetic library written by v0.1.3 (1c15d4a).
PRAGMA user_version = 9;
BEGIN TRANSACTION;
CREATE TABLE downloads (
  track_id    INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  path        TEXT,
  state       TEXT NOT NULL,
  bytes_done  INTEGER NOT NULL DEFAULT 0,
  bytes_total INTEGER,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
, error TEXT);
INSERT INTO "downloads" VALUES(1,'upgrade-fixture.m4a','done',0,NULL,1796229051000,NULL);
CREATE TABLE heard_parts (
  track_id INTEGER NOT NULL REFERENCES history(track_id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  PRIMARY KEY (track_id, page)
);
INSERT INTO "heard_parts" VALUES(1,2);
CREATE TABLE history (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id  INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL
, position_ms INTEGER NOT NULL DEFAULT 0, page_no INTEGER, page_duration_ms INTEGER);
INSERT INTO "history" VALUES(1,1,1796229051066,51000,2,90000);
CREATE TABLE lyrics (
  track_id   INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  doc_json   TEXT NOT NULL,
  source     TEXT NOT NULL,
  fetched_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE TABLE playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  sort_key    INTEGER NOT NULL,
  added_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  PRIMARY KEY (playlist_id, track_id)
);
INSERT INTO "playlist_tracks" VALUES(1,2,1024,1796229051000);
INSERT INTO "playlist_tracks" VALUES(1,1,2048,1796229051000);
CREATE TABLE playlists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  sort_key   INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
INSERT INTO "playlists" VALUES(1,'升级前的片单',1024,1796229051000,1796229051000);
CREATE TABLE queue_snapshot (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  payload  TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
INSERT INTO "queue_snapshot" VALUES(1,'{"index":1,"offline":[false,true],"page":null,"position_ms":51000,"tracks":[{"artist":"升级测试","key":"BV1Upgrade02","title":"队列第二条"},{"artist":"升级测试","cover":"https://example.invalid/fixture.jpg","duration_ms":180000,"key":"BV1Upgrade01","pages":2,"title":"升级前的分集"}]}',1796229051066);
CREATE TABLE reactions (
  track_id    INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  mid         INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  want        INTEGER NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  synced_at   INTEGER, version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (track_id, mid, kind)
);
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO "settings" VALUES('listen_awake','1');
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('tracks',3);
INSERT INTO "sqlite_sequence" VALUES('playlists',1);
INSERT INTO "sqlite_sequence" VALUES('history',1);
CREATE TABLE tracks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_key TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  artist       TEXT NOT NULL DEFAULT '',
  cover        TEXT,
  duration_ms  INTEGER,
  accent_rgb   INTEGER,
  fetched_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
, up_mid INTEGER, up_avatar TEXT);
INSERT INTO "tracks" VALUES(1,'BV1Upgrade01','升级前的分集','升级测试','https://example.invalid/fixture.jpg',180000,NULL,1796229051000,NULL,NULL);
INSERT INTO "tracks" VALUES(2,'BV1Upgrade02','队列第二条','升级测试',NULL,NULL,NULL,1796229051000,NULL,NULL);
CREATE INDEX idx_pt_order ON playlist_tracks(playlist_id, sort_key);
CREATE INDEX idx_history_time ON history(played_at DESC);
CREATE INDEX idx_reactions_pending ON reactions(mid, state);
CREATE UNIQUE INDEX idx_history_track ON history(track_id);
CREATE TRIGGER heard_part_insert AFTER INSERT ON history WHEN NEW.position_ms > 0 BEGIN
  INSERT OR IGNORE INTO heard_parts VALUES (NEW.track_id, coalesce(NEW.page_no, 1));
END;
CREATE TRIGGER heard_part_progress AFTER UPDATE OF position_ms, page_no ON history
WHEN NEW.position_ms > 0 AND (OLD.position_ms <= 0 OR OLD.page_no IS NOT NEW.page_no) BEGIN
  INSERT OR IGNORE INTO heard_parts VALUES (NEW.track_id, coalesce(NEW.page_no, 1));
END;
COMMIT;
