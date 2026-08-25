# ADR-001: S3 as the only object store

**Status:** Accepted

## Context
Transfers need durable storage with direct browser access, encryption at rest,
lifecycle management and presigned capabilities.

## Decision
All transfer bytes live in a single private S3 bucket. The frontend site is a
separate private bucket served only via CloudFront + OAI.

## Consequences
- Direct browser↔S3 uploads (no proxy hop) and 5-minute presigned downloads.
- Lifecycle rules expire objects at exactly 7 days — matching link expiry — so
  no cleanup jobs exist.
- EFS/RDS were rejected: they add idle cost and VPC/NAT complexity for zero
  benefit to short-lived blobs (see ADR-007).
