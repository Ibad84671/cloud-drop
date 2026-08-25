# ADR-004: Lambda instead of containers/EC2

**Status:** Accepted

## Context
Six small request/response endpoints plus one zipping job.

## Decision
One Lambda function per route with its own least-privilege role; Node.js 20
runtime provides AWS SDK v3 built-in.

## Consequences
- Per-function IAM blast radius (e.g. `delete-transfer` cannot write metadata).
- Scale-to-zero cost profile matches guest-first traffic spikes.
- `batch-complete` gets 1024 MB / 900 s / 10 GB ephemeral storage because ZIP
  streaming is CPU-bound; everything else runs at 128–256 MB.
- Cold starts are acceptable for this workload; SDK-in-runtime avoids layers.
