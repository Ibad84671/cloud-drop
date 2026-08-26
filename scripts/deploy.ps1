# =============================================================================
# CloudDrop one-command deployment for Windows PowerShell 5.1+.
#
#   ./scripts/deploy.ps1
#
# Mirrors scripts/deploy.sh step-for-step for environments without bash/zip.
#
# Env vars:
#   STACK_NAME       (default clouddrop-dev)
#   ENVIRONMENT      (default dev)
#   AWS_REGION       (default us-east-1)
#   SES_SOURCE_EMAIL (optional - enables email sharing; must be a verified SES identity)
#   DEPLOY_WAF       (default false - WAF adds ~$5+/month)
# =============================================================================
$ErrorActionPreference = 'Stop'

$STACK_NAME = if ($env:STACK_NAME) { $env:STACK_NAME } else { 'clouddrop-dev' }
$ENVIRONMENT = if ($env:ENVIRONMENT) { $env:ENVIRONMENT } else { 'dev' }
$REGION = if ($env:AWS_REGION) { $env:AWS_REGION } else { 'us-east-1' }

# Repo root = parent of the scripts directory this script lives in.
$ROOT = Split-Path -Parent $PSScriptRoot
Set-Location $ROOT

function Say([string]$message) { Write-Output $message }

if ($ENVIRONMENT -eq 'prod' -and -not $env:SES_SOURCE_EMAIL) {
  Write-Error 'ERROR: SES_SOURCE_EMAIL must be set for production deployments.'
}

if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
  Write-Error 'ERROR: aws CLI v2 is required.'
}

$ACCOUNT_ID = (aws sts get-caller-identity --query Account --output text).Trim()
if (-not $ACCOUNT_ID -or $ACCOUNT_ID -eq 'None') { Write-Error 'ERROR: unable to resolve AWS account identity.' }
$ARTIFACT_BUCKET = "clouddrop-artifacts-$ENVIRONMENT-$ACCOUNT_ID"
$CODE_VERSION = try { (git rev-parse --short HEAD).Trim() } catch { Get-Date -Format yyyyMMddHHmmss }

Say "==> Deploying CloudDrop ($ENVIRONMENT) to $REGION"
Say "    stack: $STACK_NAME | code version: $CODE_VERSION"

# -----------------------------------------------------------------------------
# 1. Package every Lambda function and upload immutable artifacts.
#    Each zip holds only root-level files, so Compress-Archive is safe here.
# -----------------------------------------------------------------------------
# NB: PS 5.1 turns redirected native stderr into a terminating error when
# $ErrorActionPreference = 'Stop', so relax it around the probe only.
$ErrorActionPreference = 'Continue'
aws s3api head-bucket --bucket $ARTIFACT_BUCKET 2>$null
$bucketProbeExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($bucketProbeExit -ne 0) {
  aws s3 mb "s3://$ARTIFACT_BUCKET" --region $REGION
  if ($LASTEXITCODE -ne 0) { Write-Error "ERROR: could not create artifact bucket $ARTIFACT_BUCKET" }
}

$FUNCTIONS = @('batch-create', 'batch-complete', 'get-transfer', 'list-transfers', 'delete-transfer', 'send-email')
$STAGE_DIR = Join-Path ([IO.Path]::GetTempPath()) ("clouddrop-deploy-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $STAGE_DIR | Out-Null

foreach ($name in $FUNCTIONS) {
  $dir = Join-Path $ROOT "backend/functions/$name"
  if (-not (Test-Path (Join-Path $dir 'index.js'))) { Write-Error "ERROR: missing backend/functions/$name/index.js" }
  $zipFile = Join-Path $STAGE_DIR "$name.zip"
  if ($name -eq 'batch-complete') {
    # bundles its dependency-free ZIP writer alongside index.js
    Compress-Archive -Path @((Join-Path $dir 'index.js'), (Join-Path $dir 'zip.js')) -DestinationPath $zipFile -Force
  } else {
    Compress-Archive -Path (Join-Path $dir 'index.js') -DestinationPath $zipFile -Force
  }
  aws s3 cp $zipFile "s3://$ARTIFACT_BUCKET/lambda/$name-$CODE_VERSION.zip" --region $REGION --no-progress
  if ($LASTEXITCODE -ne 0) { Write-Error "ERROR: failed to upload artifact for $name" }
  # Verify the object really landed - Lambda updates fail cryptically otherwise.
  aws s3api head-object --bucket $ARTIFACT_BUCKET --key "lambda/$name-$CODE_VERSION.zip" | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Error "ERROR: artifact lambda/$name-$CODE_VERSION.zip missing after upload" }
}
Remove-Item -Recurse -Force $STAGE_DIR
Say '==> Lambda artifacts uploaded'

# -----------------------------------------------------------------------------
# 2. Deploy the infrastructure stack (deploy waits for completion).
# -----------------------------------------------------------------------------
$PARAMETERS = @("Environment=$ENVIRONMENT", "ArtifactBucketName=$ARTIFACT_BUCKET", "CodeVersion=$CODE_VERSION")
if ($env:SES_SOURCE_EMAIL) { $PARAMETERS += "SesSourceEmail=$($env:SES_SOURCE_EMAIL)" }

