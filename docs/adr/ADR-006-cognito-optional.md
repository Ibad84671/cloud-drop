# ADR-006: Cognito with PKCE; accounts optional

**Status:** Accepted

## Context
Users must be able to share without friction, but managing transfers needs identity.

## Decision
Guest uploads require no account. Sign-in uses the Cognito hosted UI with the
authorization-code flow + PKCE and state validation; the browser client has no
secret. Tokens live in `sessionStorage` only.

## Consequences
- No password handling in CloudDrop code; no implicit-flow token leakage.
- Guests still get full upload/share capability — conversion to accounts is a
  dashboard feature, not a paywall.
- API Gateway's COGNITO_USER_POOLS authorizer protects only `/user/transfers`
  and DELETE routes.
