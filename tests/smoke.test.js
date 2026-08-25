'use strict';
/**
 * CloudDrop smoke tests.
 * Fast, dependency-free checks: JS syntax, critical config presence,
 * security invariants, and template sanity. Run with `npm test`.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

// ---------------------------------------------------------------------------
// 1. Every backend + frontend JS file must parse cleanly.
// ---------------------------------------------------------------------------
const jsFiles = walk(path.join(root, 'backend'))
  .concat(walk(path.join(root, 'frontend', 'js')))
  .filter((file) => file.endsWith('.js'));
for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

// ---------------------------------------------------------------------------
// 2. HTML hygiene: doctype present, no remote script dependencies.
// ---------------------------------------------------------------------------
const htmlFiles = walk(path.join(root, 'frontend')).filter((file) => file.endsWith('.html'));
assert.ok(htmlFiles.length >= 6, 'all core pages must exist');
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, 'utf8');
  assert(html.includes('<!doctype html>'), `missing doctype in ${path.relative(root, file)}`);
  assert(!/<script[^>]+src=["']https?:\/\//i.test(html), `remote script dependency found in ${path.relative(root, file)}`);
  // No inline logic: every <script> block must load an external local file.
  const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => !/\bsrc\s*=/i.test(m[1]) && m[2].trim() !== '');
  assert.equal(inlineScripts.length, 0, `inline script found in ${path.relative(root, file)} - keep logic in /js`);
}

// ---------------------------------------------------------------------------
// 3. Merge-conflict markers nowhere in tracked text files.
// ---------------------------------------------------------------------------
const textFiles = walk(root).filter(
  (file) =>
    !file.includes(`${path.sep}.git${path.sep}`) &&
    !file.includes(`${path.sep}node_modules${path.sep}`) &&
    /\.(js|html|css|yaml|yml|md|json|sh|mjs)$/.test(file),
);
for (const file of textFiles) {
  const content = fs.readFileSync(file, 'utf8');
  assert(!/^(<<<<<<<|=======|>>>>>>>)\s*$/m.test(content), `merge-conflict marker found in ${path.relative(root, file)}`);
}

// ---------------------------------------------------------------------------
// 4. Upload page contract: config loader, batch API, clipboard, session safety.
// ---------------------------------------------------------------------------
const index = read('frontend/index.html');
assert(index.includes('/js/config.js'), 'upload page must load runtime configuration');
assert(index.includes('id="dropZone"'), 'upload page must provide the drop zone');
assert(index.includes('id="shareLink"'), 'upload page must expose a share link field');

const common = read('frontend/js/common.js');
assert(common.includes("sessionStorage.getItem('accessToken')"), 'auth tokens must come from sessionStorage (not localStorage)');
assert(read('frontend/js/upload.js').includes("'X-Completion-Token'"), 'completion token must be sent by the upload controller');

const uploadJs = read('frontend/js/upload.js');
assert(uploadJs.includes("api('/batch'"), 'upload controller must use the batch transfer API');
assert(uploadJs.includes('/complete'), 'upload controller must finalize transfers');
assert(uploadJs.includes('navigator.clipboard'), 'upload page must support link copying');

const theme = read('frontend/js/theme.js');
assert(theme.includes('localStorage.getItem(STORAGE_KEY)'), 'theme persistence must use localStorage');
assert(theme.includes('prefers-color-scheme'), 'theme should respect OS preference as fallback');

const dashboard = read('frontend/js/dashboard.js');
assert(dashboard.includes('/user/transfers'), 'dashboard must call the listing endpoint');
assert(dashboard.includes('DELETE'), 'dashboard must support deletes');

const tHtml = read('frontend/t.html');
assert(tHtml.includes('downloadBtn'), 'transfer page must provide a download button');

const authJs = read('frontend/js/auth.js');
assert(authJs.includes('code_verifier'), 'Cognito callback must use PKCE');
assert(authJs.includes('/oauth2/token'), 'Cognito callback must exchange the authorization code');

// ---------------------------------------------------------------------------
// 5. Backend invariants.
// ---------------------------------------------------------------------------
const batchCreate = read('backend/functions/batch-create/index.js');
assert(batchCreate.includes('crypto.randomUUID()'), 'batch-create must generate ids with a CSPRNG');
assert(batchCreate.includes("ConditionExpression: 'attribute_not_exists(transferId)'"), 'batch-create writes must be collision-safe');
assert(batchCreate.includes('MAX_TOTAL_SIZE'), 'batch-create must honour configurable size limits');

const batchComplete = read('backend/functions/batch-complete/index.js');
assert(batchComplete.includes("'INVALID_COMPLETION_TOKEN'"), 'batch-complete must reject invalid completion tokens');
assert(batchComplete.includes('HeadObjectCommand'), 'batch-complete must verify uploads exist via HeadObject');
assert(batchComplete.includes('startsWith(`uploads/${transferId}/`)'), 'batch-complete must validate storage keys stay in prefix');

const getTransfer = read('backend/functions/get-transfer/index.js');
assert(getTransfer.includes('TRANSFER_EXPIRED'), 'get-transfer must enforce expiry');
assert(getTransfer.includes('expiresIn: 300'), 'download URLs must be short-lived');

const deleteTransfer = read('backend/functions/delete-transfer/index.js');
assert(deleteTransfer.includes('ownerId = :ownerId'), 'delete must conditionally require ownership');

const listTransfers = read('backend/functions/list-transfers/index.js');
assert(listTransfers.includes('toPublicTransfer'), 'listings must pass through an explicit whitelist projection');
assert(listTransfers.includes('OwnerIndex'), 'listings must use the owner GSI');

const sendEmail = read('backend/functions/send-email/index.js');
assert(sendEmail.includes('EMAIL_SHARING_DISABLED'), 'email sharing must fail clearly when SES is not configured');
assert(sendEmail.includes('escapeHtml'), 'email templates must escape user input');
assert(sendEmail.includes('FRONTEND_BASE_URL'), 'links must be built from trusted configuration only');

// ---------------------------------------------------------------------------
// 6. Infrastructure invariants.
// ---------------------------------------------------------------------------
const template = read('infrastructure/cfn/main.yaml');
assert(template.includes('UsernameAttributes: [email]'), 'Cognito must use email usernames');
assert(template.includes('COGNITO_USER_POOLS'), 'protected API methods must use Cognito authorization');
assert(template.includes('ThrottlingBurstLimit'), 'API Gateway stage should have abuse-resistant throttling');
assert(template.includes('X-Completion-Token'), 'API Gateway CORS must allow the completion token header');
assert(template.includes('ExpirationInDays: 7'), 'uploads bucket lifecycle must expire after 7 days');
assert(template.includes('PAY_PER_REQUEST'), 'DynamoDB must be on-demand for cost efficiency');
assert(template.includes("S3Key: !Sub 'lambda/"), 'Lambda code must deploy from packaged artifacts');
assert(!/Action:\s*["']?\*/.test(template), 'CloudFormation must not contain wildcard IAM actions');
assert(!template.includes('ZipFile:'), 'no inline Lambda code - source of truth is backend/functions');

