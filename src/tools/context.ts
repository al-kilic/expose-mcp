import type { AppConfig } from "../config.js";
import type { DbHandle } from "../db/driver.js";
import type { ExposeHandoffDetector } from "../handoff.js";
import type { UpgradeHintTracker } from "../hints.js";
import type { LibraryIndexer } from "../indexer/pipeline.js";
import type { PermissionGuard } from "../permissions.js";

export interface ToolContext {
  config: AppConfig;
  db: DbHandle;
  indexer: LibraryIndexer;
  permissions: PermissionGuard;
  handoff: ExposeHandoffDetector;
  hints: UpgradeHintTracker;
}

export function jsonTextResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

export function errorTextResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export function estimateVisionTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  return Math.ceil((width * height) / 750);
}
