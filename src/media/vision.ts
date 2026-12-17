import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const VISION_MIN_CONFIDENCE = 0.2;
export const VISION_MAX_LABELS = 15;
export const VISION_BATCH_SIZE = 32;

export interface VisionLabel {
  label: string;
  confidence: number;
}

export interface VisionPhotoResult {
  labels: VisionLabel[];
  error?: string;
}

export interface VisionAvailability {
  available: boolean;
  supportedPlatform: boolean;
  binaryPath: string | null;
  reason?: string;
}

const availabilityCache = new Map<string, VisionAvailability>();

export function clearVisionAvailabilityCache(): void {
  availabilityCache.clear();
}

export function resolveVisionBinaryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const disabled = (env.EXPOSE_VISION_DISABLE ?? "").trim().toLowerCase();
  if (disabled === "1" || disabled === "true" || disabled === "yes") {
    return null;
  }

  if (env.EXPOSE_VISION_BIN && env.EXPOSE_VISION_BIN.trim()) {
    return path.resolve(env.EXPOSE_VISION_BIN.trim());
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled dist/index.js -> dist/native/vision-labels
    path.resolve(here, "native", "vision-labels"),
    // Unbundled src/media/vision.ts -> dist/native/vision-labels
    path.resolve(here, "..", "..", "dist", "native", "vision-labels"),
    // Fallback relative to cwd
    path.resolve(process.cwd(), "dist", "native", "vision-labels"),
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

export async function checkVisionAvailability(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  forceRecheck?: boolean;
} = {}): Promise<VisionAvailability> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  if (platform !== "darwin") {
    return {
      available: false,
      supportedPlatform: false,
      binaryPath: null,
      reason: "Apple Vision content search is only available on macOS.",
    };
  }

  const disabled = (env.EXPOSE_VISION_DISABLE ?? "").trim().toLowerCase();
  if (disabled === "1" || disabled === "true" || disabled === "yes") {
    return {
      available: false,
      supportedPlatform: true,
      binaryPath: null,
      reason: "Apple Vision content labelling is disabled via EXPOSE_VISION_DISABLE.",
    };
  }

  const binaryPath = resolveVisionBinaryPath(env);
  const cacheKey = `${platform}:${binaryPath ?? "none"}`;
  if (!opts.forceRecheck && availabilityCache.has(cacheKey)) {
    return availabilityCache.get(cacheKey)!;
  }

  if (!binaryPath || !fs.existsSync(binaryPath)) {
    const res: VisionAvailability = {
      available: false,
      supportedPlatform: true,
      binaryPath,
      reason:
        "Apple Vision helper binary is missing. Content search is disabled; all other tools work normally.",
    };
    availabilityCache.set(cacheKey, res);
    return res;
  }

  try {
    fs.accessSync(binaryPath, fs.constants.X_OK);
  } catch {
    const res: VisionAvailability = {
      available: false,
      supportedPlatform: true,
      binaryPath,
      reason:
        "Apple Vision helper binary is not executable. Content search is disabled; all other tools work normally.",
    };
    availabilityCache.set(cacheKey, res);
    return res;
  }

  try {
    const { stdout } = await execFileAsync(binaryPath, ["--check"], {
      timeout: 8000,
      maxBuffer: 64 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as { ok?: boolean };
    if (parsed && parsed.ok === true) {
      const res: VisionAvailability = {
        available: true,
        supportedPlatform: true,
        binaryPath,
      };
      availabilityCache.set(cacheKey, res);
      return res;
    }
    const res: VisionAvailability = {
      available: false,
      supportedPlatform: true,
      binaryPath,
      reason:
        "Apple Vision helper returned an unexpected health check response. Content search is disabled.",
    };
    availabilityCache.set(cacheKey, res);
    return res;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const res: VisionAvailability = {
      available: false,
      supportedPlatform: true,
      binaryPath,
      reason: `Apple Vision helper could not run (${detail}). Content search is disabled; all other tools work normally.`,
    };
    availabilityCache.set(cacheKey, res);
    return res;
  }
}

export async function classifyThumbnailsBatch(
  thumbPaths: string[],
  opts: {
    binaryPath: string;
    minConfidence?: number;
    maxLabels?: number;
    timeoutMs?: number;
  }
): Promise<Map<string, VisionPhotoResult>> {
  const results = new Map<string, VisionPhotoResult>();
  if (thumbPaths.length === 0) return results;

  const minConf = opts.minConfidence ?? VISION_MIN_CONFIDENCE;
  const maxLabels = opts.maxLabels ?? VISION_MAX_LABELS;
  const timeoutMs = opts.timeoutMs ?? Math.max(30_000, thumbPaths.length * 1500);

  return await new Promise<Map<string, VisionPhotoResult>>((resolve, reject) => {
    const child = spawn(
      opts.binaryPath,
      ["--stdin", "--min-conf", String(minConf), "--max-labels", String(maxLabels)],
      {
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Apple Vision helper timed out after ${timeoutMs} ms`));
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `Apple Vision helper exited with code ${code ?? "null"} (signal ${signal ?? "none"})${
              stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ""
            }`
          )
        );
        return;
      }

      for (const rawLine of stdoutBuf.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as {
            path?: unknown;
            labels?: unknown;
            error?: unknown;
          };
          if (typeof parsed.path !== "string") continue;
          const labels: VisionLabel[] = [];
          if (Array.isArray(parsed.labels)) {
            for (const entry of parsed.labels) {
              if (
                Array.isArray(entry) &&
                typeof entry[0] === "string" &&
                typeof entry[1] === "number" &&
                Number.isFinite(entry[1]) &&
                entry[1] >= minConf
              ) {
                const name = entry[0].trim().toLowerCase();
                if (name) {
                  labels.push({
                    label: name,
                    confidence: Math.min(1, Math.max(0, Math.round(entry[1] * 10000) / 10000)),
                  });
                }
              }
            }
          }
          results.set(parsed.path, {
            labels,
            error: typeof parsed.error === "string" ? parsed.error : undefined,
          });
        } catch {
          // Ignore malformed output line
        }
      }

      resolve(results);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if child exited early; close handler reports the exit code
    });
    child.stdin.end(thumbPaths.join("\n") + "\n", "utf8");
  });
}
