# expose-mcp

An offline MCP server that lets Claude search, view, and rate the photos on your own drive.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/al-kilic/expose-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/al-kilic/expose-mcp/actions/workflows/ci.yml)
[![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)](#install)

expose-mcp indexes a photo folder on your local disk or external SSD and exposes it to Claude Desktop, Claude Code, and other MCP clients. Claude can summarize your library, filter by visual content, trip, date, camera, lens, or rating, inspect small thumbnails or 3x3 contact sheets, and optionally write Lightroom-compatible XMP ratings and picks. Original photo and video files are never modified, moved, renamed, or deleted. Everything runs locally on your machine, and nothing is uploaded or sent over the network.

## Example prompts

- "Give me an overview of my photo library: trips, cameras, lenses, and busiest months."
- "Find mountain and lake photos from my last trip taken on my 50mm lens."
- "Show me a 3x3 contact sheet of my unrated portraits from April so we can cull them."
- "Check these 9 shots in a 4:5 grid and tell me which ones work best together."
- "Rate slots 2, 5, and 7 as 4 stars and mark them as picks."
- "Undo that last rating change."
- "Build a virtual collection called 'Print Selects' from my 5-star landscape shots."
- "Which visual labels show up most often across my library?"

## Install

### Claude Desktop (macOS)

1. Download the latest `expose-mcp-<version>-darwin-universal.mcpb` bundle from [GitHub Releases](https://github.com/al-kilic/expose-mcp/releases). It runs on both Apple Silicon and Intel Macs.
2. Double-click the `.mcpb` file to open the Claude Desktop extension installer.
3. Pick one photo library folder (for example, your external SSD or `~/Pictures`).
4. Keep **Allow ratings, picks, and collections** off for read-only browsing, or turn it on if you want Claude to rate, pick, and organize photos.

### Claude Code (macOS, Linux, Windows)

Requires Node.js 22 or newer.

> The npm package is not published yet. Until it is, build from source and point Claude Code at the build:
>
> ```bash
> git clone https://github.com/al-kilic/expose-mcp.git
> cd expose-mcp && npm ci && npm run build
> claude mcp add expose-mcp -- node "$PWD/dist/index.js" --folder "/path/to/your/photos"
> ```
>
> The `npx` commands below will work once the package is on npm.

Read-only mode (default):

```bash
claude mcp add expose-mcp -- npx -y expose-mcp --folder "/path/to/your/photos"
```

With rating, pick, and collection tools enabled:

```bash
claude mcp add expose-mcp -- npx -y expose-mcp --folder "/path/to/your/photos" --permission can-change
```

### Other MCP clients

Add `expose-mcp` to your client's MCP server JSON configuration:

```json
{
  "mcpServers": {
    "expose-mcp": {
      "command": "npx",
      "args": [
        "-y",
        "expose-mcp",
        "--folder",
        "/path/to/your/photos"
      ]
    }
  }
}
```

To enable write tools (`set_rating`, `set_pick`, `manage_collection`, `undo_last_action`), add `"--permission"`, `"can-change"` to `args`, or pass `"EXPOSE_ALLOW_CHANGES": "true"` in `env`.

## Configuration

| Setting | Default | CLI flag | Environment variable | Notes |
|---|---|---|---|---|
| Photo library folder | Required | `--folder <path>` (or `-f`) | `EXPOSE_LIBRARY_FOLDERS` | Single folder path (local disk or external SSD). |
| Allow changes | `false` (`read-only`) | `--permission can-change` (or `--allow-changes`) | `EXPOSE_ALLOW_CHANGES` | Enables ratings, picks, collections, and undo. Use `--permission read-only` to force read-only. |
| Edit existing sidecars | `false` | `--edit-existing-sidecars` | `EXPOSE_EDIT_EXISTING_SIDECARS` | Off by default so pre-existing Lightroom `.xmp` files stay untouched. |
| Trip gap hours | `36` | `--trip-gap-hours <hours>` | `EXPOSE_TRIP_GAP_HOURS` | Range `6` to `720`. Used to split flat folders into trips when dates are further apart than this threshold. |

Optional advanced settings:

- `--data-dir <path>` or `EXPOSE_DATA_DIR`: override the local directory where `library.db` and thumbnail caches are stored.
- `EXPOSE_PORT`: override the loopback port checked for a running local exposé app (defaults to `4757`, then `4747`).

## Tools

| Tool | Type | Description |
|---|---|---|
| `library_overview` | Read | Compact summary of totals, trips, top cameras and lenses, busiest months, top labels, and suggested questions. |
| `library_status` | Read | Drive online status, file counts, thumbnail and Vision labelling progress, and active permission mode. |
| `index_library` | Read* | Incremental 3-phase scan for metadata, 384px thumbnails, and macOS Apple Vision labels (*writes only to local app data). |
| `list_trips` | Read | List trips detected from folder names or date-gap and GPS clustering. |
| `list_labels` | Read | List top on-device Apple Vision content labels with photo counts (macOS only). |
| `search_photos` | Read | Filter metadata by content labels, text, date, trip, camera, lens, format, rating, pick, orientation, or collection. |
| `get_photo` | Read | Full EXIF and XMP metadata, content labels, sidecar status, collections, and thumbnail state for one photo. |
| `view_photos` | Read | Return up to 12 shortlisted photos at 384px (`thumb`) or up to 4 at 768px (`medium`) as JPEG images. |
| `grid_preview` | Read | Render 1 to 9 photos as a single labeled contact sheet (`original`, `square`, or `4:5`, max 1200px long edge). |
| `list_collections` | Read | List virtual collections stored in the local SQLite index. |
| `history` | Read | Audit log of AI actions with actor attribution (`ai:<client>`) and undo status. |
| `set_rating` | Change | Set a 0 to 5 star rating on up to 200 photos (undoable). |
| `set_pick` | Change | Set `pick`, `reject`, or `unflagged` on up to 200 photos (undoable). |
| `manage_collection` | Change | Create, add to, remove from, or delete virtual collections in SQLite (undoable). |
| `undo_last_action` | Change | Revert the latest (or specified) AI action with SHA-256 sidecar conflict checks. |

## Supported formats

Metadata and embedded previews are read with bounded file-range reads so full 40 to 100 MB RAW files are never loaded into memory. No `exiftool` or `ffmpeg` installation is required.

| Format | Extensions | Brand / Type | Metadata & Previews | XMP sidecar writes | Test coverage |
|---|---|---|---|---|---|
| Sony RAW | `.arw` | Sony | EXIF header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on real Sony A7C II files and synthetic fixtures |
| Canon RAW | `.cr2`, `.cr3` | Canon | EXIF/ISOBMFF header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on synthetic fixtures |
| Nikon RAW | `.nef` | Nikon | EXIF header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on synthetic fixtures |
| Fujifilm RAW | `.raf` | Fujifilm | RAF header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on synthetic fixtures |
| OM System / Olympus RAW | `.orf` | OM System / Olympus | TIFF/IIRO header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on synthetic fixtures |
| Panasonic RAW | `.rw2` | Panasonic | RW2 header + embedded JPEG preview | Yes (`<stem>.xmp`) | Tested on synthetic fixtures |
| Adobe / Leica DNG | `.dng` | DNG | EXIF header + embedded JPEG preview | Local SQLite index only | Tested on synthetic fixtures |
| JPEG | `.jpg`, `.jpeg` | Standard image | EXIF header + `sharp` thumbnails | Local SQLite index only | Tested on real and synthetic files |
| HEIC / HEIF | `.heic`, `.heif` | Apple / HEIF image | EXIF header + macOS `sips` thumbnails (metadata only on Linux/Windows) | Local SQLite index only | Tested on macOS fixtures |
| Video | `.mp4`, `.mov` | MP4 / QuickTime | Metadata only (duration, fps, rotated dimensions, camera) | Local SQLite index only | Tested on real Sony MP4, iPhone MOV, and synthetic fixtures |

## Content search (macOS only)

On macOS, `index_library` runs a local Swift helper using Apple's `VNClassifyImageRequest` (Apple Vision framework) to tag photos during Phase 3 indexing.

- **On-device only:** Vision runs exclusively on cached 384px JPEG thumbnails stored in your local app data folder. Original photo files are never opened for labelling, and no image data leaves your Mac.
- **What labels look like:** Labels come from Apple's built-in scene taxonomy in lowercase snake_case, such as `mountain`, `lake`, `snow`, `beach`, `dog`, `sunset`, `blue_sky`, `building`, or `people`, alongside broader labels like `outdoor`, `land`, and `sky`. Use `list_labels` to inspect the vocabulary present in your library, and pass single or comma-separated terms to `search_photos` (for example, `content: "dog, beach"`).
- **Limits:** Apple Vision uses a fixed taxonomy of roughly 1,300 scene labels. It does not perform free-form natural-language semantic search, OCR, or face recognition. Video files are not labelled. On Linux and Windows, content search is disabled automatically while all metadata, viewing, contact sheet, and XMP tools continue to work.

## Safety and privacy

- **Originals are read-only:** expose-mcp never moves, renames, deletes, or modifies any photo or video file. Path guards enforce canonical root containment, reject `..` and null bytes, and skip symlinks, AppleDouble (`._*`) files, and Lightroom preview packages (`*.lrdata`, `*.lrcat-data`).
- **Sidecar ownership protection:** Sidecars created by expose-mcp are stamped with `exposemcp:CreatedBy="expose-mcp"`. By default (`edit_existing_sidecars = false`), expose-mcp refuses to touch any pre-existing `.xmp` sidecar created by Lightroom or another app, making zero changes on disk or in SQLite for those files. When `edit_existing_sidecars = true`, edits merge only `xmp:Rating`, `xmpDM:pick`, and `xmp:MetadataDate` while preserving Lightroom Develop settings (`crs:*`), masks, keywords (`dc:subject`), comments, and `<?xpacket?>` wrappers.
- **Local app data only:** The SQLite database (`library.db`) and thumbnail caches (`thumbs/`, `medium/`) live in your OS app data directory, never on your photo drive.
- **No external network:** Zero telemetry, zero analytics, zero update checks, and zero remote API calls. The only socket opened is an optional 300 ms loopback check on `127.0.0.1` to detect whether the local exposé desktop app is running.
- **Read-only by default:** All change tools (`set_rating`, `set_pick`, `manage_collection`, `undo_last_action`) are disabled until you explicitly pass `--permission can-change` or enable changes in Claude Desktop.
- **Conflict-checked undo:** Every rating, pick, and collection change records a before/after snapshot and SHA-256 hash in the `history` table. Calling `undo_last_action` deletes sidecars created by expose-mcp and restores pre-existing sidecars byte-for-byte. If Lightroom or another app modified a sidecar after the AI action, undo stops and reports a conflict instead of overwriting your work (unless `force: true` is passed).

## Lightroom notes

- **Star ratings (`xmp:Rating`, 0 to 5):** Written to `<stem>.xmp` for RAW formats (`.arw`, `.cr2`, `.cr3`, `.nef`, `.raf`, `.orf`, `.rw2`). Portable across Lightroom Classic, Lightroom desktop, Camera Raw, Capture One, Photo Mechanic, and Adobe Bridge.
- **Picks and rejects (`xmpDM:pick`, `1` / `0` / `-1`):** Read by **Lightroom Classic 13.2+** and **Lightroom desktop** (in Lightroom Classic, select photos and run **Metadata > Read Metadata from File**). Not read by Lightroom Classic 13.1 or older, Adobe Bridge, or Capture One. expose-mcp does not write `xmp:Rating="-1"` for rejects so existing star ratings are never overwritten.
- **JPEG, HEIC, and DNG files:** Because original files are never edited and Lightroom Classic ignores external `.xmp` sidecars next to JPEG, HEIC, and DNG by default, ratings and picks for these formats stay in the local SQLite index only. Tool responses state this explicitly.

## Token cost

Sending images to Claude uses vision tokens (`ceil(width * height / 750)`):

- A single 384px thumbnail (`view_photos` with `size: "thumb"`) costs roughly **130 to 200 tokens**.
- A 768px preview (`size: "medium"`) costs roughly **500 to 800 tokens**.
- A labeled 3x3 contact sheet (`grid_preview`, max 1200px long edge) packs up to 9 photos into one image block (~1,000 to 1,500 tokens total).
- `library_overview` stays under **1,500 tokens**, and `search_photos` returns metadata only (no images).

Hard caps protect your context window: `view_photos` allows at most **12** `thumb` or **4** `medium` IDs per call, `grid_preview` allows **1 to 9** IDs, `search_photos` returns at most **100** rows, and `set_rating` / `set_pick` accept at most **200** IDs. Narrow candidates down with `search_photos` before viewing images.

## Troubleshooting

- **External drive unplugged:** If your SSD is disconnected, `library_status` reports the root as offline and `index_library` refuses to scan so existing rows are never deleted. You can still run `library_overview`, `list_trips`, `list_labels`, `search_photos`, `view_photos` (cached 384px thumbs), `grid_preview`, and virtual collections offline. Reconnect the drive before indexing, viewing uncached `medium` previews, or writing RAW `.xmp` sidecars.
- **macOS blocking the Apple Vision helper:** The bundled `dist/native/vision-labels` binary is ad-hoc signed in unsigned `.mcpb` releases. If macOS Gatekeeper blocks it on first run, `library_status` will explain that content search is disabled while all other tools keep working. To allow it, open **System Settings > Privacy & Security** and click **Allow Anyway**, or clear quarantine on the unpacked extension folder with `xattr -dr com.apple.quarantine <path-to-vision-labels>`, then restart Claude Desktop.
- **Re-indexing:** Run `index_library` with `full: true` to re-read EXIF and XMP metadata for every file, or pass `trip: "<folder>"` to refresh a single top-level folder.
- **Where data lives and how to reset:** All local index and cache files (`library.db`, `thumbs/`, `medium/`, `index.lock`) live in:
  - macOS: `~/Library/Application Support/expose-mcp`
  - Linux: `$XDG_DATA_HOME/expose-mcp` (default `~/.local/share/expose-mcp`)
  - Windows: `%LOCALAPPDATA%\expose-mcp`

  To reset the index completely, quit your MCP client and delete that `expose-mcp` folder. Deleting it never affects your original photos or `.xmp` sidecars.

## Development

Requires Node.js 22+ (see [`.nvmrc`](.nvmrc)). On macOS, Xcode Command Line Tools (`swiftc`, `lipo`, `codesign`) are used to compile the universal Apple Vision helper.

```bash
npm install
npm run typecheck
npm test
npm run build
npm run pack:mcpb
```

The default test suite runs against small synthetic fixtures in `tests/fixtures/`. To also run opt-in integration tests against a real local photo folder (read-only), set `EXPOSE_REAL_LIBRARY`:

```bash
EXPOSE_REAL_LIBRARY="/path/to/test-photos" npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines and [SECURITY.md](SECURITY.md) for security reporting.

## License

MIT. See [LICENSE](LICENSE).

expose-mcp is the free, open part of exposé, a photo app for Mac in development.
