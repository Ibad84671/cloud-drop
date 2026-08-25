'use strict';

/**
 * CloudDrop - DELETE /transfer/{id}  (requires Cognito authorization)
 *
 * Deletes a transfer owned by the authenticated user: the DynamoDB record and
 * every related S3 object (uploaded parts + generated ZIP).
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

const CONFIG = {
  tableName: env('TABLE_NAME'),
  uploadsBucket: env('UPLOADS_BUCKET'),
};

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
function corsHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Completion-Token',
    'Cache-Control': 'no-store',
  };
}

function ok(statusCode, data) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify({ success: true, data }) };
}

function fail(statusCode, code, message) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify({ success: false, error: { code, message } }) };
}

class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Wraps a handler so unexpected errors never leak internals to clients. */
function withErrorHandling(name, handler) {
  return async (event) => {
    try {
      return await handler(event);
    } catch (err) {
      if (err instanceof HttpError) return fail(err.statusCode, err.code, err.message);
      if (err?.name === 'ConditionalCheckFailedException') {
        return fail(403, 'FORBIDDEN', 'You do not have permission to delete this transfer.');
      }
      console.error(`${name} failed`, { name: err?.name, message: err?.message });
      return fail(500, 'INTERNAL_ERROR', 'Unable to delete this transfer. Please try again.');
    }
  };
}

function getClaim(event, claim) {
  const ctx = event.requestContext?.authorizer;
  return ctx?.claims?.[claim] ?? ctx?.jwt?.claims?.[claim] ?? null;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Collects every S3 key that belongs to a transfer (uploads + archive). */
function storageKeysFor(item) {
  const keys = new Set();
  if (item.objectKey) keys.add(item.objectKey);
  if (item.zipKey) keys.add(item.zipKey);
  if (Array.isArray(item.files)) for (const file of item.files) if (file?.objectKey) keys.add(file.objectKey);
  return [...keys];
}

exports.handler = withErrorHandling('delete-transfer', async (event) => {
  const ownerId = getClaim(event, 'sub');
  if (!ownerId || ownerId === 'guest') {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Sign in to manage transfers.');
  }

  const transferId = event.pathParameters?.id;
  if (!transferId || !UUID_RE.test(transferId)) {
    throw new HttpError(400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
  }

  const { Item: item } = await ddb.send(new GetCommand({ TableName: CONFIG.tableName, Key: { transferId } }));
  if (!item) throw new HttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');

  // Ownership is enforced twice: here for a clean 403 and again via the
  // conditional delete below, which closes any race between check and delete.
  if (item.ownerId !== ownerId) {
    throw new HttpError(403, 'FORBIDDEN', 'You do not have permission to delete this transfer.');
  }

  await ddb.send(
    new DeleteCommand({
      TableName: CONFIG.tableName,
      Key: { transferId },
      ConditionExpression: 'ownerId = :ownerId',
      ExpressionAttributeValues: { ':ownerId': ownerId },
    }),
  );

  // Best-effort object cleanup; lifecycle rules are the final safety net.
  for (const key of storageKeysFor(item)) {
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: CONFIG.uploadsBucket, Key: key }));
    } catch (err) {
      console.error('orphan cleanup failed', { name: err?.name });
    }
  }

  return ok(200, { transferId, deleted: true });
});
