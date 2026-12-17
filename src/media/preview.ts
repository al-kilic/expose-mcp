import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { extractThumbnail } from "extract-raw-preview";
import sharp from "sharp";
import type { PhotoKind } from "../db/queries.js";
import { assertWritablePathAllowed } from "../safety/paths.js";
import { rotationDegreesFromOrient } from "./formats.js";
import { readJpegDimensionsFromBuffer } from "./raw_meta.js";

const execFileAsync = promisify(execFile);

// Bound sharp memory usage so indexing thousands of RAWs stays under ~200 MB RSS
sharp.cache({ memory: 64, items: 50 });
sharp.concurrency(4);

const MAX_PREVIEW_SLICE_BYTES = 25 * 1024 * 1024;
const MEDIUM_LRU_MAX_BYTES = 250 * 1024 * 1024;
const CANON_CR3_UUID = Buffer.from("85c0b687820f11e08111f4ce462b6a48", "hex");

export interface PreviewCandidate {
  offset: number;
  length: number;
  width: number;
  height: number;
  decodable: boolean;
}

export interface GeneratedThumb {
  thumbKey: string;
  absPath: string;
  width: number;
  height: number;
}

export function thumbKeyForId(photoId: string): string {
  const hash = crypto.createHash("sha1").update(photoId).digest("hex");
  return `${hash.slice(0, 2)}/${hash}.jpg`;
}

export function thumbPathForKey(dataDir: string, subdir: "thumbs" | "medium", thumbKey: string): string {
  return path.join(dataDir, subdir, thumbKey);
}

