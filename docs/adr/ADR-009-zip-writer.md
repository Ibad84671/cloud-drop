# ADR-009: Dependency-free STORE-method ZIP writer

**Status:** Accepted (supersedes `archiver` Lambda layer)

## Context
Multi-file transfers need a single download. `archiver` required a prebuilt
Lambda layer (secret ARN, extra deploy step) and DEFLATE burns CPU we pay for.

## Decision
`backend/functions/batch-complete/zip.js` implements the minimal PKWARE APPNOTE
subset: STORE method, UTF-8 names, streaming CRC-32, headers patched in place.

## Consequences
- Constant memory regardless of the 2 GB limit — bytes stream S3 → /tmp → S3.
- Zero dependencies and zero layers; deployments need no secrets.
- Transfers are short-lived; compression savings don't justify CPU cost.
- Classic ZIP limits (4 GiB / 65535 entries) sit far above our 2 GiB / 100-file
  caps. Verified by unit tests against CRC-32 vectors and structure checks.
- Lesson learned: v1 of this writer was broken (pipeline auto-end + wrong
  FileHandle.write signature). It now has byte-level tests — keep them green.
