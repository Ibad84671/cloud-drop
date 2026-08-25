# ADR-008: Lambda code deployed from packaged artifacts (no inline ZipFile)

**Status:** Accepted (supersedes v2's inline handlers)

## Context
Embedding handler source inside CloudFormation (`ZipFile:`) duplicates logic,
breaks linting/tests of what actually runs, and forces post-deploy
`update-function-code` patches that drift from the template.

## Decision
`backend/functions/<name>/index.js` is the single source of truth.
`scripts/deploy.sh` zips each function and uploads it to an artifacts bucket
under an immutable git-SHA key before `cloudformation deploy`; the template
references `Code: {S3Bucket, S3Key}` via parameters.

## Consequences
- What CI tests is byte-for-byte what runs in production.
- Rollback = redeploy with the previous CodeVersion parameter.
- First deploy ordering handled inside one script (upload → deploy); the
  artifact bucket outlives nothing — `destroy.sh` removes it too.
- The dependency-free ZIP writer removed the last reason we ever needed a
  Lambda layer (see CHANGELOG).
