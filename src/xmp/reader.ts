import fsp from "node:fs/promises";
import { DOMParser, type Document as XmlDocument, type Element as XmlElement } from "@xmldom/xmldom";
import type { PickFlag } from "../db/queries.js";

export const XMP_NS_RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
export const XMP_NS_XMP = "http://ns.adobe.com/xap/1.0/";
export const XMP_NS_XMPDM = "http://ns.adobe.com/xmp/1.0/DynamicMedia/";
export const XMP_NS_EXPOSEMCP = "https://expose.photo/ns/mcp/1.0/";

export interface ParsedXmp {
  rating: number | null;
  pick: PickFlag | null;
  label: string | null;
  createdByExposeMcp: boolean;
  valid: boolean;
  error?: string;
}

function parseRatingValue(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return 0; // Adobe Bridge sometimes uses -1 for reject; never emit negative stars
  if (n > 5) return 5;
  return n;
}

function parsePickValue(raw: string | null | undefined): PickFlag | null {
  if (!raw) return null;
  const s = raw.trim();
  if (s === "1") return "pick";
  if (s === "-1") return "reject";
  if (s === "0") return "";
  return null;
}

function findDescAttrOrChild(
  desc: XmlElement,
  ns: string,
  localName: string,
  qname: string
): string | null {
  const byNs = desc.getAttributeNS(ns, localName);
  if (byNs) return byNs;
  const byQ = desc.getAttribute(qname);
  if (byQ) return byQ;

  for (let i = 0; i < desc.childNodes.length; i++) {
    const child = desc.childNodes[i];
    if (child.nodeType === 1) {
      const el = child as XmlElement;
      if (
        (el.namespaceURI === ns && el.localName === localName) ||
        el.tagName === qname
      ) {
        return el.textContent ?? null;
      }
    }
  }
  return null;
}

export function parseXmpContent(xmlText: string): ParsedXmp {
  if (!xmlText || !xmlText.trim()) {
    return { rating: null, pick: null, label: null, createdByExposeMcp: false, valid: false, error: "Empty XMP file" };
  }

  const errors: string[] = [];
  const parser = new DOMParser({
    onError(level: string, msg: string) {
      if (level === "error" || level === "fatalError") {
        errors.push(String(msg));
      }
    },
  });

  let doc: XmlDocument;
  try {
    doc = parser.parseFromString(xmlText, "text/xml");
  } catch (err) {
    return {
      rating: null,
      pick: null,
      label: null,
      createdByExposeMcp: false,
      valid: false,
      error: err instanceof Error ? err.message : "XML parse error",
    };
  }

  if (errors.length > 0 || !doc || !doc.documentElement) {
    return {
      rating: null,
      pick: null,
      label: null,
      createdByExposeMcp: false,
      valid: false,
      error: errors[0] || "Malformed XML",
    };
  }

  const descsByNs = doc.getElementsByTagNameNS(XMP_NS_RDF, "Description");
  const descs = descsByNs.length > 0 ? descsByNs : doc.getElementsByTagName("rdf:Description");
  if (descs.length === 0) {
    return {
      rating: null,
      pick: null,
      label: null,
      createdByExposeMcp: false,
      valid: false,
      error: "Missing rdf:Description element",
    };
  }

  let rating: number | null = null;
  let pick: PickFlag | null = null;
  let label: string | null = null;
  let createdByExposeMcp = false;

  for (let i = 0; i < descs.length; i++) {
    const desc = descs[i];
    if (rating === null) {
      const r = findDescAttrOrChild(desc, XMP_NS_XMP, "Rating", "xmp:Rating");
      if (r !== null) rating = parseRatingValue(r);
    }
    if (pick === null) {
      const p = findDescAttrOrChild(desc, XMP_NS_XMPDM, "pick", "xmpDM:pick");
      if (p !== null) pick = parsePickValue(p);
    }
    if (label === null) {
      const l = findDescAttrOrChild(desc, XMP_NS_XMP, "Label", "xmp:Label");
      if (l !== null) label = l.trim();
    }
    const createdBy = findDescAttrOrChild(
      desc,
      XMP_NS_EXPOSEMCP,
      "CreatedBy",
      "exposemcp:CreatedBy"
    );
    if (createdBy && createdBy.trim() === "expose-mcp") {
      createdByExposeMcp = true;
    }
  }

  return {
    rating,
    pick,
    label,
    createdByExposeMcp,
    valid: true,
  };
}

export async function readXmpFile(xmpPath: string): Promise<ParsedXmp | null> {
  try {
    const st = await fsp.lstat(xmpPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 5 * 1024 * 1024) {
      return null;
    }
    const text = await fsp.readFile(xmpPath, "utf8");
    return parseXmpContent(text);
  } catch {
    return null;
  }
}
