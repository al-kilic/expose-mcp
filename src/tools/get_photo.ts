import fs from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getCollectionsForPhoto, getLabelsForPhoto, getPhotoById } from "../db/queries.js";
import { thumbPathForKey } from "../media/preview.js";
import { isRootOnline, safeResolveInsideRoot } from "../safety/paths.js";
import { resolveSidecarPath } from "../xmp/writer.js";
import { errorTextResult, jsonTextResult, type ToolContext } from "./context.js";

export function registerGetPhotoTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "get_photo",
    {
      description:
        "Return full EXIF and XMP metadata, sidecar status, collections, and thumbnail availability for one photo id.",
      inputSchema: {
        id: z.string().min(1).describe("Photo id from search_photos"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const photo = getPhotoById(ctx.db, args.id);
      if (!photo) {
        return errorTextResult(`Photo not found: ${args.id}`);
      }

      const canonicalRoot = ctx.indexer.getCanonicalRoot();
      const driveOnline = await isRootOnline(canonicalRoot);
      let xmpExists = photo.xmp_mtime_ms !== null;
      let sidecarPath: string | null = null;

      if (driveOnline) {
        try {
          const absPhoto = safeResolveInsideRoot(canonicalRoot, photo.rel_path);
          const candidateXmp = await resolveSidecarPath(absPhoto);
          if (fs.existsSync(candidateXmp)) {
            xmpExists = true;
            sidecarPath = candidateXmp;
          }
        } catch {
          // keep cached xmpExists value
        }
      }

      const thumbReady = Boolean(
        photo.thumb_key &&
          fs.existsSync(thumbPathForKey(ctx.config.dataDir, "thumbs", photo.thumb_key))
      );
      const collections = getCollectionsForPhoto(ctx.db, photo.id);
      const contentLabels = getLabelsForPhoto(ctx.db, photo.id);

      return jsonTextResult({
        ...photo,
        xmp_exists: xmpExists,
        sidecar_path: sidecarPath,
        collections,
        content_labels: contentLabels,
        thumb_ready: thumbReady,
        drive_online: driveOnline,
      });
    }
  );
}
