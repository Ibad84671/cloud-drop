# ADR-011: Cost guardrails as template invariants

**Status:** Accepted

## Context
"Serverless" projects rack up surprise bills through NAT, provisioned capacity,
blanket cache invalidations and forgotten storage.

## Decision
Cost decisions are enforced structurally, not by policy documents:

| Guardrail | Enforcement |
|---|---|
| No NAT/VPC/RDS/ECS | Not present anywhere in the template |
| On-demand DynamoDB | `PAY_PER_REQUEST` asserted in smoke tests |
| 7-day expiry | Lifecycle `ExpirationInDays: 7` asserted |
| Targeted invalidations | Smoke test fails on `--paths '/*'` |
| WAF opt-in | Separate stack, off unless `DEPLOY_WAF=true` |

## Consequences
- A reviewer breaking a cost guarantee sees a red test, not a monthly bill.
- Idle spend stays around $1–5/month (CloudFront + DynamoDB table overhead).
