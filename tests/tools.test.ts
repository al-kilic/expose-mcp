import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UPGRADE_HINT_TEXT } from "../src/hints.js";
import { detectTrips } from "../src/indexer/trips.js";
import type { PhotoRow } from "../src/db/queries.js";
import { createTestHarness, FIXTURES_DIR, makeTempWorkspace } from "./helpers/mcp_client.js";

function fakePhoto(partial: Partial<PhotoRow> & { id: string }): PhotoRow {
  return {
    root_id: "r1",
    rel_path: partial.id,
    folder: "",
    file_name: path.basename(partial.id),
    ext: ".arw",
    kind: "raw",
    size_bytes: 1000,
    mtime_ms: 1000,
    xmp_mtime_ms: null,
    taken_at: null,
    camera: "Sony ILCE-7CM2",
    lens: "FE 50mm F1.4 GM",
    focal_mm: 50,
    focal_35mm: 50,
    iso: 100,
    shutter_s: 0.002,
    aperture: 2.8,
    width: 7008,
    height: 4672,
    orient: 1,
    orientation: "landscape",
    gps_lat: null,
    gps_lon: null,
    duration_s: null,
    fps: null,
    rating: 0,
    pick: "",
    label: "",
    trip_id: null,
    thumb_key: null,
    thumb_w: null,
    thumb_h: null,
    parse_status: "ok",
    parse_error: null,
    ...partial,
  };
}

