import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getPhotosByIds,
  type PickFlag,
  recordHistory,
  updatePhotoMarks,
} from "../db/queries.js";
import { supportsXmpSidecarWrite } from "../media/formats.js";
import { PermissionDeniedError } from "../permissions.js";
import { isRootOnline, safeResolveInsideRoot } from "../safety/paths.js";
import type { MarkSnapshotItem } from "../xmp/undo.js";
import { writeSidecarMark } from "../xmp/writer.js";
import { errorTextResult, jsonTextResult, type ToolContext } from "./context.js";

async function applyMarkToPhotos(
  ctx: ToolContext,
  opts: {
    actionName: "set_rating" | "set_pick";
    ids: string[];
    rating?: number;
    pick?: PickFlag;
  }
) {
  try {
    ctx.permissions.requireChangePermission(opts.actionName);
  } catch (err) {
    if (err instanceof PermissionDeniedError) return errorTextResult(err.message);
    throw err;
  }

  const canonicalRoot = ctx.indexer.getCanonicalRoot();
  const driveOnline = await isRootOnline(canonicalRoot);
  const found = getPhotosByIds(ctx.db, opts.ids);
  const byId = new Map(found.map((p) => [p.id, p]));

  // Check if any requested photo needs a sidecar write while drive is offline
  const needsDisk = found.some((p) => supportsXmpSidecarWrite(p.ext));
  if (needsDisk && !driveOnline) {
    return errorTextResult(
      `Library drive is offline (${canonicalRoot}). Reconnect the drive before writing .xmp sidecars for RAW photos.`
    );
  }

  const snapshots: MarkSnapshotItem[] = [];
  const changedIds: string[] = [];
  const warnings: string[] = [];
  let xmpWritten = 0;
  let sqliteOnlyCount = 0;

  for (const id of opts.ids) {
    const photo = byId.get(id);
    if (!photo) {
      warnings.push(`Photo not found in index: ${id}`);
      continue;
    }

    if (supportsXmpSidecarWrite(photo.ext)) {
      let absPhoto: string;
      try {
        absPhoto = safeResolveInsideRoot(canonicalRoot, photo.rel_path);
      } catch (err) {
        warnings.push(`Refused unsafe path for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      const res = await writeSidecarMark({
        photoAbsPath: absPhoto,
        canonicalRoot,
        dataDir: ctx.config.dataDir,
        editExistingSidecars: ctx.config.editExistingSidecars,
        rating: opts.rating,
        pick: opts.pick,
      });

      if (res.status === "skipped_existing_sidecar" || res.status === "error") {
        // Decision #2: update NOTHING (neither sidecar nor SQLite) when skipped or errored
        warnings.push(res.message || `Skipped ${id}`);
        continue;
      }

      xmpWritten++;
      changedIds.push(photo.id);
      snapshots.push({
        id: photo.id,
        xmp_path: res.xmpPath,
        existed_before: res.existedBefore,
        before_rating: photo.rating,
        before_pick: photo.pick,
        before_xmp_mtime_ms: photo.xmp_mtime_ms,
        before_sha256: res.beforeSha256,
        before_content: res.beforeContent,
        after_sha256: res.afterSha256,
      });

      updatePhotoMarks(ctx.db, photo.id, {
        rating: opts.rating,
        pick: opts.pick,
        xmp_mtime_ms: res.mtimeMs,
      });
    } else {
      // Decision #3: JPEG, HEIC, DNG (and videos) store rating/pick in SQLite ONLY (never embed into originals, no sidecar)
      sqliteOnlyCount++;
      changedIds.push(photo.id);
      snapshots.push({
        id: photo.id,
        xmp_path: null,
        existed_before: false,
        before_rating: photo.rating,
        before_pick: photo.pick,
        before_xmp_mtime_ms: photo.xmp_mtime_ms,
        before_sha256: null,
        before_content: null,
        after_sha256: null,
      });

      updatePhotoMarks(ctx.db, photo.id, {
        rating: opts.rating,
        pick: opts.pick,
      });
    }
  }

  if (sqliteOnlyCount > 0) {
    warnings.push(
      `Stored in local SQLite index only for ${sqliteOnlyCount} non-sidecar file(s) (JPEG, HEIC, DNG, or video). Originals are never modified and no .xmp sidecar was created.`
    );
  }

  let actionId: number | null = null;
  if (changedIds.length > 0) {
    const desc =
      opts.actionName === "set_rating"
        ? `Set rating=${opts.rating} on ${changedIds.length} photo(s)`
        : `Set pick=${opts.pick || "unflagged"} on ${changedIds.length} photo(s)`;
    actionId = recordHistory(ctx.db, {
      created_at: Date.now(),
      by: ctx.permissions.getBy(),
      action: opts.actionName,
      ids: changedIds,
      summary: desc,
      snapshots,
    });
  }

  const out: Record<string, unknown> = {
    ok: changedIds.length > 0 || warnings.length === 0,
    action_id: actionId,
    changed: changedIds.length,
    xmp_written: xmpWritten,
    sqlite_only: sqliteOnlyCount,
    warnings,
    undo_note:
      actionId !== null
        ? `Recorded as action ${actionId} by ${ctx.permissions.getBy()}. Call undo_last_action to revert.`
        : "No changes were applied.",
  };

  if (opts.actionName === "set_pick") {
    out.compatibility_note =
      "Written as xmpDM:pick for RAW files (supported by Lightroom Classic 13.2+ and Lightroom Desktop via Read Metadata from File; not read by LrC 13.1 or older, Bridge, or Capture One).";
  }

  return jsonTextResult(out);
}

export function registerMarkTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "set_rating",
    {
      description:
        "Set star rating (0 to 5, where 0 clears rating) on 1 to 200 photos. Requires Can change permission. Writes xmp:Rating to .xmp sidecars for RAW files (ARW, CR2, CR3, NEF, RAF, ORF, RW2) and stores JPEG, HEIC, and DNG ratings in SQLite only. Undoable.",
      inputSchema: {
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(200)
          .describe("Photo ids from search_photos (max 200)"),
        rating: z
          .number()
          .int()
          .min(0)
          .max(5)
          .describe("Star rating 0 to 5 (0 clears rating)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      return await applyMarkToPhotos(ctx, {
        actionName: "set_rating",
        ids: args.ids,
        rating: args.rating,
      });
    }
  );

  server.registerTool(
    "set_pick",
    {
      description:
        "Set pick flag (pick, reject, or unflagged) on 1 to 200 photos. Requires Can change permission. Writes xmpDM:pick to .xmp sidecars for RAW files (Lightroom Classic 13.2+ and Lightroom Desktop) and stores JPEG, HEIC, and DNG flags in SQLite only. Undoable.",
      inputSchema: {
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(200)
          .describe("Photo ids from search_photos (max 200)"),
        pick: z
          .enum(["pick", "reject", "unflagged"])
          .describe("pick = Flagged, reject = Rejected, unflagged = Clear flag"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const normalizedPick: PickFlag = args.pick === "unflagged" ? "" : args.pick;
      return await applyMarkToPhotos(ctx, {
        actionName: "set_pick",
        ids: args.ids,
        pick: normalizedPick,
      });
    }
  );
}
