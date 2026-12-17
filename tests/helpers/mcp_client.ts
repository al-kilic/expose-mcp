import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AppConfig } from "../../src/config.js";
import { createExposeMcpServer, type ExposeMcpRuntime } from "../../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(__dirname, "..", "fixtures");
export const REAL_LIBRARY_DIR = process.env.EXPOSE_REAL_LIBRARY?.trim() || null;

export async function makeTempWorkspace(prefix = "expose-mcp-test-"): Promise<string> {
  const base =
    process.env.EXPOSE_DATA_DIR
      ? path.dirname(process.env.EXPOSE_DATA_DIR)
      : os.tmpdir();
  await fsp.mkdir(base, { recursive: true });
  return await fsp.mkdtemp(path.join(base, prefix));
}

export interface TestHarness {
  client: Client;
  runtime: ExposeMcpRuntime;
  config: AppConfig;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  }>;
  callToolJson: <T = Record<string, unknown>>(
    name: string,
    args?: Record<string, unknown>
  ) => Promise<{ isError: boolean; data: T; rawText: string }>;
  close: () => Promise<void>;
}

export async function createTestHarness(opts: {
  libraryFolder: string;
  dataDir: string;
  allowChanges?: boolean;
  editExistingSidecars?: boolean;
  tripGapHours?: number;
  exposePort?: number;
  clientName?: string;
}): Promise<TestHarness> {
  const config: AppConfig = {
    libraryFolder: opts.libraryFolder,
    dataDir: opts.dataDir,
    permission: opts.allowChanges ? "can-change" : "read-only",
    allowChanges: opts.allowChanges ?? false,
    editExistingSidecars: opts.editExistingSidecars ?? false,
    tripGapHours: opts.tripGapHours ?? 36,
    maxFiles: 250_000,
    softFileWarning: 100_000,
    exposePort: opts.exposePort,
  };

  const runtime = await createExposeMcpServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: opts.clientName ?? "claude-code-test", version: "1.0.0" },
    { capabilities: {} }
  );

  await Promise.all([
    runtime.server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return res as {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };

  const callToolJson = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown> = {}
  ) => {
    const res = await callTool(name, args);
    const textBlock = res.content.find((c) => c.type === "text");
    const rawText = textBlock?.text ?? "";
    let data: T;
    try {
      data = JSON.parse(rawText) as T;
    } catch {
      data = { message: rawText } as unknown as T;
    }
    return { isError: Boolean(res.isError), data, rawText };
  };

  const close = async () => {
    await client.close().catch(() => {});
    await runtime.close();
  };

  return { client, runtime, config, callTool, callToolJson, close };
}
