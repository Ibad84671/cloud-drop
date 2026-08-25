# ADR-007: No NAT Gateway, no VPC

**Status:** Accepted

## Context
Lambdas need S3/DynamoDB/SES access. Putting them in a VPC "feels" more secure
but requires NAT Gateways (~$32/month + data) for outbound AWS calls.

## Decision
All Lambdas run unattached to any VPC. Every service they call has an AWS-public
service endpoint secured by IAM.

## Consequences
- The single largest serverless bill-trap is structurally impossible here.
- Security posture is unchanged for these calls: TLS + SigV4/IAM authz.
- If a future feature needs VPC resources (it shouldn't), revisit with VPC
  endpoints instead of NAT.
