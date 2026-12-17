# Contributing to expose-mcp

Thank you for your interest in contributing to expose-mcp.

## Prerequisites

- Node.js 22 or newer (see `.nvmrc` for the recommended version).
- On macOS, Xcode Command Line Tools (`xcode-select --install`) to compile the optional Apple Vision Swift helper (`src/native/vision-labels.swift`).

## Local setup

```bash
git clone https://github.com/al-kilic/expose-mcp.git
cd expose-mcp
npm ci
```

Useful commands:

```bash
npm run typecheck   # TypeScript type check (strict mode)
npm test            # Run Vitest suite on synthetic fixtures
npm run build       # Bundle dist/index.js and (on macOS) dist/native/vision-labels
npm run pack:mcpb   # Build universal macOS .mcpb bundle (macOS only)
```

## Testing with real photo libraries

Default tests only use small synthetic fixtures under `tests/fixtures/`. Never commit real personal photos, camera RAW files, or local machine paths to the repository.

If you want to run the opt-in real-library tests locally (read-only against a test copy of your photos):

```bash
EXPOSE_REAL_LIBRARY="/path/to/your/test-photos" npm test
```

To regenerate the synthetic fixtures in `tests/fixtures/`:

```bash
node scripts/generate-fixtures.mjs
```

## Safety invariants

All pull requests must preserve these core invariants:

1. Original photo and video files are never modified, moved, renamed, or deleted.
2. Path handling stays strictly inside the canonical library root and rejects symlinks, `..` traversal, and null bytes.
3. Pre-existing `.xmp` sidecars not created by expose-mcp are never touched unless `edit_existing_sidecars` is explicitly enabled.
4. No external network calls, telemetry, or analytics are added.

## Submitting a pull request

1. Fork the repository and create a branch from `main`.
2. Make focused changes with tests covering new behavior or bug fixes.
3. Run `npm run typecheck`, `npm test`, and `npm run build` before opening your PR.
4. Keep documentation clear, factual, and in plain English (avoid em dashes in user-facing text).
5. Follow the [Code of Conduct](CODE_OF_CONDUCT.md).
