import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getVisionCounts, listLabels } from "../db/queries.js";
import { checkVisionAvailability } from "../media/vision.js";
import { jsonTextResult, type ToolContext } from "./context.js";

export function registerListLabelsTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_labels",
    {
      description:
        "List the most common Apple Vision content labels in the library with photo counts so you know what vocabulary exists before calling search_photos(content=...). macOS only, fully local.",
      inputSchema: {
        q: z.string().optional().describe("Optional substring filter on label names"),
        trip: z.string().optional().describe("Optional trip_id or trip name to scope labels to one trip"),
        min_count: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(1)
          .describe("Minimum number of photos a label must appear on"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(50)
          .describe("Maximum number of labels to return (1 to 200)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const vision = await checkVisionAvailability();
      const counts = getVisionCounts(ctx.db);
      const res = listLabels(ctx.db, {
        q: args.q,
        trip: args.trip,
        minCount: args.min_count ?? 1,
        limit: args.limit ?? 50,
      });

      const payload: Record<string, unknown> = {
        vision_available: vision.available,
        supported_platform: vision.supportedPlatform,
        labeled_photos: counts.labeled_photos,
        total_labelable: counts.total_labelable,
        total_distinct: res.total_distinct,
        shown: res.labels.length,
        labels: res.labels,
      };

      if (!vision.available && counts.label_rows === 0) {
        payload.note =
          vision.reason ??
          "Content labels are unavailable on this machine. All other search filters work normally.";
      } else if (vision.available && counts.total_labelable > counts.labeled_photos) {
        const remaining = counts.total_labelable - counts.labeled_photos;
        payload.note = `${remaining} photo thumbnail(s) have not been labelled yet. Run index_library to label remaining photos.`;
      } else if (!vision.available && counts.label_rows > 0 && vision.reason) {
        payload.note = `Showing previously indexed labels. ${vision.reason}`;
      }

      return jsonTextResult(payload);
    }
  );
}
