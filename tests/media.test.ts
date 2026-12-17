import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { classifyExtension } from "../src/media/formats.js";
import { generateThumbnail } from "../src/media/preview.js";
import { extractMediaMetadata } from "../src/media/raw_meta.js";
import { FIXTURES_DIR, makeTempWorkspace, REAL_LIBRARY_DIR } from "./helpers/mcp_client.js";

const HAS_REAL_LIBRARY = Boolean(REAL_LIBRARY_DIR && fs.existsSync(REAL_LIBRARY_DIR));
const HAS_HEIC_SUPPORT =
  process.platform === "darwin" && fs.existsSync(path.join(FIXTURES_DIR, "sample.heic"));

async function collectSampleFiles(
  rootDir: string,
  maxFiles = 20
): Promise<Array<{ absPath: string; ext: string; kind: "raw" | "jpeg" | "heic" | "video" }>> {
  const found: Array<{ absPath: string; ext: string; kind: "raw" | "jpeg" | "heic" | "video" }> = [];
  async function walk(dir: string) {
    if (found.length >= maxFiles) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (found.length >= maxFiles) return;
      if (entry.name.startsWith("._") || entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".lrdata") || entry.name.endsWith(".lrcat-data")) continue;
        await walk(abs);
      } else if (entry.isFile()) {
        const cls = classifyExtension(entry.name);
        if (cls) found.push({ absPath: abs, ext: cls.ext, kind: cls.kind });
      }
    }
  }
  await walk(rootDir);
  return found;
}

