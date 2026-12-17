import os from "node:os";
import path from "node:path";

export type PermissionMode = "read-only" | "can-change";

export interface AppConfig {
  libraryFolder: string;
  dataDir: string;
  permission: PermissionMode;
  allowChanges: boolean;
  editExistingSidecars: boolean;
  tripGapHours: number;
  maxFiles: number;
  softFileWarning: number;
  exposePort?: number;
}

export function defaultDataDir(platform = process.platform, env = process.env): string {
  if (env.EXPOSE_DATA_DIR && env.EXPOSE_DATA_DIR.trim()) {
    return path.resolve(expandHome(env.EXPOSE_DATA_DIR.trim()));
  }
  const home = os.homedir();
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", "expose-mcp");
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(localAppData, "expose-mcp");
  }
  const xdg = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(xdg, "expose-mcp");
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  if (p.startsWith("${HOME}/") || p.startsWith("${HOME}\\")) {
    return path.join(os.homedir(), p.slice(8));
  }
  if (p === "${HOME}") return os.homedir();
  return p;
}

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function parseIntClamped(v: string | undefined, fallback: number, min: number, max: number): number {
  if (v === undefined || v === "") return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function parsePort(v: string | undefined): number | undefined {
  if (!v || !v.trim()) return undefined;
  const trimmed = v.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  if (n >= 1024 && n <= 65535) return n;
  return undefined;
}

export function parseConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): AppConfig {
  const folders: string[] = [];
  let cliPermission: PermissionMode | undefined;
  let cliAllowChanges: boolean | undefined;
  let cliEditExisting: boolean | undefined;
  let cliTripGap: string | undefined;
  let cliDataDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder" || arg === "-f") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value after --folder");
      folders.push(val);
    } else if (arg.startsWith("--folder=")) {
      folders.push(arg.slice("--folder=".length));
    } else if (arg === "--permission") {
      const val = argv[++i];
      if (val !== "read-only" && val !== "can-change") {
        throw new Error("Invalid --permission value. Use 'read-only' or 'can-change'.");
      }
      cliPermission = val;
    } else if (arg.startsWith("--permission=")) {
      const val = arg.slice("--permission=".length);
      if (val !== "read-only" && val !== "can-change") {
        throw new Error("Invalid --permission value. Use 'read-only' or 'can-change'.");
      }
      cliPermission = val;
    } else if (arg === "--allow-changes") {
      cliAllowChanges = true;
    } else if (arg === "--read-only") {
      cliAllowChanges = false;
    } else if (arg === "--edit-existing-sidecars") {
      cliEditExisting = true;
    } else if (arg === "--trip-gap-hours") {
      cliTripGap = argv[++i];
    } else if (arg.startsWith("--trip-gap-hours=")) {
      cliTripGap = arg.slice("--trip-gap-hours=".length);
    } else if (arg === "--data-dir") {
      cliDataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      cliDataDir = arg.slice("--data-dir=".length);
    }
  }

  if (folders.length > 1) {
    throw new Error(
      "expose-mcp Free supports one library folder. Pass a single --folder path (multiple folders come with exposé Pro)."
    );
  }

  let folder = folders[0];
  if (!folder) {
    const envRaw = (env.EXPOSE_LIBRARY_FOLDER || env.EXPOSE_LIBRARY_FOLDERS || "").trim();
    if (envRaw) {
      // MCPB passes a string path (or JSON array if ever configured with multiple)
      if (envRaw.startsWith("[")) {
        try {
          const parsed = JSON.parse(envRaw);
          if (Array.isArray(parsed)) {
            if (parsed.length > 1) {
              throw new Error(
                "expose-mcp Free supports one library folder (multiple folders come with exposé Pro)."
              );
            }
            folder = String(parsed[0] || "").trim();
          }
        } catch (err) {
          if (err instanceof Error && err.message.includes("one library folder")) throw err;
          folder = envRaw;
        }
      } else {
        folder = envRaw;
      }
    }
  }

  if (!folder) {
    throw new Error(
      "No photo library folder configured. Pass --folder /path/to/photos or set EXPOSE_LIBRARY_FOLDERS."
    );
  }

  const libraryFolder = path.resolve(expandHome(folder));

  const allowChanges =
    cliPermission !== undefined
      ? cliPermission === "can-change"
      : cliAllowChanges !== undefined
        ? cliAllowChanges
        : parseBool(env.EXPOSE_ALLOW_CHANGES, false);

  const editExistingSidecars =
    cliEditExisting !== undefined
      ? cliEditExisting
      : parseBool(env.EXPOSE_EDIT_EXISTING_SIDECARS, false);

  const tripGapHours = parseIntClamped(cliTripGap ?? env.EXPOSE_TRIP_GAP_HOURS, 36, 6, 720);
  const maxFiles = parseIntClamped(env.EXPOSE_MAX_FILES, 250_000, 100, 2_000_000);
  const dataDir = cliDataDir ? path.resolve(expandHome(cliDataDir)) : defaultDataDir(process.platform, env);
  const exposePort = parsePort(env.EXPOSE_PORT);

  return {
    libraryFolder,
    dataDir,
    permission: allowChanges ? "can-change" : "read-only",
    allowChanges,
    editExistingSidecars,
    tripGapHours,
    maxFiles,
    softFileWarning: 100_000,
    exposePort,
  };
}
