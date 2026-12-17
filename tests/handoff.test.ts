import http from "node:http";
import type { AddressInfo } from "node:net";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace } from "./helpers/mcp_client.js";

describe("exposé loopback hand-off detection (announce-only)", () => {
  const tempDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0, servers.length)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("detects a mock exposé server on a random free 127.0.0.1 port, announces in library_status and search_photos, and falls back cleanly when stopped", async () => {
    const mockServer = http.createServer((req, res) => {
      if (req.url === "/api/v2/settings/permissions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ mcp_permissions: { "claude-code": "read" } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    servers.push(mockServer);

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockServer.address() as AddressInfo).port;

    const work = await makeTempWorkspace("expose-handoff-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      exposePort: port,
    });

    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      const st1 = await h.callToolJson<{ expose_app: { running: boolean; port?: number; note?: string } }>(
        "library_status"
      );
      expect(st1.data.expose_app.running).toBe(true);
      expect(st1.data.expose_app.port).toBe(port);
      expect(st1.data.expose_app.note).toContain("exposé is running");

      const search1 = await h.callToolJson<{ expose_app_note?: string; hint?: string }>(
        "search_photos"
      );
      expect(search1.data.expose_app_note).toContain("exposé is running");
      expect(search1.data.hint).toBeUndefined();

      // Stop mock server, invalidate cache, verify clean standalone fallback
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      h.runtime.ctx.handoff.invalidate();

      const st2 = await h.callToolJson<{ expose_app: { running: boolean } }>("library_status");
      expect(st2.data.expose_app.running).toBe(false);

      const search2 = await h.callToolJson<{ expose_app_note?: string; hint?: string }>(
        "search_photos"
      );
      expect(search2.data.expose_app_note).toBeUndefined();
      expect(search2.data.hint).toContain("exposé (coming soon)");
    } finally {
      await h.close();
    }
  });
});
