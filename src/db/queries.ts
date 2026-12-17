import type { DbHandle, SqlValue } from "./driver.js";

export type PhotoKind = "raw" | "jpeg" | "heic" | "video";
export type PickFlag = "" | "pick" | "reject";
export type OrientationLabel = "landscape" | "portrait" | "square" | null;

export interface RootRow {
  root_id: string;
  path: string;
  volume_path: string | null;
  last_seen_at: number | null;
  last_sync_at: number | null;
}

export interface PhotoRow {
  id: string;
  root_id: string;
  rel_path: string;
  folder: string;
  file_name: string;
  ext: string;
  kind: PhotoKind;
  size_bytes: number;
  mtime_ms: number;
  xmp_mtime_ms: number | null;
  taken_at: string | null;
  camera: string | null;
  lens: string | null;
  focal_mm: number | null;
  focal_35mm: number | null;
  iso: number | null;
  shutter_s: number | null;
  aperture: number | null;
  width: number | null;
  height: number | null;
  orient: number;
  orientation: OrientationLabel;
  gps_lat: number | null;
  gps_lon: number | null;
  duration_s: number | null;
  fps: number | null;
  rating: number;
  pick: PickFlag;
  label: string;
  trip_id: string | null;
  thumb_key: string | null;
  thumb_w: number | null;
  thumb_h: number | null;
  parse_status: "ok" | "partial" | "error";
  parse_error: string | null;
}

export interface TripRow {
  trip_id: string;
  name: string;
  source: "folder" | "date_gap";
  first_date: string | null;
  last_date: string | null;
  photo_count: number;
  video_count: number;
}

export interface CollectionSummary {
  slug: string;
  name: string;
  count: number;
  created_at: number;
  created_by: string;
}

export interface HistoryRow {
  action_id: number;
  created_at: number;
  by: string;
  action: string;
  ids_json: string;
  summary: string;
  snapshots_json: string;
  undone: number;
}

export interface SearchFilter {
  q?: string;
  content?: string;
  date_from?: string;
  date_to?: string;
  trip?: string;
  camera?: string;
  lens?: string;
  kind?: PhotoKind;
  rating?: number;
  min_rating?: number;
  max_rating?: number;
  pick?: "pick" | "reject" | "unflagged";
  orientation?: "landscape" | "portrait" | "square";
  collection?: string;
  sort?: "newest" | "oldest" | "rating" | "filename" | "confidence";
  limit?: number;
  offset?: number;
}

export interface PhotoLabelEntry {
  label: string;
  confidence: number;
}

export interface LabelCountRow {
  label: string;
  count: number;
  avg_confidence: number;
  max_confidence: number;
}

export interface SearchPhotoItem {
  id: string;
  file_name: string;
  kind: PhotoKind;
  trip_id: string | null;
  trip_name: string | null;
  taken_at: string | null;
  camera: string | null;
  lens: string | null;
  focal_mm: number | null;
  iso: number | null;
  shutter_s: number | null;
  aperture: number | null;
  orientation: OrientationLabel;
  rating: number;
  pick: PickFlag;
  has_thumb: boolean;
  content_confidence?: number;
  matched_labels?: PhotoLabelEntry[];
}

export interface LibraryCounts {
  total: number;
  raw: number;
  jpeg: number;
  heic: number;
  video: number;
  thumbs_ready: number;
  labeled: number;
  picks: number;
  rated: number;
}

export function slugify(input: string): string {
  const s = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (s || "collection").slice(0, 64);
}

export function upsertRoot(
  db: DbHandle,
  rootId: string,
  rootPath: string,
  volumePath: string | null,
  nowMs: number
): void {
  db.prepare(
    `INSERT INTO roots (root_id, path, volume_path, last_seen_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(root_id) DO UPDATE SET
       path = excluded.path,
       volume_path = excluded.volume_path,
       last_seen_at = excluded.last_seen_at`
  ).run(rootId, rootPath, volumePath, nowMs);
}

export function updateRootSync(db: DbHandle, rootId: string, nowMs: number): void {
  db.prepare("UPDATE roots SET last_seen_at = ?, last_sync_at = ? WHERE root_id = ?").run(
    nowMs,
    nowMs,
    rootId
  );
}

export function getRoot(db: DbHandle, rootId: string): RootRow | undefined {
  return db.prepare("SELECT * FROM roots WHERE root_id = ?").get<RootRow>(rootId);
}

export function getAllRoots(db: DbHandle): RootRow[] {
  return db.prepare("SELECT * FROM roots ORDER BY path ASC").all<RootRow>();
}

export interface ExistingPhotoSig {
  id: string;
  size_bytes: number;
  mtime_ms: number;
  xmp_mtime_ms: number | null;
  thumb_key: string | null;
  parse_status: string;
  rating: number;
  pick: PickFlag;
  label: string;
}

