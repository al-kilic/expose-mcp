import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getLibraryCounts, getRoot, getVisionCounts } from "../db/queries.js";
import { checkVisionAvailability } from "../media/vision.js";
import { isRootOnline } from "../safety/paths.js";
import { jsonTextResult, type ToolContext } from "./context.js";

export function registerLibraryStatusTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "library_status",
    {
      description:
        "Check library health: whether the photo drive is online, photo and video counts, thumbnail and Apple Vision labelling coverage, active indexing progress, permission mode, and whether the exposé desktop app is running.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const canonicalRoot = ctx.indexer.getCanonicalRoot();
      const [online, exposeApp, vision] = await Promise.all([
        isRootOnline(canonicalRoot),
        ctx.handoff.detect(),
        checkVisionAvailability(),
      ]);

      const rootRow = getRoot(ctx.db, ctx.indexer.getRootId());
      const counts = getLibraryCounts(ctx.db);
      const visionCounts = getVisionCounts(ctx.db);
      const prog = ctx.indexer.getProgress();

      return jsonTextResult({
        roots: [
          {
            path: canonicalRoot,
            online,
            last_sync_at: rootRow?.last_sync_at ?? null,
          },
        ],
        counts,
        vision: {
          available: vision.available,
          supported_platform: vision.supportedPlatform,
          labeled_photos: visionCounts.labeled_photos,
          total_labelable: visionCounts.total_labelable,
          remaining: Math.max(0, visionCounts.total_labelable - visionCounts.labeled_photos),
          distinct_labels: visionCounts.distinct_labels,
          ...(vision.reason ? { reason: vision.reason } : {}),
        },
        indexing: {
          running: prog.running,
          phase: prog.phase,
          done: prog.done,
          total: prog.total,
          labels_done: prog.labels_done,
          labels_remaining: prog.labels_remaining,
          started_at: prog.started_at,
        },
        permission: ctx.config.permission,
        edit_existing_sidecars: ctx.config.editExistingSidecars,
        db_engine: ctx.db.engine,
        expose_app: exposeApp,
      });
    }
  );
}