aws cloudformation deploy `
  --region $REGION `
  --template-file infrastructure/cfn/main.yaml `
  --stack-name $STACK_NAME `
  --parameter-overrides @($PARAMETERS) `
  --capabilities CAPABILITY_IAM
if ($LASTEXITCODE -ne 0) { Write-Error 'ERROR: CloudFormation deployment failed.' }

function Stack-Output([string]$key) {
  $value = aws cloudformation describe-stacks --region $REGION --stack-name $STACK_NAME `
    --query "Stacks[0].Outputs[?OutputKey=='$key'].OutputValue" --output text
  return $value.Trim()
}

$CLOUDFRONT_URL = Stack-Output CloudFrontURL
$API_URL = Stack-Output ApiGatewayURL
$CLIENT_ID = Stack-Output CognitoClientId
$USER_POOL_ID = Stack-Output CognitoUserPoolId
$COGNITO_DOMAIN = Stack-Output CognitoDomain
$EMAIL_ENABLED = Stack-Output EmailSharingEnabled

foreach ($value in @($CLOUDFRONT_URL, $API_URL, $CLIENT_ID, $USER_POOL_ID, $COGNITO_DOMAIN)) {
  if (-not $value -or $value -eq 'None') { Write-Error 'ERROR: incomplete stack outputs.' }
}

# -----------------------------------------------------------------------------
# 3. Generate the frontend runtime config from stack outputs (UTF-8, no BOM).
# -----------------------------------------------------------------------------
$configContent = @"
// AUTO-GENERATED by scripts/deploy.ps1 - do not commit (see .gitignore).
window.CloudDropConfig = {
  API_BASE: "$API_URL",
  COGNITO_DOMAIN: "$COGNITO_DOMAIN",
  COGNITO_CLIENT_ID: "$CLIENT_ID",
  FRONTEND_BASE_URL: "$CLOUDFRONT_URL",
  TRANSFER_DAYS: 7
};
"@
[System.IO.File]::WriteAllText((Join-Path $ROOT 'frontend/js/config.js'), $configContent, (New-Object System.Text.UTF8Encoding($false)))
Say '==> frontend/js/config.js generated'

# -----------------------------------------------------------------------------
# 4. Sync the frontend, then invalidate only what can actually change.
# -----------------------------------------------------------------------------
$FRONTEND_BUCKET = "clouddrop-frontend-$ENVIRONMENT-$ACCOUNT_ID"
aws s3 sync (Join-Path $ROOT 'frontend') "s3://$FRONTEND_BUCKET" --delete --no-progress
if ($LASTEXITCODE -ne 0) { Write-Error 'ERROR: frontend sync to S3 failed.' }
Say "==> Frontend synced to s3://$FRONTEND_BUCKET"

$DIST_ID = (aws cloudformation describe-stack-resource --region $REGION --stack-name $STACK_NAME `
  --logical-resource-id CloudFrontDistribution `
  --query StackResourceDetail.PhysicalResourceId --output text).Trim()
if (-not $DIST_ID -or $DIST_ID -eq 'None') { Write-Error 'ERROR: could not resolve CloudFront distribution id.' }
aws cloudfront create-invalidation --distribution-id $DIST_ID `
  --paths '/index.html' '/t.html' '/about.html' '/dashboard.html' '/login.html' '/signup.html' '/auth-callback.html' '/css/*' '/js/*' | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Error 'ERROR: CloudFront invalidation failed.' }
Say '==> CloudFront invalidation issued (targeted paths)'

# -----------------------------------------------------------------------------
# 5. Optional WAF protection (~$5+/month).
# -----------------------------------------------------------------------------
if ($env:DEPLOY_WAF -eq 'true') {
  $API_ID = (aws cloudformation describe-stack-resource --region $REGION --stack-name $STACK_NAME `
    --logical-resource-id ApiGateway --query StackResourceDetail.PhysicalResourceId --output text).Trim()
  aws cloudformation deploy `
    --region $REGION `
    --template-file infrastructure/cfn/waf.yaml `
    --stack-name "$STACK_NAME-waf" `
    --parameter-overrides "ApiGatewayId=$API_ID" "Environment=$ENVIRONMENT" `
    --capabilities CAPABILITY_IAM
  if ($LASTEXITCODE -ne 0) { Write-Error 'ERROR: WAF deployment failed.' }
  Say "==> WAF deployed ($STACK_NAME-waf)"
} else {
  Say '==> WAF skipped (set DEPLOY_WAF=true to enable)'
}

Say ''
Say 'Deployment complete.'
Say "  Frontend:      $CLOUDFRONT_URL"
Say "  API:           $API_URL"
Say "  Cognito pool:  $USER_POOL_ID"
Say "  Cognito dom.:  $COGNITO_DOMAIN"
Say "  Email sharing: $EMAIL_ENABLED"