export function getExistingPhotoSigs(db: DbHandle, rootId: string): Map<string, ExistingPhotoSig> {
  const rows = db
    .prepare(
      "SELECT id, size_bytes, mtime_ms, xmp_mtime_ms, thumb_key, parse_status, rating, pick, label FROM photos WHERE root_id = ?"
    )
    .all<ExistingPhotoSig>(rootId);
  const map = new Map<string, ExistingPhotoSig>();
  for (const r of rows) {
    map.set(r.id, r);
  }
  return map;
}

export function upsertPhotosBatch(db: DbHandle, rows: PhotoRow[]): void {
  if (rows.length === 0) return;
  const stmt = db.prepare(`
    INSERT INTO photos (
      id, root_id, rel_path, folder, file_name, ext, kind,
      size_bytes, mtime_ms, xmp_mtime_ms,
      taken_at, camera, lens, focal_mm, focal_35mm, iso, shutter_s, aperture,
      width, height, orient, orientation, gps_lat, gps_lon, duration_s, fps,
      rating, pick, label, trip_id, thumb_key, thumb_w, thumb_h,
      parse_status, parse_error
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      root_id = excluded.root_id,
      rel_path = excluded.rel_path,
      folder = excluded.folder,
      file_name = excluded.file_name,
      ext = excluded.ext,
      kind = excluded.kind,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      xmp_mtime_ms = excluded.xmp_mtime_ms,
      taken_at = excluded.taken_at,
      camera = excluded.camera,
      lens = excluded.lens,
      focal_mm = excluded.focal_mm,
      focal_35mm = excluded.focal_35mm,
      iso = excluded.iso,
      shutter_s = excluded.shutter_s,
      aperture = excluded.aperture,
      width = excluded.width,
      height = excluded.height,
      orient = excluded.orient,
      orientation = excluded.orientation,
      gps_lat = excluded.gps_lat,
      gps_lon = excluded.gps_lon,
      duration_s = excluded.duration_s,
      fps = excluded.fps,
      rating = excluded.rating,
      pick = excluded.pick,
      label = excluded.label,
      trip_id = excluded.trip_id,
      thumb_key = COALESCE(excluded.thumb_key, photos.thumb_key),
      thumb_w = COALESCE(excluded.thumb_w, photos.thumb_w),
      thumb_h = COALESCE(excluded.thumb_h, photos.thumb_h),
      parse_status = excluded.parse_status,
      parse_error = excluded.parse_error
  `);

  db.transaction(() => {
    for (const r of rows) {
      stmt.run(
        r.id,
        r.root_id,
        r.rel_path,
        r.folder,
        r.file_name,
        r.ext,
        r.kind,
        r.size_bytes,
        r.mtime_ms,
        r.xmp_mtime_ms,
        r.taken_at,
        r.camera,
        r.lens,
        r.focal_mm,
        r.focal_35mm,
        r.iso,
        r.shutter_s,
        r.aperture,
        r.width,
        r.height,
        r.orient,
        r.orientation,
        r.gps_lat,
        r.gps_lon,
        r.duration_s,
        r.fps,
        r.rating,
        r.pick,
        r.label,
        r.trip_id,
        r.thumb_key,
        r.thumb_w,
        r.thumb_h,
        r.parse_status,
        r.parse_error
      );
    }
  });
}

export function updatePhotoXmpOnly(
  db: DbHandle,
  id: string,
  xmpMtimeMs: number | null,
  rating: number,
  pick: PickFlag,
  label: string
): void {
  db.prepare(
    "UPDATE photos SET xmp_mtime_ms = ?, rating = ?, pick = ?, label = ? WHERE id = ?"
  ).run(xmpMtimeMs, rating, pick, label, id);
}

export function updatePhotoMarks(
  db: DbHandle,
  id: string,
  fields: { rating?: number; pick?: PickFlag; xmp_mtime_ms?: number | null }
): void {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (fields.rating !== undefined) {
    sets.push("rating = ?");
    params.push(fields.rating);
  }
  if (fields.pick !== undefined) {
    sets.push("pick = ?");
    params.push(fields.pick);
  }
  if (fields.xmp_mtime_ms !== undefined) {
    sets.push("xmp_mtime_ms = ?");
    params.push(fields.xmp_mtime_ms);
  }
  if (sets.length === 0) return;
  params.push(id);
  db.prepare(`UPDATE photos SET ${sets.join(", ")} WHERE id = ?`).run(...params);
}

export function updatePhotoThumbsBatch(
  db: DbHandle,
  updates: Array<{ id: string; thumb_key: string; thumb_w: number; thumb_h: number }>
): void {
  if (updates.length === 0) return;
  const stmt = db.prepare(
    "UPDATE photos SET thumb_key = ?, thumb_w = ?, thumb_h = ? WHERE id = ?"
  );
  db.transaction(() => {
    for (const u of updates) {
      stmt.run(u.thumb_key, u.thumb_w, u.thumb_h, u.id);
    }
  });
}

