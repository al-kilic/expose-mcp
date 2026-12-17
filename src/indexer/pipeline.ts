import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { DbHandle } from "../db/driver.js";
import {
  applyTripsAndRebuildFts,
  clearPhotoLabelsForIds,
  deletePhotosByIds,
  getAllPhotosForRoot,
  getExistingPhotoSigs,
  getVisionDoneMap,
  type PhotoRow,
  rebuildPhotosFts,
  savePhotoLabelsBatch,
  updatePhotoThumbsBatch,
  updatePhotoXmpOnly,
  updateRootSync,
  upsertPhotosBatch,
  upsertRoot,
} from "../db/queries.js";
import { generateThumbnail, thumbKeyForId, thumbPathForKey } from "../media/preview.js";
import { extractMediaMetadata } from "../media/raw_meta.js";
import {
  checkVisionAvailability,
  classifyThumbnailsBatch,
  VISION_BATCH_SIZE,
  VISION_MAX_LABELS,
  VISION_MIN_CONFIDENCE,
} from "../media/vision.js";
import {
  assertWritablePathAllowed,
  canonicalizeRoot,
  isRootOnline,
  rootIdForPath,
  volumePathFor,
} from "../safety/paths.js";
import { readXmpFile } from "../xmp/reader.js";
import { scanLibraryRoot, type ScannedFile } from "./scanner.js";
import { detectTrips } from "./trips.js";

export interface IndexingProgress {
  running: boolean;
  phase: "idle" | "scan" | "metadata" | "thumbs" | "labels" | "done" | "error";
  done: number;
  total: number;
  started_at: number | null;
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  thumbs_made: number;
  thumbs_remaining: number;
  labels_done: number;
  labels_remaining: number;
  labels_elapsed_ms: number;
  vision_available: boolean;
  vision_note: string;
  elapsed_ms: number;
  last_error: string | null;
  note: string;
}

