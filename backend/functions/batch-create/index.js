'use strict';

/**
 * CloudDrop - POST /batch
 *
 * Creates a transfer record in DynamoDB and returns presigned S3 PUT URLs so
 * the browser can upload file bytes directly to the private uploads bucket.
 * Lambda never touches file bytes on this path.
 *
 * Required environment variables:
 *   TABLE_NAME       - DynamoDB transfer metadata table
 *   UPLOADS_BUCKET   - private S3 bucket receiving the upload objects
 *   ALLOWED_ORIGIN   - frontend origin for CORS headers
 * Optional:
 *   MAX_FILES        - maximum files per transfer   (default 100)
 *   MAX_TOTAL_SIZE   - maximum total bytes          (default 2 GiB)
 *   MAX_FILE_SIZE    - maximum bytes per file       (default 2 GiB)
 *   TRANSFER_DAYS    - transfer lifetime in days    (default 7)
 */

const crypto = require('node:crypto');

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

// ---------------------------------------------------------------------------
// Configuration (validated once per container)
// ---------------------------------------------------------------------------
const CONFIG = {
  tableName: env('TABLE_NAME'),
  uploadsBucket: env('UPLOADS_BUCKET'),
  maxFiles: intEnv('MAX_FILES', 100),
  maxTotalSize: intEnv('MAX_TOTAL_SIZE', 2 * 1024 * 1024 * 1024),
  maxFileSize: intEnv('MAX_FILE_SIZE', 2 * 1024 * 1024 * 1024),
  transferDays: intEnv('TRANSFER_DAYS', 7),
};

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Environment variable ${name} must be a positive integer`);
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
      // Log only safe fields - never request bodies, tokens or URLs.
      console.error(`${name} failed`, { name: err?.name, message: err?.message });
      return fail(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
    }
  };
}

function readJsonBody(event) {
  if (!event.body) return {};
  try {
    return typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
  } catch {
    throw new HttpError(400, 'INVALID_REQUEST', 'Malformed request body.');
  }
}

function getClaim(event, claim) {
  const ctx = event.requestContext?.authorizer;
  return ctx?.claims?.[claim] ?? ctx?.jwt?.claims?.[claim] ?? null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------
const CONTENT_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

/**
 * Validates the requested file list. Returns the declared total size.
 * The browser is untrusted: every limit is re-checked here and again after
 * upload by batch-complete against the real S3 objects.
 */
function validateFiles(files) {
  if (!Array.isArray(files) || files.length < 1) {
    throw new HttpError(400, 'INVALID_FILE_LIST', 'Attach at least one file.');
  }
  if (files.length > CONFIG.maxFiles) {
    throw new HttpError(400, 'TOO_MANY_FILES', `Choose up to ${CONFIG.maxFiles} files per transfer.`);
  }

  let totalSize = 0;
  for (const file of files) {
    if (!file || typeof file !== 'object') {
      throw new HttpError(400, 'INVALID_FILE_ENTRY', 'Each entry must be an object.');
    }
    if (typeof file.fileName !== 'string' || !file.fileName.trim() || file.fileName.length > 255) {
      throw new HttpError(400, 'INVALID_FILE_NAME', 'File names must be 1-255 characters.');
    }
    if (/[/\\]/.test(file.fileName) || /[\u0000-\u001f]/.test(file.fileName)) {
      throw new HttpError(400, 'INVALID_FILE_NAME', 'File names must not contain path separators or control characters.');
    }
    if (!Number.isSafeInteger(file.fileSize) || file.fileSize <= 0 || file.fileSize > CONFIG.maxFileSize) {
      throw new HttpError(413, 'FILE_TOO_LARGE', 'A file exceeds the maximum size.');
    }
    if (typeof file.contentType !== 'string' || !CONTENT_TYPE_RE.test(file.contentType) || file.contentType.length > 200) {
      throw new HttpError(400, 'INVALID_CONTENT_TYPE', 'Provide a valid content type for each file.');
    }
    totalSize += file.fileSize;
    if (totalSize > CONFIG.maxTotalSize) {
      throw new HttpError(413, 'TOTAL_SIZE_TOO_LARGE', 'The combined transfer size exceeds the limit.');
    }
  }
  return totalSize;
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
exports.handler = withErrorHandling('batch-create', async (event) => {
  const body = readJsonBody(event);
  const totalSize = validateFiles(body.files);

  const transferId = crypto.randomUUID();
  const completionToken = crypto.randomUUID();
  const now = Date.now();
  const expiresAtMs = now + CONFIG.transferDays * 24 * 60 * 60 * 1000;
  // Guests share the synthetic owner "guest"; signed-in users get their Cognito sub.
  const ownerId = getClaim(event, 'sub') ?? 'guest';

  const files = body.files.map((file) => ({
    fileName: file.fileName.trim(),
    fileSize: file.fileSize,
    contentType: file.contentType,
    // Random object keys make objects unguessable even if a transfer id leaks.
    objectKey: `uploads/${transferId}/${crypto.randomUUID()}`,
  }));

  await ddb.send(
    new PutCommand({
      TableName: CONFIG.tableName,
      Item: {
        transferId,
        ownerId,
        status: 'pending',
        completionToken,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        ttl: Math.floor(expiresAtMs / 1000), // DynamoDB TTL auto-cleanup
        totalSize,
        files,
        isBatch: true,
        downloadCount: 0,
      },
      ConditionExpression: 'attribute_not_exists(transferId)',
    }),
  );

  const uploads = await Promise.all(
    files.map(async (file) => ({
      fileName: file.fileName,
      uploadUrl: await getSignedUrl(
        s3,
        new PutObjectCommand({
          Bucket: CONFIG.uploadsBucket,
          Key: file.objectKey,
          ContentType: file.contentType,
        }),
        { expiresIn: 900 }, // 15 minutes to start each upload
      ),
    })),
  );

  return ok(201, { transferId, completionToken, uploads, expiresAt: new Date(expiresAtMs).toISOString() });
});

// Internals exposed for unit tests only - not part of the Lambda contract.
exports._internal = { validateFiles, readJsonBody, CONFIG };
