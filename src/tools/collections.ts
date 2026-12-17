import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  addItemsToCollection,
  createCollection,
  deleteCollection,
  findCollection,
  getCollectionPhotoIds,
  getPhotosByIds,
  listCollections,
  recordHistory,
  removeItemsFromCollection,
} from "../db/queries.js";
import { PermissionDeniedError } from "../permissions.js";
import type { CollectionSnapshot } from "../xmp/undo.js";
import { errorTextResult, jsonTextResult, type ToolContext } from "./context.js";

export function registerCollectionTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "list_collections",
    {
      description: "List all virtual collections stored in the local index with item counts.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const cols = listCollections(ctx.db);
      return jsonTextResult({
        collections: cols.map((c) => ({
          slug: c.slug,
          name: c.name,
          count: c.count,
          created_at: c.created_at,
        })),
      });
    }
  );

  server.registerTool(
    "manage_collection",
    {
      description:
        "Create, add to, remove from, or delete virtual collections in the local SQLite index (requires Can change permission; never modifies files on disk; undoable).",
      inputSchema: {
        action: z.enum(["create", "add", "remove", "delete"]),
        collection: z.string().min(1).describe("Collection name or slug"),
        ids: z
          .array(z.string().min(1))
          .min(1)
          .max(200)
          .optional()
          .describe("Photo ids (required for add and remove, max 200)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        ctx.permissions.requireChangePermission("manage_collection");
      } catch (err) {
        if (err instanceof PermissionDeniedError) return errorTextResult(err.message);
        throw err;
      }

      const by = ctx.permissions.getBy();
      const now = Date.now();
      const colInput = args.collection.trim();
      if (!colInput) {
        return errorTextResult("Collection name or slug cannot be empty.");
      }

      if (args.action === "create") {
        const res = createCollection(ctx.db, colInput, by, now);
        let actionId: number | null = null;
        if (res.created) {
          const snap: CollectionSnapshot = {
            kind: "collection",
            op: "create",
            slug: res.slug,
            name: res.name,
            created_by: by,
            photo_ids: [],
          };
          actionId = recordHistory(ctx.db, {
            created_at: now,
            by,
            action: "collection_create",
            ids: [],
            summary: `Created collection "${res.name}" (${res.slug})`,
            snapshots: snap,
          });
        }
        return jsonTextResult({
          ok: true,
          action_id: actionId,
          slug: res.slug,
          name: res.name,
          created: res.created,
          affected: res.created ? 1 : 0,
          note: "Stored in local index only; no photo files were modified.",
        });
      }

      if (args.action === "add") {
        if (!args.ids || args.ids.length === 0) {
          return errorTextResult("ids is required when action is 'add'.");
        }
        const existingPhotos = getPhotosByIds(ctx.db, args.ids);
        const validIds = existingPhotos.map((p) => p.id);
        if (validIds.length === 0) {
          return errorTextResult("None of the provided photo ids exist in the index.");
        }
        const col = createCollection(ctx.db, colInput, by, now);
        const added = addItemsToCollection(ctx.db, col.slug, validIds, by, now);
        const snap: CollectionSnapshot = {
          kind: "collection",
          op: "add",
          slug: col.slug,
          name: col.name,
          created_by: by,
          photo_ids: added,
        };
        const actionId = recordHistory(ctx.db, {
          created_at: now,
          by,
          action: "collection_add",
          ids: added,
          summary: `Added ${added.length} photo(s) to collection "${col.name}"`,
          snapshots: snap,
        });
        return jsonTextResult({
          ok: true,
          action_id: actionId,
          slug: col.slug,
          name: col.name,
          affected: added.length,
          note: "Stored in local index only; no photo files were modified.",
        });
      }

      if (args.action === "remove") {
        if (!args.ids || args.ids.length === 0) {
          return errorTextResult("ids is required when action is 'remove'.");
        }
        const col = findCollection(ctx.db, colInput);
        if (!col) {
          return errorTextResult(`Collection not found: ${colInput}`);
        }
        const removed = removeItemsFromCollection(ctx.db, col.slug, args.ids);
        const snap: CollectionSnapshot = {
          kind: "collection",
          op: "remove",
          slug: col.slug,
          name: col.name,
          created_by: by,
          photo_ids: removed,
        };
        const actionId = recordHistory(ctx.db, {
          created_at: now,
          by,
          action: "collection_remove",
          ids: removed,
          summary: `Removed ${removed.length} photo(s) from collection "${col.name}"`,
          snapshots: snap,
        });
        return jsonTextResult({
          ok: true,
          action_id: actionId,
          slug: col.slug,
          name: col.name,
          affected: removed.length,
          note: "Stored in local index only; no photo files were modified.",
        });
      }

      // delete
      const col = findCollection(ctx.db, colInput);
      if (!col) {
        return errorTextResult(`Collection not found: ${colInput}`);
      }
      const priorIds = getCollectionPhotoIds(ctx.db, col.slug);
      deleteCollection(ctx.db, col.slug);
      const snap: CollectionSnapshot = {
        kind: "collection",
        op: "delete",
        slug: col.slug,
        name: col.name,
        created_by: col.created_by,
        photo_ids: priorIds,
      };
      const actionId = recordHistory(ctx.db, {
        created_at: now,
        by,
        action: "collection_delete",
        ids: priorIds,
        summary: `Deleted collection "${col.name}" (${priorIds.length} item(s))`,
        snapshots: snap,
      });
      return jsonTextResult({
        ok: true,
        action_id: actionId,
        slug: col.slug,
        name: col.name,
        affected: priorIds.length,
        note: "Stored in local index only; no photo files were modified.",
      });
    }
  );
}
