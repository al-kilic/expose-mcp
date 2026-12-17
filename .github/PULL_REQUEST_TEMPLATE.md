## Summary

Describe what this pull request changes and why.

## Verification

- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm test` passes without `EXPOSE_REAL_LIBRARY` set
- [ ] `npm run build` succeeds
- [ ] Safety invariants preserved (original media files are never written, moved, renamed, or deleted; no external network calls added)
- [ ] No personal photos, local machine paths, or private data included