export function deletePhotosByIds(db: DbHandle, ids: string[]): number {
  if (ids.length === 0) return 0;
  let removed = 0;
  const delPhoto = db.prepare("DELETE FROM photos WHERE id = ?");
  const delLabels = db.prepare("DELETE FROM photo_labels WHERE photo_id = ?");
  const delVisionDone = db.prepare("DELETE FROM photo_vision_done WHERE photo_id = ?");
  const delFts = db.hasFts5 ? db.prepare("DELETE FROM photos_fts WHERE id = ?") : null;
  db.transaction(() => {
    for (const id of ids) {
      delLabels.run(id);
      delVisionDone.run(id);
      removed += delPhoto.run(id).changes;
      if (delFts) delFts.run(id);
    }
  });
  return removed;
}

export function getAllPhotosForRoot(db: DbHandle, rootId: string): PhotoRow[] {
  return db
    .prepare("SELECT * FROM photos WHERE root_id = ? ORDER BY taken_at ASC, id ASC")
    .all<PhotoRow>(rootId);
}

export function getPhotoById(db: DbHandle, id: string): PhotoRow | undefined {
  return db.prepare("SELECT * FROM photos WHERE id = ?").get<PhotoRow>(id);
}

export function getPhotosByIds(db: DbHandle, ids: string[]): PhotoRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT * FROM photos WHERE id IN (${placeholders})`)
    .all<PhotoRow>(...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is PhotoRow => r !== undefined);
}

export function rebuildPhotosFts(db: DbHandle): void {
  if (!db.hasFts5) return;
  db.exec("DELETE FROM photos_fts");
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

export function applyTripsAndRebuildFts(
  db: DbHandle,
  trips: TripRow[],
  photoTripAssignments: Array<{ id: string; trip_id: string }>
): void {
  db.transaction(() => {
    db.exec("DELETE FROM trips");
    const insTrip = db.prepare(
      `INSERT INTO trips (trip_id, name, source, first_date, last_date, photo_count, video_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const t of trips) {
      insTrip.run(
        t.trip_id,
        t.name,
        t.source,
        t.first_date,
        t.last_date,
        t.photo_count,
        t.video_count
      );
    }

    const updPhoto = db.prepare("UPDATE photos SET trip_id = ? WHERE id = ?");
    for (const a of photoTripAssignments) {
      updPhoto.run(a.trip_id, a.id);
    }

    rebuildPhotosFts(db);
  });
}

export function listTrips(
  db: DbHandle,
  sort: "newest" | "oldest" | "count" | "name" = "newest"
): TripRow[] {
  const orderBy =
    sort === "oldest"
      ? "COALESCE(first_date, '9999') ASC, name ASC"
      : sort === "count"
        ? "(photo_count + video_count) DESC, name ASC"
        : sort === "name"
          ? "name COLLATE NOCASE ASC"
          : "COALESCE(last_date, '0000') DESC, name ASC";
  return db.prepare(`SELECT * FROM trips ORDER BY ${orderBy}`).all<TripRow>();
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^()\-:]/g, ""))
    .filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" AND ");
}

export function parseContentTerms(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of raw.split(",")) {
    const cleaned = part
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_\s-]+/g, " ")
      .trim()
      .replace(/[\s-]+/g, "_");
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      terms.push(cleaned);
    }
  }
  return terms;
}

function contentTermCandidates(term: string): string[] {
  const out = [term];
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) {
    out.push(term.slice(0, -1));
  }
  return out;
}

function buildContentTermSql(term: string): { sql: string; params: SqlValue[] } {
  const candidates = contentTermCandidates(term);
  const parts: string[] = [];
  const params: SqlValue[] = [];
  for (const c of candidates) {
    parts.push("(pl.label = ? OR pl.label LIKE ? OR pl.label LIKE ? OR pl.label LIKE ?)");
    params.push(c, `${c}_%`, `%_${c}`, `%_${c}_%`);
  }
  return { sql: `(${parts.join(" OR ")})`, params };
}

function labelMatchesTerm(label: string, term: string): boolean {
  const l = label.toLowerCase();
  for (const c of contentTermCandidates(term)) {
    if (l === c || l.startsWith(`${c}_`) || l.endsWith(`_${c}`) || l.includes(`_${c}_`)) {
      return true;
    }
  }
  return false;
}

