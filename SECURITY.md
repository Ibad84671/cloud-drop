# Security Policy

## Reporting a Vulnerability

Found something? **Please do not open a public issue.**

Email the maintainer directly or use GitHub's private security advisory feature
(Security → Advisories → New draft security advisory). You will receive an
acknowledgement within 72 hours. Please include:

- A description of the issue and its impact
- Steps to reproduce or a proof of concept
- Affected components (Lambda function, page, template resource)

We will credit reporters in the fix release notes unless anonymity is requested.

## Security Model

CloudDrop is guest-first, which means untrusted users can create transfers.
The design assumes hostile input everywhere:

### Data plane
- The uploads bucket blocks every public-access setting; objects are reachable
  only via presigned URLs or through the Lambdas' least-privilege roles.
- Upload capability = presigned PUT, 15-minute expiry, bound to a random
  object key (`uploads/<transferId>/<uuid>`) under a fixed prefix.
- `batch-complete` re-verifies every uploaded object (`HeadObject`): declared
  size tolerance and content-type match are enforced before zipping, so a
  tampered PUT cannot smuggle unexpected bytes into the download.
- Download capability = presigned GET, 5-minute expiry, `Content-Disposition`
  attachment with sanitised file names (header-injection safe).
- Transfer metadata is checked for expiry on every public read.

### AuthN / AuthZ
- Completion of a transfer requires the one-time completion token issued at
  creation; comparison is constant-time (`timingSafeEqual` over SHA-256).
- Dashboard routes require Cognito JWTs validated by API Gateway's
  COGNITO_USER_POOLS authorizer.
- Delete enforces ownership twice: explicit check for a clean 403, then a
  conditional delete expression closes any check-then-act race.

### Injection & abuse
- File names are length-limited and rejected when they contain path
  separators or control characters; ZIP entry names are written UTF-8 with no
  traversal risk (STORE entries cannot escape the archive root).
- Email recipients must match a strict address regex; sender identity and all
  URLs come from server-side configuration, never user input; email bodies
  HTML-escape dynamic values.
- API Gateway stage-level throttling (25 rps, burst 50) blunts brute force;
  optional WAF stack adds rate limiting per IP plus AWS managed rule sets.

### Browser
- Strict CSP (`default-src 'self'`, no remote origins), HSTS with subdomains,
  `X-Content-Type-Options`, frame-deny, referrer policy — applied by a
  CloudFront response headers policy so they cannot regress per-page.
- OAuth uses authorization-code + PKCE with state validation; tokens are kept
  in `sessionStorage` only.

## Known Trade-offs

- Guest uploads are rate-limited only by API throttling; a determined attacker
  could still burn S3 PUT costs. Add WAF or CAPTCHA for hostile environments.
- SES sandbox accounts can only send to verified addresses until production
  access is granted.
- The ZIP writer uses STORE (no compression): deliberate — constant memory,
  zero dependencies, and 2 GiB transfers exceed classic deflate streaming
  economics anyway.
