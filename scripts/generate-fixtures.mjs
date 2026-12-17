#!/usr/bin/env node
/**
 * Generates minimal, MIT-safe synthetic fixtures for all supported media formats
 * into tests/fixtures/ (total size ~50 KB).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(__dirname, "..", "tests", "fixtures");
fs.mkdirSync(FIX, { recursive: true });
fs.mkdirSync(path.join(FIX, "Test.lrdata", "previews"), { recursive: true });

// 1. Create base landscape 160x100 JPEG (no orientation tag) via sharp
const baseJpegNoExif = await sharp({
  create: { width: 160, height: 100, channels: 3, background: { r: 64, g: 128, b: 196 } },
})
  .jpeg({ quality: 80 })
  .toBuffer();

// Helper: build a clean little-endian TIFF buffer (optional EXIF IFD + embedded JPEG preview)
function buildTiff(opts) {
  const magic = opts.magic ?? 0x002a;
  const make = (opts.make ?? "SONY") + "\0";
  const model = (opts.model ?? "ILCE-7CM2") + "\0";
  const lens = (opts.lens ?? "FE 50mm F1.4 GM") + "\0";
  const dt = (opts.date ?? "2026:04:12 10:30:00") + "\0";
  const orient = opts.orient ?? 1;
  const jpeg = opts.jpeg ?? null;
  const rw2Mode = opts.rw2Mode ?? false;

  // Layout:
  // 0..8: TIFF header (II, magic, ifd0Off=8)
  // 8..: IFD0 entries + nextIfd=0
  // then ExifIFD (unless omitted)
  // then data area (strings, rationals, embedded JPEG)
  const ifd0Entries = [];
  const exifEntries = [];
  const dataChunks = [];
  let dataCursor = 0;

  const allocData = (buf) => {
    const off = dataCursor;
    dataChunks.push(buf);
    dataCursor += buf.length;
    if (dataCursor % 2 !== 0) {
      dataChunks.push(Buffer.from([0]));
      dataCursor++;
    }
    return off;
  };

  const makeBuf = Buffer.from(make, "ascii");
  const modelBuf = Buffer.from(model, "ascii");
  const lensBuf = Buffer.from(lens, "ascii");
  const dtBuf = Buffer.from(dt, "ascii");
  const fnumBuf = Buffer.alloc(8);
  fnumBuf.writeUInt32LE(28, 0);
  fnumBuf.writeUInt32LE(10, 4); // f/2.8
  const expBuf = Buffer.alloc(8);
  expBuf.writeUInt32LE(1, 0);
  expBuf.writeUInt32LE(500, 4); // 1/500s
  const flBuf = Buffer.alloc(8);
  flBuf.writeUInt32LE(50, 0);
  flBuf.writeUInt32LE(1, 4); // 50mm

  // Count IFD0 entries: Make, Model, Orientation, ImageWidth, ImageHeight, [JpgStart, JpgLen or RW2 0x002E], ExifIFD
  const ifd0Count = rw2Mode ? 7 : jpeg ? 8 : 6;
  const exifCount = 7;

  const ifd0Off = 8;
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const exifOff = ifd0Off + ifd0Size;
  const exifSize = 2 + exifCount * 12 + 4;
  const dataBase = exifOff + exifSize;

  const makeOff = dataBase + allocData(makeBuf);
  const modelOff = dataBase + allocData(modelBuf);
  const lensOff = dataBase + allocData(lensBuf);
  const dtOff = dataBase + allocData(dtBuf);
  const fnumOff = dataBase + allocData(fnumBuf);
  const expOff = dataBase + allocData(expBuf);
  const flOff = dataBase + allocData(flBuf);
  const jpegOff = jpeg ? dataBase + allocData(jpeg) : 0;

  const writeEntry = (arr, tag, type, count, val) => {
    arr.push({ tag, type, count, val });
  };

  if (rw2Mode && jpeg) {
    writeEntry(ifd0Entries, 0x002e, 7, jpeg.length, jpegOff);
  }
  writeEntry(ifd0Entries, 0x0100, 4, 1, 160); // ImageWidth
  writeEntry(ifd0Entries, 0x0101, 4, 1, 100); // ImageHeight
  writeEntry(ifd0Entries, 0x010f, 2, makeBuf.length, makeOff);
  writeEntry(ifd0Entries, 0x0110, 2, modelBuf.length, modelOff);
  writeEntry(ifd0Entries, 0x0112, 3, 1, orient);
  if (!rw2Mode && jpeg) {
    writeEntry(ifd0Entries, 0x0201, 4, 1, jpegOff);
    writeEntry(ifd0Entries, 0x0202, 4, 1, jpeg.length);
  }
  writeEntry(ifd0Entries, 0x8769, 4, 1, exifOff);

  writeEntry(exifEntries, 0x829a, 5, 1, expOff); // ExposureTime
  writeEntry(exifEntries, 0x829d, 5, 1, fnumOff); // FNumber
  writeEntry(exifEntries, 0x8827, 3, 1, 200); // ISO
  writeEntry(exifEntries, 0x9003, 2, dtBuf.length, dtOff); // DateTimeOriginal
  writeEntry(exifEntries, 0x920a, 5, 1, flOff); // FocalLength
  writeEntry(exifEntries, 0xa002, 4, 1, 160); // ExifImageWidth
  writeEntry(exifEntries, 0xa003, 4, 1, 100); // ExifImageHeight
  // Replace one or add LensModel cleanly
  exifEntries.push({ tag: 0xa434, type: 2, count: lensBuf.length, val: lensOff });

  // Recalculate with exact exifCount = exifEntries.length
  const realExifSize = 2 + exifEntries.length * 12 + 4;
  const shift = realExifSize - exifSize;
  const totalSize = dataBase + shift + dataCursor;
  const out = Buffer.alloc(totalSize);

  out.write("II", 0, "ascii");
  out.writeUInt16LE(magic, 2);
  out.writeUInt32LE(ifd0Off, 4);

  const shiftVal = (e) => {
    if (
      e.tag === 0x8769 ||
      e.tag === 0x0100 ||
      e.tag === 0x0101 ||
      e.tag === 0x0112 ||
      e.tag === 0x0202 ||
      e.tag === 0x8827 ||
      e.tag === 0xa002 ||
      e.tag === 0xa003
    ) {
      return e.val;
    }
    return e.val + shift;
  };

  ifd0Entries.sort((a, b) => a.tag - b.tag);
  out.writeUInt16LE(ifd0Entries.length, ifd0Off);
  ifd0Entries.forEach((e, idx) => {
    const p = ifd0Off + 2 + idx * 12;
    out.writeUInt16LE(e.tag, p);
    out.writeUInt16LE(e.type, p + 2);
    out.writeUInt32LE(e.count, p + 4);
    if (e.type === 3 && e.count === 1) out.writeUInt16LE(shiftVal(e), p + 8);
    else out.writeUInt32LE(shiftVal(e), p + 8);
  });
  out.writeUInt32LE(0, ifd0Off + 2 + ifd0Entries.length * 12);

  exifEntries.sort((a, b) => a.tag - b.tag);
  out.writeUInt16LE(exifEntries.length, exifOff);
  exifEntries.forEach((e, idx) => {
    const p = exifOff + 2 + idx * 12;
    out.writeUInt16LE(e.tag, p);
    out.writeUInt16LE(e.type, p + 2);
    out.writeUInt32LE(e.count, p + 4);
    if (e.type === 3 && e.count === 1) out.writeUInt16LE(shiftVal(e), p + 8);
    else out.writeUInt32LE(shiftVal(e), p + 8);
  });
  out.writeUInt32LE(0, exifOff + 2 + exifEntries.length * 12);

  Buffer.concat(dataChunks).copy(out, dataBase + shift);
  return out;
}

// Helper: wrap a TIFF EXIF block inside JPEG APP1 marker
function injectExifIntoJpeg(jpegBuf, tiffBuf) {
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiffBuf]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);
  return Buffer.concat([jpegBuf.subarray(0, 2), app1, jpegBuf.subarray(2)]);
}

// Helper: build ISOBMFF box
function box(type, payload) {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, "latin1");
  payload.copy(b, 8);
  return b;
}

// 2. Write sample.jpg (with EXIF)
const jpgExif = buildTiff({ make: "Sony", model: "ILCE-7CM2", lens: "FE 35mm F1.8", date: "2026:04:12 09:00:00", orient: 1 });
const sampleJpg = injectExifIntoJpeg(baseJpegNoExif, jpgExif);
fs.writeFileSync(path.join(FIX, "sample.jpg"), sampleJpg);

// 3. Write ARW (landscape + portrait orient=6), CR2, NEF, DNG
fs.writeFileSync(
  path.join(FIX, "sample.ARW"),
  buildTiff({ make: "SONY", model: "ILCE-7CM2", lens: "FE 50mm F1.4 GM", date: "2026:04:12 10:00:00", orient: 1, jpeg: baseJpegNoExif })
);
fs.writeFileSync(
  path.join(FIX, "portrait.ARW"),
  buildTiff({ make: "SONY", model: "ILCE-7CM2", lens: "FE 85mm F1.8", date: "2026:04:12 10:15:00", orient: 6, jpeg: baseJpegNoExif })
);
fs.writeFileSync(
  path.join(FIX, "sample.CR2"),
  buildTiff({ make: "Canon", model: "Canon EOS 5D Mark IV", lens: "EF 24-70mm f/2.8L II USM", date: "2026:04:12 11:00:00", orient: 1, jpeg: baseJpegNoExif })
);
fs.writeFileSync(
  path.join(FIX, "sample.NEF"),
  buildTiff({ make: "NIKON CORPORATION", model: "NIKON Z 8", lens: "NIKKOR Z 35mm f/1.8 S", date: "2026:04:12 12:00:00", orient: 1, jpeg: baseJpegNoExif })
);
fs.writeFileSync(
  path.join(FIX, "sample.DNG"),
  buildTiff({ make: "Leica Camera AG", model: "LEICA Q3", lens: "Summilux 28mm f/1.7", date: "2026:04:12 13:00:00", orient: 1, jpeg: baseJpegNoExif })
);

// 4. Olympus ORF (magic IIRO = 0x4F52)
fs.writeFileSync(
  path.join(FIX, "sample.ORF"),
  buildTiff({ magic: 0x4f52, make: "OM Digital Solutions", model: "OM-1", lens: "M.12-40mm F2.8 II", date: "2026:04:12 14:00:00", orient: 1, jpeg: baseJpegNoExif })
);

// 5. Panasonic RW2 (magic II\x55\x00 + tag 0x002E embedded EXIF JPEG)
const rw2JpgExif = buildTiff({ make: "Panasonic", model: "DC-S5M2", lens: "LUMIX S 50/F1.8", date: "2026:04:12 15:00:00", orient: 1 });
const rw2Jpg = injectExifIntoJpeg(baseJpegNoExif, rw2JpgExif);
fs.writeFileSync(
  path.join(FIX, "sample.RW2"),
  buildTiff({ magic: 0x0055, rw2Mode: true, make: "Panasonic", model: "DC-S5M2", date: "2026:04:12 15:00:00", orient: 1, jpeg: rw2Jpg })
);

// 6. Fujifilm RAF (160-byte header, offset at 84, length at 88)
const rafJpgExif = buildTiff({ make: "FUJIFILM", model: "X-T5", lens: "XF23mmF1.4 R LM WR", date: "2026:04:12 16:00:00", orient: 1 });
const rafJpg = injectExifIntoJpeg(baseJpegNoExif, rafJpgExif);
const rafHdr = Buffer.alloc(160);
rafHdr.write("FUJIFILMCCD-RAW 0201", 0, "ascii");
rafHdr.writeUInt32BE(160, 84);
rafHdr.writeUInt32BE(rafJpg.length, 88);
fs.writeFileSync(path.join(FIX, "sample.RAF"), Buffer.concat([rafHdr, rafJpg]));

// 7. Canon CR3 (ftyp crx  + moov/uuid(CMT1+THMB) + uuid(PRVW))
const cr3Tiff = buildTiff({ make: "Canon", model: "Canon EOS R5", lens: "RF50mm F1.2 L USM", date: "2026:04:12 17:00:00", orient: 1 });
const cmt1 = box("CMT1", cr3Tiff);
const thmbHeader = Buffer.alloc(16);
const thmb = box("THMB", Buffer.concat([thmbHeader, baseJpegNoExif]));
const canonUuid = Buffer.from("85c0b687820f11e08111f4ce462b6a48", "hex");
const moovUuid = box("uuid", Buffer.concat([canonUuid, cmt1, thmb]));
const moovCr3 = box("moov", moovUuid);
const prvwUuid = Buffer.from("eaf42b5e1c984b88b9fbb7dc406e4d16", "hex");
const prvwBox = box("PRVW", Buffer.concat([Buffer.alloc(16), baseJpegNoExif]));
const topUuid = box("uuid", Buffer.concat([prvwUuid, Buffer.alloc(8), prvwBox]));
const ftypCr3 = box("ftyp", Buffer.from("crx \0\0\0\x01crx isom", "latin1"));
fs.writeFileSync(path.join(FIX, "sample.CR3"), Buffer.concat([ftypCr3, moovCr3, topUuid]));

// 8. HEIC (macOS sips from sample.jpg)
if (process.platform === "darwin") {
  execFileSync("/usr/bin/sips", ["-s", "format", "heic", path.join(FIX, "sample.jpg"), "--out", path.join(FIX, "sample.heic")], { stdio: "ignore" });
}

// 9. Minimal valid MP4 with mvhd (duration 5.0s), trak (1920x1080 rotated 90 deg -> 1080x1920 portrait, 30 fps), and QuickTime meta keys/ilst
const ftypMp4 = box("ftyp", Buffer.from("isom\0\0\x02\0isommp41", "latin1"));
const mdatMp4 = box("mdat", Buffer.alloc(64));

const mvhd = Buffer.alloc(100);
const qt2026 = Math.floor(Date.parse("2026-04-12T18:00:00Z") / 1000) + 2082844800;
mvhd.writeUInt32BE(qt2026, 4); // creation_time
mvhd.writeUInt32BE(qt2026, 8);
mvhd.writeUInt32BE(1000, 12); // timescale
mvhd.writeUInt32BE(5000, 16); // duration = 5.0s

const tkhd = Buffer.alloc(84);
// 90-degree rotation matrix: a=0, b=1<<16, c=-(1<<16), d=0 at offset 40
tkhd.writeInt32BE(0, 40);
tkhd.writeInt32BE(65536, 44);
tkhd.writeInt32BE(-65536, 52);
tkhd.writeInt32BE(0, 56);
tkhd.writeUInt32BE(1920 << 16, 76);
tkhd.writeUInt32BE(1080 << 16, 80);

const hdlr = Buffer.alloc(24);
hdlr.write("vide", 8, "latin1");
const mdhd = Buffer.alloc(24);
mdhd.writeUInt32BE(30000, 12); // timescale
mdhd.writeUInt32BE(150000, 16); // duration
const stts = Buffer.alloc(16);
stts.writeUInt32BE(1, 4); // 1 entry
stts.writeUInt32BE(150, 8); // 150 frames
stts.writeUInt32BE(1000, 12); // delta 1000 -> 30 fps
const stbl = box("stbl", box("stts", stts));
const minf = box("minf", stbl);
const mdia = box("mdia", Buffer.concat([box("mdhd", mdhd), box("hdlr", hdlr), minf]));
const trak = box("trak", Buffer.concat([box("tkhd", tkhd), mdia]));

// QuickTime meta box with keys + ilst
const k1 = Buffer.concat([Buffer.from([0, 0, 0, 31]), Buffer.from("mdta"), Buffer.from("com.apple.quicktime.make")]);
const k2 = Buffer.concat([Buffer.from([0, 0, 0, 32]), Buffer.from("mdta"), Buffer.from("com.apple.quicktime.model")]);
// Fix exact key lengths
k1.writeUInt32BE(k1.length, 0);
k2.writeUInt32BE(k2.length, 0);
const keysPayload = Buffer.alloc(8);
keysPayload.writeUInt32BE(2, 4);
const keysBox = box("keys", Buffer.concat([keysPayload, k1, k2]));

const makeData = box("data", Buffer.concat([Buffer.alloc(8), Buffer.from("Apple", "utf8")]));
const modelData = box("data", Buffer.concat([Buffer.alloc(8), Buffer.from("iPhone 15 Pro", "utf8")]));
const item1 = Buffer.alloc(8 + makeData.length);
item1.writeUInt32BE(item1.length, 0);
item1.writeUInt32BE(1, 4);
makeData.copy(item1, 8);
const item2 = Buffer.alloc(8 + modelData.length);
item2.writeUInt32BE(item2.length, 0);
item2.writeUInt32BE(2, 4);
modelData.copy(item2, 8);
const ilstBox = box("ilst", Buffer.concat([item1, item2]));
const metaBox = box("meta", Buffer.concat([keysBox, ilstBox]));

const moovMp4 = box("moov", Buffer.concat([box("mvhd", mvhd), trak, metaBox]));
fs.writeFileSync(path.join(FIX, "sample.mp4"), Buffer.concat([ftypMp4, mdatMp4, moovMp4]));

// 10. Junk, corrupt, Lightroom sidecar, and malformed XMP fixtures
fs.writeFileSync(path.join(FIX, "._DSC0001.ARW"), Buffer.from([0x00, 0x05, 0x16, 0x07]));
fs.writeFileSync(path.join(FIX, "Test.lrdata", "previews", "fake.jpg"), sampleJpg);
fs.writeFileSync(path.join(FIX, "corrupt.arw"), Buffer.alloc(0));
fs.writeFileSync(path.join(FIX, "truncated.cr3"), ftypCr3.subarray(0, 12));

const lrXmp = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000">
 <!-- Lightroom Develop settings must stay intact -->
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmp:Rating="3"
    crs:Exposure2012="+0.65"
    crs:Contrast2012="+12"
    crs:Temperature="5600">
   <dc:subject>
    <rdf:Bag>
     <rdf:li>Patagonia</rdf:li>
     <rdf:li>Mountains</rdf:li>
    </rdf:Bag>
   </dc:subject>
   <crs:MaskGroupBasedCorrections>
    <rdf:Seq>
     <rdf:li crs:What="Correction" crs:CorrectionAmount="1"/>
    </rdf:Seq>
   </crs:MaskGroupBasedCorrections>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
fs.writeFileSync(path.join(FIX, "lightroom.xmp"), lrXmp, "utf8");
fs.writeFileSync(path.join(FIX, "bad.xmp"), "<x:xmpmeta><unclosed>", "utf8");

console.log("Generated fixtures in", FIX);