export function searchPhotos(
  db: DbHandle,
  filter: SearchFilter
): { total: number; offset: number; items: SearchPhotoItem[] } {
  const where: string[] = [];
  const whereParams: SqlValue[] = [];
  const selectParams: SqlValue[] = [];
  const joins: string[] = ["LEFT JOIN trips t ON t.trip_id = p.trip_id"];

  const contentTerms = parseContentTerms(filter.content);

  if (filter.collection) {
    joins.push("INNER JOIN collection_items ci ON ci.photo_id = p.id");
    where.push("ci.slug = ?");
    whereParams.push(filter.collection);
  }

  if (contentTerms.length > 0) {
    for (const term of contentTerms) {
      const pred = buildContentTermSql(term);
      where.push(`EXISTS (SELECT 1 FROM photo_labels pl WHERE pl.photo_id = p.id AND ${pred.sql})`);
      whereParams.push(...pred.params);
    }
  }

  if (filter.q && filter.q.trim()) {
    const q = filter.q.trim();
    const ftsQuery = db.hasFts5 ? buildFtsQuery(q) : "";
    if (db.hasFts5 && ftsQuery) {
      where.push(
        "(p.id IN (SELECT id FROM photos_fts WHERE photos_fts MATCH ?) OR LOWER(p.file_name) LIKE LOWER(?) OR LOWER(p.folder) LIKE LOWER(?))"
      );
      const like = `%${q}%`;
      whereParams.push(ftsQuery, like, like);
    } else {
      const like = `%${q}%`;
      where.push(
        "(LOWER(p.file_name) LIKE LOWER(?) OR LOWER(p.folder) LIKE LOWER(?) OR LOWER(COALESCE(t.name,'')) LIKE LOWER(?) OR LOWER(COALESCE(p.camera,'')) LIKE LOWER(?) OR LOWER(COALESCE(p.lens,'')) LIKE LOWER(?) OR EXISTS (SELECT 1 FROM photo_labels pl WHERE pl.photo_id = p.id AND LOWER(REPLACE(pl.label, '_', ' ')) LIKE LOWER(?)))"
      );
      whereParams.push(like, like, like, like, like, like);
    }
  }

  if (filter.date_from) {
    where.push("p.taken_at >= ?");
    whereParams.push(filter.date_from.length === 10 ? `${filter.date_from}T00:00:00` : filter.date_from);
  }
  if (filter.date_to) {
    where.push("p.taken_at <= ?");
    whereParams.push(filter.date_to.length === 10 ? `${filter.date_to}T23:59:59` : filter.date_to);
  }
  if (filter.trip) {
    where.push("(p.trip_id = ? OR LOWER(COALESCE(t.name,'')) = LOWER(?))");
    whereParams.push(filter.trip, filter.trip);
  }
  if (filter.camera) {
    where.push("LOWER(COALESCE(p.camera,'')) LIKE LOWER(?)");
    whereParams.push(`%${filter.camera}%`);
  }
  if (filter.lens) {
    where.push("LOWER(COALESCE(p.lens,'')) LIKE LOWER(?)");
    whereParams.push(`%${filter.lens}%`);
  }
  if (filter.kind) {
    where.push("p.kind = ?");
    whereParams.push(filter.kind);
  }
  if (filter.rating !== undefined) {
    where.push("p.rating = ?");
    whereParams.push(filter.rating);
  }
  if (filter.min_rating !== undefined) {
    where.push("p.rating >= ?");
    whereParams.push(filter.min_rating);
  }
  if (filter.max_rating !== undefined) {
    where.push("p.rating <= ?");
    whereParams.push(filter.max_rating);
  }
  if (filter.pick) {
    if (filter.pick === "unflagged") {
      where.push("p.pick = ''");
    } else {
      where.push("p.pick = ?");
      whereParams.push(filter.pick);
    }
  }
  if (filter.orientation) {
    where.push("p.orientation = ?");
    whereParams.push(filter.orientation);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const joinSql = joins.join(" ");

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM photos p ${joinSql} ${whereSql}`)
    .get<{ cnt: number }>(...whereParams);
  const total = Number(countRow?.cnt ?? 0);

  let confidenceSelectSql = "NULL AS content_confidence";
  if (contentTerms.length > 0) {
    const termMaxExprs: string[] = [];
    for (const term of contentTerms) {
      const pred = buildContentTermSql(term);
      termMaxExprs.push(
        `COALESCE((SELECT MAX(pl.confidence) FROM photo_labels pl WHERE pl.photo_id = p.id AND ${pred.sql}), 0.0)`
      );
      selectParams.push(...pred.params);
    }
    confidenceSelectSql = `((${termMaxExprs.join(" + ")}) / ${contentTerms.length}.0) AS content_confidence`;
  }

  const sort = filter.sort ?? (contentTerms.length > 0 ? "confidence" : "newest");
  const orderSql =
    sort === "confidence" && contentTerms.length > 0
      ? "content_confidence DESC, COALESCE(p.taken_at, '0000') DESC, p.file_name ASC"
      : sort === "oldest"
        ? "COALESCE(p.taken_at, '9999') ASC, p.file_name ASC"
        : sort === "rating"
          ? "p.rating DESC, COALESCE(p.taken_at, '0000') DESC, p.file_name ASC"
          : sort === "filename"
            ? "p.file_name COLLATE NOCASE ASC, p.id ASC"
            : "COALESCE(p.taken_at, '0000') DESC, p.file_name ASC";

  const limit = Math.max(1, Math.min(100, filter.limit ?? 20));
  const offset = Math.max(0, filter.offset ?? 0);

  interface RawSearchRow {
    id: string;
    file_name: string;
    kind: PhotoKind;
    trip_id: string | null;
    trip_name: string | null;
    taken_at: string | null;
    camera: string | null;
    lens: string | null;
    focal_mm: number | null;
    iso: number | null;
    shutter_s: number | null;
    aperture: number | null;
    orientation: OrientationLabel;
    rating: number;
    pick: PickFlag;
    thumb_key: string | null;
    content_confidence: number | null;
  }

  const rows = db
    .prepare(
      `SELECT
         p.id, p.file_name, p.kind, p.trip_id, t.name AS trip_name,
         p.taken_at, p.camera, p.lens, p.focal_mm, p.iso, p.shutter_s,
         p.aperture, p.orientation, p.rating, p.pick, p.thumb_key,
         ${confidenceSelectSql}
       FROM photos p
       ${joinSql}
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT ? OFFSET ?`
    )
    .all<RawSearchRow>(...selectParams, ...whereParams, limit, offset);

  const matchedByPhoto = new Map<string, PhotoLabelEntry[]>();
  if (contentTerms.length > 0 && rows.length > 0) {
    const placeholders = rows.map(() => "?").join(", ");
    const labelRows = db
      .prepare(
        `SELECT photo_id, label, confidence
         FROM photo_labels
         WHERE photo_id IN (${placeholders})
         ORDER BY confidence DESC, label ASC`
      )
      .all<{ photo_id: string; label: string; confidence: number }>(...rows.map((r) => r.id));

    for (const lr of labelRows) {
      if (contentTerms.some((term) => labelMatchesTerm(lr.label, term))) {
        const list = matchedByPhoto.get(lr.photo_id) ?? [];
        list.push({ label: lr.label, confidence: Math.round(lr.confidence * 10000) / 10000 });
        matchedByPhoto.set(lr.photo_id, list);
      }
    }
  }

  return {
    total,
    offset,
    items: rows.map((r) => {
      const item: SearchPhotoItem = {
        id: r.id,
        file_name: r.file_name,
        kind: r.kind,
        trip_id: r.trip_id,
        trip_name: r.trip_name,
        taken_at: r.taken_at,
        camera: r.camera,
        lens: r.lens,
        focal_mm: r.focal_mm,
        iso: r.iso,
        shutter_s: r.shutter_s,
        aperture: r.aperture,
        orientation: r.orientation,
        rating: r.rating,
        pick: r.pick,
        has_thumb: Boolean(r.thumb_key),
      };
      if (contentTerms.length > 0 && r.content_confidence !== null) {
        item.content_confidence = Math.round(Number(r.content_confidence) * 10000) / 10000;
        item.matched_labels = matchedByPhoto.get(r.id) ?? [];
      }
      return item;
    }),
  };
}

export function getLibraryCounts(db: DbHandle): LibraryCounts {
  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN kind = 'raw' THEN 1 ELSE 0 END) AS raw,
         SUM(CASE WHEN kind = 'jpeg' THEN 1 ELSE 0 END) AS jpeg,
         SUM(CASE WHEN kind = 'heic' THEN 1 ELSE 0 END) AS heic,
         SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS video,
         SUM(CASE WHEN thumb_key IS NOT NULL AND thumb_key != '' THEN 1 ELSE 0 END) AS thumbs_ready,
         SUM(CASE WHEN pick = 'pick' THEN 1 ELSE 0 END) AS picks,
         SUM(CASE WHEN rating > 0 THEN 1 ELSE 0 END) AS rated
       FROM photos`
    )
    .get<Record<string, number | null>>();

  const labeledRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM photo_vision_done v
       INNER JOIN photos p ON p.id = v.photo_id`
    )
    .get<{ cnt: number }>();

  return {
    total: Number(row?.total ?? 0),
    raw: Number(row?.raw ?? 0),
    jpeg: Number(row?.jpeg ?? 0),
    heic: Number(row?.heic ?? 0),
    video: Number(row?.video ?? 0),
    thumbs_ready: Number(row?.thumbs_ready ?? 0),
    labeled: Number(labeledRow?.cnt ?? 0),
    picks: Number(row?.picks ?? 0),
    rated: Number(row?.rated ?? 0),
  };
}

export function getVisionDoneMap(db: DbHandle, rootId: string): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT v.photo_id, v.thumb_key
       FROM photo_vision_done v
       INNER JOIN photos p ON p.id = v.photo_id
       WHERE p.root_id = ?`
    )
    .all<{ photo_id: string; thumb_key: string }>(rootId);
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(r.photo_id, r.thumb_key);
  }
  return map;
}

