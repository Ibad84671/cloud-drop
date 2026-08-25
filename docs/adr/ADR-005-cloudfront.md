# ADR-005: CloudFront in front of everything user-facing

**Status:** Accepted

## Context
Static frontend hosting, clean share URLs (`/t/<id>`), and edge security headers.

## Decision
CloudFront serves the private frontend bucket via OAI. A viewer-request
function rewrites `/t/<uuid>` to `t.html`; a response-headers policy enforces
CSP/HSTS/frame-deny globally.

## Consequences
- HTTPS-only (redirect), HTTP/2, PriceClass_100 for cost control.
- Security headers cannot regress per page — they are applied at the edge.
- The API is called directly by the browser (not proxied through CloudFront);
  CORS allow-origin is pinned to the distribution domain.
