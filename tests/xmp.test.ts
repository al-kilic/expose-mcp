import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseXmpContent } from "../src/xmp/reader.js";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace } from "./helpers/mcp_client.js";

describe("XMP sidecar merge, policy, and atomic undo", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("creates new RAW sidecars marked with exposemcp:CreatedBy, updates them, and deletes them cleanly on undo", async () => {
    const work = await makeTempWorkspace("expose-xmp-new-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));

    const h = await createTestHarness({ libraryFolder: libDir, dataDir, allowChanges: true });
    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      const r1 = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 4 });
      expect(r1.isError).toBe(false);
      expect(r1.data.changed).toBe(1);
      expect(r1.data.xmp_written).toBe(1);

      const xmpPath = path.join(libDir, "sample.xmp");
      const xml1 = await fsp.readFile(xmpPath, "utf8");
      const parsed1 = parseXmpContent(xml1);
      expect(parsed1.valid).toBe(true);
      expect(parsed1.createdByExposeMcp).toBe(true);
      expect(parsed1.rating).toBe(4);
      expect(xml1).toContain("exposemcp:CreatedBy");

      // Second edit on our own sidecar succeeds even with edit_existing_sidecars=false
      const p1 = await h.callToolJson("set_pick", { ids: ["sample.ARW"], pick: "pick" });
      expect(p1.isError).toBe(false);
      expect(p1.data.xmp_written).toBe(1);
      const parsed2 = parseXmpContent(await fsp.readFile(xmpPath, "utf8"));
      expect(parsed2.rating).toBe(4);
      expect(parsed2.pick).toBe("pick");

      // No leftover .tmp files
      const dirEntries = await fsp.readdir(libDir);
      expect(dirEntries.some((n) => n.endsWith(".tmp"))).toBe(false);

      // Undo pick -> sidecar remains with rating 4, pick cleared
      const u1 = await h.callToolJson("undo_last_action");
      expect(u1.data.ok).toBe(true);
      const parsedAfterU1 = parseXmpContent(await fsp.readFile(xmpPath, "utf8"));
      expect(parsedAfterU1.rating).toBe(4);
      expect(parsedAfterU1.pick).toBeNull();

      // Undo rating -> self-created sidecar is deleted
      const u2 = await h.callToolJson("undo_last_action");
      expect(u2.data.ok).toBe(true);
      expect((u2.data.deleted_created_sidecars as string[]).length).toBe(1);
      await expect(fsp.access(xmpPath)).rejects.toThrow();
    } finally {
      await h.close();
    }
  });

  it("refuses to edit pre-existing non-expose-mcp .xmp sidecars by default and updates nothing", async () => {
    const work = await makeTempWorkspace("expose-xmp-protect-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));
    const lrOriginal = await fsp.readFile(path.join(FIXTURES_DIR, "lightroom.xmp"), "utf8");
    await fsp.writeFile(path.join(libDir, "sample.xmp"), lrOriginal, "utf8");

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      editExistingSidecars: false,
    });
    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      // Existing Lightroom rating is 3
      const beforePhoto = await h.callToolJson("get_photo", { id: "sample.ARW" });
      expect(beforePhoto.data.rating).toBe(3);

      const res = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 5 });
      expect(res.data.changed).toBe(0);
      expect(res.data.xmp_written).toBe(0);
      expect((res.data.warnings as string[]).join(" ")).toContain("edit_existing_sidecars");

      // Neither XMP nor SQLite changed
      const afterDisk = await fsp.readFile(path.join(libDir, "sample.xmp"), "utf8");
      expect(afterDisk).toBe(lrOriginal);
      const afterPhoto = await h.callToolJson("get_photo", { id: "sample.ARW" });
      expect(afterPhoto.data.rating).toBe(3);
    } finally {
      await h.close();
    }
  });

  it("losslessly merges into existing Lightroom .xmp when edit_existing_sidecars=true and detects undo conflicts", async () => {
    const work = await makeTempWorkspace("expose-xmp-merge-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));
    const lrOriginal = await fsp.readFile(path.join(FIXTURES_DIR, "lightroom.xmp"), "utf8");
    const xmpPath = path.join(libDir, "sample.xmp");
    await fsp.writeFile(xmpPath, lrOriginal, "utf8");

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      editExistingSidecars: true,
    });
    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      const r = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 5 });
      expect(r.data.changed).toBe(1);
      expect(r.data.xmp_written).toBe(1);

      const merged = await fsp.readFile(xmpPath, "utf8");
      expect(merged).toContain('xmp:Rating="5"');
      expect(merged).toContain('crs:Exposure2012="+0.65"');
      expect(merged).toContain("crs:MaskGroupBasedCorrections");
      expect(merged).toContain("Patagonia");
      expect(merged).toContain("<?xpacket");
      expect(merged).toContain("Lightroom Develop settings must stay intact");
      // Foreign sidecar must NOT be stamped with exposemcp:CreatedBy
      expect(parseXmpContent(merged).createdByExposeMcp).toBe(false);

      // Simulate external Lightroom edit after AI action -> undo must report conflict and NOT clobber
      const externalEdit = merged.replace('crs:Exposure2012="+0.65"', 'crs:Exposure2012="+1.20"');
      await fsp.writeFile(xmpPath, externalEdit, "utf8");

      const conflictUndo = await h.callToolJson("undo_last_action");
      expect(conflictUndo.data.ok).toBe(false);
      expect((conflictUndo.data.conflicts as unknown[]).length).toBe(1);
      expect(await fsp.readFile(xmpPath, "utf8")).toBe(externalEdit);

      // With force=true, undo restores original byte-for-byte
      const forceUndo = await h.callToolJson("undo_last_action", { force: true });
      expect(forceUndo.data.ok).toBe(true);
      expect(await fsp.readFile(xmpPath, "utf8")).toBe(lrOriginal);
    } finally {
      await h.close();
    }
  });

  it("refuses malformed .xmp without clobbering and stores JPEG/DNG ratings in SQLite only", async () => {
    const work = await makeTempWorkspace("expose-xmp-bad-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));
    const badXml = await fsp.readFile(path.join(FIXTURES_DIR, "bad.xmp"), "utf8");
    await fsp.writeFile(path.join(libDir, "sample.xmp"), badXml, "utf8");
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "sample.jpg"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.DNG"), path.join(libDir, "sample.DNG"));

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      editExistingSidecars: true,
    });
    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      const badRes = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 4 });
      expect(badRes.data.changed).toBe(0);
      expect(await fsp.readFile(path.join(libDir, "sample.xmp"), "utf8")).toBe(badXml);

      // JPEG + DNG -> SQLite only, no sidecar created
      const nonSidecar = await h.callToolJson("set_rating", {
        ids: ["sample.jpg", "sample.DNG"],
        rating: 5,
      });
      expect(nonSidecar.data.changed).toBe(2);
      expect(nonSidecar.data.xmp_written).toBe(0);
      expect(nonSidecar.data.sqlite_only).toBe(2);
      expect((nonSidecar.data.warnings as string[]).join(" ")).toContain("SQLite index only");
      await expect(fsp.access(path.join(libDir, "sample.jpg.xmp"))).rejects.toThrow();
      await expect(fsp.access(path.join(libDir, "sample.DNG.xmp"))).rejects.toThrow();

      // Undo restores SQLite rating to 0
      const u = await h.callToolJson("undo_last_action");
      expect(u.data.ok).toBe(true);
      const j = await h.callToolJson("get_photo", { id: "sample.jpg" });
      expect(j.data.rating).toBe(0);
    } finally {
      await h.close();
    }
  });
});