export function clearPhotoLabelsForIds(db: DbHandle, photoIds: string[]): void {
  if (photoIds.length === 0) return;
  const delLabels = db.prepare("DELETE FROM photo_labels WHERE photo_id = ?");
  const delDone = db.prepare("DELETE FROM photo_vision_done WHERE photo_id = ?");
  db.transaction(() => {
    for (const id of photoIds) {
      delLabels.run(id);
      delDone.run(id);
    }
  });
}

export function savePhotoLabelsBatch(
  db: DbHandle,
  items: Array<{ photoId: string; thumbKey: string; labels: PhotoLabelEntry[] }>,
  labeledAt: number
): void {
  if (items.length === 0) return;
  const delLabels = db.prepare("DELETE FROM photo_labels WHERE photo_id = ?");
  const insLabel = db.prepare(
    "INSERT OR REPLACE INTO photo_labels (photo_id, label, confidence) VALUES (?, ?, ?)"
  );
  const insDone = db.prepare(
    "INSERT OR REPLACE INTO photo_vision_done (photo_id, labeled_at, thumb_key) VALUES (?, ?, ?)"
  );
  db.transaction(() => {
    for (const item of items) {
      delLabels.run(item.photoId);
      for (const entry of item.labels) {
        insLabel.run(item.photoId, entry.label, entry.confidence);
      }
      insDone.run(item.photoId, labeledAt, item.thumbKey);
    }
  });
}

