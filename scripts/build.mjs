#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const forceNative = process.argv.includes("--force-native");

fs.mkdirSync(distDir, { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: path.join(distDir, "index.js"),
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
  external: [
    "sharp",
    "sql.js",
    "node:sqlite",
  ],
  sourcemap: true,
  logLevel: "info",
});

fs.chmodSync(path.join(distDir, "index.js"), 0o755);

function buildVisionHelper() {
  if (process.platform !== "darwin") {
    console.log("Skipping Apple Vision helper build (macOS only).");
    return;
  }

  const swiftSrc = path.join(root, "src", "native", "vision-labels.swift");
  const nativeDistDir = path.join(distDir, "native");
  const outBin = path.join(nativeDistDir, "vision-labels");
  fs.mkdirSync(nativeDistDir, { recursive: true });

  if (!forceNative && fs.existsSync(outBin)) {
    const srcMtime = fs.statSync(swiftSrc).mtimeMs;
    const binMtime = fs.statSync(outBin).mtimeMs;
    if (binMtime >= srcMtime) {
      try {
        const lipoInfo = execFileSync("lipo", ["-info", outBin], { encoding: "utf8" });
        if (lipoInfo.includes("arm64") && lipoInfo.includes("x86_64")) {
          console.log(`Apple Vision helper up to date: ${path.relative(root, outBin)}`);
          return;
        }
      } catch {
        // Rebuild below
      }
    }
  }

  const armBin = path.join(nativeDistDir, "vision-labels-arm64");
  const x64Bin = path.join(nativeDistDir, "vision-labels-x64");

  console.log("Compiling universal Apple Vision helper (arm64 + x86_64)...");
  try {
    execFileSync("swiftc", ["-O", "-target", "arm64-apple-macosx13.0", swiftSrc, "-o", armBin], {
      stdio: "inherit",
    });
    execFileSync("swiftc", ["-O", "-target", "x86_64-apple-macosx13.0", swiftSrc, "-o", x64Bin], {
      stdio: "inherit",
    });
    execFileSync("lipo", ["-create", "-output", outBin, armBin, x64Bin], {
      stdio: "inherit",
    });
    fs.chmodSync(outBin, 0o755);
    execFileSync("codesign", ["-f", "-s", "-", outBin], {
      stdio: "inherit",
    });
    const info = execFileSync("lipo", ["-info", outBin], { encoding: "utf8" }).trim();
    console.log(`Built Apple Vision helper: ${info}`);
  } finally {
    fs.rmSync(armBin, { force: true });
    fs.rmSync(x64Bin, { force: true });
  }
}

buildVisionHelper();
