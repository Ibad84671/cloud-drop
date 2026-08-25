'use strict';

/**
 * CloudDrop - GET /transfer/{id}
 *
 * Public endpoint used by the recipient page (/t/{id}). Validates the transfer
 * is ready and unexpired, then issues a short-lived presigned download URL.
 */

const crypto = require('node:crypto');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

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
      console.error(`${name} failed`, { name: err?.name, message: err?.message });
      return fail(500, 'INTERNAL_ERROR', 'Unable to prepare the download. Please try again.');
    }
  };
}

// ---------------------------------------------------------------------------
// Download preparation
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Strips anything that could break the Content-Disposition header. */
function safeFileName(value) {
  const cleaned = String(value ?? 'download').replace(/[\r\n"\\/]/g, '_').slice(0, 180);
  return cleaned || 'download';
}

/**
 * Resolves the storage key for a ready transfer. The pattern check guards
 * against corrupted metadata pointing outside the expected prefixes.
 */
function resolveDownloadKey(item, transferId) {
  if (item.isBatch) {
    const key = item.zipKey;
    if (key && key === `zips/${transferId}.zip`) return key;
  } else {
    const key = item.objectKey;
    if (key && String(key).startsWith('uploads/')) return key;
  }
  throw new HttpError(500, 'INVALID_STORAGE_REFERENCE', 'Transfer storage metadata is invalid.');
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = withErrorHandling('get-transfer', async (event) => {
  const transferId = event.pathParameters?.id;
  if (!transferId || !UUID_RE.test(transferId)) {
    throw new HttpError(400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
  }

  const { Item: item } = await ddb.send(new GetCommand({ TableName: CONFIG.tableName, Key: { transferId } }));
  if (!item) throw new HttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
  if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) {
    throw new HttpError(410, 'TRANSFER_EXPIRED', 'This transfer has expired.');
  }
  if (item.status !== 'ready') {
    throw new HttpError(409, 'TRANSFER_NOT_READY', 'This transfer is not ready for download yet.');
  }

  const key = resolveDownloadKey(item, transferId);
  const fileName = safeFileName(item.isBatch ? `CloudDrop-${transferId}.zip` : item.originalFileName);

  // Five-minute capability instead of a permanent credential.
  const downloadUrl = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: CONFIG.uploadsBucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename="${fileName}"`,
    }),
    { expiresIn: 300 },
  );

  await ddb.send(
    new UpdateCommand({
      TableName: CONFIG.tableName,
      Key: { transferId },
      UpdateExpression: 'ADD downloadCount :one',
      ExpressionAttributeValues: { ':one': 1 },
    }),
  );

  const fileCount = item.isBatch ? (Array.isArray(item.files) ? item.files.length : 1) : 1;

  return ok(200, {
    transferId,
    downloadUrl,
    fileName,
    fileSize: item.isBatch ? item.archiveSize ?? item.totalSize : item.fileSize,
    fileCount,
    expiresAt: item.expiresAt ?? null,
  });
});
