import fs from "node:fs";
import fsp from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import sharp from "sharp";
import { z } from "zod";
import { getPhotosByIds, type PhotoRow, updatePhotoThumbsBatch } from "../db/queries.js";
import { generateThumbnail, thumbKeyForId, thumbPathForKey } from "../media/preview.js";
import { isRootOnline, safeResolveInsideRoot } from "../safety/paths.js";
import { errorTextResult, estimateVisionTokens, type ToolContext } from "./context.js";

function formatShutter(s: number | null): string {
  if (!s || s <= 0) return "";
  if (s >= 1) return `${Math.round(s * 10) / 10}s`;
  return `1/${Math.round(1 / s)}s`;
}

function formatCaption(index: number, p: PhotoRow): string {
  const parts: string[] = [`[${index}] ${p.id}`, p.file_name];
  if (p.taken_at) parts.push(p.taken_at.slice(0, 10));
  const lensBits: string[] = [];
  if (p.focal_mm) lensBits.push(`${Math.round(p.focal_mm)}mm`);
  if (p.aperture) lensBits.push(`f/${p.aperture}`);
  if (p.shutter_s) lensBits.push(formatShutter(p.shutter_s));
  if (p.iso) lensBits.push(`ISO ${p.iso}`);
  if (lensBits.length > 0) parts.push(lensBits.join(" "));
  const markBits: string[] = [];
  if (p.rating > 0) markBits.push(`${p.rating}*`);
  if (p.pick) markBits.push(p.pick);
  if (markBits.length > 0) parts.push(markBits.join(" "));
  return parts.join(" | ");
}

export async function loadImageBytesForPhoto(
  ctx: ToolContext,
  photo: PhotoRow,
  size: "thumb" | "medium",
  driveOnline: boolean
): Promise<{ bytes: Buffer; width: number; height: number } | { error: string }> {
  if (photo.kind === "video") {
    return { error: "Video frame previews are not supported in expose-mcp (metadata only)." };
  }

  const key = photo.thumb_key || thumbKeyForId(photo.id);
  const subdir = size === "medium" ? "medium" : "thumbs";
  const cachedPath = thumbPathForKey(ctx.config.dataDir, subdir, key);

  if (fs.existsSync(cachedPath)) {
    const bytes = await fsp.readFile(cachedPath);
    if (size === "thumb" && photo.thumb_w && photo.thumb_h) {
      return { bytes, width: photo.thumb_w, height: photo.thumb_h };
    }
    const meta = await sharp(bytes).metadata();
    return { bytes, width: meta.width ?? 384, height: meta.height ?? 256 };
  }

  if (!driveOnline) {
    return {
      error:
        size === "medium"
          ? "Medium preview is not cached locally and the photo drive is offline. Reconnect the drive or request size: 'thumb'."
          : "Thumbnail is not cached locally and the photo drive is offline. Reconnect the drive and run index_library.",
    };
  }

  try {
    const absPhoto = safeResolveInsideRoot(ctx.indexer.getCanonicalRoot(), photo.rel_path);
    const gen = await generateThumbnail({
      photoId: photo.id,
      absPath: absPhoto,
      ext: photo.ext,
      kind: photo.kind,
      orient: photo.orient || 1,
      dataDir: ctx.config.dataDir,
      size,
    });
    if (!gen) {
      return {
        error:
          photo.kind === "heic" && process.platform !== "darwin"
            ? "HEIC thumbnail rendering is only supported on macOS."
            : "Could not extract a preview for this file.",
      };
    }
    if (size === "thumb") {
      updatePhotoThumbsBatch(ctx.db, [
        { id: photo.id, thumb_key: gen.thumbKey, thumb_w: gen.width, thumb_h: gen.height },
      ]);
    }
    const bytes = await fsp.readFile(gen.absPath);
    return { bytes, width: gen.width, height: gen.height };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function registerViewPhotosTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "view_photos",
    {
      description:
        "Inspect shortlisted photos visually as JPEG image blocks with compact metadata captions. Always narrow down candidates first using search_photos (filters or content) before calling view_photos to save tokens. Use size='thumb' (384px, max 12 ids) for fast browsing, or size='medium' (768px, max 4 ids) for closer detail checks.",
      inputSchema: {
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(12)
          .describe("Photo ids from search_photos (max 12 for thumb, max 4 for medium)"),
        size: z
          .enum(["thumb", "medium"])
          .optional()
          .default("thumb")
          .describe("thumb = 384px (max 12 ids), medium = 768px (max 4 ids, requires drive online if uncached)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const size = args.size ?? "thumb";
      if (size === "medium" && args.ids.length > 4) {
        return errorTextResult(
          `view_photos with size="medium" accepts at most 4 ids per call (got ${args.ids.length}). Use size="thumb" for up to 12 ids.`
        );
      }

      const driveOnline = await isRootOnline(ctx.indexer.getCanonicalRoot());
      const found = getPhotosByIds(ctx.db, args.ids);
      const byId = new Map(found.map((p) => [p.id, p]));

      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; mimeType: string; data: string }
      > = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      let shownCount = 0;
      let totalTokens = 0;

      for (let i = 0; i < args.ids.length; i++) {
        const id = args.ids[i];
        const photo = byId.get(id);
        if (!photo) {
          skipped.push({ id, reason: "Photo id not found in index" });
          continue;
        }
        const loaded = await loadImageBytesForPhoto(ctx, photo, size, driveOnline);
        if ("error" in loaded) {
          skipped.push({ id, reason: loaded.error });
          continue;
        }
        shownCount++;
        totalTokens += estimateVisionTokens(loaded.width, loaded.height);
        content.push({ type: "text", text: formatCaption(shownCount, photo) });
        content.push({
          type: "image",
          mimeType: "image/jpeg",
          data: loaded.bytes.toString("base64"),
        });
      }

      if (shownCount === 0) {
        return errorTextResult(
          `Could not display any of the requested photos. ${skipped.map((s) => `${s.id}: ${s.reason}`).join("; ")}`
        );
      }

      content.push({
        type: "text",
        text: JSON.stringify(
          {
            shown: shownCount,
            size,
            estimated_tokens: totalTokens,
            drive_online: driveOnline,
            skipped,
          },
          null,
          2
        ),
      });

      return { content, isError: false };
    }
  );
}
