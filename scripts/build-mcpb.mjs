#!/usr/bin/env node
/**
 * Builds a universal macOS .mcpb bundle (darwin arm64 + x64 sharp binaries,
 * universal Apple Vision helper, and sql.js WASM)
 * into dist-mcpb/expose-mcp-<version>-darwin-universal.mcpb.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const sharpPkg = JSON.parse(
  fs.readFileSync(path.join(root, "node_modules", "sharp", "package.json"), "utf8")
);

const outDir = path.join(root, "dist-mcpb");
const stageDir = path.join(outDir, ".stage");
const outFile = path.join(outDir, `expose-mcp-${pkg.version}-darwin-universal.mcpb`);

function run(cmd, args, cwd = root) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

// 1. Fresh bundle build (includes universal Apple Vision helper on macOS)
run("node", [path.join(root, "scripts", "build.mjs")]);

// 2. Prepare clean staging directory
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, "dist", "native"), { recursive: true });

for (const file of ["manifest.json", "icon.png", "LICENSE", "README.md"]) {
  fs.copyFileSync(path.join(root, file), path.join(stageDir, file));
}
fs.copyFileSync(path.join(root, "dist", "index.js"), path.join(stageDir, "dist", "index.js"));
fs.chmodSync(path.join(stageDir, "dist", "index.js"), 0o755);

const visionBinSrc = path.join(root, "dist", "native", "vision-labels");
const visionBinDest = path.join(stageDir, "dist", "native", "vision-labels");
if (!fs.existsSync(visionBinSrc)) {
  throw new Error(`Missing Apple Vision helper binary at ${visionBinSrc}`);
}
fs.copyFileSync(visionBinSrc, visionBinDest);
fs.chmodSync(visionBinDest, 0o755);

// Verify universal architecture + ad-hoc signature on staged helper
const lipoInfo = execFileSync("lipo", ["-info", visionBinDest], { encoding: "utf8" }).trim();
if (!lipoInfo.includes("arm64") || !lipoInfo.includes("x86_64")) {
  throw new Error(`Apple Vision helper is not universal (arm64 + x86_64): ${lipoInfo}`);
}
execFileSync("codesign", ["-v", visionBinDest], { stdio: "inherit" });

// Minimal runtime package.json with only unbundled external dependencies
const stagePkg = {
  name: pkg.name,
  version: pkg.version,
  type: "module",
  dependencies: {
    sharp: pkg.dependencies.sharp,
    "sql.js": pkg.dependencies["sql.js"],
  },
};
fs.writeFileSync(path.join(stageDir, "package.json"), JSON.stringify(stagePkg, null, 2) + "\n");

// 3. Install runtime deps for darwin arm64, then add darwin x64 sharp + libvips binaries
run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--os=darwin", "--cpu=arm64"], stageDir);

const optDeps = sharpPkg.optionalDependencies || {};
const x64SharpVer = optDeps["@img/sharp-darwin-x64"];
const x64VipsVer = optDeps["@img/sharp-libvips-darwin-x64"];
const armSharpVer = optDeps["@img/sharp-darwin-arm64"];
const armVipsVer = optDeps["@img/sharp-libvips-darwin-arm64"];

if (!x64SharpVer || !x64VipsVer || !armSharpVer || !armVipsVer) {
  throw new Error("Could not resolve darwin arm64/x64 optionalDependencies from sharp/package.json");
}

// Ensure both darwin arm64 and x64 prebuilt packages are installed side-by-side
run(
  "npm",
  [
    "install",
    "--no-save",
    "--no-audit",
    "--no-fund",
    "--force",
    `@img/sharp-darwin-arm64@${armSharpVer}`,
    `@img/sharp-libvips-darwin-arm64@${armVipsVer}`,
    `@img/sharp-darwin-x64@${x64SharpVer}`,
    `@img/sharp-libvips-darwin-x64@${x64VipsVer}`,
  ],
  stageDir
);

// Verify all universal macOS runtime files + sql.js WASM + Vision helper are present
const requiredPaths = [
  "dist/index.js",
  "dist/native/vision-labels",
  "node_modules/@img/sharp-darwin-arm64",
  "node_modules/@img/sharp-libvips-darwin-arm64",
  "node_modules/@img/sharp-darwin-x64",
  "node_modules/@img/sharp-libvips-darwin-x64",
  "node_modules/sql.js/dist/sql-wasm.wasm",
];
for (const rel of requiredPaths) {
  if (!fs.existsSync(path.join(stageDir, rel))) {
    throw new Error(`Missing expected universal runtime file in stage: ${rel}`);
  }
}

// Trim unused sql.js debug/asm builds to keep .mcpb lean while keeping sql-wasm.js + sql-wasm.wasm
const sqlDist = path.join(stageDir, "node_modules", "sql.js", "dist");
for (const f of fs.readdirSync(sqlDist)) {
  if (f.includes("debug") || f.includes("asm") || f.includes("worker") || f.includes("browser")) {
    fs.rmSync(path.join(sqlDist, f), { force: true });
  }
}

// Remove package-lock.json from stage
fs.rmSync(path.join(stageDir, "package-lock.json"), { force: true });

// 4. Validate manifest and pack .mcpb
const mcpbBin = path.join(root, "node_modules", ".bin", "mcpb");
run(mcpbBin, ["validate", path.join(stageDir, "manifest.json")], root);
fs.rmSync(outFile, { force: true });
run(mcpbBin, ["pack", stageDir, outFile], root);
run(mcpbBin, ["info", outFile], root);

// 5. Clean up staging directory
fs.rmSync(stageDir, { recursive: true, force: true });

const stat = fs.statSync(outFile);
console.log(`\nBuilt universal macOS .mcpb: ${outFile} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
