import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const IGNORED_EXACT = new Set([
  "$recycle.bin",
  "system volume information",
  "thumbs.db",
  "desktop.ini",
]);

const IGNORED_SUFFIXES = [
  ".lrdata",
  ".lrcat-data",
  ".photoslibrary",
  ".aplibrary",
];

export function isIgnoredName(name: string): boolean {
  if (!name) return true;
  if (name.startsWith(".")) return true; // covers dotfiles, .Spotlight-V100, .Trashes, .fseventsd, AppleDouble ._foo
  const lower = name.toLowerCase();
  if (IGNORED_EXACT.has(lower)) return true;
  for (const suffix of IGNORED_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

export function normalizeRelPath(relPath: string): string {
  const posix = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return posix.normalize("NFC");
}

export function canonicalizeRoot(rootPath: string): string {
  const resolved = path.resolve(rootPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function rootIdForPath(canonicalRoot: string): string {
  return crypto.createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 12);
}

export function volumePathFor(p: string): string | null {
  if (process.platform !== "darwin") return null;
  const norm = path.resolve(p);
  const parts = norm.split(path.sep).filter(Boolean);
  if (parts.length >= 2 && parts[0] === "Volumes") {
    return path.join(path.sep, "Volumes", parts[1]);
  }
  return null;
}

export async function isRootOnline(rootPath: string): Promise<boolean> {
  try {
    const st = await fsp.stat(rootPath);
    if (!st.isDirectory()) return false;
    await fsp.access(rootPath, fs.constants.R_OK);

    const volPath = volumePathFor(rootPath);
    if (volPath) {
      const [volStat, volumesDirStat] = await Promise.all([
        fsp.stat(volPath),
        fsp.stat("/Volumes"),
      ]);
      if (volStat.dev === volumesDirStat.dev) {
        // Empty stale mount directory on the root filesystem, not a mounted external volume
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function safeResolveInsideRoot(canonicalRoot: string, relPath: string): string {
  if (!relPath || typeof relPath !== "string") {
    throw new Error("Invalid relative path: empty");
  }
  if (relPath.includes("\0")) {
    throw new Error("Invalid relative path: contains null byte");
  }
  if (path.isAbsolute(relPath)) {
    throw new Error("Invalid relative path: absolute path not allowed");
  }
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error("Invalid relative path: traversal segments are not allowed");
    }
  }
  const resolved = path.resolve(canonicalRoot, normalized);
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  if (resolved !== canonicalRoot && !resolved.startsWith(prefix)) {
    throw new Error("Path escapes configured library root");
  }
  return resolved;
}

/**
 * Verifies that neither the target path (if it exists) nor any intermediate directory
 * between canonicalRoot and targetPath is a symbolic link.
 */
export async function assertNoSymlinkInChain(
  canonicalRoot: string,
  targetPath: string
): Promise<void> {
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  if (!targetPath.startsWith(prefix)) {
    throw new Error("Target path is outside library root");
  }
  const rel = targetPath.slice(prefix.length);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    try {
      const lst = await fsp.lstat(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing to operate through symlink: ${cur}`);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && i === parts.length - 1) {
        // Target file itself does not exist yet (e.g. creating a new .xmp sidecar)
        return;
      }
      throw err;
    }
  }
}

/**
 * Hard safety invariant guard: verifies a path being written, renamed, or unlinked is
 * either inside dataDir or is an .xmp sidecar / expose-mcp temp file inside canonicalRoot.
 * Media files can NEVER be written, renamed, or deleted.
 */
export function assertWritablePathAllowed(
  targetPath: string,
  dataDir: string,
  canonicalRoot?: string
): void {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedData = path.resolve(dataDir);
  const dataPrefix = resolvedData.endsWith(path.sep) ? resolvedData : resolvedData + path.sep;
  if (resolvedTarget.startsWith(dataPrefix)) {
    return;
  }

  if (canonicalRoot) {
    const resolvedRoot = path.resolve(canonicalRoot);
    const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    if (resolvedTarget.startsWith(rootPrefix)) {
      const base = path.basename(resolvedTarget);
      const lower = base.toLowerCase();
      if (lower.endsWith(".xmp") || (base.startsWith(".expose-mcp.") && base.endsWith(".tmp"))) {
        return;
      }
    }
  }

  throw new Error(`Safety guard blocked write/delete on disallowed path: ${resolvedTarget}`);
}
