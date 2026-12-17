import fsp from "node:fs/promises";
import exifr from "exifr";
import type { OrientationLabel, PhotoKind } from "../db/queries.js";
import { computeOrientationLabel, orientSwapsDimensions } from "./formats.js";

const MAX_HEADER_READ = 512 * 1024;
const MAX_MOOV_READ = 4 * 1024 * 1024;
const MAX_META_READ = 512 * 1024;

// Canon CR3 UUID: 85c0b687-820f-11e0-8111-f4ce462b6a48
const CANON_CR3_UUID = Buffer.from("85c0b687820f11e08111f4ce462b6a48", "hex");
// QuickTime epoch offset: seconds between 1904-01-01 and 1970-01-01
const QT_EPOCH_OFFSET = 2082844800;

export interface ExtractedMetadata {
  takenAt: string | null;
  camera: string | null;
  lens: string | null;
  focalMm: number | null;
  focal35mm: number | null;
  iso: number | null;
  shutterS: number | null;
  aperture: number | null;
  width: number | null;
  height: number | null;
  orient: number;
  orientation: OrientationLabel;
  gpsLat: number | null;
  gpsLon: number | null;
  durationS: number | null;
  fps: number | null;
  rating: number | null;
  parseStatus: "ok" | "partial" | "error";
  parseError: string | null;
}

function emptyMeta(parseStatus: "ok" | "partial" | "error" = "ok", parseError: string | null = null): ExtractedMetadata {
  return {
    takenAt: null,
    camera: null,
    lens: null,
    focalMm: null,
    focal35mm: null,
    iso: null,
    shutterS: null,
    aperture: null,
    width: null,
    height: null,
    orient: 1,
    orientation: null,
    gpsLat: null,
    gpsLon: null,
    durationS: null,
    fps: null,
    rating: null,
    parseStatus,
    parseError,
  };
}

export function normalizeCamera(make?: string | null, model?: string | null): string | null {
  const m1 = (make || "").trim().replace(/\0/g, "");
  const m2 = (model || "").trim().replace(/\0/g, "");
  if (!m1 && !m2) return null;

  const cleanMake = (s: string): string => {
    const u = s.toUpperCase();
    if (u === "SONY" || u.startsWith("SONY ")) return "Sony";
    if (u.startsWith("NIKON")) return "Nikon";
    if (u.startsWith("CANON")) return "Canon";
    if (u.startsWith("FUJIFILM")) return "Fujifilm";
    if (u.startsWith("OLYMPUS")) return "Olympus";
    if (u.startsWith("OM DIGITAL")) return "OM System";
    if (u.startsWith("PANASONIC")) return "Panasonic";
    if (u.startsWith("LEICA")) return "Leica";
    if (u.startsWith("APPLE")) return "Apple";
    if (u.startsWith("RICOH")) return "Ricoh";
    if (u.startsWith("HASSELBLAD")) return "Hasselblad";
    return s;
  };

  if (!m1) return m2;
  const brand = cleanMake(m1);
  if (!m2) return brand;
  if (m2.toLowerCase().startsWith(brand.toLowerCase())) {
    return brand + m2.slice(brand.length);
  }
  return `${brand} ${m2}`;
}

