import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
  type Node as XmlNode,
} from "@xmldom/xmldom";
import type { PickFlag } from "../db/queries.js";
import { assertNoSymlinkInChain, assertWritablePathAllowed } from "../safety/paths.js";
import {
  parseXmpContent,
  XMP_NS_EXPOSEMCP,
  XMP_NS_RDF,
  XMP_NS_XMP,
  XMP_NS_XMPDM,
} from "./reader.js";

const XMP_NS_ADOBE_META = "adobe:ns:meta/";

// In-process per-path async lock queue to serialize concurrent sidecar edits
const pathLocks = new Map<string, Promise<void>>();

export async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = pathLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  pathLocks.set(key, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (pathLocks.get(key) === chained) {
      pathLocks.delete(key);
    }
  }
}

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Resolves the sidecar path (<stem>.xmp) next to a RAW photo.
 * On case-sensitive filesystems, reuses an existing .xmp or .XMP before creating lowercase .xmp.
 */
export async function resolveSidecarPath(photoAbsPath: string): Promise<string> {
  const dir = path.dirname(photoAbsPath);
  const ext = path.extname(photoAbsPath);
  const stem = path.basename(photoAbsPath, ext);
  const defaultPath = path.join(dir, `${stem}.xmp`);

  try {
    const entries = await fsp.readdir(dir);
    const targetLower = `${stem}.xmp`.normalize("NFC").toLowerCase();
    for (const name of entries) {
      if (name.normalize("NFC").toLowerCase() === targetLower) {
        return path.join(dir, name);
      }
    }
  } catch {
    // Fall back to default lowercase path
  }
  return defaultPath;
}