describe("Media metadata & preview pipeline", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("extracts metadata and embedded previews for all 8 RAW formats and JPEG", async () => {
    const dataDir = await makeTempWorkspace("expose-media-");
    tempDirs.push(dataDir);

    const cases: Array<{ file: string; ext: string; kind: "raw" | "jpeg"; expectedBrand: string }> = [
      { file: "sample.ARW", ext: ".arw", kind: "raw", expectedBrand: "Sony" },
      { file: "sample.CR2", ext: ".cr2", kind: "raw", expectedBrand: "Canon" },
      { file: "sample.CR3", ext: ".cr3", kind: "raw", expectedBrand: "Canon" },
      { file: "sample.NEF", ext: ".nef", kind: "raw", expectedBrand: "Nikon" },
      { file: "sample.RAF", ext: ".raf", kind: "raw", expectedBrand: "Fujifilm" },
      { file: "sample.DNG", ext: ".dng", kind: "raw", expectedBrand: "Leica" },
      { file: "sample.ORF", ext: ".orf", kind: "raw", expectedBrand: "OM System" },
      { file: "sample.RW2", ext: ".rw2", kind: "raw", expectedBrand: "Panasonic" },
      { file: "sample.jpg", ext: ".jpg", kind: "jpeg", expectedBrand: "Sony" },
    ];

    for (const c of cases) {
      const absPath = path.join(FIXTURES_DIR, c.file);
      const meta = await extractMediaMetadata(absPath, c.ext, c.kind);
      expect(meta.parseStatus, `parseStatus for ${c.file}`).toBe("ok");
      expect(meta.camera, `camera for ${c.file}`).toContain(c.expectedBrand);
      expect(meta.takenAt, `takenAt for ${c.file}`).toMatch(/^2026-04-12T/);

      const thumb = await generateThumbnail({
        photoId: c.file,
        absPath,
        ext: c.ext,
        kind: c.kind,
        orient: meta.orient,
        dataDir,
        size: "thumb",
      });
      expect(thumb, `thumbnail for ${c.file}`).not.toBeNull();
      expect(thumb!.width).toBeGreaterThan(0);
      expect(thumb!.height).toBeGreaterThan(0);
      const info = await sharp(thumb!.absPath).metadata();
      expect(info.format).toBe("jpeg");
      expect(info.orientation).toBeUndefined();
    }
  });

  it("bakes portrait EXIF Orientation=6 upright with height > width and strips EXIF orientation", async () => {
    const dataDir = await makeTempWorkspace("expose-portrait-");
    tempDirs.push(dataDir);

    const absPath = path.join(FIXTURES_DIR, "portrait.ARW");
    const meta = await extractMediaMetadata(absPath, ".arw", "raw");
    expect(meta.orient).toBe(6);
    expect(meta.orientation).toBe("portrait");
    expect(meta.height!).toBeGreaterThan(meta.width!);

    const thumb = await generateThumbnail({
      photoId: "portrait.ARW",
      absPath,
      ext: ".arw",
      kind: "raw",
      orient: meta.orient,
      dataDir,
      size: "thumb",
    });
    expect(thumb).not.toBeNull();
    expect(thumb!.height).toBeGreaterThan(thumb!.width);

    const info = await sharp(thumb!.absPath).metadata();
    expect(info.height!).toBeGreaterThan(info.width!);
    expect(info.orientation).toBeUndefined();
  });

  it.skipIf(!HAS_HEIC_SUPPORT)("extracts HEIC metadata and renders thumbnail via macOS sips", async () => {
    const heicPath = path.join(FIXTURES_DIR, "sample.heic");

    const dataDir = await makeTempWorkspace("expose-heic-");
    tempDirs.push(dataDir);

    const meta = await extractMediaMetadata(heicPath, ".heic", "heic");
    expect(meta.parseStatus).not.toBe("error");

    const thumb = await generateThumbnail({
      photoId: "sample.heic",
      absPath: heicPath,
      ext: ".heic",
      kind: "heic",
      orient: meta.orient,
      dataDir,
      size: "thumb",
    });
    expect(thumb).not.toBeNull();
    expect(thumb!.width).toBeGreaterThan(0);
  });

  it("extracts MP4 metadata (duration, fps, rotated display dimensions, camera) without ffmpeg", async () => {
    const mp4Path = path.join(FIXTURES_DIR, "sample.mp4");
    const meta = await extractMediaMetadata(mp4Path, ".mp4", "video");
    expect(meta.parseStatus).toBe("ok");
    expect(meta.durationS).toBeCloseTo(5.0, 1);
    expect(meta.fps).toBeCloseTo(30, 0);
    // 1920x1080 rotated 90 degrees -> portrait 1080x1920
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(1920);
    expect(meta.orientation).toBe("portrait");
    expect(meta.camera).toBe("Apple iPhone 15 Pro");
  });

  it("handles corrupt 0-byte and truncated RAW files gracefully without throwing", async () => {
    const m1 = await extractMediaMetadata(path.join(FIXTURES_DIR, "corrupt.arw"), ".arw", "raw");
    expect(m1.parseStatus).toBe("error");

    const m2 = await extractMediaMetadata(path.join(FIXTURES_DIR, "truncated.cr3"), ".cr3", "raw");
    expect(m2.parseStatus).toBe("error");
  });

  it.skipIf(!HAS_REAL_LIBRARY)(
    "extracts metadata and previews from an opt-in real photo library (EXPOSE_REAL_LIBRARY)",
    async () => {
      const dataDir = await makeTempWorkspace("expose-real-");
      tempDirs.push(dataDir);

      const files = await collectSampleFiles(REAL_LIBRARY_DIR!, 12);
      expect(files.length).toBeGreaterThan(0);

      let parsedCount = 0;
      let thumbsGenerated = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const meta = await extractMediaMetadata(f.absPath, f.ext, f.kind);
        if (meta.parseStatus !== "error") {
          parsedCount++;
        }

        if (f.kind !== "video" && (f.kind !== "heic" || process.platform === "darwin")) {
          const thumb = await generateThumbnail({
            photoId: `real-sample-${i}`,
            absPath: f.absPath,
            ext: f.ext,
            kind: f.kind,
            orient: meta.orient,
            dataDir,
            size: "thumb",
          });
          if (thumb) {
            thumbsGenerated++;
            expect(Math.max(thumb.width, thumb.height)).toBeLessThanOrEqual(384);
            if (meta.orientation === "portrait") {
              expect(thumb.height).toBeGreaterThan(thumb.width);
            }
            const info = await sharp(thumb.absPath).metadata();
            expect(info.format).toBe("jpeg");
            expect(info.orientation).toBeUndefined();
          }
        }
      }

      expect(parsedCount).toBeGreaterThan(0);
      if (files.some((f) => f.kind === "raw" || f.kind === "jpeg")) {
        expect(thumbsGenerated).toBeGreaterThan(0);
      }
    }
  );
});
