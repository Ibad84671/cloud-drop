'use strict';
/**
 * Unit tests for batch-create validation logic.
 * Uses the handler's exported _internal hooks - no AWS calls are made.
 * Run with: node --test tests/unit/
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

process.env.TABLE_NAME = 'test-table';
process.env.UPLOADS_BUCKET = 'test-bucket';

// The AWS SDK ships inside the Lambda runtime, not on this machine.
// Stub the four SDK entry points the handler imports so it loads cleanly.
const SDK_STUBS = {
  '@aws-sdk/client-dynamodb': { DynamoDBClient: class {} },
  '@aws-sdk/lib-dynamodb': { DynamoDBDocumentClient: { from: () => ({ send: async () => ({}) }) }, PutCommand: class {}, GetCommand: class {} },
  '@aws-sdk/client-s3': { S3Client: class {}, PutObjectCommand: class {} },
  '@aws-sdk/s3-request-presigner': { getSignedUrl: async () => 'https://signed.example' },
};
const originalLoad = Module._load;
Module._load = function patchedLoad(request, ...rest) {
  return SDK_STUBS[request] ?? originalLoad.call(this, request, ...rest);
};

// Fresh module per call so CONFIG overrides never leak between tests.
function loadInternal(overrides = {}) {
  const snapshot = { ...process.env };
  Object.assign(process.env, overrides);
  delete require.cache[require.resolve('../../backend/functions/batch-create/index.js')];
  try {
    const mod = require('../../backend/functions/batch-create/index.js');
    return mod._internal;
  } finally {
    process.env = snapshot;
  }
}

/** assert.throws keyed on the HttpError's machine-readable `code`. */
function throwsCode(fn, code) {
  assert.throws(fn, (err) => err.code === code, `expected error code ${code}`);
}



const file = (over = {}) => ({
  fileName: 'hello.txt',
  fileSize: 10,
  contentType: 'text/plain',
  ...over,
});

test('accepts a valid single-file list', () => {
  const { validateFiles } = loadInternal();
  assert.equal(validateFiles([file()]), 10);
});

test('rejects an empty or non-array file list', () => {
  const { validateFiles } = loadInternal();
  throwsCode(() => validateFiles([]), 'INVALID_FILE_LIST');
  throwsCode(() => validateFiles('nope'), 'INVALID_FILE_LIST');
  throwsCode(() => validateFiles(null), 'INVALID_FILE_LIST');
});

test('rejects more files than MAX_FILES allows', () => {
  const { validateFiles, CONFIG } = loadInternal({ MAX_FILES: '3' });
  const tooMany = Array.from({ length: CONFIG.maxFiles + 1 }, () => file());
  throwsCode(() => validateFiles(tooMany), 'TOO_MANY_FILES');
});

test('rejects invalid file names (empty, long, path separators)', () => {
  const { validateFiles } = loadInternal();
  throwsCode(() => validateFiles([file({ fileName: '' })]), 'INVALID_FILE_NAME');
  throwsCode(() => validateFiles([file({ fileName: 'x'.repeat(256) })]), 'INVALID_FILE_NAME');
  throwsCode(() => validateFiles([file({ fileName: '../etc/passwd' })]), 'INVALID_FILE_NAME');
  throwsCode(() => validateFiles([file({ fileName: 'back\\slash.txt' })]), 'INVALID_FILE_NAME');
  throwsCode(() => validateFiles([file({ fileName: 'ctrl\x01char' })]), 'INVALID_FILE_NAME');
});

test('rejects impossible or oversized file sizes', () => {
  const { validateFiles } = loadInternal();
  throwsCode(() => validateFiles([file({ fileSize: 0 })]), 'FILE_TOO_LARGE');
  throwsCode(() => validateFiles([file({ fileSize: -5 })]), 'FILE_TOO_LARGE');
  throwsCode(() => validateFiles([file({ fileSize: Number.MAX_SAFE_INTEGER })]), 'FILE_TOO_LARGE');
  throwsCode(() => validateFiles([file({ fileSize: 1.5 })]), 'FILE_TOO_LARGE');
});

test('rejects malformed content types', () => {
  const { validateFiles } = loadInternal();
  throwsCode(() => validateFiles([file({ contentType: '' })]), 'INVALID_CONTENT_TYPE');
  throwsCode(() => validateFiles([file({ contentType: 'not a type' })]), 'INVALID_CONTENT_TYPE');
  throwsCode(() => validateFiles([file({ contentType: `${'x'.repeat(201)}/plain` })]), 'INVALID_CONTENT_TYPE');
});

test('enforces the total transfer size across all files', () => {
  const { validateFiles } = loadInternal({ MAX_TOTAL_SIZE: '100' });
  assert.equal(validateFiles([file({ fileSize: 40 }), file({ fileSize: 60 })]), 100);
  throwsCode(() => validateFiles([file({ fileSize: 60 }), file({ fileSize: 60 })]), 'TOTAL_SIZE_TOO_LARGE');
});

