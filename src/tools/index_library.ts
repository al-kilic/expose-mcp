import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorTextResult, jsonTextResult, type ToolContext } from "./context.js";

export function registerIndexLibraryTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "index_library",
    {
      description:
        "Scan and incrementally index the configured photo folder in 3 phases: metadata + trips, 384px thumbnails, and on-device Apple Vision content labels on macOS (read-only on the photo drive; writes only to expose-mcp's local index and cache). Supports returning progress after wait_seconds while large libraries finish in the background.",
      inputSchema: {
        trip: z.string().optional().describe("Optional top-level trip folder name to re-scan"),
        full: z
          .boolean()
          .optional()
          .default(false)
          .describe("Re-read EXIF and XMP metadata for all files"),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(25)
          .optional()
          .default(10)
          .describe("Wait up to N seconds before returning current progress while indexing continues in background"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const res = await ctx.indexer.indexLibrary({
        trip: args.trip,
        full: args.full,
        waitSeconds: args.wait_seconds,
      });
      if (res.state === "offline") {
        return errorTextResult(res.note);
      }
      return jsonTextResult(res);
    }
  );
}
