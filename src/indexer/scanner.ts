import fsp from "node:fs/promises";
import path from "node:path";
import type { PhotoKind } from "../db/queries.js";
import { classifyExtension } from "../media/formats.js";
import { isIgnoredName, isRootOnline, normalizeRelPath } from "../safety/paths.js";

export interface ScannedFile {
  id: string;
  relPath: string;
  folder: string;
  fileName: string;
  ext: string;
  kind: PhotoKind;
  absPath: string;
  sizeBytes: number;
  mtimeMs: number;
  xmpPath: string | null;
  xmpMtimeMs: number | null;
}

export interface ScanResult {
  files: ScannedFile[];
  failedDirs: string[];
  abortedOffline: boolean;
  capped: boolean;
  softWarning: boolean;
}

export interface ScanOptions {
  maxDepth?: number;
  maxFiles?: number;
  softFileWarning?: number;
  tripFilter?: string;
}

export async function scanLibraryRoot(
  canonicalRoot: string,
  options: ScanOptions = {}
): Promise<ScanResult> {
  const maxDepth = options.maxDepth ?? 16;
  const maxFiles = options.maxFiles ?? 250_000;
  const softFileWarning = options.softFileWarning ?? 100_000;
  const tripFilter = options.tripFilter?.trim() || undefined;

  const files: ScannedFile[] = [];
  const failedDirs: string[] = [];
  let capped = false;

  if (!(await isRootOnline(canonicalRoot))) {
    return { files, failedDirs, abortedOffline: true, capped: false, softWarning: false };
  }

  async function walk(absDir: string, relDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || capped) return;

    let entries: import("node:fs").Dirent[];
    try {
      const dir = await fsp.opendir(absDir);
      entries = [];
      for await (const entry of dir) {
        entries.push(entry);
      }
    } catch {
      failedDirs.push(relDir || ".");
      return;
    }

    // Map lowercase stem -> actual XMP filename in this directory for O(1) sidecar lookup
    const xmpByStem = new Map<string, string>();
    const mediaEntries: Array<{ name: string; ext: string; kind: PhotoKind }> = [];
    const subDirs: string[] = [];

    for (const entry of entries) {
      const name = entry.name;
      if (isIgnoredName(name)) continue;
      if (entry.isSymbolicLink()) continue; // never follow symlinks

      if (entry.isDirectory()) {
        if (depth === 0 && tripFilter) {
          const normName = name.normalize("NFC");
          if (normName.toLowerCase() !== tripFilter.normalize("NFC").toLowerCase()) {
            continue;
          }
        }
        subDirs.push(name);
      } else if (entry.isFile()) {
        if (depth === 0 && tripFilter) {
          // When filtering by a specific trip folder, skip top-level root files
          continue;
        }
        const extLower = path.extname(name).toLowerCase();
        if (extLower === ".xmp") {
          const stem = name.slice(0, -extLower.length).normalize("NFC").toLowerCase();
          // Prefer exact lowercase .xmp if both exist
          if (!xmpByStem.has(stem) || name.endsWith(".xmp")) {
            xmpByStem.set(stem, name);
          }
          continue;
        }
        const cls = classifyExtension(name);
        if (cls) {
          mediaEntries.push({ name, ext: cls.ext, kind: cls.kind });
        }
      }
    }

    // Stat media files and matching sidecars
    for (const m of mediaEntries) {
      if (files.length >= maxFiles) {
        capped = true;
        return;
      }
      const absPath = path.join(absDir, m.name);
      let st: import("node:fs").Stats;
      try {
        // Use lstat to double-check symlink safety
        st = await fsp.lstat(absPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
      } catch {
        continue;
      }

      const stemLower = m.name.slice(0, -m.ext.length).normalize("NFC").toLowerCase();
      // Also check full-name sidecar pattern (rare, e.g. DSC01234.ARW.xmp) only if stem.xmp absent?
      // Lightroom uses <stem>.xmp, so stick strictly to <stem>.xmp.
      const xmpName = xmpByStem.get(stemLower);
      let xmpPath: string | null = null;
      let xmpMtimeMs: number | null = null;
      if (xmpName) {
        const candidateXmp = path.join(absDir, xmpName);
        try {
          const xst = await fsp.lstat(candidateXmp);
          if (!xst.isSymbolicLink() && xst.isFile()) {
            xmpPath = candidateXmp;
            xmpMtimeMs = Math.floor(xst.mtimeMs);
          }
        } catch {
          // ignore unreadable sidecar
        }
      }

      const relPath = normalizeRelPath(relDir ? `${relDir}/${m.name}` : m.name);
      const folder = normalizeRelPath(relDir);
      files.push({
        id: relPath,
        relPath,
        folder,
        fileName: m.name.normalize("NFC"),
        ext: m.ext,
        kind: m.kind,
        absPath,
        sizeBytes: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        xmpPath,
        xmpMtimeMs,
      });
    }

    subDirs.sort((a, b) => a.localeCompare(b));
    for (const sub of subDirs) {
      if (capped) return;
      const nextAbs = path.join(absDir, sub);
      const nextRel = relDir ? `${relDir}/${sub}` : sub;
      await walk(nextAbs, nextRel, depth + 1);
    }
  }

  await walk(canonicalRoot, "", 0);

  const stillOnline = await isRootOnline(canonicalRoot);
  if (!stillOnline) {
    return { files, failedDirs, abortedOffline: true, capped, softWarning: false };
  }

  return {
    files,
    failedDirs,
    abortedOffline: false,
    capped,
    softWarning: files.length > softFileWarning,
  };
}
