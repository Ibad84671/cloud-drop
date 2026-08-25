'use strict';

/**
 * CloudDrop - POST /batch/{id}/complete
 *
 * Finalizes a transfer after all files have been uploaded directly to S3:
 *  1. authenticates the caller with the completion token issued by /batch,
 *  2. re-verifies every uploaded object against the declared size/type,
 *  3. streams the files into a single ZIP in /tmp (dependency-free writer),
 *  4. stores the archive under zips/{id}.zip and marks the transfer ready.
 *
 * The endpoint is idempotent: repeated calls with a valid token short-circuit
 * once the transfer is already ready.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');

// Bundled at build time from ./zip.js so the Lambda package stays single-file.
const { createArchive } = require('./zip');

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
      return fail(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
    }
  };
}

// ---------------------------------------------------------------------------
// Auth + request helpers
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function headerValue(event, wanted) {
  const headers = { ...(event.headers || {}), ...(event.multiValueHeaders || {}) };
  const key = Object.keys(headers).find((k) => k.toLowerCase() === wanted.toLowerCase());
  return key ? String(headers[key] ?? '').trim() : '';
}

/** Constant-time comparison so response timing cannot leak the token. */
function tokensMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Transfer finalization
// ---------------------------------------------------------------------------

/**
 * Loads and validates the transfer record for completion.
 * Only the holder of the completion token (issued by /batch) may finalize.
 */
async function loadTransferForCompletion(transferId, providedToken) {
  const { Item: item } = await ddb.send(new GetCommand({ TableName: CONFIG.tableName, Key: { transferId } }));
  if (!item) throw new HttpError(404, 'TRANSFER_NOT_FOUND', 'Transfer not found.');
  // A missing stored token means the record predates token enforcement.
  if (!item.completionToken || !tokensMatch(providedToken, item.completionToken)) {
    throw new HttpError(401, 'INVALID_COMPLETION_TOKEN', 'A valid completion token is required.');
  }
  if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) {
    throw new HttpError(410, 'TRANSFER_EXPIRED', 'This transfer has expired.');
  }
  if (!item.isBatch) {
    throw new HttpError(409, 'INVALID_TRANSFER_TYPE', 'This endpoint only finalizes multi-file transfers.');
  }
  if (!Array.isArray(item.files) || item.files.length === 0) {
    throw new HttpError(409, 'UPLOAD_METADATA_MISSING', 'Transfer upload metadata is incomplete.');
  }
  return item;
}

/** Verifies an uploaded object exists with exactly the declared size/type. */
async function verifyUploadedObject(file) {
  let head;
  try {
    head = await s3.send(new HeadObjectCommand({ Bucket: CONFIG.uploadsBucket, Key: file.objectKey }));
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') {
      throw new HttpError(409, 'UPLOAD_INCOMPLETE', 'One or more files were not uploaded yet.');
    }
    throw err;
  }
  if (Number(head.ContentLength ?? 0) !== Number(file.fileSize)) {
    throw new HttpError(409, 'UPLOAD_SIZE_MISMATCH', 'An uploaded file does not match its declared size.');
  }
  // S3 stores what the presigned PUT declared; a mismatch means tampering.
  if (head.ContentType && file.contentType && head.ContentType !== file.contentType) {
    throw new HttpError(409, 'UPLOAD_TYPE_MISMATCH', 'An uploaded file does not match its declared type.');
  }
}

/**
 * Builds the ZIP archive from verified uploads and stores it in S3.
 * Returns the archive size in bytes.
 */
async function buildAndStoreArchive(transferId, files) {
  const workPath = path.join('/tmp', `clouddrop-${transferId}.zip`);
  try {
    const archive = await createArchive({
      outputPath: workPath,
      files: files.map((file) => ({
        name: file.fileName,
        open: () =>
          s3.send(
            new GetObjectCommand({ Bucket: CONFIG.uploadsBucket, Key: file.objectKey }),
          ).then((res) => res.Body),
      })),
    });

    await s3.send(
      new PutObjectCommand({
        Bucket: CONFIG.uploadsBucket,
        Key: `zips/${transferId}.zip`,
        ContentType: 'application/zip',
        Body: fs.createReadStream(workPath),
      }),
    );
    return archive.size;
  } finally {
    await fs.promises.rm(workPath, { force: true });
  }
}

/** Marks the transfer ready; a conditional write guards against double work. */
async function markReady(transferId, archiveSize) {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: CONFIG.tableName,
        Key: { transferId },
        ConditionExpression: 'attribute_not_exists(zipKey)',
        UpdateExpression: 'SET #status = :ready, zipKey = :zipKey, archiveSize = :size, completedAt = :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':ready': 'ready',
          ':zipKey': `zips/${transferId}.zip`,
          ':size': archiveSize,
          ':now': new Date().toISOString(),
        },
      }),
    );
  } catch (err) {
    // Another concurrent completion won the race - the transfer is ready.
    if (err?.name === 'ConditionalCheckFailedException') return;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = withErrorHandling('batch-complete', async (event) => {
  const transferId = event.pathParameters?.id;
  if (!transferId || !UUID_RE.test(transferId)) {
    throw new HttpError(400, 'INVALID_TRANSFER_ID', 'Invalid transfer ID.');
  }

  const providedToken = headerValue(event, 'X-Completion-Token');
  if (!providedToken || providedToken.length > 128) {
    throw new HttpError(401, 'INVALID_COMPLETION_TOKEN', 'A valid completion token is required.');
  }

  const item = await loadTransferForCompletion(transferId, providedToken);

  // Idempotent short-circuit: nothing to do once finalized.
  if (item.status === 'ready' && item.zipKey) {
    return ok(200, { transferId, status: 'ready' });
  }

  for (const file of item.files) {
    if (!file?.objectKey || !String(file.objectKey).startsWith(`uploads/${transferId}/`)) {
      throw new HttpError(500, 'INVALID_STORAGE_REFERENCE', 'Transfer storage metadata is invalid.');
    }
    await verifyUploadedObject(file);
  }

  const archiveSize = await buildAndStoreArchive(transferId, item.files);
  await markReady(transferId, archiveSize);

  return ok(200, { transferId, status: 'ready' });
});
