import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getVisionCounts, parseContentTerms, searchPhotos } from "../db/queries.js";
import { checkVisionAvailability } from "../media/vision.js";
import { isRootOnline } from "../safety/paths.js";
import { jsonTextResult, type ToolContext } from "./context.js";

export function registerSearchPhotosTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "search_photos",
    {
      description:
        "Search and filter photos by visual content labels (e.g. content='mountain' or content='dog, beach'), text, date range, trip, camera, lens, file kind, star rating, pick flag, orientation, or collection. Always narrow down with filters or content here first before calling view_photos or grid_preview. Returns metadata only (no image bytes).",
      inputSchema: {
        q: z
          .string()
          .optional()
          .describe("Text match across filename, folder, trip, camera, lens, and content labels"),
        content: z
          .string()
          .optional()
          .describe(
            "Comma-separated Apple Vision content labels to match (e.g. 'sunset' or 'dog, beach'). Combinable with all filters; orders results by confidence by default. Call list_labels to see available vocabulary."
          ),
        date_from: z.string().optional().describe("ISO date inclusive, e.g. 2026-04-01"),
        date_to: z.string().optional().describe("ISO date inclusive, e.g. 2026-04-30"),
        trip: z.string().optional().describe("trip_id or trip name from list_trips"),
        camera: z.string().optional().describe("Substring match on camera model"),
        lens: z.string().optional().describe("Substring match on lens model"),
        kind: z.enum(["raw", "jpeg", "heic", "video"]).optional(),
        rating: z.number().int().min(0).max(5).optional(),
        min_rating: z.number().int().min(1).max(5).optional(),
        max_rating: z.number().int().min(0).max(5).optional(),
        pick: z.enum(["pick", "reject", "unflagged"]).optional(),
        orientation: z.enum(["landscape", "portrait", "square"]).optional(),
        collection: z.string().optional().describe("Collection slug from list_collections"),
        sort: z
          .enum(["newest", "oldest", "rating", "filename", "confidence"])
          .optional()
          .describe("Sort order (defaults to 'confidence' when content is provided, otherwise 'newest')"),
        limit: z.number().int().min(1).max(100).optional().default(20),
        offset: z.number().int().min(0).optional().default(0),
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

      const contentTerms = parseContentTerms(args.content);
      const effectiveSort = args.sort ?? (contentTerms.length > 0 ? "confidence" : "newest");

      const res = searchPhotos(ctx.db, {
        q: args.q,
        content: args.content,
        date_from: args.date_from,
        date_to: args.date_to,
        trip: args.trip,
        camera: args.camera,
        lens: args.lens,
        kind: args.kind,
        rating: args.rating,
        min_rating: args.min_rating,
        max_rating: args.max_rating,
        pick: args.pick,
        orientation: args.orientation,
        collection: args.collection,
        sort: effectiveSort,
        limit: args.limit,
        offset: args.offset,
      });

      const payload: Record<string, unknown> = {
        total: res.total,
        offset: res.offset,
        shown: res.items.length,
        sort: effectiveSort,
        drive_online: driveOnline,
        photos: res.items,
      };

      if (contentTerms.length > 0) {
        const vision = await checkVisionAvailability();
        const counts = getVisionCounts(ctx.db);
        payload.content_terms = contentTerms;
        payload.content_search_available = vision.available || counts.label_rows > 0;
        if (!vision.available && counts.label_rows === 0) {
          payload.content_search_note =
            vision.reason ??
            "Content search is unavailable on this machine. Use metadata filters (trip, date, camera, lens, rating, q) instead.";
        } else if (vision.available && counts.label_rows === 0 && counts.total_labelable > 0) {
          payload.content_search_note =
            "No content labels have been built yet. Call index_library to label thumbnails with Apple Vision.";
        } else if (res.total === 0 && counts.distinct_labels > 0) {
          payload.content_search_note =
            "No photos matched those content labels. Call list_labels to see the labels present in this library.";
        }
      }

      if (exposeApp.running && exposeApp.note) {
        payload.expose_app_note = exposeApp.note;
      } else {
        const hint = ctx.hints.maybeGetHint(false);
        if (hint) payload.hint = hint;
      }

      return jsonTextResult(payload);
    }
  );
}
