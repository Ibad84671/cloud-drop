# ADR-002: Direct browser-to-S3 uploads via presigned URLs

**Status:** Accepted

## Context
Files could flow through Lambda/API Gateway or straight from browser to S3.

## Decision
`POST /batch` returns one presigned PUT per file; the browser uploads directly.

## Consequences
- No Lambda payload limits on the upload path, no double bandwidth cost, real
  XHR progress events for the UI.
- The trade-off: uploaded bytes are unverified until completion. Mitigated by
  `batch-complete` re-checking every object (`HeadObject`) against declared
  size/content-type before the transfer becomes ready.
- Upload URLs are scoped to random keys under `uploads/<transferId>/` and
  expire in 15 minutes.
