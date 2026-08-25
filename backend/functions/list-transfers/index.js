'use strict';

/**
 * CloudDrop - GET /user/transfers  (requires Cognito authorization)
 *
 * Lists transfers owned by the signed-in user, newest first, with cursor
 * pagination. Responses are projected explicitly so sensitive attributes
 * (completion token, object keys) can never leak.
 */

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const CONFIG = { tableName: env('TABLE_NAME') };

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

/** Wraps a handler so unexpected errors never leak internals to clients. */
function withErrorHandling(name, handler) {
  return async (event) => {
    try {
      return await handler(event);
    } catch (err) {
      if (err instanceof HttpError) return fail(err.statusCode, err.code, err.message);
      console.error(`${name} failed`, { name: err?.name, message: err?.message });
      return fail(500, 'INTERNAL_ERROR', 'Unable to load transfers. Please try again.');
    }
  };
}

class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Projection + pagination
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whitelist projection - the safest way to keep secrets out of responses. */
function toPublicTransfer(item) {
  return {
    transferId: item.transferId,
    status: item.status ?? 'unknown',
    isBatch: Boolean(item.isBatch),
    label: item.isBatch ? (Array.isArray(item.files) ? `${item.files.length} files` : 'Batch transfer') : item.originalFileName ?? 'Transfer',
    totalSize: item.totalSize ?? null,
    archiveSize: item.archiveSize ?? null,
    fileSize: item.fileSize ?? null,
    downloadCount: Number(item.downloadCount ?? 0),
    createdAt: item.createdAt ?? null,
    expiresAt: item.expiresAt ?? null,
  };
}

function decodePageToken(raw) {
  try {
    return JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_PAGE_TOKEN', 'Invalid pagination token.');
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = withErrorHandling('list-transfers', async (event) => {
  const ownerId = event.requestContext?.authorizer?.claims?.sub;
  if (!ownerId) {
    throw new HttpError(401, 'AUTHENTICATION_REQUIRED', 'Sign in to manage transfers.');
  }

  const params = event.queryStringParameters || {};
  const limit = Math.min(Math.max(Number(params.limit || 25), 1), 50);

  const input = {
    TableName: CONFIG.tableName,
    IndexName: 'OwnerIndex',
    KeyConditionExpression: 'ownerId = :ownerId',
    ExpressionAttributeValues: { ':ownerId': ownerId },
    Limit: limit,
    ScanIndexForward: false, // newest first - OwnerIndex sorts by the createdAt range key
  };
  if (params.nextToken) input.ExclusiveStartKey = decodePageToken(params.nextToken);

  const result = await ddb.send(new QueryCommand(input));

  return ok(200, {
    transfers: (result.Items || []).map(toPublicTransfer),
    nextToken: result.LastEvaluatedKey
      ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url')
      : null,
  });
});
