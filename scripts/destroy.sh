#!/usr/bin/env bash
# =============================================================================
# CloudDrop teardown. Removes every billable resource.
#
#   ./scripts/destroy.sh
#
# Env vars:
#   STACK_NAME  (default clouddrop-dev)
#   ENVIRONMENT (default dev)
#   AWS_REGION  (default us-east-1)
# =============================================================================
set -euo pipefail

STACK_NAME="${STACK_NAME:-clouddrop-dev}"
ENVIRONMENT="${ENVIRONMENT:-dev}"
REGION="${AWS_REGION:-us-east-1}"

command -v aws >/dev/null || { echo "ERROR: aws CLI v2 is required."; exit 1; }

read -r -p "Delete stack '${STACK_NAME}' and all CloudDrop data? Type 'DELETE' to confirm: " answer
[[ "$answer" == "DELETE" ]] || { echo "Aborted."; exit 1; }

ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# WAF is a separate stack (if it was deployed).
if aws cloudformation describe-stacks --region "$REGION" --stack-name "${STACK_NAME}-waf" >/dev/null 2>&1; then
  aws cloudformation delete-stack --region "$REGION" --stack-name "${STACK_NAME}-waf"
  echo "==> Waiting for WAF stack deletion..."
  aws cloudformation wait stack-delete-complete --region "$REGION" --stack-name "${STACK_NAME}-waf"
fi

# Buckets must be emptied before stack deletion (DeletionPolicy: Delete still
# requires them to be empty).
for bucket in \
  "clouddrop-frontend-${ENVIRONMENT}-${ACCOUNT_ID}" \
  "clouddrop-uploads-${ENVIRONMENT}-${ACCOUNT_ID}" \
  "clouddrop-artifacts-${ENVIRONMENT}-${ACCOUNT_ID}"; do
  if aws s3api head-bucket --bucket "$bucket" 2>/dev/null; then
    echo "==> Emptying s3://${bucket}"
    aws s3 rm "s3://${bucket}" --recursive
  fi
done

aws cloudformation delete-stack --region "$REGION" --stack-name "$STACK_NAME"
echo "==> Waiting for main stack deletion..."
aws cloudformation wait stack-delete-complete --region "$REGION" --stack-name "$STACK_NAME"
echo "CloudDrop fully removed."
