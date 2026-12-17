# Security Policy

## Supported versions

Security fixes are provided for the latest minor release line:

| Version | Supported |
|---|---|
| 0.2.x | Yes |
| < 0.2.0 | No |

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Please report vulnerabilities privately using [GitHub Security Advisories](https://github.com/al-kilic/expose-mcp/security/advisories/new).

Include as much of the following as you can:

- A clear description of the issue and its potential impact.
- Steps to reproduce or a minimal proof of concept.
- Affected `expose-mcp` version, OS, Node.js version, and MCP client.

You can expect an initial acknowledgement within 7 days. Once confirmed, a fix will be prepared and coordinated before public disclosure.

## Security model

expose-mcp is designed around local-first, read-only-by-default operation:

- Original photo and video files are never opened for writing, moved, renamed, or deleted.
- File access is restricted to the canonical library folder; symlinks, path traversal, and null bytes are rejected.
- Change tools (`set_rating`, `set_pick`, `manage_collection`, `undo_last_action`) are disabled by default.
- Pre-existing `.xmp` sidecars created by other apps are protected by default unless `edit_existing_sidecars` is explicitly enabled.
- No external network requests are made.
