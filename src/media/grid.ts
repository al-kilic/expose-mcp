import sharp, { type OverlayOptions } from "sharp";

export type GridAspect = "original" | "square" | "4:5";

export interface GridTileInput {
  slot: number;
  id: string;
  fileName: string;
  rating: number;
  pick: string;
  jpegBytes: Buffer;
}

export interface RenderedGrid {
  jpeg: Buffer;
  width: number;
  height: number;
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
  imageHeight: number;
  footerHeight: number;
}

const FOOTER_HEIGHT = 28;

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function layoutForCount(count: number): { cols: number; rows: number } {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count === 2) return { cols: 2, rows: 1 };
  if (count === 3) return { cols: 3, rows: 1 };
  if (count === 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  return { cols: 3, rows: 3 };
}

function buildFooterBarSvg(
  tileW: number,
  footerH: number,
  slot: number,
  fileName: string,
  rating: number,
  pick: string
): Buffer {
  const badgeX = 6;
  const badgeW = 24;
  const badgeH = 20;
  const badgeY = Math.round((footerH - badgeH) / 2);
  const textX = badgeX + badgeW + 8;

  const stars = rating > 0 ? " " + "*".repeat(rating) : "";
  const flag = pick === "pick" ? " [P]" : pick === "reject" ? " [X]" : "";
  const suffix = `${stars}${flag}`;

  // Estimate character budget inside the full tile width (~6.6px per char at 11.5px font)
  const availPx = Math.max(48, tileW - textX - 8);
  const maxTotalChars = Math.max(10, Math.floor(availPx / 6.6));
  const maxNameChars = Math.max(6, maxTotalChars - suffix.length);
  const shortName =
    fileName.length > maxNameChars
      ? fileName.slice(0, Math.max(3, maxNameChars - 3)) + "..."
      : fileName;
  const caption = escapeXml(`${shortName}${suffix}`);

  const svg = `<svg width="${tileW}" height="${footerH}" xmlns="http://www.w3.org/2000/svg">
    <rect x="0" y="0" width="${tileW}" height="${footerH}" fill="#141518"/>
    <rect x="0" y="0" width="${tileW}" height="1" fill="#2A2C33"/>
    <rect x="${badgeX}" y="${badgeY}" width="${badgeW}" height="${badgeH}" rx="4" fill="#2B2F3A"/>
    <text x="${badgeX + badgeW / 2}" y="${badgeY + 14}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="12" font-weight="700" fill="#FFFFFF">${slot}</text>
    <text x="${textX}" y="${Math.round(footerH / 2) + 4}" font-family="Helvetica, Arial, sans-serif" font-size="11.5" fill="#EBECEF">${caption}</text>
  </svg>`;
  return Buffer.from(svg);
}

export async function renderContactGrid(
  tiles: GridTileInput[],
  aspect: GridAspect = "original",
  showLabels = true
): Promise<RenderedGrid> {
  if (tiles.length === 0 || tiles.length > 9) {
    throw new Error("grid_preview requires between 1 and 9 tiles");
  }

  const { cols, rows } = layoutForCount(tiles.length);
  const gap = 10;
  const pad = 12;
  const maxLongEdge = 1200;
  const footerH = showLabels ? FOOTER_HEIGHT : 0;

  // Choose image area + footer dimensions so final canvas stays <= 1200px long edge
  const aspectRatio = aspect === "square" ? 1 : aspect === "4:5" ? 0.8 : 4 / 3;
  const maxTileW = Math.floor((maxLongEdge - 2 * pad - (cols - 1) * gap) / cols);
  const maxTileH = Math.floor((maxLongEdge - 2 * pad - (rows - 1) * gap) / rows);
  const maxImgH = Math.max(96, maxTileH - footerH);

  let tileW = Math.min(384, maxTileW);
  let imgH = Math.round(tileW / aspectRatio);
  if (imgH > maxImgH) {
    imgH = maxImgH;
    tileW = Math.round(imgH * aspectRatio);
  }
  tileW = Math.max(120, Math.min(maxTileW, tileW));
  imgH = Math.max(96, Math.min(maxImgH, imgH));
  const tileH = imgH + footerH;

  const canvasW = pad * 2 + cols * tileW + (cols - 1) * gap;
  const canvasH = pad * 2 + rows * tileH + (rows - 1) * gap;

  const composites: OverlayOptions[] = [];

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const left = pad + col * (tileW + gap);
    const top = pad + row * (tileH + gap);

    let imgBuf: Buffer;
    if (aspect === "original") {
      imgBuf = await sharp(t.jpegBytes)
        .resize(tileW, imgH, {
          fit: "contain",
          background: { r: 22, g: 23, b: 26, alpha: 1 },
        })
        .jpeg({ quality: 84 })
        .toBuffer();
    } else {
      imgBuf = await sharp(t.jpegBytes)
        .resize(tileW, imgH, {
          fit: "cover",
          position: "centre",
        })
        .jpeg({ quality: 84 })
        .toBuffer();
    }

    composites.push({ input: imgBuf, left, top });

    if (showLabels && footerH > 0) {
      const footerSvg = buildFooterBarSvg(tileW, footerH, t.slot, t.fileName, t.rating, t.pick);
      composites.push({ input: footerSvg, left, top: top + imgH });
    }
  }

  const jpeg = await sharp({
    create: {
      width: canvasW,
      height: canvasH,
      channels: 3,
      background: { r: 15, g: 16, b: 19 },
    },
  })
    .composite(composites)
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();

  return {
    jpeg,
    width: canvasW,
    height: canvasH,
    cols,
    rows,
    tileWidth: tileW,
    tileHeight: tileH,
    imageHeight: imgH,
    footerHeight: footerH,
  };
}
