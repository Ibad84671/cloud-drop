# CloudDrop Deployment Guide

From zero to a live CloudDrop URL. Budget ~15 minutes.

## 1. Prerequisites

| Tool | Check | Notes |
|---|---|---|
| AWS CLI v2 | `aws --version` | Run `aws configure` with an admin-capable account |
| Node.js | `node --version` | ≥ 20 (runtime parity with Lambda) |
| zip | `zip -v` | Used to package Lambda artifacts |
| bash + git | — | deploy.sh is bash; CodeVersion comes from git |

## 2. Deploy

```bash
cd clouddrop-final-ox
npm run deploy
```

What happens:

1. **Packaging** – each directory in `backend/functions/` becomes a zip and is
   uploaded to `s3://clouddrop-artifacts-<env>-<account>/lambda/<fn>-<sha>.zip`.
   Immutable keys mean CloudFormation always pulls exactly what this commit built.
2. **Infrastructure** – `cloudformation deploy` creates S3 buckets (private),
   CloudFront (OAI + security headers + `/t/<id>` rewrite), DynamoDB (TTL +
   owner GSI), Cognito (PKCE client + hosted UI domain), API Gateway (routes,
   CORS, throttling) and six Lambdas wired to least-privilege roles.
3. **Config generation** – stack outputs are written into
   `frontend/js/config.js` (gitignored; never commit it).
4. **Frontend sync** – files go to the private frontend bucket; targeted
   invalidations cover only pages/assets that can change.
5. **Optional WAF** – set `DEPLOY_WAF=true` first (~$5+/month).

First deploy takes ~10–15 minutes (CloudFront distribution). Subsequent deploys
are typically 2–4 minutes.

## 3. Verify

Open the printed **Frontend** URL and:

1. Drag in a couple of files → *Create share link* → progress bar → success panel.
2. Copy the link, open it in a private window → file name/size shown → download works.
3. Visit `/login.html`, create an account through the hosted UI, then open the
   dashboard: your transfer should be listed as **ready** with a delete button.

Useful checks:

```bash
# Stack outputs
aws cloudformation describe-stacks --stack-name clouddrop-dev \
  --query 'Stacks[0].Outputs' --output table

# Tail the API logs
aws logs tail /aws/lambda/clouddrop-dev-BatchCreateFunction-<suffix> --follow
```

## 4. Enable Email Sharing

1. In the SES console, verify the sender identity (domain or address).
2. If your account is in the SES sandbox, verify recipient addresses too.
3. Redeploy with the parameter:
   ```bash
   SES_SOURCE_EMAIL=no-reply@yourdomain.com npm run deploy
   ```
The upload page's email field activates automatically; before that it reports
"email sharing is not enabled" instead of failing mysteriously.

## 5. Production Checklist

- [ ] `ENVIRONMENT=prod STACK_NAME=clouddrop-prod SES_SOURCE_EMAIL=… npm run deploy`
- [ ] Attach a custom domain + ACM certificate to CloudFront (optional but recommended)
- [ ] Set `DEPLOY_WAF=true` if you want managed rule sets + per-IP rate limiting
- [ ] Review CloudWatch alarms/budgets; consider an AWS Budget alert at $5
- [ ] Confirm SES out of sandbox if recipients will be unverified

## 6. CI/CD (GitHub)

1. Push the repo to GitHub (`main` branch).
2. Create an IAM OIDC trust between GitHub and AWS:
   ```bash
   aws iam create-open-id-connect-provider \
     --url https://token.actions.githubusercontent.com \
     --client-id-list sts.amazonaws.com
   ```
3. Create a deployment role trusting `repo:<org>/<repo>:ref:refs/heads/main`
   with permissions for CloudFormation, S3 (artifacts/frontend/uploads buckets),
   Lambda, API Gateway, CloudFront, DynamoDB, Cognito, IAM pass-role and
   (optionally) WAF. A managed `PowerUserAccess` minus billing works for demos;
   scope it down for real use.
4. Add the role ARN as the repository secret `AWS_DEPLOY_ROLE_ARN`
   (and optionally `SES_SOURCE_EMAIL`).
5. Push to `main`. The workflow validates on PRs and deploys on merges.

## 7. Teardown

```bash
npm run destroy     # asks for confirmation, empties buckets, deletes stacks
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `CREATE_FAILED` on Cognito domain | Domain already taken account-wide | Change `clouddrop-${AccountId}-${Env}` pattern in `CognitoUserPoolDomain` |
| Uploads hang at 0% | Bucket CORS not yet propagated or config.js stale | Hard-refresh; wait ~1 min after first deploy |
| 403 on dashboard calls | Expired session token | Sign out/in; tokens are sessionStorage-bound by design |
| Email "disabled" | `SES_SOURCE_EMAIL` unset at deploy time | Redeploy with the variable set |
