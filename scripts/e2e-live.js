'use strict';
/**
 * CloudDrop live end-to-end test (hits the deployed stack - NOT part of npm test).
 *
 *   node scripts/e2e-live.js [apiBase] [frontendBase]
 *
 * Verifies the full guest transfer flow against real AWS:
 *   POST /batch -> presigned S3 PUT -> POST /batch/{id}/complete
 *   -> GET /transfer/{id} -> download bytes match
 *   -> POST /send-email (recipient must be SES-verified in sandbox)
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const API_BASE = (process.argv[2] || '').replace(/\/+$/, '');
const FRONTEND_BASE = (process.argv[3] || '').replace(/\/+$/, '');
if (!API_BASE) {
  console.error('usage: node scripts/e2e-live.js <api-base> [frontend-base]');
  process.exit(1);
}

async function call(method, pathname, { headers = {}, body } = {}) {
  const response = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

/** Extracts one STORE-method entry from a CloudDrop-generated ZIP buffer. */
function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  let value = 0xffffffff;
  for (const byte of buf) value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function extractZipEntry(zip, wantedName) {
  // Walk the central directory backwards from the EOCD record.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 66000); i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd !== -1, 'ZIP end-of-central-directory not found');
  const count = zip.readUInt16LE(eocd + 10);
  let ptr = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(ptr), 0x02014b50, 'bad central directory entry');
    const nameLen = zip.readUInt16LE(ptr + 28);
    const extraLen = zip.readUInt16LE(ptr + 30);
    const commentLen = zip.readUInt16LE(ptr + 32);
    const crc = zip.readUInt32LE(ptr + 16);
    const size = zip.readUInt32LE(ptr + 20);
    const localOffset = zip.readUInt32LE(ptr + 42);
    const name = zip.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    if (name === wantedName) {
      const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      const data = zip.subarray(dataStart, dataStart + size);
      assert.equal(crc32(data), crc, `CRC mismatch for ${wantedName}`);
      return Buffer.from(data);
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  assert.fail(`entry ${wantedName} not found in ZIP`);
}

(async () => {
  // 1. Real test file with verifiable content.
  const token = crypto.randomUUID();
  const content = Buffer.from(`CloudDrop e2e test ${token}\n`.repeat(64), 'utf8');
  const tmpFile = path.join(os.tmpdir(), `clouddrop-e2e-${token}.txt`);
  fs.writeFileSync(tmpFile, content);
  const fileName = `clouddrop-e2e-${token}.txt`;

  try {
    // 2. Negative probe first: unknown transfer must be a clean 404.
    const missing = await call('GET', `/transfer/${crypto.randomUUID()}`);
    assert.equal(missing.status, 404, `expected 404 for unknown transfer, got ${missing.status}`);
    console.log('PASS  GET /transfer/<unknown> -> 404');

    // 3. Create the batch and receive presigned URLs.
    const created = await call('POST', '/batch', {
      body: {
        files: [
          { fileName, fileSize: content.length, contentType: 'text/plain' },
        ],
      },
    });
    assert.equal(created.status, 201, `POST /batch failed: ${JSON.stringify(created.payload)}`);
    const { transferId, completionToken, uploads, expiresAt } = created.payload.data;
    assert.ok(/^[0-9a-f-]{36}$/i.test(transferId), 'transferId must be a UUID');
    assert.ok(completionToken, 'completionToken missing');
    assert.equal(uploads.length, 1);
    assert.ok(uploads[0].uploadUrl.startsWith('https://'), 'uploadUrl missing');
    assert.ok(expiresAt);
    console.log(`PASS  POST /batch -> ${transferId}`);

    // 4. Upload the bytes straight to S3 through the presigned URL.
    const put = await fetch(uploads[0].uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: content,
    });
    assert.ok(put.ok, `S3 PUT failed: ${put.status}`);
    console.log('PASS  S3 presigned PUT');

    // 5. Complete the transfer (server verifies + zips).
    const done = await call('POST', `/batch/${transferId}/complete`, {
      headers: { 'X-Completion-Token': completionToken },
    });
    assert.equal(done.status, 200, `complete failed: ${JSON.stringify(done.payload)}`);
    assert.equal(done.payload.data.status, 'ready');
    console.log('PASS  POST /batch/{id}/complete -> ready');

    // 6. Fetch transfer info + the actual bytes via the signed URL.
    const got = await call('GET', `/transfer/${transferId}`);
    assert.equal(got.status, 200);
    assert.ok(got.payload.data.downloadUrl, 'downloadUrl missing');
    assert.equal(got.payload.data.fileCount, 1);
    if (FRONTEND_BASE) {
      console.log(`PASS  share link -> ${FRONTEND_BASE}/t/${transferId}`);
    }
    const download = await fetch(got.payload.data.downloadUrl);
    const downloaded = Buffer.from(await download.arrayBuffer());
    assert.ok(download.ok, `download failed: ${download.status}`);
    // Batch transfers are finalized as a STORE-method ZIP by /complete.
    assert.ok(downloaded.length > 34 && downloaded.readUInt32LE(0) === 0x04034b50, 'download is not a ZIP archive');
    const extracted = extractZipEntry(downloaded, fileName);
    assert.deepEqual(extracted, content, 'file inside the ZIP differs from uploaded bytes');
    console.log(`PASS  GET /transfer/{id} -> ZIP contains byte-identical ${fileName} (${content.length} B)`);

    // 7. Real email through SES (sandbox: recipient must be verified).
    const RECIPIENT = process.env.E2E_EMAIL_RECIPIENT || 'ibad84671@gmail.com';
    const mail = await call('POST', '/send-email', {
      body: { to: RECIPIENT, transferId, completionToken },
    });
    if (mail.status === 503 && mail.payload?.error?.code === 'EMAIL_SHARING_DISABLED') {
      console.log('SKIP  POST /send-email -> EMAIL_SHARING_DISABLED');
    } else if (mail.status === 403 && /sandbox|not verified/i.test(mail.payload?.error?.message || '')) {
      console.log(`LIMIT POST /send-email -> SES sandbox restriction: ${mail.payload.error.message}`);
    } else {
      assert.equal(mail.status, 200, `send-email failed: ${JSON.stringify(mail.payload)}`);
      assert.equal(mail.payload.data.sent, true);
      console.log(`PASS  POST /send-email -> SES accepted (${RECIPIENT})`);
    }

    // 8. Wrong completion token must be rejected.
    const badMail = await call('POST', '/send-email', {
      body: { to: RECIPIENT, transferId, completionToken: crypto.randomUUID() },
    });
    assert.equal(badMail.status, 401, 'invalid completion token must be rejected');
    console.log('PASS  POST /send-email with bad token -> 401');

    console.log('\nE2E RESULT: ALL PASSED');
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
})().catch((error) => {
  console.error('\nE2E RESULT: FAILED');
  console.error(error);
  process.exit(1);
});