export function getLabelsForPhoto(db: DbHandle, photoId: string): PhotoLabelEntry[] {
  return db
    .prepare(
      `SELECT label, confidence
       FROM photo_labels
       WHERE photo_id = ?
       ORDER BY confidence DESC, label ASC`
    )
    .all<PhotoLabelEntry>(photoId)
    .map((r) => ({
      label: r.label,
      confidence: Math.round(Number(r.confidence) * 10000) / 10000,
    }));
}

export function getVisionCounts(db: DbHandle): {
  labeled_photos: number;
  total_labelable: number;
  label_rows: number;
  distinct_labels: number;
} {
  const labelable = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM photos
       WHERE kind != 'video' AND thumb_key IS NOT NULL AND thumb_key != ''`
    )
    .get<{ cnt: number }>();
  const labeled = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM photo_vision_done v
       INNER JOIN photos p ON p.id = v.photo_id`
    )
    .get<{ cnt: number }>();
  const labelStats = db
    .prepare(
      `SELECT COUNT(*) AS rows_cnt, COUNT(DISTINCT label) AS distinct_cnt
       FROM photo_labels`
    )
    .get<{ rows_cnt: number; distinct_cnt: number }>();
  return {
    labeled_photos: Number(labeled?.cnt ?? 0),
    total_labelable: Number(labelable?.cnt ?? 0),
    label_rows: Number(labelStats?.rows_cnt ?? 0),
    distinct_labels: Number(labelStats?.distinct_cnt ?? 0),
  };
}

