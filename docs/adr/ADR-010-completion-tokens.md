# ADR-010: Completion tokens protect guest write-paths

**Status:** Accepted

## Context
Guest uploads have no user identity, yet finalizing a transfer (`complete`) and
emailing it must not be forgeable by third parties who guess a transfer ID.

## Decision
`batch-create` mints a random completion token returned only to the uploader.
`batch-complete` requires it via the `X-Completion-Token` header;
`send-email` requires it in the request body. Both compare constant-time
(`timingSafeEqual` over SHA-256 digests).

## Consequences
- Knowing a transfer ID grants nothing until the uploader shares the link.
- Tokens are stored server-side and never appear in any listing projection.
- The token is one credential for one action set on one transfer — scope is
  minimal by construction.
