import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listTrips } from "../db/queries.js";
import { jsonTextResult, type ToolContext } from "./context.js";

export function registerListTripsTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_trips",
    {
      description:
        "List all trips detected in the indexed photo library with photo/video counts, date ranges, and trip source (folder or date_gap).",
      inputSchema: {
        sort: z
          .enum(["newest", "oldest", "count", "name"])
          .optional()
          .default("newest")
          .describe("Sort order for trips"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const trips = listTrips(ctx.db, args.sort ?? "newest");
      return jsonTextResult({
        total: trips.length,
        trips: trips.map((t) => ({
          trip_id: t.trip_id,
          name: t.name,
          source: t.source,
          photos: t.photo_count,
          videos: t.video_count,
          first_date: t.first_date,
          last_date: t.last_date,
        })),
      });
    }
  );
}
