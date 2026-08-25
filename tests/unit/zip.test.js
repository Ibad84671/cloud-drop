'use strict';
/**
 * Unit tests for the dependency-free ZIP writer (batch-complete/zip.js).
 * Builds archives from in-memory streams and verifies the resulting bytes
 * against the PKWARE APPNOTE layout - no external unzip tooling needed.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const { createArchive } = require('../../backend/functions/batch-complete/zip.js');

async function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clouddrop-zip-test-'));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function streamOf(text) {
  return () => Readable.from([Buffer.from(text, 'utf8')]);
}

test('createArchive writes a structurally valid STORE-method archive', async () => {
  await withTempDir(async (dir) => {
    const out = path.join(dir, 'out.zip');
    const result = await createArchive({
      outputPath: out,
      files: [
        { name: 'a.txt', open: streamOf('hello world') },
        { name: 'b/c.txt', open: streamOf('CloudDrop zip test') },
      ],
    });

    assert.equal(result.entries, 2);
    const buf = fs.readFileSync(out);
    assert.equal(buf.length, result.size);

    // Local file header signature on the first entry.
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    // STORE method + UTF-8 flag.
    assert.equal(buf.readUInt16LE(8), 0);
    assert.equal(buf.readUInt16LE(6) & 0x0800, 0x0800);

    // End of central directory record must be the last thing in the file.
    const eocdOffset = buf.length - 22;
    assert.equal(buf.readUInt32LE(eocdOffset), 0x06054b50);
    // EOCD carries the entry count and points back at the central directory.
    assert.equal(buf.readUInt16LE(eocdOffset + 10), 2); // entries on this disk
    assert.equal(buf.readUInt16LE(eocdOffset + 8), 2); // total entries
    assert.equal(buf.readUInt32LE(eocdOffset + 16), result.size - 22 - buf.readUInt32LE(eocdOffset + 12));
  });
});

test('stored content is byte-for-byte recoverable from a single-entry archive', async () => {
  await withTempDir(async (dir) => {
    const payload = 'CloudDrop stores files without compression \u2713';
    const out = path.join(dir, 'single.zip');
    await createArchive({ outputPath: out, files: [{ name: 'payload.txt', open: streamOf(payload) }] });

    const buf = fs.readFileSync(out);
    const nameLen = buf.readUInt16LE(26);
    const extraLen = buf.readUInt16LE(28);
    const dataStart = 30 + nameLen + extraLen;
    const size = buf.readUInt32LE(18);

    // Sizes patched into header and data must agree.
    assert.equal(size, Buffer.byteLength(payload));
    assert.equal(buf.readUInt32LE(22), size); // compressed == stored for STORE
    assert.equal(buf.subarray(dataStart, dataStart + size).toString('utf8'), payload);
    assert.equal(buf.subarray(30, 30 + nameLen).toString('utf8'), 'payload.txt');
  });
});

test('CRC-32 matches known test vectors', async () => {
  await withTempDir(async (dir) => {
    // CRC-32("The quick brown fox jumps over the lazy dog") = 0x414FA339
    const out = path.join(dir, 'crc.zip');
    await createArchive({ outputPath: out, files: [{ name: 'fox.txt', open: streamOf('The quick brown fox jumps over the lazy dog') }] });

    const buf = fs.readFileSync(out);
    assert.equal(buf.readUInt32LE(14), 0x414fa339);
  });
});

test('rejects empty file lists', async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(() => createArchive({ outputPath: path.join(dir, 'x.zip'), files: [] }), /at least one/);
  });
});
