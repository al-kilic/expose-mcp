import type { AppConfig } from "./config.js";

export type ClientKey = "claude-desktop" | "claude-code" | "chatgpt" | "local";

export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

export function deriveClientKey(clientName?: string | null): ClientKey {
  const n = (clientName || "").toLowerCase();
  if (n.includes("claude") && n.includes("code")) return "claude-code";
  if (n.includes("claude")) return "claude-desktop";
  if (n.includes("chatgpt") || n.includes("openai")) return "chatgpt";
  return "local";
}

export class PermissionGuard {
  private readonly config: AppConfig;
  private clientName = "unknown";
  private clientKey: ClientKey = "local";

  constructor(config: AppConfig) {
    this.config = config;
  }

  setClientInfo(name?: string | null): void {
    this.clientName = (name || "unknown").trim() || "unknown";
    this.clientKey = deriveClientKey(this.clientName);
  }

  getClientName(): string {
    return this.clientName;
  }

  getClientKey(): ClientKey {
    return this.clientKey;
  }

  getBy(): string {
    return `ai:${this.clientKey}`;
  }

  canChange(): boolean {
    return this.config.allowChanges;
  }

  requireChangePermission(toolName: string): void {
    if (this.config.allowChanges) return;
    throw new PermissionDeniedError(
      `Action '${toolName}' is disabled because expose-mcp is running in Read only mode. ` +
        `To allow ratings, picks, and collections, enable "Allow ratings, picks, and collections" in Claude Desktop Settings > Extensions, or pass --permission can-change (or EXPOSE_ALLOW_CHANGES=true).`
    );
  }
}
