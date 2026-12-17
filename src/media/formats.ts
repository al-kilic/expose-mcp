import path from "node:path";
import type { PhotoKind } from "../db/queries.js";

export const RAW_EXTENSIONS = new Set([
  ".arw",
  ".cr2",
  ".cr3",
  ".nef",
  ".raf",
  ".dng",
  ".orf",
  ".rw2",
]);

export const JPEG_EXTENSIONS = new Set([".jpg", ".jpeg"]);
export const HEIC_EXTENSIONS = new Set([".heic", ".heif"]);
export const VIDEO_EXTENSIONS = new Set([".mp4", ".mov"]);

/**
 * Formats where expose-mcp writes <stem>.xmp sidecars on set_rating / set_pick.
 * Per spec & product decision: JPEG, HEIC, and DNG store ratings/picks in SQLite only
 * (never modify originals, never write ignored sidecars next to JPEG/HEIC/DNG).
 */
export const SIDECAR_WRITABLE_RAW_EXTENSIONS = new Set([
  ".arw",
  ".cr2",
  ".cr3",
  ".nef",
  ".raf",
  ".orf",
  ".rw2",
]);

export function classifyExtension(fileName: string): { ext: string; kind: PhotoKind } | null {
  const ext = path.extname(fileName).toLowerCase();
  if (!ext) return null;
  if (RAW_EXTENSIONS.has(ext)) return { ext, kind: "raw" };
  if (JPEG_EXTENSIONS.has(ext)) return { ext, kind: "jpeg" };
  if (HEIC_EXTENSIONS.has(ext)) return { ext, kind: "heic" };
  if (VIDEO_EXTENSIONS.has(ext)) return { ext, kind: "video" };
  return null;
}

export function supportsXmpSidecarWrite(ext: string): boolean {
  return SIDECAR_WRITABLE_RAW_EXTENSIONS.has(ext.toLowerCase());
}

export function rotationDegreesFromOrient(orient: number | undefined | null): number {
  switch (orient) {
    case 3:
      return 180;
    case 6:
      return 90;
    case 8:
      return 270;
    default:
      return 0;
  }
}

export function orientSwapsDimensions(orient: number | undefined | null): boolean {
  return orient === 5 || orient === 6 || orient === 7 || orient === 8;
}

export function computeOrientationLabel(
  width: number | null | undefined,
  height: number | null | undefined
): "landscape" | "portrait" | "square" | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  const ratio = width / height;
  if (ratio > 1.03) return "landscape";
  if (ratio < 0.97) return "portrait";
  return "square";
}

export function detectMagicFormat(buf: Uint8Array): string | null {
  if (buf.length < 12) return null;
  // JPEG SOI
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  // Fujifilm RAF
  if (buf.length >= 16) {
    const rafSig = Buffer.from(buf.subarray(0, 15)).toString("ascii");
    if (rafSig === "FUJIFILMCCD-RAW") return "raf";
  }
  // Olympus ORF: IIRO or IIRS
  if (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x52 && (buf[3] === 0x4f || buf[3] === 0x53)) {
    return "orf";
  }
  // Panasonic RW2: II\x55\x00
  if (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x55 && buf[3] === 0x00) {
    return "rw2";
  }
  // Standard TIFF (ARW, CR2, NEF, DNG)
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return "tiff";
  }
  // ISOBMFF (CR3, HEIC, MP4, MOV)
  const ftyp = Buffer.from(buf.subarray(4, 8)).toString("ascii");
  if (ftyp === "ftyp") {
    const brand = Buffer.from(buf.subarray(8, 12)).toString("ascii").toLowerCase();
    if (brand === "crx ") return "cr3";
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heis"].includes(brand)) return "heic";
    return "isobmff";
  }
  return null;
}
