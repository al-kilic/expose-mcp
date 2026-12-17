import fsp from "node:fs/promises";
import path from "node:path";
import type { DbHandle } from "../db/driver.js";
import {
  addItemsToCollection,
  createCollection,
  deleteCollection,
  getHistoryAction,
  getLatestUndoableAction,
  markHistoryUndone,
  type PickFlag,
  removeItemsFromCollection,
  updatePhotoMarks,
} from "../db/queries.js";
import {
  assertNoSymlinkInChain,
  assertWritablePathAllowed,
  isRootOnline,
} from "../safety/paths.js";
import { atomicWriteXmpFile, sha256Hex, withPathLock } from "./writer.js";

export interface MarkSnapshotItem {
  id: string;
  xmp_path: string | null;
  existed_before: boolean;
  before_rating: number;
  before_pick: PickFlag;
  before_xmp_mtime_ms: number | null;
  before_sha256: string | null;
  before_content: string | null;
  after_sha256: string | null;
}

export interface CollectionSnapshot {
  kind: "collection";
  op: "create" | "add" | "remove" | "delete";
  slug: string;
  name: string;
  created_by: string;
  photo_ids: string[];
}

export interface UndoResult {
  ok: boolean;
  undone_action_id: number;
  action: string;
  restored_files: string[];
  deleted_created_sidecars: string[];
  sqlite_restored: number;
  conflicts: Array<{ id: string; xmp_path: string; reason: string }>;
  note: string;
}

export async function executeUndo(params: {
  db: DbHandle;
  canonicalRoot: string;
  dataDir: string;
  actionId?: number;
  force?: boolean;
}): Promise<UndoResult> {
  const row =
    params.actionId !== undefined
      ? getHistoryAction(params.db, params.actionId)
      : getLatestUndoableAction(params.db);

  if (!row) {
    throw new Error(
      params.actionId !== undefined
        ? `No history entry found with action_id ${params.actionId}.`
        : "There is no undoable AI action in history."
    );
  }
  if (row.undone) {
    throw new Error(`Action ${row.action_id} (${row.action}) has already been undone.`);
  }

  const parsed = JSON.parse(row.snapshots_json) as unknown;

  // Collection undo (SQLite only - works even when drive is offline)
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    (parsed as CollectionSnapshot).kind === "collection"
  ) {
    const snap = parsed as CollectionSnapshot;
    let restored = 0;
    if (snap.op === "create") {
      deleteCollection(params.db, snap.slug);
      restored = 1;
    } else if (snap.op === "add") {
      restored = removeItemsFromCollection(params.db, snap.slug, snap.photo_ids).length;
    } else if (snap.op === "remove") {
      restored = addItemsToCollection(
        params.db,
        snap.slug,
        snap.photo_ids,
        snap.created_by,
        Date.now()
      ).length;
    } else if (snap.op === "delete") {
      createCollection(params.db, snap.name, snap.created_by, Date.now(), snap.slug);
      restored = addItemsToCollection(
        params.db,
        snap.slug,
        snap.photo_ids,
        snap.created_by,
        Date.now()
      ).length;
    }
    markHistoryUndone(params.db, row.action_id);
    return {
      ok: true,
      undone_action_id: row.action_id,
      action: row.action,
      restored_files: [],
      deleted_created_sidecars: [],
      sqlite_restored: restored,
      conflicts: [],
      note: `Undid ${row.action} on collection "${snap.name}" in local index.`,
    };
  }

  // Mark undo (set_rating / set_pick)
  const items = Array.isArray(parsed) ? (parsed as MarkSnapshotItem[]) : [];
  const needsDisk = items.some((it) => it.xmp_path !== null);

  if (needsDisk && !(await isRootOnline(params.canonicalRoot))) {
    throw new Error(
      `Cannot undo action ${row.action_id} because it modified .xmp sidecar files and the library drive is offline (${params.canonicalRoot}). Reconnect the drive and try again.`
    );
  }

  const restoredFiles: string[] = [];
  const deletedSidecars: string[] = [];
  const conflicts: Array<{ id: string; xmp_path: string; reason: string }> = [];
  let sqliteRestored = 0;

  for (const item of items) {
    if (!item.xmp_path) {
      // SQLite-only mark (JPEG, HEIC, DNG)
      updatePhotoMarks(params.db, item.id, {
        rating: item.before_rating,
        pick: item.before_pick,
      });
      sqliteRestored++;
      continue;
    }

    const xmpPath = item.xmp_path;
    await withPathLock(xmpPath, async () => {
      assertWritablePathAllowed(xmpPath, params.dataDir, params.canonicalRoot);
      await assertNoSymlinkInChain(params.canonicalRoot, xmpPath);

      let currentContent: Buffer | null = null;
      try {
        currentContent = await fsp.readFile(xmpPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      const currentHash = currentContent ? sha256Hex(currentContent) : null;
      if (!params.force && currentHash !== item.after_sha256) {
        conflicts.push({
          id: item.id,
          xmp_path: path.basename(xmpPath),
          reason:
            currentHash === null
              ? "Sidecar was deleted externally after the AI action."
              : "Sidecar was modified externally after the AI action (for example, in Lightroom). Pass force: true to overwrite anyway.",
        });
        return;
      }

      if (!item.existed_before) {
        if (currentContent !== null) {
          assertWritablePathAllowed(xmpPath, params.dataDir, params.canonicalRoot);
          await fsp.unlink(xmpPath);
          deletedSidecars.push(xmpPath);
        }
        updatePhotoMarks(params.db, item.id, {
          rating: item.before_rating,
          pick: item.before_pick,
          xmp_mtime_ms: null,
        });
        sqliteRestored++;
      } else {
        const res = await atomicWriteXmpFile({
          xmpPath,
          content: item.before_content ?? "",
          canonicalRoot: params.canonicalRoot,
          dataDir: params.dataDir,
        });
        restoredFiles.push(xmpPath);
        updatePhotoMarks(params.db, item.id, {
          rating: item.before_rating,
          pick: item.before_pick,
          xmp_mtime_ms: res.mtimeMs,
        });
        sqliteRestored++;
      }
    });
  }

  const allClean = conflicts.length === 0;
  if (allClean || params.force) {
    markHistoryUndone(params.db, row.action_id);
  }

  return {
    ok: allClean,
    undone_action_id: row.action_id,
    action: row.action,
    restored_files: restoredFiles,
    deleted_created_sidecars: deletedSidecars,
    sqlite_restored: sqliteRestored,
    conflicts,
    note: allClean
      ? `Undid action ${row.action_id} (${row.action}).`
      : `Partial undo for action ${row.action_id}: ${conflicts.length} sidecar(s) changed externally and were skipped to protect your edits.`,
  };
}
