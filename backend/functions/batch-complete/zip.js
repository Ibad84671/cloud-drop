'use strict';

/**
 * Dependency-free ZIP archive writer (STORE method).
 *
 * CloudDrop needs to bundle multiple uploaded files into a single download.
 * Instead of depending on an external "archiver" npm package shipped via a
 * Lambda layer (which made deployments require a secret ARN), this module
 * implements the small subset of the ZIP format we need:
 *
 *  - STORE method (no compression): file bytes stream straight from S3 into
 *    the archive on disk, so memory usage stays constant regardless of the
 *    2 GiB transfer limit. Transfers are short-lived; bandwidth savings from
 *    compression are not worth the complexity or CPU cost.
 *  - UTF-8 file names, correct CRC-32 and sizes patched back into each local
 *    file header after streaming completes.
 *
 * The archive layout follows the PKWARE APPNOTE. Everything fits in the
 * classic (non-ZIP64) limits: CloudDrop caps transfers at 2 GiB / 100 files,
 * well under the 4 GiB / 65535 entry boundaries.
 */

const fsp = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { Transform, Writable } = require('node:stream');

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3), computed incrementally while streaming bytes through.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function createCrc32() {
  let value = ~0;
  return {
    update(chunk) {
      const table = CRC_TABLE;
      for (let i = 0; i < chunk.length; i += 1) {
        value = table[(value ^ chunk[i]) & 0xff] ^ (value >>> 8);
      }
    },
    digest() {
      return ~value >>> 0;
    },
  };
}

/** Transform stream that threads every byte through the running CRC. */
function crcCountStream() {
  const crc = createCrc32();
  let size = 0;
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      crc.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
  });
  return { counter, result: () => ({ crc: crc.digest(), size }) };
}

// ---------------------------------------------------------------------------
// ZIP field helpers
// ---------------------------------------------------------------------------

/** Convert a Date to the DOS timestamp used in ZIP headers. */
function dosDateTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | Math.floor(date.getSeconds() / 2);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time: time & 0xffff, date: day & 0xffff };
}

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const VERSION_NEEDED = 20; // 2.0 - stored entries + UTF-8 names
const UTF8_FLAG = 0x0800;

/** Builds one central-directory record for an already written local entry. */
function centralDirectoryEntry(entry) {
  const nameBuf = Buffer.from(entry.name, 'utf8');
  const header = Buffer.alloc(46);
  header.writeUInt32LE(CENTRAL_SIGNATURE, 0);
  header.writeUInt16LE(VERSION_NEEDED, 4); // version made by
  header.writeUInt16LE(VERSION_NEEDED, 6); // version needed
  header.writeUInt16LE(UTF8_FLAG, 8); // general purpose flags
  header.writeUInt16LE(0, 10); // method: store
  header.writeUInt16LE(entry.dosTime, 12);
  header.writeUInt16LE(entry.dosDate, 14);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(entry.size, 20); // compressed size
  header.writeUInt32LE(entry.size, 24); // uncompressed size
  header.writeUInt16LE(nameBuf.length, 28);
  // extra(30), comment(32), disk start(34), internal attrs(36), external attrs(38) stay zero
  header.writeUInt32LE(entry.localOffset, 42);
  return Buffer.concat([header, nameBuf]);
}

function endOfCentralDirectory(entryCount, cdSize, cdOffset) {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(END_SIGNATURE, 0);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return eocd;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Creates a STORE-method ZIP archive at `outputPath`.
 *
 * @param {object} options
 * @param {Array<{name: string, open: () => import('node:stream').Readable}>} options.files
 *   Entries in archive order. `open()` must return a FRESH readable stream for
 *   the file contents (called once per entry).
 * @param {string} options.outputPath - where the archive is written.
 * @param {Date} [options.timestamp] - modification time applied to all entries.
 * @returns {Promise<{path: string, size: number, entries: number}>}
 */
async function createArchive({ files, outputPath, timestamp = new Date() }) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('createArchive requires at least one file');
  if (files.length > 65534) throw new Error('too many entries for classic ZIP');

  const fd = await fsp.open(outputPath, 'w');
  try {
    const writeStream = fd.createWriteStream();
    const { dosTime, dosDate } = dosDateTime(timestamp);
    const centralEntries = [];
    let offset = 0;

    for (const file of files) {
      if (!file?.name || typeof file.open !== 'function') throw new Error('each entry needs {name, open}');
      const nameBuf = Buffer.from(file.name, 'utf8');
      if (nameBuf.length > 65535) throw new Error('entry name too long');

      const localOffset = offset;

      // Local file header. CRC/sizes are unknown yet and patched afterwards.
      const header = Buffer.alloc(30 + nameBuf.length);
      header.writeUInt32LE(LOCAL_SIGNATURE, 0);
      header.writeUInt16LE(VERSION_NEEDED, 4);
      header.writeUInt16LE(UTF8_FLAG, 6);
      header.writeUInt16LE(0, 8); // method: store
      header.writeUInt16LE(dosTime, 10);
      header.writeUInt16LE(dosDate, 12);
      header.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(header, 30);
      if (!writeStream.write(header)) await new Promise((resolve) => writeStream.once('drain', resolve));

      // Stream the content, computing CRC and byte count on the way.
      // NOTE: pipeline() would call end() on its destination, which would
      // finalize the shared write stream after the FIRST file and break every
      // later entry (and the central directory). A custom sink forwards bytes
      // with proper backpressure while keeping the write stream open.
      const { counter, result } = crcCountStream();
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          if (writeStream.write(chunk)) return callback();
          writeStream.once('drain', callback);
        },
      });
      try {
        // NB: resolve the promise FIRST - handing pipeline() a promise makes
        // it emit the resolved stream object as a single chunk instead of
        // treating it as the source stream.
        const body = await file.open();
        await pipeline(body, counter, sink);
      } finally {
        sink.destroy();
      }
      const { crc, size } = result();

      // Patch the just-written local header with real values. Positional
      // writes do not disturb the sequential stream position.
      // Signature: write(buffer, bufferOffset, length, filePosition).
      const patch = Buffer.alloc(12);
      patch.writeUInt32LE(crc, 0);
      patch.writeUInt32LE(size, 4);
      patch.writeUInt32LE(size, 8);
      await fd.write(patch, 0, patch.length, localOffset + 14);

      centralEntries.push({ name: file.name, crc, size, dosTime, dosDate, localOffset });
      offset = localOffset + 30 + nameBuf.length + size;
    }

    // Central directory.
    const cdStart = offset;
    let cdSize = 0;
    for (const entry of centralEntries) {
      const record = centralDirectoryEntry(entry);
      if (!writeStream.write(record)) await new Promise((resolve) => writeStream.once('drain', resolve));
      cdSize += record.length;
    }

    const eocd = endOfCentralDirectory(centralEntries.length, cdSize, cdStart);
    writeStream.end(eocd);
    await new Promise((resolve, reject) => {
      writeStream.once('finish', resolve);
      writeStream.once('error', reject);
    });

    return { path: outputPath, size: cdStart + cdSize + eocd.length, entries: centralEntries.length };
  } finally {
    await fd.close();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createArchive };
}
