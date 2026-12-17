import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppConfig } from "./config.js";
import { openDatabase, type DbHandle } from "./db/driver.js";
import { initSchema } from "./db/schema.js";
import { ExposeHandoffDetector } from "./handoff.js";
import { UpgradeHintTracker } from "./hints.js";
import { LibraryIndexer } from "./indexer/pipeline.js";
import { PermissionGuard } from "./permissions.js";
import { registerCollectionTools } from "./tools/collections.js";
import type { ToolContext } from "./tools/context.js";
import { registerGetPhotoTool } from "./tools/get_photo.js";
import { registerGridPreviewTool } from "./tools/grid_preview.js";
import { registerHistoryTools } from "./tools/history.js";
import { registerIndexLibraryTool } from "./tools/index_library.js";
import { registerLibraryOverviewTool } from "./tools/library_overview.js";
import { registerLibraryStatusTool } from "./tools/library_status.js";
import { registerListLabelsTool } from "./tools/list_labels.js";
import { registerListTripsTool } from "./tools/list_trips.js";
import { registerMarkTools } from "./tools/mark.js";
import { registerSearchPhotosTool } from "./tools/search_photos.js";
import { registerViewPhotosTool } from "./tools/view_photos.js";

export const SERVER_VERSION = "0.2.0";

export interface ExposeMcpRuntime {
  server: McpServer;
  db: DbHandle;
  ctx: ToolContext;
  close: () => Promise<void>;
}

export async function createExposeMcpServer(config: AppConfig): Promise<ExposeMcpRuntime> {
  const db = await openDatabase(config.dataDir);
  initSchema(db);

  const indexer = new LibraryIndexer(db, config);
  const permissions = new PermissionGuard(config);
  const handoff = new ExposeHandoffDetector(config.exposePort);
  const hints = new UpgradeHintTracker();

  const ctx: ToolContext = {
    config,
    db,
    indexer,
    permissions,
    handoff,
    hints,
  };

  const server = new McpServer(
    {
      name: "expose-mcp",
      version: SERVER_VERSION,
    },
    {
      instructions:
        "Search, view, and cull the user's local photo library. Originals are never modified, moved, renamed, or deleted. Start with library_overview (or library_status / index_library if empty). Always narrow down candidates first using search_photos with filters or content labels (check list_labels and list_trips for available vocabulary) before calling grid_preview or view_photos. Respect Read only vs Can change mode.",
    }
  );

  // Track connected MCP client identity and warm the exposé handoff probe on initialize
  server.server.oninitialized = () => {
    const clientInfo = server.server.getClientVersion();
    permissions.setClientInfo(clientInfo?.name);
    void handoff.detect().catch(() => {});
  };

  registerLibraryStatusTool(server, ctx);
  registerLibraryOverviewTool(server, ctx);
  registerIndexLibraryTool(server, ctx);
  registerListTripsTool(server, ctx);
  registerListLabelsTool(server, ctx);
  registerSearchPhotosTool(server, ctx);
  registerGetPhotoTool(server, ctx);
  registerViewPhotosTool(server, ctx);
  registerGridPreviewTool(server, ctx);
  registerCollectionTools(server, ctx);
  registerMarkTools(server, ctx);
  registerHistoryTools(server, ctx);

  const close = async () => {
    await indexer.waitForIdle();
    try {
      await server.close();
    } catch {
      // ignore if transport already closed
    }
    db.close();
  };

  return { server, db, ctx, close };
}