export function normalizeExifDate(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === "string") {
    const s = val.trim().replace(/\0/g, "");
    // EXIF format: "2025:04:15 21:18:35" or ISO "2025-04-15T21:18:35+03:00"
    const m = s.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
    if (m) {
      const year = Number(m[1]);
      if (year >= 1970 && year <= 2100) {
        return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
      }
    }
    return null;
  }
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${val.getFullYear()}-${pad(val.getMonth() + 1)}-${pad(val.getDate())}T${pad(val.getHours())}:${pad(val.getMinutes())}:${pad(val.getSeconds())}`;
  }
  return null;
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function parseOrientNumber(v: unknown): number {
  if (typeof v === "number" && v >= 1 && v <= 8) return Math.round(v);
  if (typeof v === "string") {
    const lower = v.toLowerCase();
    if (lower.includes("90")) return 6;
    if (lower.includes("180")) return 3;
    if (lower.includes("270")) return 8;
    const n = Number.parseInt(v, 10);
    if (n >= 1 && n <= 8) return n;
  }
  return 1;
}

function parseGpsCoord(val: unknown, ref: unknown): number | null {
  let deg: number | null = null;
  if (typeof val === "number" && Number.isFinite(val)) {
    deg = val;
  } else if (Array.isArray(val) && val.length >= 3) {
    const d = asFiniteNumber(val[0]);
    const m = asFiniteNumber(val[1]);
    const s = asFiniteNumber(val[2]);
    if (d !== null && m !== null && s !== null) {
      deg = d + m / 60 + s / 3600;
    }
  }
  if (deg === null || !Number.isFinite(deg)) return null;
  if (typeof ref === "string" && (ref.toUpperCase() === "S" || ref.toUpperCase() === "W")) {
    deg = -Math.abs(deg);
  }
  return Math.round(deg * 1e6) / 1e6;
}

export function readJpegDimensionsFromBuffer(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    while (i < buf.length && buf[i] === 0xff) i++;
    if (i >= buf.length) break;
    const marker = buf[i++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (i + 2 > buf.length) break;
    const segLen = (buf[i] << 8) | buf[i + 1];
    if (segLen < 2) break;
    // SOF0, SOF1, SOF2 (baseline, extended, progressive)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (i + 7 <= buf.length) {
        const height = (buf[i + 3] << 8) | buf[i + 4];
        const width = (buf[i + 5] << 8) | buf[i + 6];
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    i += segLen;
  }
  return null;
}

function mapExifrToMetadata(raw: Record<string, unknown>, fallbackDims?: { width: number; height: number } | null): ExtractedMetadata {
  const meta = emptyMeta("ok");
  meta.takenAt =
    normalizeExifDate(raw.DateTimeOriginal) ||
    normalizeExifDate(raw.CreateDate) ||
    normalizeExifDate(raw.ModifyDate);

  meta.camera = normalizeCamera(
    typeof raw.Make === "string" ? raw.Make : null,
    typeof raw.Model === "string" ? raw.Model : null
  );
  const lensRaw = raw.LensModel || raw.Lens || raw.LensInfo;
  meta.lens = typeof lensRaw === "string" && lensRaw.trim() ? lensRaw.trim().replace(/\0/g, "") : null;

  meta.focalMm = asFiniteNumber(raw.FocalLength);
  meta.focal35mm = asFiniteNumber(raw.FocalLengthIn35mmFormat ?? raw.FocalLengthIn35mmFilm);
  const isoVal = Array.isArray(raw.ISO) ? raw.ISO[0] : raw.ISO ?? raw.ISOSpeedRatings;
  const isoNum = asFiniteNumber(isoVal);
  meta.iso = isoNum !== null ? Math.round(isoNum) : null;

  meta.shutterS = asFiniteNumber(raw.ExposureTime);
  meta.aperture = asFiniteNumber(raw.FNumber);
  meta.orient = parseOrientNumber(raw.Orientation);

  let rawW = asFiniteNumber(raw.ExifImageWidth ?? raw.ImageWidth ?? raw.PixelXDimension);
  let rawH = asFiniteNumber(raw.ExifImageHeight ?? raw.ImageHeight ?? raw.PixelYDimension);
  if ((!rawW || !rawH) && fallbackDims) {
    rawW = fallbackDims.width;
    rawH = fallbackDims.height;
  }
  if (rawW && rawH) {
    if (orientSwapsDimensions(meta.orient)) {
      meta.width = Math.round(rawH);
      meta.height = Math.round(rawW);
    } else {
      meta.width = Math.round(rawW);
      meta.height = Math.round(rawH);
    }
    meta.orientation = computeOrientationLabel(meta.width, meta.height);
  }

  meta.gpsLat = parseGpsCoord(raw.latitude ?? raw.GPSLatitude, raw.GPSLatitudeRef);
  meta.gpsLon = parseGpsCoord(raw.longitude ?? raw.GPSLongitude, raw.GPSLongitudeRef);

  const ratingNum = asFiniteNumber(raw.Rating);
  if (ratingNum !== null && ratingNum >= 0 && ratingNum <= 5) {
    meta.rating = Math.round(ratingNum);
  }

  return meta;
}

async function parseExifrBuffer(buf: Uint8Array): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await exifr.parse(buf, {
      tiff: true,
      exif: true,
      gps: true,
      xmp: true,
      translateValues: false,
      reviveValues: false,
      mergeOutput: true,
    });
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Thin ISOBMFF box walker for Canon CR3 metadata (moov -> Canon UUID -> CMT1/CMT2/CMT4).
 */
async function extractCr3Metadata(fh: fsp.FileHandle, fileSize: number): Promise<ExtractedMetadata> {
  let off = 0;
  const hdr = Buffer.alloc(16);
  let moovBuf: Buffer | null = null;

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
    if (type === "moov") {
      const readLen = Math.min(size - headerSize, MAX_MOOV_READ);
      moovBuf = Buffer.alloc(readLen);
      await fh.read(moovBuf, 0, readLen, off + headerSize);
      break;
    }
    off += size;
  }

  if (!moovBuf) {
    return emptyMeta("error", "CR3 missing moov box");
  }

  const merged: Record<string, unknown> = {};
  let pos = 0;
  while (pos + 8 <= moovBuf.length) {
    let size = moovBuf.readUInt32BE(pos);
    const type = moovBuf.subarray(pos + 4, pos + 8).toString("latin1");
    let headerSize = 8;
    if (size === 1 && pos + 16 <= moovBuf.length) {
      size = Number(moovBuf.readBigUInt64BE(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = moovBuf.length - pos;
    }
    if (size < headerSize || pos + size > moovBuf.length) break;

    if (type === "uuid" && size >= headerSize + 16) {
      const uuid = moovBuf.subarray(pos + headerSize, pos + headerSize + 16);
      if (uuid.equals(CANON_CR3_UUID)) {
        let sub = pos + headerSize + 16;
        const end = pos + size;
        while (sub + 8 <= end) {
          const subSize = moovBuf.readUInt32BE(sub);
          const subType = moovBuf.subarray(sub + 4, sub + 8).toString("latin1");
          if (subSize < 8 || sub + subSize > end) break;
          if (subType === "CMT1" || subType === "CMT2" || subType === "CMT4") {
            const tiffSlice = moovBuf.subarray(sub + 8, sub + subSize);
            const parsed = await parseExifrBuffer(tiffSlice);
            if (parsed) {
              Object.assign(merged, parsed);
            }
          }
          sub += subSize;
        }
      }
    }
    pos += size;
  }

  if (Object.keys(merged).length === 0) {
    return emptyMeta("partial", "No EXIF metadata found in CR3 CMT boxes");
  }
  return mapExifrToMetadata(merged);
}

/**
 * Thin Fujifilm RAF metadata extractor: slices embedded JPEG header from offset at byte 84.
 */
async function extractRafMetadata(fh: fsp.FileHandle, fileSize: number): Promise<ExtractedMetadata> {
  if (fileSize < 96) {
    return emptyMeta("error", "RAF file too small");
  }
  const hdr = Buffer.alloc(160);
  const { bytesRead } = await fh.read(hdr, 0, Math.min(160, fileSize), 0);
  if (bytesRead < 92 || hdr.subarray(0, 15).toString("ascii") !== "FUJIFILMCCD-RAW") {
    return emptyMeta("error", "Invalid RAF header");
  }
  const jpgOffset = hdr.readUInt32BE(84);
  const jpgLength = hdr.readUInt32BE(88);
  if (jpgOffset === 0 || jpgLength < 100 || jpgOffset + jpgLength > fileSize) {
    return emptyMeta("partial", "RAF missing valid embedded JPEG offsets");
  }
  const sliceLen = Math.min(jpgLength, 256 * 1024);
  const jpgBuf = Buffer.alloc(sliceLen);
  await fh.read(jpgBuf, 0, sliceLen, jpgOffset);
  const dims = readJpegDimensionsFromBuffer(jpgBuf);
  const parsed = await parseExifrBuffer(jpgBuf);
  if (!parsed) {
    const fallback = emptyMeta("partial", "Could not parse RAF embedded JPEG EXIF");
    if (dims) {
      fallback.width = dims.width;
      fallback.height = dims.height;
      fallback.orientation = computeOrientationLabel(dims.width, dims.height);
    }
    return fallback;
  }
  return mapExifrToMetadata(parsed, dims);
}

/**
 * Thin Panasonic RW2 IFD0 reader (magic II\x55\x00).
 * Reads Make/Model/Orientation/ImageWidth/ImageHeight directly and checks tag 0x002E (JpgFromRaw).
 */
async function extractRw2Metadata(fh: fsp.FileHandle, fileSize: number): Promise<ExtractedMetadata> {
  const readLen = Math.min(fileSize, MAX_HEADER_READ);
  const buf = Buffer.alloc(readLen);
  const { bytesRead } = await fh.read(buf, 0, readLen, 0);
  const view = buf.subarray(0, bytesRead);

  if (bytesRead < 16 || view[0] !== 0x49 || view[1] !== 0x49 || view[2] !== 0x55 || view[3] !== 0x00) {
    // Try standard exifr fallback
    const parsed = await parseExifrBuffer(view);
    return parsed ? mapExifrToMetadata(parsed) : emptyMeta("error", "Invalid RW2 header");
  }

  const ifdOffset = view.readUInt32LE(4);
  if (ifdOffset + 2 > view.length) {
    return emptyMeta("error", "RW2 IFD0 offset out of bounds");
  }
  const count = view.readUInt16LE(ifdOffset);
  let make: string | null = null;
  let model: string | null = null;
  let orient = 1;
  let width: number | null = null;
  let height: number | null = null;
  let jpgOffset: number | null = null;
  let jpgLength: number | null = null;

  const readAscii = (valOffset: number, len: number): string | null => {
    if (len <= 0 || valOffset + len > view.length) return null;
    return view.subarray(valOffset, valOffset + len).toString("utf8").replace(/\0+$/, "").trim();
  };

  for (let i = 0; i < count; i++) {
    const entryOff = ifdOffset + 2 + i * 12;
    if (entryOff + 12 > view.length) break;
    const tag = view.readUInt16LE(entryOff);
    const type = view.readUInt16LE(entryOff + 2);
    const cnt = view.readUInt32LE(entryOff + 4);
    const valOrOff = view.readUInt32LE(entryOff + 8);
    const valShort = view.readUInt16LE(entryOff + 8);

    if (tag === 0x010f && type === 2) {
      make = cnt <= 4 ? view.subarray(entryOff + 8, entryOff + 8 + cnt).toString("utf8").replace(/\0+$/, "") : readAscii(valOrOff, cnt);
    } else if (tag === 0x0110 && type === 2) {
      model = cnt <= 4 ? view.subarray(entryOff + 8, entryOff + 8 + cnt).toString("utf8").replace(/\0+$/, "") : readAscii(valOrOff, cnt);
    } else if (tag === 0x0112) {
      orient = valShort >= 1 && valShort <= 8 ? valShort : 1;
    } else if (tag === 0x0002 || tag === 0x0007) {
      if (!width) width = type === 3 ? valShort : valOrOff;
    } else if (tag === 0x0003 || tag === 0x0006) {
      if (!height) height = type === 3 ? valShort : valOrOff;
    } else if (tag === 0x002e && cnt > 100) {
      jpgOffset = valOrOff;
      jpgLength = cnt;
    }
  }

  // If JpgFromRaw (0x002E) exists, read its EXIF APP1 block for rich metadata (ISO, lens, shutter, date)
  if (jpgOffset !== null && jpgLength !== null && jpgOffset + jpgLength <= fileSize) {
    const sliceLen = Math.min(jpgLength, 256 * 1024);
    const jbuf = Buffer.alloc(sliceLen);
    await fh.read(jbuf, 0, sliceLen, jpgOffset);
    const dims = readJpegDimensionsFromBuffer(jbuf);
    const parsed = await parseExifrBuffer(jbuf);
    if (parsed) {
      const m = mapExifrToMetadata(parsed, dims);
      if (!m.camera) m.camera = normalizeCamera(make, model);
      if (m.orient === 1 && orient !== 1) {
        m.orient = orient;
        if (m.width && m.height && orientSwapsDimensions(orient)) {
          [m.width, m.height] = [m.height, m.width];
          m.orientation = computeOrientationLabel(m.width, m.height);
        }
      }
      return m;
    }
  }

  // Fallback: normalize magic to II*\0 in a copy and ask exifr
  const shim = Buffer.from(view);
  shim[2] = 0x2a;
  shim[3] = 0x00;
  const parsedShim = await parseExifrBuffer(shim);
  if (parsedShim) {
    return mapExifrToMetadata(parsedShim);
  }

  const m = emptyMeta(make || model ? "ok" : "partial");
  m.camera = normalizeCamera(make, model);
  m.orient = orient;
  if (width && height) {
    m.width = orientSwapsDimensions(orient) ? height : width;
    m.height = orientSwapsDimensions(orient) ? width : height;
    m.orientation = computeOrientationLabel(m.width, m.height);
  }
  return m;
}

/**
 * Pure-TS ISOBMFF / QuickTime video metadata extractor (MP4, MOV).
 * Reads only top-level box headers + moov + optional Sony meta box; skips mdat completely.
 */
async function extractVideoMetadata(fh: fsp.FileHandle, fileSize: number): Promise<ExtractedMetadata> {
  let off = 0;
  const hdr = Buffer.alloc(16);
  let moovBuf: Buffer | null = null;
  let topMetaBuf: Buffer | null = null;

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

    if (type === "moov" && !moovBuf) {
      const readLen = Math.min(size - headerSize, MAX_MOOV_READ);
      moovBuf = Buffer.alloc(readLen);
      await fh.read(moovBuf, 0, readLen, off + headerSize);
    } else if (type === "meta" && !topMetaBuf) {
      const readLen = Math.min(size - headerSize, MAX_META_READ);
      topMetaBuf = Buffer.alloc(readLen);
      await fh.read(topMetaBuf, 0, readLen, off + headerSize);
    }
    off += size;
  }

  if (!moovBuf) {
    return emptyMeta("error", "Video missing moov atom");
  }

  const meta = emptyMeta("ok");
  let make: string | null = null;
  let model: string | null = null;

  interface Box {
    type: string;
    start: number;
    end: number;
  }

  const iterBoxes = (buf: Buffer, start: number, end: number): Box[] => {
    const out: Box[] = [];
    let p = start;
    while (p + 8 <= end) {
      let sz = buf.readUInt32BE(p);
      const t = buf.subarray(p + 4, p + 8).toString("latin1");
      let h = 8;
      if (sz === 1 && p + 16 <= end) {
        sz = Number(buf.readBigUInt64BE(p + 8));
        h = 16;
      } else if (sz === 0) {
        sz = end - p;
      }
      if (sz < h || p + sz > end) break;
      out.push({ type: t, start: p + h, end: p + sz });
      p += sz;
    }
    return out;
  };

  const qtEpochToIso = (secs: number): string | null => {
    if (!secs || secs <= QT_EPOCH_OFFSET) return null;
    const unixMs = (secs - QT_EPOCH_OFFSET) * 1000;
    const d = new Date(unixMs);
    if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1990 || d.getUTCFullYear() > 2100) {
      return null;
    }
    return d.toISOString().slice(0, 19);
  };

  for (const box of iterBoxes(moovBuf, 0, moovBuf.length)) {
    if (box.type === "mvhd" && box.end - box.start >= 24) {
      const version = moovBuf[box.start];
      if (version === 0 && box.end - box.start >= 24) {
        const created = moovBuf.readUInt32BE(box.start + 4);
        const timescale = moovBuf.readUInt32BE(box.start + 12);
        const duration = moovBuf.readUInt32BE(box.start + 16);
        if (!meta.takenAt) meta.takenAt = qtEpochToIso(created);
        if (timescale > 0 && duration > 0) {
          meta.durationS = Math.round((duration / timescale) * 100) / 100;
        }
      } else if (version === 1 && box.end - box.start >= 36) {
        const created = Number(moovBuf.readBigUInt64BE(box.start + 4));
        const timescale = moovBuf.readUInt32BE(box.start + 20);
        const duration = Number(moovBuf.readBigUInt64BE(box.start + 24));
        if (!meta.takenAt) meta.takenAt = qtEpochToIso(created);
        if (timescale > 0 && duration > 0) {
          meta.durationS = Math.round((duration / timescale) * 100) / 100;
        }
      }
    } else if (box.type === "trak") {
      let tkWidth = 0;
      let tkHeight = 0;
      let tkRot = 0;
      let isVideo = false;
      let mediaTimescale = 0;
      let sttsCount = 0;
      let sttsDuration = 0;

      for (const tb of iterBoxes(moovBuf, box.start, box.end)) {
        if (tb.type === "tkhd" && tb.end - tb.start >= 84) {
          const v = moovBuf[tb.start];
          const matOff = v === 1 ? tb.start + 52 : tb.start + 40;
          const dimOff = v === 1 ? tb.start + 88 : tb.start + 76;
          if (dimOff + 8 <= tb.end) {
            tkWidth = moovBuf.readUInt32BE(dimOff) >> 16;
            tkHeight = moovBuf.readUInt32BE(dimOff + 4) >> 16;
          }
          if (matOff + 24 <= tb.end) {
            const a = moovBuf.readInt32BE(matOff) / 65536;
            const b = moovBuf.readInt32BE(matOff + 4) / 65536;
            const angle = Math.round((Math.atan2(b, a) * 180) / Math.PI);
            const norm = ((angle % 360) + 360) % 360;
            if (norm === 90 || norm === 180 || norm === 270) tkRot = norm;
          }
        } else if (tb.type === "mdia") {
          for (const mb of iterBoxes(moovBuf, tb.start, tb.end)) {
            if (mb.type === "hdlr" && mb.end - mb.start >= 12) {
              const handler = moovBuf.subarray(mb.start + 8, mb.start + 12).toString("latin1");
              if (handler === "vide") isVideo = true;
            } else if (mb.type === "mdhd" && mb.end - mb.start >= 20) {
              const v = moovBuf[mb.start];
              mediaTimescale = v === 1
                ? moovBuf.readUInt32BE(mb.start + 20)
                : moovBuf.readUInt32BE(mb.start + 12);
            } else if (mb.type === "minf") {
              for (const minfb of iterBoxes(moovBuf, mb.start, mb.end)) {
                if (minfb.type === "stbl") {
                  for (const sb of iterBoxes(moovBuf, minfb.start, minfb.end)) {
                    if (sb.type === "stts" && sb.end - sb.start >= 8) {
                      const entryCount = moovBuf.readUInt32BE(sb.start + 4);
                      let p = sb.start + 8;
                      for (let i = 0; i < entryCount && p + 8 <= sb.end; i++, p += 8) {
                        const c = moovBuf.readUInt32BE(p);
                        const d = moovBuf.readUInt32BE(p + 4);
                        sttsCount += c;
                        sttsDuration += c * d;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (isVideo && tkWidth > 0 && tkHeight > 0 && !meta.width) {
        meta.orient = tkRot === 90 ? 6 : tkRot === 180 ? 3 : tkRot === 270 ? 8 : 1;
        if (tkRot === 90 || tkRot === 270) {
          meta.width = tkHeight;
          meta.height = tkWidth;
        } else {
          meta.width = tkWidth;
          meta.height = tkHeight;
        }
        meta.orientation = computeOrientationLabel(meta.width, meta.height);
        if (mediaTimescale > 0 && sttsCount > 0 && sttsDuration > 0) {
          meta.fps = Math.round(((sttsCount * mediaTimescale) / sttsDuration) * 1000) / 1000;
        }
      }
    } else if (box.type === "meta") {
      // QuickTime meta box: may or may not have 4-byte FullBox version/flags before child boxes
      const probe = moovBuf.subarray(box.start + 4, box.start + 8).toString("latin1");
      const metaStart = ["hdlr", "keys", "ilst"].includes(probe) ? box.start : box.start + 4;
      const keyNames: string[] = [];
      for (const mb of iterBoxes(moovBuf, metaStart, box.end)) {
        if (mb.type === "keys" && mb.end - mb.start >= 8) {
          const entryCount = moovBuf.readUInt32BE(mb.start + 4);
          let p = mb.start + 8;
          for (let i = 0; i < entryCount && p + 8 <= mb.end; i++) {
            const kSize = moovBuf.readUInt32BE(p);
            if (kSize < 8 || p + kSize > mb.end) break;
            keyNames.push(moovBuf.subarray(p + 8, p + kSize).toString("utf8"));
            p += kSize;
          }
        } else if (mb.type === "ilst") {
          let p = mb.start;
          while (p + 8 <= mb.end) {
            const itemSize = moovBuf.readUInt32BE(p);
            const idx = moovBuf.readUInt32BE(p + 4); // 1-based index into keys
            if (itemSize < 8 || p + itemSize > mb.end) break;
            const keyName = idx >= 1 && idx <= keyNames.length ? keyNames[idx - 1] : "";
            for (const db of iterBoxes(moovBuf, p + 8, p + itemSize)) {
              if (db.type === "data" && db.end - db.start > 8) {
                const text = moovBuf.subarray(db.start + 8, db.end).toString("utf8").trim();
                if (keyName === "com.apple.quicktime.make") make = text;
                else if (keyName === "com.apple.quicktime.model") model = text;
                else if (keyName === "com.apple.quicktime.creationdate") {
                  const dt = normalizeExifDate(text);
                  if (dt) meta.takenAt = dt;
                }
              }
            }
            p += itemSize;
          }
        }
      }
    }
  }

  // Sony XAVC / MP4 top-level meta box contains NonRealTimeMeta XML
  if (topMetaBuf) {
    const text = topMetaBuf.toString("utf8");
    const devMatch = text.match(/<Device\b[^>]*manufacturer="([^"]+)"[^>]*modelName="([^"]+)"/i);
    if (devMatch) {
      make = make || devMatch[1];
      model = model || devMatch[2];
    } else {
      const modelOnly = text.match(/modelName="([^"]+)"/i);
      if (modelOnly) model = model || modelOnly[1];
    }
    const dtMatch = text.match(/<CreationDate\b[^>]*value="([^"]+)"/i);
    if (dtMatch) {
      const dt = normalizeExifDate(dtMatch[1]);
      if (dt) meta.takenAt = dt;
    }
  }

  meta.camera = normalizeCamera(make, model);
  return meta;
}

export async function extractMediaMetadata(
  absPath: string,
  ext: string,
  kind: PhotoKind
): Promise<ExtractedMetadata> {
  const lowerExt = ext.toLowerCase();
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(absPath, "r");
    const stat = await fh.stat();
    if (stat.size === 0) {
      return emptyMeta("error", "Empty 0-byte file");
    }

    if (kind === "video") {
      return await extractVideoMetadata(fh, stat.size);
    }

    if (lowerExt === ".cr3") {
      return await extractCr3Metadata(fh, stat.size);
    }

    if (lowerExt === ".raf") {
      return await extractRafMetadata(fh, stat.size);
    }

    if (lowerExt === ".rw2") {
      return await extractRw2Metadata(fh, stat.size);
    }

    if (lowerExt === ".orf") {
      const readLen = Math.min(stat.size, 256 * 1024);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      const view = Buffer.from(buf.subarray(0, bytesRead));
      if (view.length >= 4 && view[0] === 0x49 && view[1] === 0x49 && view[2] === 0x52 && (view[3] === 0x4f || view[3] === 0x53)) {
        view[2] = 0x2a;
        view[3] = 0x00;
      }
      const parsed = await parseExifrBuffer(view);
      if (!parsed) return emptyMeta("partial", "Could not parse ORF EXIF header");
      return mapExifrToMetadata(parsed);
    }

    if (kind === "jpeg") {
      const readLen = Math.min(stat.size, 128 * 1024);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      const view = buf.subarray(0, bytesRead);
      const dims = readJpegDimensionsFromBuffer(view);
      const parsed = await parseExifrBuffer(view);
      if (!parsed) {
        const m = emptyMeta(dims ? "ok" : "error", dims ? null : "Invalid JPEG header");
        if (dims) {
          m.width = dims.width;
          m.height = dims.height;
          m.orientation = computeOrientationLabel(dims.width, dims.height);
        }
        return m;
      }
      return mapExifrToMetadata(parsed, dims);
    }

    if (kind === "heic") {
      const readLen = Math.min(stat.size, MAX_HEADER_READ);
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      let parsed = await parseExifrBuffer(buf.subarray(0, bytesRead));
      if (!parsed && stat.size > MAX_HEADER_READ) {
        try {
          const p = await exifr.parse(absPath, {
            tiff: true,
            exif: true,
            gps: true,
            translateValues: false,
            reviveValues: false,
          });
          parsed = p && typeof p === "object" ? (p as Record<string, unknown>) : null;
        } catch {
          parsed = null;
        }
      }
      if (!parsed) return emptyMeta("partial", "Could not parse HEIC EXIF metadata");
      return mapExifrToMetadata(parsed);
    }

    // Standard TIFF-based RAWs: .arw, .cr2, .nef, .dng
    const readLen = Math.min(stat.size, MAX_HEADER_READ);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    const view = buf.subarray(0, bytesRead);
    const parsed = await parseExifrBuffer(view);
    if (!parsed) {
      return emptyMeta("error", `Could not parse ${lowerExt} TIFF/EXIF header`);
    }
    return mapExifrToMetadata(parsed);
  } catch (err) {
    return emptyMeta("error", err instanceof Error ? err.message : String(err));
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}
