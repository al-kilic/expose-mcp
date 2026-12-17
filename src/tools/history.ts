import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { listHistory } from "../db/queries.js";
import { PermissionDeniedError } from "../permissions.js";
import { executeUndo } from "../xmp/undo.js";
import { errorTextResult, jsonTextResult, type ToolContext } from "./context.js";

export function registerHistoryTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "history",
    {
      description:
        "List recent AI actions (ratings, picks, collection edits) with action_id, actor, summary, and undone state.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const rows = listHistory(ctx.db, args.limit ?? 20);
      return jsonTextResult({
        actions: rows.map((r) => {
          let count = 0;
          try {
            const parsed = JSON.parse(r.ids_json);
            if (Array.isArray(parsed)) count = parsed.length;
          } catch {
            count = 0;
          }
          return {
            action_id: r.action_id,
            created_at: r.created_at,
            by: r.by,
            action: r.action,
            count,
            summary: r.summary,
            undone: Boolean(r.undone),
          };
        }),
      });
    }
  );

  server.registerTool(
    "undo_last_action",
    {
      description:
        "Revert the most recent (or specified action_id) non-undone AI action. Verifies sidecar SHA-256 before restoring so external Lightroom edits are never clobbered unless force=true.",
      inputSchema: {
        action_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional specific action_id from history; defaults to latest non-undone action"),
        force: z
          .boolean()
          .optional()
          .default(false)
          .describe("Overwrite sidecar even if modified externally after the AI action"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        ctx.permissions.requireChangePermission("undo_last_action");
      } catch (err) {
        if (err instanceof PermissionDeniedError) return errorTextResult(err.message);
        throw err;
      }

      try {
        const res = await executeUndo({
          db: ctx.db,
          canonicalRoot: ctx.indexer.getCanonicalRoot(),
          dataDir: ctx.config.dataDir,
          actionId: args.action_id,
          force: args.force ?? false,
        });
        return jsonTextResult(res);
      } catch (err) {
        return errorTextResult(err instanceof Error ? err.message : String(err));
      }
    }
  );
}