export function listLabels(
  db: DbHandle,
  opts: { limit?: number; minCount?: number; q?: string; trip?: string } = {}
): { total_distinct: number; labels: LabelCountRow[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const joins: string[] = [];

  if (opts.trip) {
    joins.push("INNER JOIN photos p ON p.id = pl.photo_id");
    joins.push("LEFT JOIN trips t ON t.trip_id = p.trip_id");
    where.push("(p.trip_id = ? OR LOWER(COALESCE(t.name, '')) = LOWER(?))");
    params.push(opts.trip, opts.trip);
  }

  if (opts.q && opts.q.trim()) {
    const qNorm = opts.q.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const qSpace = opts.q.trim().toLowerCase().replace(/_/g, " ");
    where.push("(LOWER(pl.label) LIKE ? OR LOWER(REPLACE(pl.label, '_', ' ')) LIKE ?)");
    params.push(`%${qNorm}%`, `%${qSpace}%`);
  }

  const joinSql = joins.join(" ");
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const minCount = Math.max(1, opts.minCount ?? 1);
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT pl.label
         FROM photo_labels pl
         ${joinSql}
         ${whereSql}
         GROUP BY pl.label
         HAVING COUNT(*) >= ?
       )`
    )
    .get<{ cnt: number }>(...params, minCount);

  const rows = db
    .prepare(
      `SELECT
         pl.label,
         COUNT(*) AS count,
         AVG(pl.confidence) AS avg_confidence,
         MAX(pl.confidence) AS max_confidence
       FROM photo_labels pl
       ${joinSql}
       ${whereSql}
       GROUP BY pl.label
       HAVING COUNT(*) >= ?
       ORDER BY count DESC, avg_confidence DESC, pl.label ASC
       LIMIT ?`
    )
    .all<LabelCountRow>(...params, minCount, limit);

  return {
    total_distinct: Number(totalRow?.cnt ?? 0),
    labels: rows.map((r) => ({
      label: r.label,
      count: Number(r.count),
      avg_confidence: Math.round(Number(r.avg_confidence) * 1000) / 1000,
      max_confidence: Math.round(Number(r.max_confidence) * 1000) / 1000,
    })),
  };
}

export interface LibraryOverviewStats {
  counts: LibraryCounts;
  rejects: number;
  unflagged: number;
  date_range: { first: string | null; last: string | null };
  by_rating: Record<string, number>;
  trips: TripRow[];
  top_cameras: Array<{ camera: string; count: number }>;
  top_lenses: Array<{ lens: string; count: number }>;
  busiest_months: Array<{ month: string; count: number }>;
  top_labels: Array<{ label: string; count: number }>;
  total_distinct_labels: number;
  collections: CollectionSummary[];
}

export function getLibraryOverviewStats(db: DbHandle): LibraryOverviewStats {
  const counts = getLibraryCounts(db);

  const cullRow = db
    .prepare(
      `SELECT
         SUM(CASE WHEN pick = 'reject' THEN 1 ELSE 0 END) AS rejects,
         SUM(CASE WHEN pick = '' THEN 1 ELSE 0 END) AS unflagged,
         MIN(taken_at) AS first_date,
         MAX(taken_at) AS last_date
       FROM photos`
    )
    .get<{
      rejects: number | null;
      unflagged: number | null;
      first_date: string | null;
      last_date: string | null;
    }>();

  const ratingRows = db
    .prepare("SELECT rating, COUNT(*) AS cnt FROM photos GROUP BY rating ORDER BY rating DESC")
    .all<{ rating: number; cnt: number }>();
  const byRating: Record<string, number> = {};
  for (const r of ratingRows) {
    if (Number(r.cnt) > 0) {
      byRating[String(r.rating)] = Number(r.cnt);
    }
  }

  const trips = listTrips(db, "newest");

  const topCameras = db
    .prepare(
      `SELECT camera, COUNT(*) AS count
       FROM photos
       WHERE camera IS NOT NULL AND camera != ''
       GROUP BY camera
       ORDER BY count DESC, camera ASC
       LIMIT 5`
    )
    .all<{ camera: string; count: number }>()
    .map((r) => ({ camera: r.camera, count: Number(r.count) }));

  const topLenses = db
    .prepare(
      `SELECT lens, COUNT(*) AS count
       FROM photos
       WHERE lens IS NOT NULL AND lens != ''
       GROUP BY lens
       ORDER BY count DESC, lens ASC
       LIMIT 6`
    )
    .all<{ lens: string; count: number }>()
    .map((r) => ({ lens: r.lens, count: Number(r.count) }));

  const busiestMonths = db
    .prepare(
      `SELECT SUBSTR(taken_at, 1, 7) AS month, COUNT(*) AS count
       FROM photos
       WHERE taken_at IS NOT NULL AND LENGTH(taken_at) >= 7
       GROUP BY month
       ORDER BY count DESC, month DESC
       LIMIT 6`
    )
    .all<{ month: string; count: number }>()
    .map((r) => ({ month: r.month, count: Number(r.count) }));

  const labelSummary = listLabels(db, { limit: 15 });
  const collections = listCollections(db);

  return {
    counts,
    rejects: Number(cullRow?.rejects ?? 0),
    unflagged: Number(cullRow?.unflagged ?? 0),
    date_range: {
      first: cullRow?.first_date ? cullRow.first_date.slice(0, 10) : null,
      last: cullRow?.last_date ? cullRow.last_date.slice(0, 10) : null,
    },
    by_rating: byRating,
    trips,
    top_cameras: topCameras,
    top_lenses: topLenses,
    busiest_months: busiestMonths,
    top_labels: labelSummary.labels.map((l) => ({ label: l.label, count: l.count })),
    total_distinct_labels: labelSummary.total_distinct,
    collections,
  };
}

export function listCollections(db: DbHandle): CollectionSummary[] {
  const rows = db
    .prepare(
      `SELECT c.slug, c.name, c.created_at, c.created_by, COUNT(ci.photo_id) AS count
       FROM collections c
       LEFT JOIN collection_items ci ON ci.slug = c.slug
       GROUP BY c.slug
       ORDER BY c.created_at DESC, c.name ASC`
    )
    .all<CollectionSummary>();
  return rows.map((r) => ({ ...r, count: Number(r.count) }));
}

export function findCollection(
  db: DbHandle,
  nameOrSlug: string
): { slug: string; name: string; created_at: number; created_by: string } | undefined {
  return db
    .prepare(
      "SELECT slug, name, created_at, created_by FROM collections WHERE slug = ? OR LOWER(name) = LOWER(?) LIMIT 1"
    )
    .get(nameOrSlug.trim(), nameOrSlug.trim());
}

export function getCollectionsForPhoto(db: DbHandle, photoId: string): string[] {
  return db
    .prepare("SELECT slug FROM collection_items WHERE photo_id = ? ORDER BY slug ASC")
    .all<{ slug: string }>(photoId)
    .map((r) => r.slug);
}

export function getCollectionPhotoIds(db: DbHandle, slug: string): string[] {
  return db
    .prepare("SELECT photo_id FROM collection_items WHERE slug = ? ORDER BY added_at ASC")
    .all<{ photo_id: string }>(slug)
    .map((r) => r.photo_id);
}

export function createCollection(
  db: DbHandle,
  name: string,
  by: string,
  nowMs: number,
  explicitSlug?: string
): { slug: string; name: string; created: boolean } {
  const trimmed = name.trim();
  const existing = findCollection(db, trimmed);
  if (existing) {
    return { slug: existing.slug, name: existing.name, created: false };
  }
  const baseSlug = explicitSlug || slugify(trimmed);
  let slug = baseSlug;
  let i = 2;
  while (db.prepare("SELECT 1 FROM collections WHERE slug = ?").get(slug)) {
    slug = `${baseSlug}-${i++}`;
  }
  db.prepare(
    "INSERT INTO collections (slug, name, created_at, created_by) VALUES (?, ?, ?, ?)"
  ).run(slug, trimmed, nowMs, by);
  return { slug, name: trimmed, created: true };
}

export function addItemsToCollection(
  db: DbHandle,
  slug: string,
  photoIds: string[],
  by: string,
  nowMs: number
): string[] {
  const added: string[] = [];
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO collection_items (slug, photo_id, added_at, added_by) VALUES (?, ?, ?, ?)"
  );
  db.transaction(() => {
    for (const id of photoIds) {
      const res = stmt.run(slug, id, nowMs, by);
      if (res.changes > 0) added.push(id);
    }
  });
  return added;
}

export function removeItemsFromCollection(
  db: DbHandle,
  slug: string,
  photoIds: string[]
): string[] {
  const removed: string[] = [];
  const stmt = db.prepare("DELETE FROM collection_items WHERE slug = ? AND photo_id = ?");
  db.transaction(() => {
    for (const id of photoIds) {
      const res = stmt.run(slug, id);
      if (res.changes > 0) removed.push(id);
    }
  });
  return removed;
}

export function deleteCollection(db: DbHandle, slug: string): boolean {
  const res = db.prepare("DELETE FROM collections WHERE slug = ?").run(slug);
  return res.changes > 0;
}

export function recordHistory(
  db: DbHandle,
  entry: {
    created_at: number;
    by: string;
    action: string;
    ids: string[];
    summary: string;
    snapshots: unknown;
  }
): number {
  const res = db
    .prepare(
      `INSERT INTO history (created_at, by, action, ids_json, summary, snapshots_json, undone)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      entry.created_at,
      entry.by,
      entry.action,
      JSON.stringify(entry.ids),
      entry.summary,
      JSON.stringify(entry.snapshots)
    );
  return res.lastInsertRowid;
}