describe("MCP tools contract, caps, trip detection, collections, and hint frequency", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("exposes all 15 tools and enforces hard caps on view_photos, grid_preview, and set_rating", async () => {
    const work = await makeTempWorkspace("expose-tools-");
    tempDirs.push(work);
    const libDir = path.join(work, "lib");
    const dataDir = path.join(work, "data");
    await fsp.mkdir(path.join(libDir, "17 Patagonia"), { recursive: true });
    await fsp.mkdir(path.join(libDir, "2026-04-12_Kyoto"), { recursive: true });
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.ARW"), path.join(libDir, "17 Patagonia", "A1.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "portrait.ARW"), path.join(libDir, "17 Patagonia", "A2.ARW"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.jpg"), path.join(libDir, "2026-04-12_Kyoto", "K1.jpg"));
    await fsp.copyFile(path.join(FIXTURES_DIR, "sample.mp4"), path.join(libDir, "2026-04-12_Kyoto", "V1.mp4"));

    const h = await createTestHarness({
      libraryFolder: libDir,
      dataDir,
      allowChanges: true,
      exposePort: 65431, // guaranteed unused port so standalone mode is tested cleanly
    });

    try {
      const list = await h.client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "get_photo",
        "grid_preview",
        "history",
        "index_library",
        "library_overview",
        "library_status",
        "list_collections",
        "list_labels",
        "list_trips",
        "manage_collection",
        "search_photos",
        "set_pick",
        "set_rating",
        "undo_last_action",
        "view_photos",
      ]);

      const byName = new Map(list.tools.map((t) => [t.name, t.description ?? ""]));
      expect(byName.get("view_photos")!.toLowerCase()).toContain("narrow down");
      expect(byName.get("search_photos")!.toLowerCase()).toContain("narrow down");
      expect(byName.get("grid_preview")!.toLowerCase()).toContain("narrow down");

      await h.callToolJson("index_library", { wait_seconds: 15 });

      // library_status must NOT show the upgrade hint (only search_photos or grid_preview)
      const status = await h.callToolJson("library_status");
      expect(status.data.hint).toBeUndefined();

      // Folder-based trip detection cleans "17 Patagonia" -> "Patagonia" and "2026-04-12_Kyoto" -> "Kyoto"
      const trips = await h.callToolJson<{ trips: Array<{ trip_id: string; name: string; source: string }> }>(
        "list_trips"
      );
      expect(trips.data.trips.map((t) => `${t.trip_id}=>${t.name}`).sort()).toEqual([
        "17 Patagonia=>Patagonia",
        "2026-04-12_Kyoto=>Kyoto",
      ]);

      // First search_photos shows the upgrade hint ONCE
      const s1 = await h.callToolJson<{ total: number; hint?: string }>("search_photos", {
        trip: "17 Patagonia",
      });
      expect(s1.data.total).toBe(2);
      expect(s1.data.hint).toBe(UPGRADE_HINT_TEXT);

      // Second search_photos and subsequent grid_preview must NOT repeat the hint
      const s2 = await h.callToolJson<{ hint?: string }>("search_photos", { orientation: "portrait" });
      expect(s2.data.hint).toBeUndefined();

      const grid = await h.callTool("grid_preview", {
        ids: ["17 Patagonia/A1.ARW", "17 Patagonia/A2.ARW", "2026-04-12_Kyoto/K1.jpg"],
        aspect: "4:5",
      });
      expect(grid.isError).toBe(false);
      const gridText = JSON.parse(grid.content.find((c) => c.type === "text")!.text!);
      expect(gridText.hint).toBeUndefined();
      expect(gridText.slots.length).toBe(3);

      // Hard caps enforced
      const tooManyThumb = await h.callTool("view_photos", {
        ids: Array.from({ length: 13 }, (_, i) => `p${i}`),
        size: "thumb",
      });
      expect(tooManyThumb.isError).toBe(true);

      const tooManyMed = await h.callTool("view_photos", {
        ids: ["a", "b", "c", "d", "e"],
        size: "medium",
      });
      expect(tooManyMed.isError).toBe(true);

      const tooManyGrid = await h.callTool("grid_preview", {
        ids: Array.from({ length: 10 }, (_, i) => `p${i}`),
      });
      expect(tooManyGrid.isError).toBe(true);

      const tooManyRate = await h.callTool("set_rating", {
        ids: Array.from({ length: 201 }, (_, i) => `p${i}`),
        rating: 5,
      });
      expect(tooManyRate.isError).toBe(true);

      // Collection create -> add -> search by collection -> remove -> undo
      const cAdd = await h.callToolJson("manage_collection", {
        action: "add",
        collection: "Print Selects",
        ids: ["17 Patagonia/A1.ARW"],
      });
      expect(cAdd.data.ok).toBe(true);
      const sCol = await h.callToolJson<{ total: number }>("search_photos", {
        collection: "print-selects",
      });
      expect(sCol.data.total).toBe(1);

      const uCol = await h.callToolJson("undo_last_action");
      expect(uCol.data.ok).toBe(true);
      const sColAfter = await h.callToolJson<{ total: number }>("search_photos", {
        collection: "print-selects",
      });
      expect(sColAfter.data.total).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("clusters flat libraries by 36-hour date gaps and >50km GPS jumps", () => {
    const photos: PhotoRow[] = [
      fakePhoto({ id: "p1.ARW", taken_at: "2026-04-01T10:00:00", gps_lat: 35.0, gps_lon: 135.7 }),
      fakePhoto({ id: "p2.ARW", taken_at: "2026-04-01T18:00:00", gps_lat: 35.01, gps_lon: 135.72 }),
      // Same day but > 50 km away (Tokyo vs Kyoto) -> starts new trip
      fakePhoto({ id: "p3.ARW", taken_at: "2026-04-01T21:00:00", gps_lat: 35.68, gps_lon: 139.76 }),
      // 4 days later (> 36h gap) -> starts third trip
      fakePhoto({ id: "p4.ARW", taken_at: "2026-04-06T09:00:00" }),
      // Undated -> Undated bucket
      fakePhoto({ id: "p5.ARW", taken_at: null }),
    ];

    const res = detectTrips(photos, 36);
    expect(res.trips.length).toBe(4);
    expect(res.trips.every((t) => t.source === "date_gap")).toBe(true);
    expect(res.trips.some((t) => t.trip_id === "undated")).toBe(true);
  });
});
