# Changelog

All notable changes in the CloudDrop final version (`clouddrop-final-ox`),
consolidated from the original `CloudDrop-v2` and the `ox-alpha` restructure.

## [3.0.0] - Final

### Fixed (real bugs caught by the new test suite)
- **ZIP writer crashed on every archive** — `stream.pipeline()` ended the
  shared write stream after the first entry, and `FileHandle.write()` was
  called with the file position as the buffer offset. Both fixed; archives are
  now byte-verified against CRC-32 test vectors and PKWARE layout in unit tests.
  *(The previous versions shipped this code untested — multi-file transfers
  could never have completed.)*
- **True newest-first dashboard ordering** — the owner GSI now has a
  `createdAt` range key instead of relying on arbitrary item ordering.
- Frontend/backend limit mismatch removed: MAX_FILES is 100 everywhere
  (the old template deployed 20 then patched it post-deploy).

### Changed — Architecture
- Lambda code now deploys from **immutable, git-SHA-versioned S3 artifacts**.
  No more minified duplicate handlers inline in YAML, no post-deploy
  `update-function-code` patch-up, single source of truth in `backend/functions`.
- SES IAM permission scoped to the verified identity ARN and conditionally
  omitted entirely when email sharing is disabled.
- CloudFront uses HTTP/2 and managed caching policy; invalidations are targeted
  per-page/directory instead of blanket `/*`.

### Changed — Frontend
- Complete redesign: token-driven design system, dark/light themes with
  pre-paint application, glass surfaces, gradient brand accents.
- New dashboard with status badges, avatars, toasts and empty/error states.
- Real upload progress via XHR progress events (previously indeterminate).
- Accessibility pass: skip link, ARIA labels/live regions, keyboard-operable
  drop zone, visible focus rings, reduced-motion support.

### Added
- GitHub Actions CI/CD with **OIDC federation** (no long-lived AWS keys),
  ESLint + cfn-lint gates, frontend-aware deploy job.
- Unit test suite (`node:test`, zero deps): validation logic + ZIP format
  verification with known CRC vectors.
- Smoke suite extended to enforce security invariants (no wildcard IAM actions,
  no inline Lambda code, 7-day lifecycle, OIDC-only deploys, targeted
  invalidations…).
- Documentation set: README with Mermaid architecture diagram, SECURITY.md,
  CONTRIBUTING.md, deployment guide, CHANGELOG, MIT license, and ADRs.
- One-command teardown (`npm run destroy`) with confirmation and bucket emptying.
- Optional WAF stack (~$5/mo) clearly documented and off by default.

### Removed
- Inline Lambda handlers duplicated inside CloudFormation.
- `archiver` Lambda-layer dependency and its required secret ARN.
- Dead files from v2: `app.js.bak`, duplicate controllers, `_filelist.txt`,
  devcontainer/VS Code noise.