export interface IndexRunResult {
  state: "done" | "running" | "offline" | "locked";
  phase: string;
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  thumbs_made: number;
  thumbs_remaining: number;
  labels_done: number;
  labels_remaining: number;
  labels_elapsed_ms: number;
  vision_available: boolean;
  vision_note?: string;
  elapsed_ms: number;
  note: string;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const count = Math.min(concurrency, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class LibraryIndexer {
  private readonly db: DbHandle;
  private readonly config: AppConfig;
  private readonly canonicalRoot: string;
  private readonly rootId: string;
  private readonly lockPath: string;
  private activePromise: Promise<void> | null = null;
  private progress: IndexingProgress = {
    running: false,
    phase: "idle",
    done: 0,
    total: 0,
    started_at: null,
    scanned: 0,
    added: 0,
    updated: 0,
    removed: 0,
    thumbs_made: 0,
    thumbs_remaining: 0,
    labels_done: 0,
    labels_remaining: 0,
    labels_elapsed_ms: 0,
    vision_available: process.platform === "darwin",
    vision_note: "",
    elapsed_ms: 0,
    last_error: null,
    note: "",
  };

  constructor(db: DbHandle, config: AppConfig) {
    this.db = db;
    this.config = config;
    this.canonicalRoot = canonicalizeRoot(config.libraryFolder);
    this.rootId = rootIdForPath(this.canonicalRoot);
    this.lockPath = path.join(config.dataDir, "index.lock");

    // Ensure root record exists in DB even if currently offline
    upsertRoot(
      this.db,
      this.rootId,
      this.canonicalRoot,
      volumePathFor(this.canonicalRoot),
      Date.now()
    );
  }

  getRootId(): string {
    return this.rootId;
  }

  getCanonicalRoot(): string {
    return this.canonicalRoot;
  }

  getProgress(): IndexingProgress {
    return {
      ...this.progress,
      elapsed_ms:
        this.progress.running && this.progress.started_at
          ? Date.now() - this.progress.started_at
          : this.progress.elapsed_ms,
    };
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  private async acquireExternalLock(): Promise<boolean> {
    assertWritablePathAllowed(this.lockPath, this.config.dataDir);
    await fsp.mkdir(this.config.dataDir, { recursive: true });

    try {
      const raw = await fsp.readFile(this.lockPath, "utf8");
      const pid = Number.parseInt(raw.trim(), 10);
      if (pid && pid !== process.pid && isProcessAlive(pid)) {
        return false;
      }
      // Stale lockfile from crashed process
      await fsp.unlink(this.lockPath).catch(() => {});
    } catch {
      // Lock file does not exist
    }

    try {
      const fh = await fsp.open(this.lockPath, "wx");
      try {
        await fh.writeFile(String(process.pid), "utf8");
      } finally {
        await fh.close();
      }
      return true;
    } catch {
      return false;
    }
  }

  private async releaseExternalLock(): Promise<void> {
    try {
      const raw = await fsp.readFile(this.lockPath, "utf8");
      if (Number.parseInt(raw.trim(), 10) === process.pid) {
        assertWritablePathAllowed(this.lockPath, this.config.dataDir);
        await fsp.unlink(this.lockPath).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  async indexLibrary(options: {
    trip?: string;
    full?: boolean;
    waitSeconds?: number;
  } = {}): Promise<IndexRunResult> {
    const waitSeconds = Math.max(0, Math.min(25, options.waitSeconds ?? 10));

    if (!(await isRootOnline(this.canonicalRoot))) {
      return {
        state: "offline",
        phase: "idle",
        scanned: 0,
        added: 0,
        updated: 0,
        removed: 0,
        thumbs_made: 0,
        thumbs_remaining: 0,
        labels_done: 0,
        labels_remaining: 0,
        labels_elapsed_ms: 0,
        vision_available: this.progress.vision_available,
        elapsed_ms: 0,
        note: `Library folder is offline or unreachable: ${this.canonicalRoot}. Reconnect the drive and try again.`,
      };
    }

    if (!this.activePromise) {
      const acquired = await this.acquireExternalLock();
      if (!acquired) {
        return {
          state: "locked",
          phase: "running",
          scanned: 0,
          added: 0,
          updated: 0,
          removed: 0,
          thumbs_made: 0,
          thumbs_remaining: 0,
          labels_done: 0,
          labels_remaining: 0,
          labels_elapsed_ms: 0,
          vision_available: this.progress.vision_available,
          elapsed_ms: 0,
          note: "Another expose-mcp process is currently indexing this library. Check library_status shortly.",
        };
      }

      this.activePromise = this.runIndexing(options).finally(async () => {
        await this.releaseExternalLock();
        this.activePromise = null;
      });
    }

    if (waitSeconds === 0) {
      return this.formatResult();
    }

    await Promise.race([
      this.activePromise,
      new Promise<void>((resolve) => setTimeout(resolve, waitSeconds * 1000)),
    ]);

    return this.formatResult();
  }

  private formatResult(): IndexRunResult {
    const p = this.getProgress();
    const res: IndexRunResult = {
      state: p.running ? "running" : "done",
      phase: p.phase,
      scanned: p.scanned,
      added: p.added,
      updated: p.updated,
      removed: p.removed,
      thumbs_made: p.thumbs_made,
      thumbs_remaining: p.thumbs_remaining,
      labels_done: p.labels_done,
      labels_remaining: p.labels_remaining,
      labels_elapsed_ms: p.labels_elapsed_ms,
      vision_available: p.vision_available,
      elapsed_ms: p.elapsed_ms,
      note: p.note,
    };
    if (p.vision_note) {
      res.vision_note = p.vision_note;
    }
    return res;
  }

  private async runIndexing(options: { trip?: string; full?: boolean }): Promise<void> {
    const startedAt = Date.now();
    this.progress = {
      running: true,
      phase: "scan",
      done: 0,
      total: 0,
      started_at: startedAt,
      scanned: 0,
      added: 0,
      updated: 0,
      removed: 0,
      thumbs_made: 0,
      thumbs_remaining: 0,
      labels_done: 0,
      labels_remaining: 0,
      labels_elapsed_ms: 0,
      vision_available: process.platform === "darwin",
      vision_note: "",
      elapsed_ms: 0,
      last_error: null,
      note: "Scanning library folder...",
    };

    try {
      const scan = await scanLibraryRoot(this.canonicalRoot, {
        maxFiles: this.config.maxFiles,
        softFileWarning: this.config.softFileWarning,
        tripFilter: options.trip,
      });

      if (scan.abortedOffline) {
        this.progress.running = false;
        this.progress.phase = "error";
        this.progress.elapsed_ms = Date.now() - startedAt;
        this.progress.last_error = "Library drive went offline during scan";
        this.progress.note = "Drive disconnected mid-scan; existing index was preserved.";
        return;
      }

      this.progress.scanned = scan.files.length;
      const existing = getExistingPhotoSigs(this.db, this.rootId);
      const seenIds = new Set<string>();

      const toParse: ScannedFile[] = [];
      const xmpOnlyUpdates: ScannedFile[] = [];
      const changedContentIds: string[] = [];

      for (const f of scan.files) {
        seenIds.add(f.id);
        const prev = existing.get(f.id);
        if (!prev) {
          toParse.push(f);
          continue;
        }
        if (options.full || prev.size_bytes !== f.sizeBytes || prev.mtime_ms !== f.mtimeMs) {
          toParse.push(f);
          if (prev.size_bytes !== f.sizeBytes || prev.mtime_ms !== f.mtimeMs) {
            changedContentIds.push(f.id);
          }
          continue;
        }
        if (prev.xmp_mtime_ms !== f.xmpMtimeMs) {
          xmpOnlyUpdates.push(f);
        }
      }

      if (changedContentIds.length > 0) {
        clearPhotoLabelsForIds(this.db, changedContentIds);
      }

      // Phase 1a: fast XMP-only refreshes
      for (const f of xmpOnlyUpdates) {
        if (f.xmpPath) {
          const xmp = await readXmpFile(f.xmpPath);
          if (xmp && xmp.valid) {
            updatePhotoXmpOnly(
              this.db,
              f.id,
              f.xmpMtimeMs,
              xmp.rating ?? 0,
              xmp.pick ?? "",
              xmp.label ?? ""
            );
          } else {
            // Sidecar unreadable/invalid: keep existing rating/pick, update mtime marker
            const prev = existing.get(f.id)!;
            updatePhotoXmpOnly(this.db, f.id, f.xmpMtimeMs, prev.rating, prev.pick, prev.label);
          }
        } else {
          // Sidecar removed externally
          updatePhotoXmpOnly(this.db, f.id, null, 0, "", "");
        }
        this.progress.updated++;
      }

      // Phase 1b: bounded header metadata extraction (concurrency 12)
      this.progress.phase = "metadata";
      this.progress.total = toParse.length;
      this.progress.done = 0;

      const parsedRows: PhotoRow[] = [];
      const flushBatch = () => {
        if (parsedRows.length === 0) return;
        const batch = parsedRows.splice(0, parsedRows.length);
        upsertPhotosBatch(this.db, batch);
      };

      await runPool(toParse, 12, async (f) => {
        const meta = await extractMediaMetadata(f.absPath, f.ext, f.kind);
        const xmp = f.xmpPath ? await readXmpFile(f.xmpPath) : null;
        const prev = existing.get(f.id);

        const rating =
          xmp && xmp.valid && xmp.rating !== null
            ? xmp.rating
            : meta.rating !== null
              ? meta.rating
              : prev?.rating ?? 0;
        const pick = xmp && xmp.valid && xmp.pick !== null ? xmp.pick : prev?.pick ?? "";
        const label = xmp && xmp.valid && xmp.label !== null ? xmp.label : prev?.label ?? "";

        const row: PhotoRow = {
          id: f.id,
          root_id: this.rootId,
          rel_path: f.relPath,
          folder: f.folder,
          file_name: f.fileName,
          ext: f.ext,
          kind: f.kind,
          size_bytes: f.sizeBytes,
          mtime_ms: f.mtimeMs,
          xmp_mtime_ms: f.xmpMtimeMs,
          taken_at: meta.takenAt,
          camera: meta.camera,
          lens: meta.lens,
          focal_mm: meta.focalMm,
          focal_35mm: meta.focal35mm,
          iso: meta.iso,
          shutter_s: meta.shutterS,
          aperture: meta.aperture,
          width: meta.width,
          height: meta.height,
          orient: meta.orient,
          orientation: meta.orientation,
          gps_lat: meta.gpsLat,
          gps_lon: meta.gpsLon,
          duration_s: meta.durationS,
          fps: meta.fps,
          rating,
          pick,
          label,
          trip_id: null,
          thumb_key: prev && prev.size_bytes === f.sizeBytes && prev.mtime_ms === f.mtimeMs ? prev.thumb_key : null,
          thumb_w: null,
          thumb_h: null,
          parse_status: meta.parseStatus,
          parse_error: meta.parseError,
        };

        parsedRows.push(row);
        if (prev) this.progress.updated++;
        else this.progress.added++;
        this.progress.done++;

        if (parsedRows.length >= 500) {
          flushBatch();
        }
      });
      flushBatch();

      // Incremental deletion guard: only drop rows when scan was clean and drive is still online
      if (scan.failedDirs.length === 0 && !scan.capped && (await isRootOnline(this.canonicalRoot))) {
        const missingIds: string[] = [];
        const tripPrefix = options.trip
          ? `${options.trip.normalize("NFC").toLowerCase()}/`
          : null;
        for (const oldId of existing.keys()) {
          if (seenIds.has(oldId)) continue;
          if (tripPrefix && !oldId.toLowerCase().startsWith(tripPrefix)) continue;
          missingIds.push(oldId);
        }
        if (missingIds.length > 0) {
          this.progress.removed = deletePhotosByIds(this.db, missingIds);
        }
      }

      // Compute trips + rebuild FTS5 immediately after Phase 1 so library is searchable now
      const allPhotos = getAllPhotosForRoot(this.db, this.rootId);
      const { trips, assignments } = detectTrips(allPhotos, this.config.tripGapHours);
      applyTripsAndRebuildFts(this.db, trips, assignments);
      updateRootSync(this.db, this.rootId, Date.now());

      // Phase 2: Generate missing 384px JPEG thumbnails
      const thumbTodo: Array<{ photo: PhotoRow; absPath: string }> = [];
      const scannedById = new Map(scan.files.map((f) => [f.id, f]));

      for (const p of allPhotos) {
        if (p.kind === "video" || p.parse_status === "error") continue;
        const expectedKey = p.thumb_key || thumbKeyForId(p.id);
        const absThumb = thumbPathForKey(this.config.dataDir, "thumbs", expectedKey);
        if (p.thumb_key && fs.existsSync(absThumb)) continue;
        const sf = scannedById.get(p.id);
        if (sf) {
          thumbTodo.push({ photo: p, absPath: sf.absPath });
        }
      }

      this.progress.phase = "thumbs";
      this.progress.total = thumbTodo.length;
      this.progress.done = 0;
      this.progress.thumbs_remaining = thumbTodo.length;

      const thumbBatch: Array<{ id: string; thumb_key: string; thumb_w: number; thumb_h: number }> = [];
      const flushThumbs = () => {
        if (thumbBatch.length === 0) return;
        const batch = thumbBatch.splice(0, thumbBatch.length);
        updatePhotoThumbsBatch(this.db, batch);
      };

      const workers = Math.max(1, Math.min(os.cpus().length, 8));
      await runPool(thumbTodo, workers, async ({ photo, absPath }) => {
        try {
          const gen = await generateThumbnail({
            photoId: photo.id,
            absPath,
            ext: photo.ext,
            kind: photo.kind,
            orient: photo.orient || 1,
            dataDir: this.config.dataDir,
            size: "thumb",
          });
          if (gen) {
            thumbBatch.push({
              id: photo.id,
              thumb_key: gen.thumbKey,
              thumb_w: gen.width,
              thumb_h: gen.height,
            });
            this.progress.thumbs_made++;
            if (thumbBatch.length >= 200) {
              flushThumbs();
            }
          }
        } catch {
          // Never fail indexing on a single bad preview
        } finally {
          this.progress.done++;
          this.progress.thumbs_remaining = Math.max(0, this.progress.thumbs_remaining - 1);
        }
      });
      flushThumbs();

      // Phase 3: Apple Vision content labelling on cached 384px thumbnails (macOS only, incremental)
      const vision = await checkVisionAvailability();
      this.progress.vision_available = vision.available;
      this.progress.vision_note = vision.reason ?? "";

      const refreshedPhotos = getAllPhotosForRoot(this.db, this.rootId);
      const visionDone = getVisionDoneMap(this.db, this.rootId);
      const tripPrefixFilter = options.trip
        ? `${options.trip.normalize("NFC").toLowerCase()}/`
        : null;

      const labelTodo: Array<{ photoId: string; thumbKey: string; thumbPath: string }> = [];
      for (const p of refreshedPhotos) {
        if (p.kind === "video" || !p.thumb_key) continue;
        if (tripPrefixFilter && !p.id.toLowerCase().startsWith(tripPrefixFilter)) continue;
        if (!options.full && visionDone.get(p.id) === p.thumb_key) continue;
        const absThumb = thumbPathForKey(this.config.dataDir, "thumbs", p.thumb_key);
        if (!fs.existsSync(absThumb)) continue;
        labelTodo.push({
          photoId: p.id,
          thumbKey: p.thumb_key,
          thumbPath: absThumb,
        });
      }

      if (vision.available && vision.binaryPath && labelTodo.length > 0) {
        const labelStartMs = Date.now();
        this.progress.phase = "labels";
        this.progress.total = labelTodo.length;
        this.progress.done = 0;
        this.progress.labels_remaining = labelTodo.length;
        this.progress.note = `Labelling ${labelTodo.length} photo thumbnails with Apple Vision...`;

        for (let i = 0; i < labelTodo.length; i += VISION_BATCH_SIZE) {
          const batch = labelTodo.slice(i, i + VISION_BATCH_SIZE);
          try {
            const batchResults = await classifyThumbnailsBatch(
              batch.map((b) => b.thumbPath),
              {
                binaryPath: vision.binaryPath,
                minConfidence: VISION_MIN_CONFIDENCE,
                maxLabels: VISION_MAX_LABELS,
              }
            );
            const toSave: Array<{
              photoId: string;
              thumbKey: string;
              labels: Array<{ label: string; confidence: number }>;
            }> = [];
            for (const item of batch) {
              const res = batchResults.get(item.thumbPath);
              if (res && !res.error) {
                toSave.push({
                  photoId: item.photoId,
                  thumbKey: item.thumbKey,
                  labels: res.labels,
                });
              }
            }
            if (toSave.length > 0) {
              savePhotoLabelsBatch(this.db, toSave, Date.now());
              this.progress.labels_done += toSave.length;
            }
            this.progress.done += batch.length;
            this.progress.labels_remaining = Math.max(
              0,
              this.progress.labels_remaining - batch.length
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.progress.vision_available = false;
            this.progress.vision_note = `Apple Vision labelling stopped early (${msg}). Other index features remain ready.`;
            break;
          }
        }

        this.progress.labels_elapsed_ms = Date.now() - labelStartMs;
        if (this.progress.labels_done > 0) {
          rebuildPhotosFts(this.db);
        }
      } else {
        this.progress.labels_remaining = vision.available ? 0 : labelTodo.length;
      }

      this.progress.running = false;
      this.progress.phase = "done";
      this.progress.elapsed_ms = Date.now() - startedAt;

      const labelSummaryPart = this.progress.labels_done > 0
        ? `, ${this.progress.labels_done} labelled (${this.progress.labels_elapsed_ms} ms)`
        : "";
      const notes: string[] = [
        `Indexed ${this.progress.scanned} files (+${this.progress.added} added, ${this.progress.updated} updated, ${this.progress.removed} removed, ${this.progress.thumbs_made} thumbnails built${labelSummaryPart}) in ${this.progress.elapsed_ms} ms.`,
      ];
      if (this.progress.vision_note) {
        notes.push(this.progress.vision_note);
      }
      if (scan.softWarning) {
        notes.push(`Library exceeds ${this.config.softFileWarning} files.`);
      }
      if (scan.capped) {
        notes.push(`Reached safety cap of ${this.config.maxFiles} files.`);
      }
      if (scan.failedDirs.length > 0) {
        notes.push(`${scan.failedDirs.length} folder(s) could not be read; existing entries kept.`);
      }
      this.progress.note = notes.join(" ");
    } catch (err) {
      this.progress.running = false;
      this.progress.phase = "error";
      this.progress.elapsed_ms = Date.now() - startedAt;
      this.progress.last_error = err instanceof Error ? err.message : String(err);
      this.progress.note = `Indexing failed: ${this.progress.last_error}`;
    }
  }
}