export function buildNewXmpContent(fields: {
  rating?: number;
  pick?: PickFlag;
  metadataDate?: string;
}): string {
  const nowIso = fields.metadataDate ?? new Date().toISOString();
  const attrs: string[] = [
    `rdf:about=""`,
    `xmlns:xmp="${XMP_NS_XMP}"`,
    `xmlns:xmpDM="${XMP_NS_XMPDM}"`,
    `xmlns:exposemcp="${XMP_NS_EXPOSEMCP}"`,
    `xmp:CreatorTool="expose-mcp"`,
    `xmp:MetadataDate="${nowIso}"`,
    `exposemcp:CreatedBy="expose-mcp"`,
  ];

  if (fields.rating !== undefined && fields.rating > 0) {
    attrs.push(`xmp:Rating="${fields.rating}"`);
  }
  if (fields.pick === "pick") {
    attrs.push(`xmpDM:pick="1"`);
  } else if (fields.pick === "reject") {
    attrs.push(`xmpDM:pick="-1"`);
  }

  return (
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>\n` +
    `<x:xmpmeta xmlns:x="${XMP_NS_ADOBE_META}" x:xmptk="expose-mcp">\n` +
    ` <rdf:RDF xmlns:rdf="${XMP_NS_RDF}">\n` +
    `  <rdf:Description ${attrs.join("\n    ")}/>\n` +
    ` </rdf:RDF>\n` +
    `</x:xmpmeta>\n` +
    `<?xpacket end="w"?>\n`
  );
}

function removeMatchingChildElements(desc: XmlElement, ns: string, localName: string, qname: string): void {
  const toRemove: XmlNode[] = [];
  for (let i = 0; i < desc.childNodes.length; i++) {
    const child = desc.childNodes[i];
    if (child.nodeType === 1) {
      const el = child as XmlElement;
      if ((el.namespaceURI === ns && el.localName === localName) || el.tagName === qname) {
        toRemove.push(child);
      }
    }
  }
  for (const node of toRemove) {
    desc.removeChild(node);
  }
}

function removeAttrBoth(desc: XmlElement, ns: string, localName: string, qname: string): void {
  if (desc.hasAttributeNS(ns, localName)) {
    desc.removeAttributeNS(ns, localName);
  }
  if (desc.hasAttribute(qname)) {
    desc.removeAttribute(qname);
  }
}

function ensureNamespaceDeclared(desc: XmlElement, prefix: string, nsUri: string): void {
  const xmlnsAttr = `xmlns:${prefix}`;
  let cur: XmlElement | null = desc;
  while (cur) {
    if (cur.getAttribute(xmlnsAttr) === nsUri) return;
    const parent: XmlNode | null = cur.parentNode;
    cur = parent && parent.nodeType === 1 ? (parent as XmlElement) : null;
  }
  desc.setAttribute(xmlnsAttr, nsUri);
}

/**
 * Surgically merges xmp:Rating and/or xmpDM:pick into an existing valid XMP document,
 * preserving all foreign namespaces, Develop settings, masks, keywords, comments, and xpacket PIs.
 */
export function mergeXmpContent(
  existingXml: string,
  fields: { rating?: number; pick?: PickFlag; metadataDate?: string }
): string {
  const check = parseXmpContent(existingXml);
  if (!check.valid) {
    throw new Error(`Malformed or unsupported XMP sidecar: ${check.error || "parse failed"}`);
  }

  const errors: string[] = [];
  const parser = new DOMParser({
    onError(level: string, msg: string) {
      if (level === "error" || level === "fatalError") errors.push(String(msg));
    },
  });
  const doc: XmlDocument = parser.parseFromString(existingXml, "text/xml");
  if (errors.length > 0) {
    throw new Error(`Malformed XMP sidecar: ${errors[0]}`);
  }

  const descsByNs = doc.getElementsByTagNameNS(XMP_NS_RDF, "Description");
  const descs = descsByNs.length > 0 ? descsByNs : doc.getElementsByTagName("rdf:Description");
  if (descs.length === 0) {
    throw new Error("XMP sidecar has no rdf:Description element");
  }

  const primary = descs[0];
  const nowIso = fields.metadataDate ?? new Date().toISOString();

  ensureNamespaceDeclared(primary, "xmp", XMP_NS_XMP);
  removeMatchingChildElements(primary, XMP_NS_XMP, "MetadataDate", "xmp:MetadataDate");
  removeAttrBoth(primary, XMP_NS_XMP, "MetadataDate", "xmp:MetadataDate");
  primary.setAttribute("xmp:MetadataDate", nowIso);

  if (fields.rating !== undefined) {
    // Clean any duplicate child/attribute across all Description blocks
    for (let i = 0; i < descs.length; i++) {
      removeMatchingChildElements(descs[i], XMP_NS_XMP, "Rating", "xmp:Rating");
      removeAttrBoth(descs[i], XMP_NS_XMP, "Rating", "xmp:Rating");
    }
    if (fields.rating > 0) {
      primary.setAttribute("xmp:Rating", String(fields.rating));
    }
  }

  if (fields.pick !== undefined) {
    for (let i = 0; i < descs.length; i++) {
      removeMatchingChildElements(descs[i], XMP_NS_XMPDM, "pick", "xmpDM:pick");
      removeAttrBoth(descs[i], XMP_NS_XMPDM, "pick", "xmpDM:pick");
    }
    if (fields.pick === "pick" || fields.pick === "reject") {
      ensureNamespaceDeclared(primary, "xmpDM", XMP_NS_XMPDM);
      primary.setAttribute("xmpDM:pick", fields.pick === "pick" ? "1" : "-1");
    }
  }

  const serializer = new XMLSerializer();
  return serializer.serializeToString(doc);
}

export async function atomicWriteXmpFile(params: {
  xmpPath: string;
  content: string;
  canonicalRoot: string;
  dataDir: string;
  mode?: number;
}): Promise<{ mtimeMs: number; sha256: string }> {
  const { xmpPath, content, canonicalRoot, dataDir } = params;
  assertWritablePathAllowed(xmpPath, dataDir, canonicalRoot);
  await assertNoSymlinkInChain(canonicalRoot, xmpPath);

  let mode = params.mode ?? 0o644;
  try {
    const lst = await fsp.lstat(xmpPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlink: ${xmpPath}`);
    }
    mode = lst.mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const dir = path.dirname(xmpPath);
  const tmpPath = path.join(
    dir,
    `.expose-mcp.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  assertWritablePathAllowed(tmpPath, dataDir, canonicalRoot);

  const bytes = Buffer.from(content, "utf8");
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(tmpPath, "wx", mode);
    await fh.writeFile(bytes);
    await fh.sync();
    await fh.close();
    fh = null;
    await fsp.rename(tmpPath, xmpPath);
    const st = await fsp.stat(xmpPath);
    return {
      mtimeMs: Math.floor(st.mtimeMs),
      sha256: sha256Hex(bytes),
    };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export interface WriteSidecarResult {
  status: "written" | "skipped_existing_sidecar" | "error";
  xmpPath: string;
  existedBefore: boolean;
  beforeContent: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
  mtimeMs: number | null;
  message?: string;
}

export async function writeSidecarMark(params: {
  photoAbsPath: string;
  canonicalRoot: string;
  dataDir: string;
  editExistingSidecars: boolean;
  rating?: number;
  pick?: PickFlag;
}): Promise<WriteSidecarResult> {
  const xmpPath = await resolveSidecarPath(params.photoAbsPath);

  return await withPathLock(xmpPath, async () => {
    try {
      await assertNoSymlinkInChain(params.canonicalRoot, xmpPath);
      assertWritablePathAllowed(xmpPath, params.dataDir, params.canonicalRoot);
    } catch (err) {
      return {
        status: "error",
        xmpPath,
        existedBefore: false,
        beforeContent: null,
        beforeSha256: null,
        afterSha256: null,
        mtimeMs: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    let existedBefore = false;
    let beforeContent: string | null = null;
    let beforeSha256: string | null = null;

    try {
      const lst = await fsp.lstat(xmpPath);
      if (lst.isSymbolicLink()) {
        return {
          status: "error",
          xmpPath,
          existedBefore: true,
          beforeContent: null,
          beforeSha256: null,
          afterSha256: null,
          mtimeMs: null,
          message: `Refused to write sidecar because it is a symbolic link: ${path.basename(xmpPath)}`,
        };
      }
      existedBefore = true;
      beforeContent = await fsp.readFile(xmpPath, "utf8");
      beforeSha256 = sha256Hex(beforeContent);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          status: "error",
          xmpPath,
          existedBefore: false,
          beforeContent: null,
          beforeSha256: null,
          afterSha256: null,
          mtimeMs: null,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    let nextContent: string;
    if (!existedBefore) {
      nextContent = buildNewXmpContent({
        rating: params.rating,
        pick: params.pick,
      });
    } else {
      const parsed = parseXmpContent(beforeContent!);
      if (!parsed.valid) {
        return {
          status: "error",
          xmpPath,
          existedBefore: true,
          beforeContent,
          beforeSha256,
          afterSha256: null,
          mtimeMs: null,
          message: `Refused to modify malformed or unrecognized XMP sidecar (${path.basename(xmpPath)}): ${parsed.error || "invalid XML"}`,
        };
      }

      if (!parsed.createdByExposeMcp && !params.editExistingSidecars) {
        return {
          status: "skipped_existing_sidecar",
          xmpPath,
          existedBefore: true,
          beforeContent,
          beforeSha256,
          afterSha256: null,
          mtimeMs: null,
          message:
            `Skipped ${path.basename(params.photoAbsPath)}: existing .xmp sidecar was not created by expose-mcp. ` +
            `Enable "edit_existing_sidecars" (EXPOSE_EDIT_EXISTING_SIDECARS=true) to allow editing existing Lightroom sidecars. No changes were made.`,
        };
      }

      try {
        nextContent = mergeXmpContent(beforeContent!, {
          rating: params.rating,
          pick: params.pick,
        });
      } catch (err) {
        return {
          status: "error",
          xmpPath,
          existedBefore: true,
          beforeContent,
          beforeSha256,
          afterSha256: null,
          mtimeMs: null,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const written = await atomicWriteXmpFile({
      xmpPath,
      content: nextContent,
      canonicalRoot: params.canonicalRoot,
      dataDir: params.dataDir,
    });

    return {
      status: "written",
      xmpPath,
      existedBefore,
      beforeContent,
      beforeSha256,
      afterSha256: written.sha256,
      mtimeMs: written.mtimeMs,
    };
  });
}