const waf = read('infrastructure/cfn/waf.yaml');
assert(waf.includes('AWSManagedRulesCommonRuleSet'), 'API WAF must include AWS Common Rule Set');
assert(waf.includes('AWSManagedRulesKnownBadInputsRuleSet'), 'API WAF must include Known Bad Inputs Rule Set');

// ---------------------------------------------------------------------------
// 7. CI/CD invariants.
// ---------------------------------------------------------------------------
const workflow = read('.github/workflows/deploy.yml');
assert(workflow.includes('id-token: write'), 'deployment should use GitHub OIDC');
assert(workflow.includes('AWS_DEPLOY_ROLE_ARN'), 'deployment role must be explicit');
assert(!workflow.includes('AWS_ACCESS_KEY_ID'), 'workflow must not use long-lived AWS access keys');
assert(workflow.includes('actions/checkout@v4'), 'checkout must be pinned to v4');

const deployScript = read('scripts/deploy.sh');
assert(deployScript.includes('must be set for production deployments'), 'production deployments must fail without SES configuration');
assert(!deployScript.includes("--paths '/*'"), 'invalidations must be targeted, not blanket');

console.log(`Smoke checks passed: ${jsFiles.length} JS files, ${htmlFiles.length} pages, infra + CI invariants OK.`);



