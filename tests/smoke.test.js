const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

const sourceFiles = walk(path.join(root, 'backend')).concat(walk(path.join(root, 'frontend'))).filter(file => file.endsWith('.js'));
for (const file of sourceFiles) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });

const htmlFiles = walk(path.join(root, 'frontend')).filter(file => file.endsWith('.html'));
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, 'utf8');
  assert(html.includes('<!doctype html>'), `missing doctype in ${path.relative(root, file)}`);
  assert(!/<script[^>]+src=["']https?:\/\//i.test(html), `remote script dependency found in ${path.relative(root, file)}`);
}

const allTextFiles = walk(root).filter(file => !file.includes(`${path.sep}.git${path.sep}`) && /\.(js|html|css|yaml|yml|md|json|sh|bat)$/.test(file));
for (const file of allTextFiles) {
  const content = fs.readFileSync(file, 'utf8');
  assert(!/^(<<<<<<<|=======|>>>>>>>)\s*$/m.test(content), `merge-conflict marker found in ${path.relative(root, file)}`);
}

const index = read('frontend/index.html');
assert(index.includes('/js/config.js'), 'upload page must load runtime configuration');

assert(index.includes('/js/app.js'), 'upload page must load the transfer controller as a separate script');
const app = read('frontend/js/app.js');
assert(app.includes("api('/batch'"), 'transfer controller must use the batch transfer API');
assert(app.includes('navigator.clipboard'), 'transfer controller must support link copying');
assert(app.includes('sessionStorage'), 'upload controller must use session-scoped browser storage for authentication');
assert(!/localStorage\.(?:setItem|getItem)\(\s*["'](?:accessToken|idToken|refreshToken)["']/.test(app), 'upload controller must not persist authentication tokens in localStorage');
assert(app.includes('completionToken'), 'authoritative upload controller must retain the completion token');
assert(app.includes("X-Completion-Token"), 'authoritative upload controller must send the completion token header');
assert(app.includes('protectHomeNavigation'), 'authoritative upload controller must protect SPA state from logo navigation');
assert(app.includes('restoreSession'), 'authoritative upload controller must restore the existing session');
assert(app.includes("completionToken:state.completionToken"), 'email sharing must send the completion token in its request body');
assert(!fs.existsSync(path.join(root, 'frontend/js/transfer-runtime.js')), 'obsolete duplicate transfer controller must not remain');
const enhancements = read('frontend/js/site-enhancements.js');
assert(!enhancements.includes('/js/transfer-runtime.js'), 'site enhancements must not request the removed transfer runtime');
assert(app.includes("state.authenticated ? '/user/batch' : '/batch'"), 'signed-in uploads must use the Cognito-protected batch endpoint');
assert(app.includes("headers.set('Authorization',`Bearer ${state.authToken}`)"), 'authenticated API calls must carry the Cognito ID token');

const batchCreate = read('backend/functions/batch-create/index.js');
assert(batchCreate.includes('const completionToken=crypto.randomUUID()'), 'batch-create must generate a completion token');
assert(batchCreate.includes('completionToken,createdAt'), 'batch-create must persist the completion token');
assert(batchCreate.includes('data:{transferId,completionToken'), 'batch-create must return the completion token to the creator');

const batchComplete = read('backend/functions/batch-complete/index.js');
assert(batchComplete.includes("header(e,'X-Completion-Token')"), 'batch-complete must read the completion token header');
assert(batchComplete.includes("'INVALID_COMPLETION_TOKEN'"), 'batch-complete must reject invalid completion tokens');
assert(batchComplete.includes('401'), 'batch-complete must return 401 for missing or invalid completion tokens');

const sendEmail = read('backend/functions/send-email/index.js');
assert(sendEmail.includes('completionToken'), 'email sharing must require a completion token');
assert(sendEmail.includes('providedToken'), 'email sharing must compare the supplied completion token');
assert(sendEmail.includes('EMAIL_SHARING_DISABLED'), 'email sharing must fail clearly when SES is not configured');
assert(sendEmail.includes('Files shared with you via CloudDrop'), 'email subject must use the branded sharing message');
assert(sendEmail.includes('Download files'), 'HTML email must provide a clear download CTA');
assert(sendEmail.includes('Html:'), 'email must include an HTML body');
assert(sendEmail.includes('Text:'), 'email must include a plain-text fallback');

const listTransfers = read('backend/functions/list-transfers/index.js');
assert(listTransfers.includes('const {completionToken,...safeItem}=item'), 'transfer listings must strip completion tokens');

const transfer = read('frontend/t.html');
assert(transfer.includes('/transfer/'), 'transfer page must resolve transfer metadata');
assert(transfer.includes('^[0-9a-f-]{36}$'), 'transfer page must validate transfer IDs');

const callback = read('frontend/auth-callback.html');
assert(callback.includes('code_verifier'), 'Cognito callback must use PKCE');
assert(callback.includes('/oauth2/token'), 'Cognito callback must exchange the authorization code');

const template = read('infrastructure/cfn/main.yaml');
assert(template.includes('UsernameAttributes: [email]'), 'Cognito must use email usernames');
assert(!template.includes('Required: true'), 'Cognito template must not declare required custom attributes');
assert(template.includes('COGNITO_USER_POOLS'), 'protected API methods must use Cognito authorization');
assert(template.includes('PathPart: batch') && template.includes('UserBatchPostMethod'), 'authenticated batch creation route must exist');
assert(template.includes('SourceAccount: {Ref: AWS::AccountId}'), 'Lambda invoke permissions must be scoped to this account and API Gateway');
assert(template.includes('ThrottlingBurstLimit'), 'API Gateway stage should have abuse-resistant throttling');
assert(template.includes('X-Completion-Token'), 'API Gateway CORS must allow the completion token header');
assert(!template.includes('Action: "*"'), 'CloudFormation must not contain wildcard IAM actions');

const deploy = read('scripts/deploy.sh');
assert(deploy.includes('SES_SOURCE_EMAIL must be set for production deployments'), 'production deployments must fail without SES configuration');
assert(deploy.includes('update-function-code'), 'deployment must publish maintained backend source code');
assert(deploy.includes('backend/functions/${FUNCTION_DIRS[$logical_id]}'), 'deployment must map Lambda functions to backend source directories');

const waf = read('infrastructure/cfn/waf.yaml');
assert(waf.includes('AWSManagedRulesCommonRuleSet'), 'API WAF must include AWS Common Rule Set');
assert(waf.includes('AWSManagedRulesKnownBadInputsRuleSet'), 'API WAF must include Known Bad Inputs Rule Set');
assert(waf.includes('AWS::WAFv2::WebACLAssociation'), 'API WAF must be associated with the API Gateway stage');

const workflow = read('.github/workflows/deploy.yml');
assert(workflow.includes('id-token: write'), 'deployment should use GitHub OIDC');
assert(workflow.includes('AWS_DEPLOY_ROLE_ARN'), 'deployment role must be explicit');
assert(workflow.includes('ARCHIVER_LAYER_ARN'), 'deployment must provide the ZIP archiver layer');
assert(!workflow.includes('AWS_ACCESS_KEY_ID'), 'workflow must not use long-lived AWS access keys');

for (const junk of ['current-stack-template.json', 'infrastructure/cfn/deployed-template.yaml', 'frontend-delete.json', 'test-upload.txt']) {
  assert(!fs.existsSync(path.join(root, junk)), `generated artifact still tracked/present: ${junk}`);
}

console.log(`Smoke checks passed for ${sourceFiles.length} JavaScript source files and ${htmlFiles.length} HTML pages.`);
