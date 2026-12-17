import type { DbHandle } from "./driver.js";

const SCHEMA_VERSION = 2;

const BASE_DDL = `
CREATE TABLE IF NOT EXISTS roots (
  root_id      TEXT PRIMARY KEY,
  path         TEXT NOT NULL UNIQUE,
  volume_path  TEXT,
  last_seen_at INTEGER,
  last_sync_at INTEGER
);

CREATE TABLE IF NOT EXISTS photos (
  id           TEXT PRIMARY KEY,
  root_id      TEXT NOT NULL REFERENCES roots(root_id) ON DELETE CASCADE,
  rel_path     TEXT NOT NULL,
  folder       TEXT NOT NULL,
  file_name    TEXT NOT NULL,
  ext          TEXT NOT NULL,
  kind         TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  xmp_mtime_ms INTEGER,
  taken_at     TEXT,
  camera       TEXT,
  lens         TEXT,
  focal_mm     REAL,
  focal_35mm   REAL,
  iso          INTEGER,
  shutter_s    REAL,
  aperture     REAL,
  width        INTEGER,
  height       INTEGER,
  orient       INTEGER DEFAULT 1,
  orientation  TEXT,
  gps_lat      REAL,
  gps_lon      REAL,
  duration_s   REAL,
  fps          REAL,
  rating       INTEGER NOT NULL DEFAULT 0,
  pick         TEXT NOT NULL DEFAULT '',
  label        TEXT NOT NULL DEFAULT '',
  trip_id      TEXT,
  thumb_key    TEXT,
  thumb_w      INTEGER,
  thumb_h      INTEGER,
  parse_status TEXT NOT NULL DEFAULT 'ok',
  parse_error  TEXT
);

CREATE INDEX IF NOT EXISTS idx_photos_taken   ON photos(taken_at DESC);
CREATE INDEX IF NOT EXISTS idx_photos_trip    ON photos(trip_id, taken_at DESC);
CREATE INDEX IF NOT EXISTS idx_photos_rating  ON photos(rating, pick);
CREATE INDEX IF NOT EXISTS idx_photos_camera  ON photos(camera, lens);
CREATE INDEX IF NOT EXISTS idx_photos_kind    ON photos(kind, orientation);
CREATE INDEX IF NOT EXISTS idx_photos_root    ON photos(root_id, rel_path);

CREATE TABLE IF NOT EXISTS photo_labels (
  photo_id     TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  label        TEXT NOT NULL,
  confidence   REAL NOT NULL,
  PRIMARY KEY (photo_id, label)
);

CREATE INDEX IF NOT EXISTS idx_photo_labels_label ON photo_labels(label, confidence DESC);
CREATE INDEX IF NOT EXISTS idx_photo_labels_photo ON photo_labels(photo_id);

CREATE TABLE IF NOT EXISTS photo_vision_done (
  photo_id     TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
  labeled_at   INTEGER NOT NULL,
  thumb_key    TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS trips (
  trip_id      TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  source       TEXT NOT NULL,
  first_date   TEXT,
  last_date    TEXT,
  photo_count  INTEGER NOT NULL DEFAULT 0,
  video_count  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS collections (
  slug         TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  created_by   TEXT NOT NULL DEFAULT 'ai:unknown'
);

CREATE TABLE IF NOT EXISTS collection_items (
  slug         TEXT NOT NULL REFERENCES collections(slug) ON DELETE CASCADE,
  photo_id     TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
  added_at     INTEGER NOT NULL,
  added_by     TEXT NOT NULL DEFAULT 'ai:unknown',
  PRIMARY KEY (slug, photo_id)
);

CREATE TABLE IF NOT EXISTS history (
  action_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     INTEGER NOT NULL,
  by             TEXT NOT NULL,
  action         TEXT NOT NULL,
  ids_json       TEXT NOT NULL,
  summary        TEXT NOT NULL,
  snapshots_json TEXT NOT NULL,
  undone         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS index_state (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
`;

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS photos_fts USING fts5(
  id UNINDEXED,
  file_name,
  folder,
  trip_name,
  camera,
  lens,
  labels,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

function ftsNeedsMigration(db: DbHandle): boolean {
  try {
    const cols = db.prepare("PRAGMA table_info(photos_fts)").all<{ name: string }>();
    if (cols.length === 0) return false;
    return !cols.some((c) => c.name === "labels");
  } catch {
    return false;
  }
}

export function initSchema(db: DbHandle): void {
  db.exec(BASE_DDL);
  if (db.hasFts5) {
    const migrateFts = ftsNeedsMigration(db);
    if (migrateFts) {
      db.exec("DROP TABLE IF EXISTS photos_fts");
    }
    db.exec(FTS_DDL);
    if (migrateFts) {
      db.exec(`
        INSERT INTO photos_fts (id, file_name, folder, trip_name, camera, lens, labels)
        SELECT
          p.id,
          COALESCE(p.file_name, ''),
          COALESCE(p.folder, ''),
          COALESCE(t.name, ''),
          COALESCE(p.camera, ''),
          COALESCE(p.lens, ''),
          COALESCE((
            SELECT REPLACE(GROUP_CONCAT(pl.label, ' '), '_', ' ')
            FROM photo_labels pl
            WHERE pl.photo_id = p.id
          ), '')
        FROM photos p
        LEFT JOIN trips t ON t.trip_id = p.trip_id
      `);
    }
  }
  db.prepare(
    "INSERT OR REPLACE INTO index_state (key, value_json) VALUES (?, ?)"
  ).run("schema_version", JSON.stringify(SCHEMA_VERSION));
}
