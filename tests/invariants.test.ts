import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyExtension } from "../src/media/formats.js";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace } from "./helpers/mcp_client.js";

interface FileSnapshot {
  sha256: string;
  size: number;
  mtimeMs: number;
}

async function snapshotMediaFiles(rootDir: string): Promise<Map<string, FileSnapshot>> {
  const out = new Map<string, FileSnapshot>();

  async function walk(dir: string, rel: string) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(abs, nextRel);
      } else if (e.isFile() && classifyExtension(e.name)) {
        const [buf, st] = await Promise.all([fsp.readFile(abs), fsp.stat(abs)]);
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        out.set(nextRel, { sha256, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
      }
    }
  }

  await walk(rootDir, "");
  return out;
}

describe("Original media immutability invariants", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("never modifies, moves, renames, or deletes any photo or video file across every tool", async () => {
    const work = await makeTempWorkspace("expose-invariants-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    const tripDir = path.join(libDir, "01 Trip");
    await fsp.mkdir(tripDir, { recursive: true });

    // Copy all fixture media files into tripDir
    const entries = await fsp.readdir(FIXTURES_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && !e.name.endsWith(".xmp")) {
        await fsp.copyFile(path.join(FIXTURES_DIR, e.name), path.join(tripDir, e.name));
      }
    }

    const before = await snapshotMediaFiles(libDir);
    expect(before.size).toBeGreaterThanOrEqual(10);

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      editExistingSidecars: true,
    });

    try {
      // Exercise every single MCP tool
      const st = await h.callToolJson("library_status");
      expect(st.isError).toBe(false);

      const idx = await h.callToolJson("index_library", { wait_seconds: 20 });
      expect(idx.isError).toBe(false);
      expect(idx.data.state).toBe("done");

      const ov = await h.callToolJson("library_overview");
      expect(ov.isError).toBe(false);

      const labels = await h.callToolJson("list_labels");
      expect(labels.isError).toBe(false);

      const trips = await h.callToolJson("list_trips");
      expect(trips.isError).toBe(false);

      const contentSearch = await h.callToolJson("search_photos", { content: "outdoor", limit: 10 });
      expect(contentSearch.isError).toBe(false);

      const search = await h.callToolJson<{ photos: Array<{ id: string; kind: string }> }>(
        "search_photos",
        { limit: 50 }
      );
      expect(search.isError).toBe(false);
      const allIds = search.data.photos.map((p) => p.id);
      const imageIds = search.data.photos.filter((p) => p.kind !== "video").map((p) => p.id);

      const one = await h.callToolJson("get_photo", { id: imageIds[0] });
      expect(one.isError).toBe(false);

      const viewThumb = await h.callTool("view_photos", { ids: imageIds.slice(0, 4), size: "thumb" });
      expect(viewThumb.isError).toBe(false);

      const viewMed = await h.callTool("view_photos", { ids: imageIds.slice(0, 2), size: "medium" });
      expect(viewMed.isError).toBe(false);

      const grid = await h.callTool("grid_preview", { ids: imageIds.slice(0, 4), aspect: "square" });
      expect(grid.isError).toBe(false);

      const colCreate = await h.callToolJson("manage_collection", {
        action: "add",
        collection: "Best Shots",
        ids: allIds.slice(0, 3),
      });
      expect(colCreate.isError).toBe(false);

      const cols = await h.callToolJson("list_collections");
      expect(cols.isError).toBe(false);

      const rate = await h.callToolJson("set_rating", { ids: allIds, rating: 5 });
      expect(rate.isError).toBe(false);

      const pick = await h.callToolJson("set_pick", { ids: allIds, pick: "pick" });
      expect(pick.isError).toBe(false);

      const hist = await h.callToolJson("history");
      expect(hist.isError).toBe(false);

      // Undo both mark actions
      const u1 = await h.callToolJson("undo_last_action");
      expect(u1.isError).toBe(false);
      const u2 = await h.callToolJson("undo_last_action");
      expect(u2.isError).toBe(false);
    } finally {
      await h.close();
    }

    const after = await snapshotMediaFiles(libDir);
    expect(after.size).toBe(before.size);
    for (const [rel, snapBefore] of before.entries()) {
      const snapAfter = after.get(rel);
      expect(snapAfter, `Missing media file after run: ${rel}`).toBeDefined();
      expect(snapAfter!.sha256, `SHA-256 changed for ${rel}`).toBe(snapBefore.sha256);
      expect(snapAfter!.size, `Size changed for ${rel}`).toBe(snapBefore.size);
      expect(snapAfter!.mtimeMs, `mtime changed for ${rel}`).toBe(snapBefore.mtimeMs);
    }
  });
});
