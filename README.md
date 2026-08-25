# CloudDrop ☁️

> **Guest-first, serverless file sharing on AWS.** Send up to 2 GB in seconds — no account required. Files travel straight from your browser to private, encrypted storage and self-destruct after 7 days.

[![CI/CD](https://img.shields.io/badge/CI%2FCD-GitHub%20Actions%20%2B%20OIDC-2088FF?logo=githubactions&logoColor=white)](#cicd)
[![AWS](https://img.shields.io/badge/AWS-S3%20%C2%B7%20Lambda%20%C2%B7%20DynamoDB%20%C2%B7%20CloudFront-FF9900?logo=amazonaws&logoColor=white)](#architecture)
[![Cost](https://img.shields.io/badge/cost-%24~1--5%2Fmonth%20idle-success)](#cost-philosophy)

## Why CloudDrop

Most file-sharing demos upload through a server. CloudDrop doesn't.

Your browser receives **short-lived presigned URLs** and uploads each file **directly to a fully private S3 bucket**. The Lambda backend never touches file bytes on the upload path — there is no middleman bottleneck, and no server ever stores your data. Transfers expire automatically; nothing lingers.

| | |
|---|---|
| 🕶️ **Guest-first** | Uploads need no account. Sign-in (Cognito + PKCE) only unlocks the dashboard for managing your transfers. |
| 🔒 **Private by default** | Buckets block all public access. Downloads are 5-minute signed URLs issued only for live, ready transfers. |
| ⚡ **Direct-to-cloud** | Browser → S3 uploads with real per-file progress via XHR progress events. |
| 🗜️ **Smart batching** | Multi-file transfers are bundled into a single ZIP by a **dependency-free streaming writer** (STORE method, constant memory). |
| 💸 **Nearly free at idle** | On-demand DynamoDB, Lambda pay-per-invocation, S3 lifecycle expiry at exactly 7 days. |

## Architecture

```mermaid
flowchart LR
    U[Browser]
    CF[CloudFront CDN<br/>security headers · /t/&lt;id&gt; rewrite]
    F[S3 Frontend<br/>private · OAI]
    AGW[API Gateway REST<br/>throttled · Cognito authorizer]
    L1[Lambda batch-create]
    L2[Lambda batch-complete<br/>ZIP writer]
    L3[Lambda get-transfer]
    L4[Lambda list-transfers]
    L5[Lambda delete-transfer]
    L6[Lambda send-email]
    DDB[(DynamoDB<br/>TTL · OwnerIndex GSI)]
    S3U[S3 Uploads<br/>private · 7-day lifecycle]
    SES[SES email sharing<br/>optional]
    COG[Cognito User Pool<br/>PKCE hosted UI]

    U -->|HTTPS| CF
    CF --> F
    U -->|REST| AGW
    AGW --> L1 & L2 & L3 & L4 & L5 & L6
    COG -.->|JWT| AGW
    L1 --> DDB
    L1 -->|presigned PUTs| U
    U -->|direct PUT| S3U
    L2 <--> DDB
    L2 <--> S3U
    L3 --> DDB
    L3 -->|presigned GET| U
    L4 --> DDB
    L5 <--> DDB
    L5 --> S3U
    L6 --> DDB
    L6 --> SES
```

**The guest upload flow in one breath:** `POST /batch` validates your file list and mints presigned PUT URLs → your browser uploads straight to S3 → `POST /batch/{id}/complete` (authenticated by a one-time completion token) re-verifies every object with `HeadObject`, streams them into a ZIP, and flips the transfer to `ready` → you share `https://<cdn>/t/<transferId>` → recipients get a 5-minute download URL from `GET /transfer/{id}`.

## Features

**Sharing**
- Drag-and-drop or browse, up to **100 files / 2 GB** per transfer
- Real upload progress (XHR events), success state with copyable share link
- Optional email delivery of the share link via SES (gracefully disabled when unconfigured)
- Recipient page with file name, size, expiry and one-click secure download

**Accounts (optional)**
- Cognito hosted UI with authorization-code + PKCE — passwords never touch CloudDrop
- Dashboard: transfer list with status badges, size, expiry, download counts, delete
- Cursor-paginated listing; ownership enforced twice (check + conditional write)

**UI/UX**
- 2026-style dark/light theme, persisted in `localStorage`, OS-preference aware, zero flash-of-wrong-theme
- Mobile-first responsive layout, semantic HTML, ARIA labels, keyboard-operable drop zone
- Toast notifications, spinners, focus rings, `prefers-reduced-motion` support
- Zero external dependencies: vanilla JS, no frameworks, no CDN fonts

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | Vanilla HTML/CSS/JS, custom design-token system |
| API | API Gateway (REST) + Lambda (Node.js 20, AWS SDK v3 in runtime) |
| Storage | S3 (private frontend + private transfers), streaming ZIP writer |
| Data | DynamoDB on-demand, TTL attribute, OwnerIndex GSI (`ownerId` + `createdAt`) |
| Identity | Cognito user pool, hosted UI, OAuth2 code flow + PKCE |
| Email | SES (optional, conditionally provisioned IAM) |
| Delivery | CloudFront with OAI, security headers policy, viewer-request rewrite function |
| IaC | CloudFormation (`main.yaml` + optional WAF stack) |
| CI/CD | GitHub Actions with OIDC federation (no long-lived keys) |

## Quick Start

### Prerequisites
- AWS CLI v2 configured (`aws configure`)
- Node.js ≥ 20
- `zip`, `bash`, `git`

### Deploy (one command)

```bash
npm run deploy          # = ./scripts/deploy.sh
```

The script will:
1. Package each Lambda from `backend/functions/*` and upload immutable artifacts (git-SHA-versioned)
2. Deploy the CloudFormation stack (buckets, CloudFront, API, Lambda, DynamoDB, Cognito)
3. Generate `frontend/js/config.js` from stack outputs
4. Sync the frontend and issue **targeted** CloudFront invalidations
5. Skip WAF unless `DEPLOY_WAF=true` (WAF costs ~$5+/month)

Optional environment variables:

```bash
ENVIRONMENT=prod STACK_NAME=clouddrop-prod SES_SOURCE_EMAIL=you@domain.com npm run deploy
```

> **Email sharing:** set `SES_SOURCE_EMAIL` to an address verified in SES. In sandboxed new accounts you must also verify recipients.

### Use it
Open the printed `Frontend:` URL → drag files → share the link. That's it.

### Teardown
```bash
npm run destroy         # empties buckets, deletes every billable resource
```

## Local Development

```bash
cp frontend/js/config.example.js frontend/js/config.js   # then fill in API_BASE
npm test              # unit tests (node:test) + smoke checks - zero dependencies
npm run lint:js       # ESLint
npm run lint:cfn      # cfn-lint (pip install cfn-lint)
```

## Security

Security is designed in, not bolted on. Highlights:

- **No public storage.** Both buckets block all public access; the frontend is served only through CloudFront + OAI.
- **Short-lived capabilities everywhere.** Upload URLs: 15 min. Download URLs: 5 min. Completion tokens: single-purpose, compared in constant time.
- **Defence in depth on deletes:** ownership check *and* conditional DynamoDB write close the TOCTOU race.
- **Whitelist projections** ensure completion tokens and object keys can never leak through the dashboard API.
- Strict CSP, HSTS, `X-Content-Type-Options`, frame-deny, referrer policy applied at the edge.
- Server-side validation of file names (path separators rejected), sizes, MIME types and storage-key prefixes.
- Tokens live in `sessionStorage` only — they never outlive the tab.
- Least-privilege IAM: six separate Lambda roles; `ses:SendEmail` scoped to your identity ARN and omitted when email sharing is off.

Full details and reporting instructions: [SECURITY.md](SECURITY.md).

## Cost Philosophy

Designed to cost roughly **$1–5/month idle** and pennies at light usage:

| Decision | Why it saves money |
|---|---|
| S3 lifecycle expires transfers after **7 days** | Storage auto-purges; no cleanup jobs to pay for |
| DynamoDB **on-demand** + TTL | No idle capacity, metadata rows self-delete |
| Lambda 128–256 MB (1024 MB only for zipping) | Pay for CPU only where it matters |
| `PriceClass_100` CloudFront | Cheapest tier covers most audiences |
| Targeted invalidations | No blanket `/*` purge ($0.01/path after free tier) |
| No NAT Gateway, RDS, ECS or VPC | The big serverless bill-traps simply don't exist |
| WAF opt-in | Documented ~$5/mo tradeoff, off by default |

## Project Structure

```
clouddrop-final/
├── backend/functions/        # 6 Lambdas (source of truth, packaged at deploy)
│   ├── batch-create/         # POST /batch - validate + presign uploads
│   ├── batch-complete/       # POST /batch/{id}/complete - verify + ZIP
│   │   └── zip.js            # dependency-free streaming STORE-method writer
│   ├── get-transfer/         # GET /transfer/{id} - public download URL
│   ├── list-transfers/       # GET /user/transfers - paginated owner listing
│   ├── delete-transfer/      # DELETE /transfer/{id} - owner-checked removal
│   └── send-email/           # POST /send-email - token-gated SES sharing
├── frontend/                 # 6 static pages + vanilla JS controllers
├── infrastructure/cfn/       # main.yaml (+ optional waf.yaml)
├── scripts/                  # deploy.sh / destroy.sh (single command each)
├── tests/                    # smoke.test.js + node:test unit suites
├── docs/adr/                 # architecture decision records
└── .github/workflows/        # OIDC CI/CD
```

## CI/CD & Docs

On every push/PR: merge-marker scan → JS syntax check → unit + smoke tests → ESLint → cfn-lint.
On `main`: deploys via **GitHub OIDC** — configure the `AWS_DEPLOY_ROLE_ARN` secret pointing at a role that trusts your repo. No stored cloud keys. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

- [ADRs](docs/adr/) — why S3, why direct uploads, why no NAT…
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

## License

MIT — see [LICENSE.txt](LICENSE.txt).


