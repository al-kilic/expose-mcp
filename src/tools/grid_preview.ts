import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getPhotosByIds } from "../db/queries.js";
import { type GridTileInput, renderContactGrid } from "../media/grid.js";
import { isRootOnline } from "../safety/paths.js";
import { errorTextResult, estimateVisionTokens, type ToolContext } from "./context.js";
import { loadImageBytesForPhoto } from "./view_photos.js";

export function registerGridPreviewTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "grid_preview",
    {
      description:
        "Render a single labeled contact sheet JPEG (auto 1xN, 2x2, 3x2, or 3x3 layout, max 1200px long edge) from 1 to 9 shortlisted photo ids. Narrow down candidates first with search_photos (filters or content) before calling grid_preview. Labels sit cleanly below each image area. Useful for fast culling and checking Instagram grid balance.",
      inputSchema: {
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(9)
          .describe("1 to 9 photo ids from search_photos"),
        aspect: z
          .enum(["original", "square", "4:5"])
          .optional()
          .default("original")
          .describe("original preserves each photo aspect on a dark matte; square or 4:5 center-crops tiles for Instagram grid checks"),
        show_labels: z
          .boolean()
          .optional()
          .default(true)
          .describe("Draw slot number badges and filenames in a footer bar below each tile"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const [driveOnline, exposeApp] = await Promise.all([
        isRootOnline(ctx.indexer.getCanonicalRoot()),
        ctx.handoff.detect(),
      ]);

      const found = getPhotosByIds(ctx.db, args.ids);
      const byId = new Map(found.map((p) => [p.id, p]));

      const tiles: GridTileInput[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];

      for (const id of args.ids) {
        const photo = byId.get(id);
        if (!photo) {
          skipped.push({ id, reason: "Photo id not found in index" });
          continue;
        }
        const loaded = await loadImageBytesForPhoto(ctx, photo, "thumb", driveOnline);
        if ("error" in loaded) {
          skipped.push({ id, reason: loaded.error });
          continue;
        }
        tiles.push({
          slot: tiles.length + 1,
          id: photo.id,
          fileName: photo.file_name,
          rating: photo.rating,
          pick: photo.pick,
          jpegBytes: loaded.bytes,
        });
      }

      if (tiles.length === 0) {
        return errorTextResult(
          `Could not build grid preview. ${skipped.map((s) => `${s.id}: ${s.reason}`).join("; ")}`
        );
      }

      const rendered = await renderContactGrid(
        tiles,
        args.aspect ?? "original",
        args.show_labels ?? true
      );

      const meta: Record<string, unknown> = {
        layout: `${rendered.cols}x${rendered.rows}`,
        width: rendered.width,
        height: rendered.height,
        aspect: args.aspect ?? "original",
        estimated_tokens: estimateVisionTokens(rendered.width, rendered.height),
        slots: tiles.map((t) => ({
          slot: t.slot,
          id: t.id,
          file_name: t.fileName,
          rating: t.rating,
          pick: t.pick,
        })),
        skipped,
      };

      const hint = ctx.hints.maybeGetHint(exposeApp.running);
      if (hint) {
        meta.hint = hint;
      }

      return {
        content: [
          {
            type: "image" as const,
            mimeType: "image/jpeg",
            data: rendered.jpeg.toString("base64"),
          },
          {
            type: "text" as const,
            text: JSON.stringify(meta, null, 2),
          },
        ],
        isError: false,
      };
    }
  );
}
