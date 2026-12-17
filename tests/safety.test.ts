import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { openDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/schema.js";
import { assertWritablePathAllowed, safeResolveInsideRoot } from "../src/safety/paths.js";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace } from "./helpers/mcp_client.js";

describe("Safety, containment, read-only, offline drive, and sql.js fallback", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    delete process.env.EXPOSE_FORCE_SQLJS;
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("rejects path traversal, absolute paths, null bytes, and disallowed write targets", () => {
    const root = "/tmp/fake-root";
    const data = "/tmp/fake-data";
    expect(() => safeResolveInsideRoot(root, "../secret.txt")).toThrow();
    expect(() => safeResolveInsideRoot(root, "a/../../secret.txt")).toThrow();
    expect(() => safeResolveInsideRoot(root, "/etc/passwd")).toThrow();
    expect(() => safeResolveInsideRoot(root, "foo\0bar.arw")).toThrow();
    expect(safeResolveInsideRoot(root, "trip/DSC0001.ARW")).toBe(
      path.resolve(root, "trip/DSC0001.ARW")
    );

    // Writable path invariant: media files in root are NEVER writable
    expect(() => assertWritablePathAllowed("/tmp/fake-root/DSC0001.ARW", data, root)).toThrow();
    expect(() => assertWritablePathAllowed("/tmp/fake-root/photo.jpg", data, root)).toThrow();
    expect(() => assertWritablePathAllowed("/tmp/other/file.xmp", data, root)).toThrow();
    // Sidecar in root and files in dataDir ARE allowed
    expect(() => assertWritablePathAllowed("/tmp/fake-root/DSC0001.xmp", data, root)).not.toThrow();
    expect(() => assertWritablePathAllowed("/tmp/fake-data/library.db", data, root)).not.toThrow();
  });

  it("enforces single library folder in CLI config", () => {
    expect(() => parseConfig(["--folder", "/a", "--folder", "/b"], {})).toThrow(
      /one library folder/i
    );
    const single = parseConfig(["--folder", "/a", "--permission", "read-only"], {});
    expect(single.allowChanges).toBe(false);
    expect(single.editExistingSidecars).toBe(false);
  });

  it("skips AppleDouble files, *.lrdata folders, and symlinks pointing outside root", async () => {
    const work = await makeTempWorkspace("expose-safety-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const outsideDir = path.join(work, "outside");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(path.join(libDir, "Test.lrdata", "previews"), { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "._DSC0001.ARW"), path.join(libDir, "._DSC0001.ARW"));
    await fsp.copyFile(
      path.join(FIXTURES_DIR, "sample.jpg"),
      path.join(libDir, "Test.lrdata", "previews", "fake.jpg")
    );
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(outsideDir, "secret.jpg"));
    await fsp.symlink(path.join(outsideDir, "secret.jpg"), path.join(libDir, "escape.jpg"));
    await fsp.symlink(outsideDir, path.join(libDir, "escape-dir"));

    // Also place a symlinked .xmp sidecar to prove writer refuses symlinked sidecars
    const fakeOutsideXmp = path.join(outsideDir, "target.xmp");
    await fsp.writeFile(fakeOutsideXmp, "DO NOT TOUCH", "utf8");
    await fsp.symlink(fakeOutsideXmp, path.join(libDir, "sample.xmp"));

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      editExistingSidecars: true,
    });
    try {
      const idx = await h.callToolJson("index_library", { wait_seconds: 15 });
      expect(idx.data.scanned).toBe(1);

      const search = await h.callToolJson<{ photos: Array<{ id: string }> }>("search_photos");
      expect(search.data.photos.map((p) => p.id)).toEqual(["sample.ARW"]);

      // Attempting to rate sample.ARW whose sidecar is a symlink must refuse cleanly
      const rate = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 5 });
      expect(rate.data.changed).toBe(0);
      expect(await fsp.readFile(fakeOutsideXmp, "utf8")).toBe("DO NOT TOUCH");
    } finally {
      await h.close();
    }
  });

  it("refuses all change tools in read-only mode", async () => {
    const work = await makeTempWorkspace("expose-ro-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));

    const h = await createTestHarness({ libraryFolder: libDir, dataDir, allowChanges: false });
    try {
      await h.callToolJson("index_library", { wait_seconds: 15 });

      const r1 = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 4 });
      expect(r1.isError).toBe(true);
      expect(r1.rawText).toContain("Read only");

      const r2 = await h.callToolJson("set_pick", { ids: ["sample.ARW"], pick: "pick" });
      expect(r2.isError).toBe(true);

      const r3 = await h.callToolJson("manage_collection", {
        action: "create",
        collection: "Favorites",
      });
      expect(r3.isError).toBe(true);

      const r4 = await h.callToolJson("undo_last_action");
      expect(r4.isError).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("stays usable offline after indexing and preserves all rows if drive disconnects", async () => {
    const work = await makeTempWorkspace("expose-offline-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const movedDir = path.join(work, "lib-unplugged");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "sample.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "sample.jpg"));

    const h = await createTestHarness({ libraryFolder: libDir, dataDir, allowChanges: true });
    try {
      const idx = await h.callToolJson("index_library", { wait_seconds: 15 });
      expect(idx.data.state).toBe("done");
      expect(idx.data.thumbs_made).toBe(2);

      // Simulate unplugging external SSD
      await fsp.rename(libDir, movedDir);

      const status = await h.callToolJson<{ roots: Array<{ online: boolean }>; counts: { total: number } }>(
        "library_status"
      );
      expect(status.data.roots[0].online).toBe(false);
      expect(status.data.counts.total).toBe(2);

      // index_library fails cleanly and preserves existing rows
      const reindex = await h.callToolJson("index_library");
      expect(reindex.isError).toBe(true);
      expect(reindex.rawText.toLowerCase()).toContain("offline");

      // Read tools + cached 384px thumb view + grid + SQLite collections all work offline
      const search = await h.callToolJson<{ drive_online: boolean; total: number }>("search_photos");
      expect(search.isError).toBe(false);
      expect(search.data.drive_online).toBe(false);
      expect(search.data.total).toBe(2);

      const view = await h.callTool("view_photos", { ids: ["sample.ARW"], size: "thumb" });
      expect(view.isError).toBe(false);
      expect(view.content.some((c) => c.type === "image")).toBe(true);

      const grid = await h.callTool("grid_preview", { ids: ["sample.ARW", "sample.jpg"] });
      expect(grid.isError).toBe(false);
      expect(grid.content.some((c) => c.type === "image")).toBe(true);

      const col = await h.callToolJson("manage_collection", {
        action: "add",
        collection: "Offline Picks",
        ids: ["sample.ARW"],
      });
      expect(col.isError).toBe(false);

      // Uncached medium preview and RAW sidecar write fail cleanly when offline
      const med = await h.callTool("view_photos", { ids: ["sample.ARW"], size: "medium" });
      expect(med.isError).toBe(true);

      const rateRaw = await h.callToolJson("set_rating", { ids: ["sample.ARW"], rating: 5 });
      expect(rateRaw.isError).toBe(true);
      expect(rateRaw.rawText.toLowerCase()).toContain("offline");
    } finally {
      await h.close();
    }
  });

  it("falls back cleanly to sql.js WASM when node:sqlite is forced off", async () => {
    const work = await makeTempWorkspace("expose-sqljs-");
    tempDirs.push(work);
    process.env.EXPOSE_FORCE_SQLJS = "1";
    const db = await openDatabase(work);
    expect(db.engine).toBe("sql.js");
    initSchema(db);
    db.prepare("INSERT INTO index_state (key, value_json) VALUES (?, ?)").run("ping", '"ok"');
    db.close();

    // Reopen and verify persistence on disk
    const db2 = await openDatabase(work);
    const row = db2.prepare("SELECT value_json FROM index_state WHERE key = ?").get<{ value_json: string }>("ping");
    expect(row?.value_json).toBe('"ok"');
    db2.close();
  });
});