async function readRange(fh: fsp.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

/**
 * Inspects the first bytes of a candidate slice to verify it is a decodable baseline/progressive JPEG
 * (rejecting lossless JPEG SOF3 used for RAW sensor compression in CR2/DNG).
 */
async function probeJpegCandidate(
  fh: fsp.FileHandle,
  fileSize: number,
  offset: number,
  length: number
): Promise<PreviewCandidate | null> {
  if (offset < 0 || length < 128 || length > MAX_PREVIEW_SLICE_BYTES || offset + length > fileSize) {
    return null;
  }
  const probeLen = Math.min(length, 64 * 1024);
  const head = await readRange(fh, offset, probeLen);
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
    return null;
  }
  // Walk JPEG markers to verify SOF0/SOF1/SOF2 (decodable) vs SOF3 (lossless RAW)
  let i = 2;
  while (i + 4 < head.length) {
    if (head[i] !== 0xff) {
      i++;
      continue;
    }
    while (i < head.length && head[i] === 0xff) i++;
    if (i >= head.length) break;
    const marker = head[i++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (i + 2 > head.length) break;
    const segLen = (head[i] << 8) | head[i + 1];
    if (segLen < 2) break;
    if (marker === 0xc3 || marker === 0xc7 || marker === 0xcb || marker === 0xcf) {
      // Lossless JPEG (RAW sensor data) - not a standard preview
      return null;
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (i + 7 <= head.length) {
        const height = (head[i + 3] << 8) | head[i + 4];
        const width = (head[i + 5] << 8) | head[i + 6];
        if (width > 0 && height > 0) {
          return { offset, length, width, height, decodable: true };
        }
      }
      break;
    }
    i += segLen;
  }
  // Valid JPEG header whose SOF was beyond 64KB (rare large APP segments)
  return { offset, length, width: 0, height: 0, decodable: true };
}

/**
 * Bounded TIFF / TIFF-EP / ORF / RW2 IFD walker that locates embedded JPEG preview offsets
 * without ever reading the full 40-100 MB RAW sensor payload into memory.
 */
async function findTiffPreviewCandidates(
  fh: fsp.FileHandle,
  fileSize: number
): Promise<PreviewCandidate[]> {
  if (fileSize < 16) return [];
  const hdr = await readRange(fh, 0, 16);
  const le = hdr[0] === 0x49 && hdr[1] === 0x49;
  const be = hdr[0] === 0x4d && hdr[1] === 0x4d;
  if (!le && !be) return [];

  const readU16 = (b: Buffer, o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const readU32 = (b: Buffer, o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));

  const magic = readU16(hdr, 2);
  // Standard TIFF (0x002A), Olympus ORF (0x4F52 / 0x5352), Panasonic RW2 (0x0055)
  if (magic !== 0x002a && magic !== 0x4f52 && magic !== 0x5352 && magic !== 0x0055) {
    return [];
  }

  const firstIfd = readU32(hdr, 4);
  const visited = new Set<number>();
  const queue: number[] = [firstIfd];
  const rawSpans: Array<{ offset: number; length: number }> = [];

  const MAX_IFDS = 24;
  while (queue.length > 0 && visited.size < MAX_IFDS) {
    const ifdOff = queue.shift()!;
    if (ifdOff === 0 || ifdOff + 2 >= fileSize || visited.has(ifdOff)) continue;
    visited.add(ifdOff);

    const countBuf = await readRange(fh, ifdOff, 2);
    if (countBuf.length < 2) continue;
    const count = readU16(countBuf, 0);
    if (count === 0 || count > 512) continue;

    const tableBytes = count * 12 + 4;
    if (ifdOff + 2 + tableBytes > fileSize) continue;
    const table = await readRange(fh, ifdOff + 2, tableBytes);

    let jpgStart = 0;
    let jpgLen = 0;
    let stripOff = 0;
    let stripLen = 0;
    let compression = 0;
    let rw2JpgOff = 0;
    let rw2JpgLen = 0;

    for (let i = 0; i < count; i++) {
      const e = i * 12;
      const tag = readU16(table, e);
      const type = readU16(table, e + 2);
      const cnt = readU32(table, e + 4);
      const val32 = readU32(table, e + 8);
      const val16 = readU16(table, e + 8);
      const val = type === 3 && cnt === 1 ? val16 : val32;

      if (tag === 0x0201) jpgStart = val;
      else if (tag === 0x0202) jpgLen = val;
      else if (tag === 0x0111 && cnt === 1) stripOff = val;
      else if (tag === 0x0117 && cnt === 1) stripLen = val;
      else if (tag === 0x0103) compression = val;
      else if (tag === 0x002e && magic === 0x0055 && cnt > 128) {
        rw2JpgOff = val32;
        rw2JpgLen = cnt;
      } else if (tag === 0x014a) {
        // SubIFDs
        if (cnt === 1) {
          queue.push(val32);
        } else if (cnt > 1 && cnt <= 16 && val32 + cnt * 4 <= fileSize) {
          const subBuf = await readRange(fh, val32, cnt * 4);
          for (let s = 0; s < cnt; s++) {
            queue.push(readU32(subBuf, s * 4));
          }
        }
      } else if (tag === 0x8769) {
        // ExifIFD (rarely has preview, sometimes MakerNote)
        queue.push(val32);
      }
    }

    if (jpgStart > 0 && jpgLen > 128) {
      rawSpans.push({ offset: jpgStart, length: jpgLen });
    }
    if (stripOff > 0 && stripLen > 128 && (compression === 6 || compression === 7)) {
      rawSpans.push({ offset: stripOff, length: stripLen });
    }
    if (rw2JpgOff > 0 && rw2JpgLen > 128) {
      rawSpans.push({ offset: rw2JpgOff, length: rw2JpgLen });
    }

    const nextIfd = readU32(table, count * 12);
    if (nextIfd > 0 && nextIfd < fileSize) {
      queue.push(nextIfd);
    }
  }

  // Deduplicate spans and validate JPEG headers
  const seen = new Set<string>();
  const candidates: PreviewCandidate[] = [];
  for (const sp of rawSpans) {
    const key = `${sp.offset}:${sp.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const cand = await probeJpegCandidate(fh, fileSize, sp.offset, sp.length);
    if (cand) candidates.push(cand);
  }
  return candidates;
}

/**
 * Bounded Canon CR3 preview locator: finds PRVW or THMB inside moov/uuid or top-level uuid.
 */
async function findCr3PreviewCandidates(
  fh: fsp.FileHandle,
  fileSize: number
): Promise<PreviewCandidate[]> {
  let off = 0;
  const hdr = Buffer.alloc(16);
  const candidates: PreviewCandidate[] = [];

  while (off + 8 <= fileSize) {
    const { bytesRead } = await fh.read(hdr, 0, 16, off);
    if (bytesRead < 8) break;
    let size = hdr.readUInt32BE(0);
    const type = hdr.subarray(4, 8).toString("latin1");
    let headerSize = 8;
    if (size === 1 && bytesRead >= 16) {
      size = Number(hdr.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - off;
    }
    if (size < headerSize || off + size > fileSize) break;

    if (type === "uuid" && size >= headerSize + 16) {
      const uuid = await readRange(fh, off + headerSize, 16);
      // Canon preview uuid: eaf42b5e-1c98-4b88-b9fb-b7dc406e4d16
      if (uuid.toString("hex") === "eaf42b5e1c984b88b9fbb7dc406e4d16") {
        let sub = off + headerSize + 24; // 16-byte uuid + 8-byte flags/reserved
        const end = off + size;
        while (sub + 8 <= end) {
          const sh = await readRange(fh, sub, 8);
          if (sh.length < 8) break;
          const sSize = sh.readUInt32BE(0);
          const sType = sh.subarray(4, 8).toString("latin1");
          if (sSize < 8 || sub + sSize > end) break;
          if (sType === "PRVW" && sSize > 24) {
            const c = await probeJpegCandidate(fh, fileSize, sub + 24, sSize - 24);
            if (c) candidates.push(c);
          }
          sub += sSize;
        }
      }
    } else if (type === "moov") {
      // Also check THMB inside moov -> Canon CR3 uuid
      const readLen = Math.min(size - headerSize, 4 * 1024 * 1024);
      const moovBuf = await readRange(fh, off + headerSize, readLen);
      let pos = 0;
      while (pos + 8 <= moovBuf.length) {
        const bSize = moovBuf.readUInt32BE(pos);
        const bType = moovBuf.subarray(pos + 4, pos + 8).toString("latin1");
        if (bSize < 8 || pos + bSize > moovBuf.length) break;
        if (bType === "uuid" && bSize >= 24 && moovBuf.subarray(pos + 8, pos + 24).equals(CANON_CR3_UUID)) {
          let sub = pos + 24;
          const end = pos + bSize;
          while (sub + 8 <= end) {
            const sSize = moovBuf.readUInt32BE(sub);
            const sType = moovBuf.subarray(sub + 4, sub + 8).toString("latin1");
            if (sSize < 8 || sub + sSize > end) break;
            if (sType === "THMB" && sSize > 24) {
              const absJpgOff = off + headerSize + sub + 24;
              const c = await probeJpegCandidate(fh, fileSize, absJpgOff, sSize - 24);
              if (c) candidates.push(c);
            }
            sub += sSize;
          }
        }
        pos += bSize;
      }
    }
    off += size;
  }
  return candidates;
}

/**
 * Bounded Fujifilm RAF preview locator (offset at byte 84, length at byte 88).
 */
async function findRafPreviewCandidates(
  fh: fsp.FileHandle,
  fileSize: number
): Promise<PreviewCandidate[]> {
  if (fileSize < 96) return [];
  const hdr = await readRange(fh, 0, 96);
  if (hdr.subarray(0, 15).toString("ascii") !== "FUJIFILMCCD-RAW") return [];
  const offset = hdr.readUInt32BE(84);
  const length = hdr.readUInt32BE(88);
  const c = await probeJpegCandidate(fh, fileSize, offset, length);
  return c ? [c] : [];
}

function chooseBestCandidate(candidates: PreviewCandidate[], targetPx: number): PreviewCandidate | null {
  if (candidates.length === 0) return null;
  const longEdge = (c: PreviewCandidate) => Math.max(c.width, c.height);
  // Prefer the smallest candidate whose long edge is >= targetPx (e.g. 1616x1080 instead of 7008x4672)
  const adequate = candidates
    .filter((c) => longEdge(c) >= targetPx)
    .sort((a, b) => a.length - b.length);
  if (adequate.length > 0) return adequate[0];
  // Otherwise pick the largest available preview
  return [...candidates].sort((a, b) => longEdge(b) - longEdge(a) || b.length - a.length)[0];
}

export async function extractRawPreviewBytes(
  absPath: string,
  ext: string,
  targetPx: number
): Promise<{ bytes: Buffer; orient?: number } | null> {
  const lowerExt = ext.toLowerCase();
  let fh: fsp.FileHandle | null = null;
  let fileSize = 0;

  try {
    fh = await fsp.open(absPath, "r");
    const st = await fh.stat();
    fileSize = st.size;
    if (fileSize < 64) return null;

    let candidates: PreviewCandidate[] = [];
    if (lowerExt === ".cr3") {
      candidates = await findCr3PreviewCandidates(fh, fileSize);
    } else if (lowerExt === ".raf") {
      candidates = await findRafPreviewCandidates(fh, fileSize);
    } else {
      candidates = await findTiffPreviewCandidates(fh, fileSize);
    }

    const best = chooseBestCandidate(candidates, targetPx);
    if (best) {
      const bytes = await readRange(fh, best.offset, best.length);
      return { bytes };
    }
  } catch {
    // Fall through to extract-raw-preview fallback
  } finally {
    if (fh) await fh.close().catch(() => {});
  }

  // Fallback to extract-raw-preview (e.g., Olympus MakerNote previews or unusual containers)
  if (fileSize > 0 && fileSize <= 100 * 1024 * 1024) {
    try {
      const res = await extractThumbnail(absPath, { maxBytes: MAX_PREVIEW_SLICE_BYTES });
      if (res.found && res.data.byteLength > 0) {
        return { bytes: Buffer.from(res.data), orient: res.orientation };
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function renderNormalizedJpeg(
  input: Buffer | string,
  targetPx: number,
  rawOrient: number,
  outPath: string,
  dataDir: string,
  quality = 78
): Promise<{ width: number; height: number }> {
  assertWritablePathAllowed(outPath, dataDir);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });

  const meta = await sharp(input, { failOn: "none" }).metadata();
  let pipeline = sharp(input, { failOn: "none" });

  // Bake upright orientation into pixels so Claude never sees sideways portraits.
  // If the embedded JPEG carries its own EXIF orientation (2..8), sharp().rotate() applies it.
  // Otherwise, fall back to the parent RAW file's IFD0 Orientation tag.
  if (meta.orientation && meta.orientation !== 1) {
    pipeline = pipeline.rotate();
  } else {
    const deg = rotationDegreesFromOrient(rawOrient);
    if (deg !== 0) {
      pipeline = pipeline.rotate(deg);
    }
  }

  const tmpPath = `${outPath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  assertWritablePathAllowed(tmpPath, dataDir);

  try {
    const info = await pipeline
      .resize(targetPx, targetPx, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality, mozjpeg: true })
      .toFile(tmpPath);
    await fsp.rename(tmpPath, outPath);
    return { width: info.width, height: info.height };
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function renderHeicMacOs(
  absPath: string,
  targetPx: number,
  outPath: string,
  dataDir: string
): Promise<{ width: number; height: number } | null> {
  if (process.platform !== "darwin") return null;
  assertWritablePathAllowed(outPath, dataDir);
  await fsp.mkdir(path.dirname(outPath), { recursive: true });

  const tmpPath = `${outPath}.${process.pid}.${Math.random().toString(16).slice(2)}.jpg`;
  assertWritablePathAllowed(tmpPath, dataDir);

  try {
    await execFileAsync(
      "/usr/bin/sips",
      ["-Z", String(targetPx), "-s", "format", "jpeg", "-s", "formatOptions", "78", absPath, "--out", tmpPath],
      { timeout: 15000 }
    );
    // Ensure EXIF orientation is baked and stripped cleanly via sharp
    const buf = await fsp.readFile(tmpPath);
    const dims = readJpegDimensionsFromBuffer(buf);
    const meta = await sharp(buf).metadata();
    if (meta.orientation && meta.orientation !== 1) {
      const res = await renderNormalizedJpeg(buf, targetPx, 1, outPath, dataDir, 78);
      await fsp.unlink(tmpPath).catch(() => {});
      return res;
    }
    await fsp.rename(tmpPath, outPath);
    return {
      width: meta.width ?? dims?.width ?? targetPx,
      height: meta.height ?? dims?.height ?? targetPx,
    };
  } catch {
    await fsp.unlink(tmpPath).catch(() => {});
    return null;
  }
}

export async function generateThumbnail(params: {
  photoId: string;
  absPath: string;
  ext: string;
  kind: PhotoKind;
  orient: number;
  dataDir: string;
  size: "thumb" | "medium";
}): Promise<GeneratedThumb | null> {
  if (params.kind === "video") return null;
  const targetPx = params.size === "medium" ? 768 : 384;
  const subdir = params.size === "medium" ? "medium" : "thumbs";
  const thumbKey = thumbKeyForId(params.photoId);
  const outPath = thumbPathForKey(params.dataDir, subdir, thumbKey);

  if (params.kind === "heic") {
    const res = await renderHeicMacOs(params.absPath, targetPx, outPath, params.dataDir);
    if (!res) return null;
    return { thumbKey, absPath: outPath, width: res.width, height: res.height };
  }

  if (params.kind === "jpeg") {
    const res = await renderNormalizedJpeg(
      params.absPath,
      targetPx,
      params.orient,
      outPath,
      params.dataDir,
      params.size === "medium" ? 82 : 78
    );
    return { thumbKey, absPath: outPath, width: res.width, height: res.height };
  }

  // RAW formats
  const extracted = await extractRawPreviewBytes(params.absPath, params.ext, targetPx);
  if (!extracted) return null;

  const effectiveOrient = extracted.orient ?? params.orient;
  const res = await renderNormalizedJpeg(
    extracted.bytes,
    targetPx,
    effectiveOrient,
    outPath,
    params.dataDir,
    params.size === "medium" ? 82 : 78
  );

  if (params.size === "medium") {
    void enforceMediumCacheLru(params.dataDir).catch(() => {});
  }

  return { thumbKey, absPath: outPath, width: res.width, height: res.height };
}

export async function enforceMediumCacheLru(
  dataDir: string,
  maxBytes = MEDIUM_LRU_MAX_BYTES
): Promise<void> {
  const medDir = path.join(dataDir, "medium");
  const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;

  async function collect(dir: string): Promise<void> {
    let items: import("node:fs").Dirent[];
    try {
      items = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        await collect(full);
      } else if (it.isFile() && it.name.endsWith(".jpg")) {
        try {
          const st = await fsp.stat(full);
          totalBytes += st.size;
          entries.push({ filePath: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  }

  await collect(medDir);
  if (totalBytes <= maxBytes) return;

  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of entries) {
    if (totalBytes <= maxBytes) break;
    assertWritablePathAllowed(e.filePath, dataDir);
    await fsp.unlink(e.filePath).catch(() => {});
    totalBytes -= e.size;
  }
}