export function listHistory(db: DbHandle, limit = 20): HistoryRow[] {
  const clamped = Math.max(1, Math.min(100, limit));
  return db
    .prepare("SELECT * FROM history ORDER BY action_id DESC LIMIT ?")
    .all<HistoryRow>(clamped);
}

export function getHistoryAction(db: DbHandle, actionId: number): HistoryRow | undefined {
  return db.prepare("SELECT * FROM history WHERE action_id = ?").get<HistoryRow>(actionId);
}

export function getLatestUndoableAction(db: DbHandle): HistoryRow | undefined {
  return db
    .prepare("SELECT * FROM history WHERE undone = 0 ORDER BY action_id DESC LIMIT 1")
    .get<HistoryRow>();
}

export function markHistoryUndone(db: DbHandle, actionId: number): void {
  db.prepare("UPDATE history SET undone = 1 WHERE action_id = ?").run(actionId);
}

export function getIndexState<T>(db: DbHandle, key: string): T | null {
  const row = db
    .prepare("SELECT value_json FROM index_state WHERE key = ?")
    .get<{ value_json: string }>(key);
  if (!row) return null;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

export function setIndexState(db: DbHandle, key: string, value: unknown): void {
  db.prepare("INSERT OR REPLACE INTO index_state (key, value_json) VALUES (?, ?)").run(
    key,
    JSON.stringify(value)
  );
}
