# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-17

### Added

- On-device Apple Vision content labelling on macOS via a compiled universal Swift helper (`src/native/vision-labels.swift` using `VNClassifyImageRequest`), running exclusively on cached 384px JPEG thumbnails without opening original photo files.
- Phase 3 incremental, resumable content labelling in `index_library`, with SQLite schema v2 (`photo_labels`, `photo_vision_done`, and automatic v1-to-v2 FTS5 migration).
- `content` filter on `search_photos` supporting single terms, comma-separated multi-term AND matching, plural tolerance, confidence sorting, and combination with all metadata filters.
- `list_labels` tool returning indexed content label counts with optional substring and trip filtering.
- `content_labels` field in `get_photo` output.
- `library_overview` tool returning a compact library summary (totals, trips, top cameras and lenses, busiest months, rating and pick counts, top content labels, collections, and suggested questions) under ~1,500 tokens.
- Graceful degradation on Linux, Windows, and macOS setups where the Vision helper is missing or blocked.

### Changed

- Moved `grid_preview` slot badges and filenames into a dedicated 28px footer strip below each tile so portrait and landscape images are never overlapped by labels in `original`, `square`, or `4:5` modes.
- Updated tool descriptions and server instructions to guide MCP clients to filter candidates with `search_photos` before calling `view_photos` or `grid_preview`.
- Updated universal macOS `.mcpb` packaging to bundle the universal (`arm64` + `x86_64`) Apple Vision helper.

## [0.1.0] - 2026-12-17

### Added

- Offline stdio MCP server (`@modelcontextprotocol/sdk`) with 13 initial tools (`library_status`, `index_library`, `list_trips`, `search_photos`, `get_photo`, `view_photos`, `grid_preview`, `list_collections`, `history`, `set_rating`, `set_pick`, `manage_collection`, `undo_last_action`).
- Strict safety and path containment layer: canonical root checks, null-byte and traversal rejection, symlink refusal, AppleDouble (`._*`) and Lightroom preview package (`*.lrdata`, `*.lrcat-data`) exclusions, and read-only enforcement on all original media files.
- SQLite storage via `node:sqlite` (`DatabaseSync`, WAL, FTS5) with automatic `sql.js` WASM fallback.
- Bounded file-range metadata and embedded JPEG preview extraction for RAW formats (`.arw`, `.cr2`, `.cr3`, `.nef`, `.raf`, `.dng`, `.orf`, `.rw2`), JPEG, HEIC (macOS `sips` thumbnails), and pure-TypeScript MP4/MOV video metadata.
- Upright EXIF orientation baking for 384px `thumbs/` and LRU-capped 768px `medium/` caches stored in the OS app data folder.
- Folder-based trip detection with 36-hour date-gap and 50 km GPS clustering fallback for flat folders.
- Lossless XML sidecar writer (`xmp:Rating`, `xmpDM:pick`) with `exposemcp:CreatedBy` ownership protection, atomic writes, SQLite-only handling for JPEG/HEIC/DNG, and SHA-256-guarded undo.
- Offline-drive resilience preserving indexed rows and cached thumbnails when an external drive is disconnected.
- Universal macOS `.mcpb` packager bundling `darwin-arm64` and `darwin-x64` `sharp`/`libvips` binaries and `sql.js` WASM.

[0.2.0]: https://github.com/al-kilic/expose-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/al-kilic/expose-mcp/releases/tag/v0.1.0
