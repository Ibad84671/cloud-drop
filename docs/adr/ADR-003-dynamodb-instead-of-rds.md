# ADR-003: DynamoDB over RDS

**Status:** Accepted

## Context
Transfer metadata is tiny (one row per transfer), read by key and queried by owner.

## Decision
Single DynamoDB table, PAY_PER_REQUEST billing, TTL attribute for auto-delete,
plus an `OwnerIndex` GSI (`ownerId` HASH, `createdAt` RANGE) for the dashboard.

## Consequences
- Zero idle cost and no servers/patching. TTL deletes expired rows without cron.
- The range key makes "newest first" a property of the index rather than
  in-memory sorting.
- Relational queries/joins would be awkward — accepted, because the access
  patterns above are the only ones the product needs.
