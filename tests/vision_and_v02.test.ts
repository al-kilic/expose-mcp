import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/driver.js";
import { rebuildPhotosFts, savePhotoLabelsBatch, searchPhotos } from "../src/db/queries.js";
import { initSchema } from "../src/db/schema.js";
import { renderContactGrid } from "../src/media/grid.js";
import {
  checkVisionAvailability,
  clearVisionAvailabilityCache,
  resolveVisionBinaryPath,
} from "../src/media/vision.js";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace, REAL_LIBRARY_DIR } from "./helpers/mcp_client.js";

const HAS_MACOS_VISION_BIN =
  process.platform === "darwin" && Boolean(resolveVisionBinaryPath());
const HAS_REAL_LIBRARY_ON_MACOS =
  HAS_MACOS_VISION_BIN && Boolean(REAL_LIBRARY_DIR && fs.existsSync(REAL_LIBRARY_DIR));

describe("v0.2.0: Apple Vision labels, content search, library_overview, and grid_preview layout", () => {
  const tempDirs: string[] = [];
  const origVisionBin = process.env.EXPOSE_VISION_BIN;
  const origVisionDisable = process.env.EXPOSE_VISION_DISABLE;

  afterEach(async () => {
    if (origVisionBin === undefined) delete process.env.EXPOSE_VISION_BIN;
    else process.env.EXPOSE_VISION_BIN = origVisionBin;
    if (origVisionDisable === undefined) delete process.env.EXPOSE_VISION_DISABLE;
    else process.env.EXPOSE_VISION_DISABLE = origVisionDisable;
    clearVisionAvailabilityCache();

    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("supports content search (single, multi-term, combined filters, plural, FTS) and list_labels", async () => {
    const work = await makeTempWorkspace("expose-content-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(path.join(libDir, "17 Patagonia"), { recursive: true });
    await fsp.mkdir(path.join(libDir, "18 Beach"), { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "17 Patagonia", "P1.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "portrait.ARW"), path.join(libDir, "17 Patagonia", "P2.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "18 Beach", "B1.jpg"));

    // Disable Vision binary during indexing so we can seed deterministic synthetic labels
    process.env.EXPOSE_VISION_DISABLE = "1";
    clearVisionAvailabilityCache();

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      exposePort: 65432,
    });

    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      savePhotoLabelsBatch(
        h.runtime.db,
        [
          {
            photoId: "17 Patagonia/P1.ARW",
            thumbKey: "t1",
            labels: [
              { label: "mountain", confidence: 0.91 },
              { label: "snow", confidence: 0.72 },
              { label: "blue_sky", confidence: 0.65 },
            ],
          },
          {
            photoId: "17 Patagonia/P2.ARW",
            thumbKey: "t2",
            labels: [
              { label: "mountain_range", confidence: 0.96 },
              { label: "sunset", confidence: 0.84 },
            ],
          },
          {
            photoId: "18 Beach/B1.jpg",
            thumbKey: "t3",
            labels: [
              { label: "dog", confidence: 0.88 },
              { label: "beach", confidence: 0.92 },
              { label: "sunset", confidence: 0.55 },
            ],
          },
        ],
        Date.now()
      );
      rebuildPhotosFts(h.runtime.db);

      // Single content term ordered by confidence descending (0.96 mountain_range before 0.91 mountain)
      const m = await h.callToolJson<{
        total: number;
        sort: string;
        photos: Array<{
          id: string;
          content_confidence: number;
          matched_labels: Array<{ label: string; confidence: number }>;
        }>;
      }>("search_photos", { content: "mountain" });
      expect(m.isError).toBe(false);
      expect(m.data.sort).toBe("confidence");
      expect(m.data.total).toBe(2);
      expect(m.data.photos.map((p) => p.id)).toEqual([
        "17 Patagonia/P2.ARW",
        "17 Patagonia/P1.ARW",
      ]);
      expect(m.data.photos[0].content_confidence).toBe(0.96);
      expect(m.data.photos[0].matched_labels[0].label).toBe("mountain_range");

      // Plural term "mountains" also matches
      const mPlural = await h.callToolJson<{ total: number }>("search_photos", {
        content: "mountains",
      });
      expect(mPlural.data.total).toBe(2);

      // Multi-term comma-separated content (AND semantics + avg confidence)
      const dogBeach = await h.callToolJson<{
        total: number;
        photos: Array<{ id: string; content_confidence: number }>;
      }>("search_photos", { content: "dog, beach" });
      expect(dogBeach.data.total).toBe(1);
      expect(dogBeach.data.photos[0].id).toBe("18 Beach/B1.jpg");
      expect(dogBeach.data.photos[0].content_confidence).toBeCloseTo(0.9, 3);

      // Combinable with trip and orientation filters
      const filtered = await h.callToolJson<{
        total: number;
        photos: Array<{ id: string }>;
      }>("search_photos", {
        content: "sunset",
        trip: "17 Patagonia",
        orientation: "portrait",
      });
      expect(filtered.data.total).toBe(1);
      expect(filtered.data.photos[0].id).toBe("17 Patagonia/P2.ARW");

      // FTS q also finds content labels (including underscore-normalized labels like "blue sky")
      const ftsHit = await h.callToolJson<{ total: number; photos: Array<{ id: string }> }>(
        "search_photos",
        { q: "blue sky" }
      );
      expect(ftsHit.data.total).toBe(1);
      expect(ftsHit.data.photos[0].id).toBe("17 Patagonia/P1.ARW");

      // list_labels returns vocabulary sorted by count and supports trip scoping
      const allLabels = await h.callToolJson<{
        total_distinct: number;
        labels: Array<{ label: string; count: number }>;
      }>("list_labels");
      expect(allLabels.isError).toBe(false);
      expect(allLabels.data.total_distinct).toBe(7);
      expect(allLabels.data.labels[0]).toMatchObject({ label: "sunset", count: 2 });

      const beachLabels = await h.callToolJson<{
        labels: Array<{ label: string; count: number }>;
      }>("list_labels", { trip: "18 Beach" });
      expect(beachLabels.data.labels.map((l) => l.label).sort()).toEqual([
        "beach",
        "dog",
        "sunset",
      ]);

      // get_photo includes content_labels
      const detail = await h.callToolJson<{
        content_labels: Array<{ label: string; confidence: number }>;
      }>("get_photo", { id: "18 Beach/B1.jpg" });
      expect(detail.data.content_labels.length).toBe(3);
      expect(detail.data.content_labels[0].label).toBe("beach");
    } finally {
      await h.close();
    }
  });

  it("degrades gracefully on non-macOS and when Vision binary is missing or blocked", async () => {
    const linuxAvail = await checkVisionAvailability({ platform: "linux", forceRecheck: true });
    expect(linuxAvail.available).toBe(false);
    expect(linuxAvail.supportedPlatform).toBe(false);
    expect(linuxAvail.reason).toContain("macOS");

    const winAvail = await checkVisionAvailability({ platform: "win32", forceRecheck: true });
    expect(winAvail.available).toBe(false);
    expect(winAvail.supportedPlatform).toBe(false);

    const work = await makeTempWorkspace("expose-degrade-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "a.jpg"));

    process.env.EXPOSE_VISION_BIN = path.join(work, "does-not-exist-vision-labels");
    clearVisionAvailabilityCache();

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      exposePort: 65433,
    });

    try {
      const idx = await h.callToolJson<{
        state: string;
        vision_available: boolean;
        vision_note?: string;
        thumbs_made: number;
      }>("index_library", { wait_seconds: 15 });
      expect(idx.isError).toBe(false);
      expect(idx.data.state).toBe("done");
      expect(idx.data.thumbs_made).toBe(1);
      expect(idx.data.vision_available).toBe(false);
      expect(idx.data.vision_note).toBeTruthy();

      const status = await h.callToolJson<{
        vision: { available: boolean; reason?: string };
      }>("library_status");
      expect(status.data.vision.available).toBe(false);
      expect(status.data.vision.reason).toContain(
        process.platform === "darwin" ? "missing" : "macOS"
      );

      const labels = await h.callToolJson<{
        vision_available: boolean;
        labels: unknown[];
        note?: string;
      }>("list_labels");
      expect(labels.isError).toBe(false);
      expect(labels.data.vision_available).toBe(false);
      expect(labels.data.labels).toEqual([]);
      expect(labels.data.note).toBeTruthy();

      const search = await h.callToolJson<{
        total: number;
        content_search_available: boolean;
        content_search_note?: string;
      }>("search_photos", { content: "mountain" });
      expect(search.isError).toBe(false);
      expect(search.data.total).toBe(0);
      expect(search.data.content_search_available).toBe(false);
      expect(search.data.content_search_note).toBeTruthy();
    } finally {
      await h.close();
    }
  });

  it("migrates a v1 photos_fts table to v2 with labels column", async () => {
    const work = await makeTempWorkspace("expose-migrate-");
    tempDirs.push(work);
    const db = await openDatabase(work);
    try {
      // Simulate a v1 database with old photos_fts (no labels column)
      db.exec(`
        CREATE TABLE roots (root_id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, volume_path TEXT, last_seen_at INTEGER, last_sync_at INTEGER);
        CREATE TABLE photos (
          id TEXT PRIMARY KEY, root_id TEXT NOT NULL, rel_path TEXT NOT NULL, folder TEXT NOT NULL,
          file_name TEXT NOT NULL, ext TEXT NOT NULL, kind TEXT NOT NULL, size_bytes INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL, xmp_mtime_ms INTEGER, taken_at TEXT, camera TEXT, lens TEXT,
          focal_mm REAL, focal_35mm REAL, iso INTEGER, shutter_s REAL, aperture REAL, width INTEGER,
          height INTEGER, orient INTEGER DEFAULT 1, orientation TEXT, gps_lat REAL, gps_lon REAL,
          duration_s REAL, fps REAL, rating INTEGER NOT NULL DEFAULT 0, pick TEXT NOT NULL DEFAULT '',
          label TEXT NOT NULL DEFAULT '', trip_id TEXT, thumb_key TEXT, thumb_w INTEGER, thumb_h INTEGER,
          parse_status TEXT NOT NULL DEFAULT 'ok', parse_error TEXT
        );
        CREATE TABLE trips (trip_id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL, first_date TEXT, last_date TEXT, photo_count INTEGER NOT NULL DEFAULT 0, video_count INTEGER NOT NULL DEFAULT 0);
      `);
      if (db.hasFts5) {
        db.exec(`
          CREATE VIRTUAL TABLE photos_fts USING fts5(
            id UNINDEXED, file_name, folder, trip_name, camera, lens,
            tokenize = 'unicode61 remove_diacritics 2'
          );
        `);
      }

      initSchema(db);

      if (db.hasFts5) {
        const cols = db.prepare("PRAGMA table_info(photos_fts)").all<{ name: string }>();
        expect(cols.some((c) => c.name === "labels")).toBe(true);
      }

      // Verify search works cleanly on migrated DB
      const res = searchPhotos(db, { content: "mountain" });
      expect(res.total).toBe(0);
    } finally {
      db.close();
    }
  });

  it("renders grid_preview labels strictly below portrait image areas without overlapping", async () => {
    // Portrait image (256x384): top half green, bottom half bright red
    const w = 256;
    const h = 384;
    const raw = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      const isBottom = y >= h / 2;
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 3;
        raw[idx] = isBottom ? 245 : 20;
        raw[idx + 1] = isBottom ? 20 : 230;
        raw[idx + 2] = 20;
      }
    }
    const portraitJpeg = await sharp(raw, { raw: { width: w, height: h, channels: 3 } })
      .jpeg({ quality: 95 })
      .toBuffer();

    const tiles = [1, 2, 3, 4].map((slot) => ({
      slot,
      id: `01 Alps/IMG_000${slot}.ARW`,
      fileName: `IMG_000${slot}_very_long_portrait_filename.ARW`,
      rating: 4,
      pick: "pick",
      jpegBytes: portraitJpeg,
    }));

    for (const aspect of ["original", "square", "4:5"] as const) {
      const rendered = await renderContactGrid(tiles, aspect, true);
      expect(rendered.width).toBeLessThanOrEqual(1200);
      expect(rendered.height).toBeLessThanOrEqual(1200);
      expect(rendered.footerHeight).toBe(28);
      expect(rendered.tileHeight).toBe(rendered.imageHeight + rendered.footerHeight);

      const { data, info } = await sharp(rendered.jpeg).raw().toBuffer({ resolveWithObject: true });
      const pixelAt = (x: number, y: number) => {
        const idx = (y * info.width + x) * info.channels;
        return { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
      };

      const pad = 12;
      // 1. Very bottom of the first portrait tile's image area must remain bright red (unobstructed!)
      const bottomImgX = pad + Math.floor(rendered.tileWidth / 2);
      const bottomImgY = pad + rendered.imageHeight - 4;
      const bottomPixel = pixelAt(bottomImgX, bottomImgY);
      expect(bottomPixel.r, `aspect=${aspect} bottom image pixel should stay bright red`).toBeGreaterThan(170);
      expect(bottomPixel.g).toBeLessThan(80);
      expect(bottomPixel.b).toBeLessThan(80);

      // 2. Inside the dedicated footer bar strictly below imageHeight (far right margin of tile 1)
      const footerX = pad + rendered.tileWidth - 4;
      const footerY = pad + rendered.imageHeight + Math.floor(rendered.footerHeight / 2);
      const footerPixel = pixelAt(footerX, footerY);
      expect(footerPixel.r, `aspect=${aspect} footer background should be dark`).toBeLessThan(60);
      expect(footerPixel.g).toBeLessThan(60);
      expect(footerPixel.b).toBeLessThan(60);
    }
  });

  it("returns compact library_overview under 1,500 tokens on synthetic fixtures", async () => {
    const work = await makeTempWorkspace("expose-overview-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(path.join(libDir, "01 Mountains"), { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "01 Mountains", "M1.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "portrait.ARW"), path.join(libDir, "01 Mountains", "M2.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "01 Mountains", "M3.jpg"));

    process.env.EXPOSE_VISION_DISABLE = "1";
    clearVisionAvailabilityCache();

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: false,
      exposePort: 65435,
    });

    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });
      const overview = await h.callToolJson<{
        library: { total: number; thumbs_ready: number };
        trips: Array<{ name: string; photos: number }>;
        top_cameras: Array<{ camera: string; count: number }>;
        top_lenses: Array<{ lens: string; count: number }>;
        busiest_months: Array<{ month: string; count: number }>;
        suggested_questions: string[];
      }>("library_overview");
      expect(overview.isError).toBe(false);
      expect(overview.data.library.total).toBe(3);
      expect(overview.data.library.thumbs_ready).toBe(3);
      expect(overview.data.trips.some((t) => t.name === "Mountains")).toBe(true);
      expect(overview.data.top_cameras.length).toBeGreaterThan(0);
      expect(overview.data.top_lenses.length).toBeGreaterThan(0);
      expect(overview.data.busiest_months.length).toBeGreaterThan(0);
      expect(overview.data.suggested_questions.length).toBeGreaterThanOrEqual(2);

      const approxTokens = Math.ceil(overview.rawText.length / 4);
      expect(approxTokens).toBeLessThan(1500);
    } finally {
      await h.close();
    }
  });

  it.skipIf(!HAS_MACOS_VISION_BIN)(
    "runs live macOS Apple Vision labelling incrementally and resumable on synthetic fixtures",
    async () => {
      const work = await makeTempWorkspace("expose-vision-synth-");
      tempDirs.push(work);
      const libDir = path.join(work, "lib");
      const dataDir = path.join(work, "data");
      await fsp.mkdir(path.join(libDir, "01 Studio"), { recursive: true });
      await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "01 Studio", "S1.ARW"));
      await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "01 Studio", "S2.jpg"));

      const h = await createTestHarness({
        libraryFolder: libDir,
        dataDir,
        allowChanges: false,
        exposePort: 65436,
      });

      try {
        const idx1 = await h.callToolJson<{
          state: string;
          thumbs_made: number;
          labels_done: number;
          labels_remaining: number;
          vision_available: boolean;
        }>("index_library", { wait_seconds: 25 });
        expect(idx1.isError).toBe(false);
        expect(idx1.data.state).toBe("done");
        expect(idx1.data.vision_available).toBe(true);
        expect(idx1.data.thumbs_made).toBe(2);
        expect(idx1.data.labels_done).toBe(2);
        expect(idx1.data.labels_remaining).toBe(0);

        // Incremental re-index must not re-label already processed photos
        const idx2 = await h.callToolJson<{ labels_done: number; labels_remaining: number }>(
          "index_library",
          { wait_seconds: 15 }
        );
        expect(idx2.data.labels_done).toBe(0);
        expect(idx2.data.labels_remaining).toBe(0);

        // Resumability: clear 1 row from photo_vision_done -> re-labels only that 1 photo
        h.runtime.db.exec(
          "DELETE FROM photo_vision_done WHERE photo_id IN (SELECT photo_id FROM photo_vision_done LIMIT 1)"
        );
        const idx3 = await h.callToolJson<{ labels_done: number; labels_remaining: number }>(
          "index_library",
          { wait_seconds: 15 }
        );
        expect(idx3.data.labels_done).toBe(1);
        expect(idx3.data.labels_remaining).toBe(0);
      } finally {
        await h.close();
      }
    }
  );

  it.skipIf(!HAS_REAL_LIBRARY_ON_MACOS)(
    "indexes, labels with Apple Vision, and summarizes an opt-in real library (EXPOSE_REAL_LIBRARY)",
    async () => {
      const work = await makeTempWorkspace("expose-vision-live-");
      tempDirs.push(work);
      const dataDir = path.join(work, "data");

      const h = await createTestHarness({
        libraryFolder: REAL_LIBRARY_DIR!,
        dataDir,
        allowChanges: false,
        exposePort: 65434,
      });

      try {
        const idx1 = await h.callToolJson<{
          state: string;
          thumbs_made: number;
          labels_done: number;
          labels_remaining: number;
          vision_available: boolean;
        }>("index_library", { wait_seconds: 25 });
        expect(idx1.isError).toBe(false);
        expect(idx1.data.vision_available).toBe(true);
        expect(idx1.data.thumbs_made).toBeGreaterThan(0);

        if (idx1.data.state === "done") {
          expect(idx1.data.labels_done).toBe(idx1.data.thumbs_made);
          expect(idx1.data.labels_remaining).toBe(0);

          const idx2 = await h.callToolJson<{ labels_done: number; labels_remaining: number }>(
            "index_library",
            { wait_seconds: 15 }
          );
          expect(idx2.data.labels_done).toBe(0);
          expect(idx2.data.labels_remaining).toBe(0);
        }

        const labels = await h.callToolJson<{
          vision_available: boolean;
          labels: Array<{ label: string; count: number }>;
        }>("list_labels", { limit: 30 });
        expect(labels.data.vision_available).toBe(true);
        expect(labels.data.labels.length).toBeGreaterThan(0);

        const topLabel = labels.data.labels[0].label;
        const hits = await h.callToolJson<{
          total: number;
          photos: Array<{ id: string; content_confidence: number }>;
        }>("search_photos", { content: topLabel, limit: 20 });
        expect(hits.data.total).toBeGreaterThan(0);
        for (let i = 1; i < hits.data.photos.length; i++) {
          expect(hits.data.photos[i - 1].content_confidence).toBeGreaterThanOrEqual(
            hits.data.photos[i].content_confidence
          );
        }

        const overview = await h.callToolJson<{
          library: { total: number; labeled_photos: number };
          suggested_questions: string[];
        }>("library_overview");
        expect(overview.isError).toBe(false);
        expect(overview.data.library.total).toBeGreaterThan(0);
        expect(overview.data.library.labeled_photos).toBeGreaterThan(0);
        expect(overview.data.suggested_questions.length).toBeGreaterThanOrEqual(1);

        const approxTokens = Math.ceil(overview.rawText.length / 4);
        expect(approxTokens).toBeLessThan(1500);
      } finally {
        await h.close();
      }
    }
  );
});
