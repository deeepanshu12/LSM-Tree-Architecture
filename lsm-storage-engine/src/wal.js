import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const HEADER_SIZE = 21; // 4 (CRC) + 8 (Seq) + 1 (Op) + 4 (KeyLen) + 4 (ValLen)
const SEGMENT_FILE_REGEX = /^(\d{6})\.wal$/;

export const WAL_OP = Object.freeze({
  PUT: 1,
  DEL: 2,
});

// Precomputed IEEE 802.3 CRC32 table fallback for runtimes without zlib.crc32
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes an unsigned 32-bit IEEE 802.3 CRC32 checksum over a Buffer.
 * @param {Buffer} buffer
 * @returns {number}
 */
export function computeCrc32(buffer) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buffer) >>> 0;
  }

  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export class WALCorruptionError extends Error {
  /**
   * @param {string} message
   * @param {object} details
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'WALCorruptionError';
    this.details = details;
  }
}

/**
 * Encodes a single WAL operation into a binary frame with CRC32 checksum.
 * @param {{ seq: number, op: number, key: string, value?: string | null }} entry
 * @returns {Buffer}
 */
export function encodeWalRecord({ seq, op, key, value = null }) {
  if (op !== WAL_OP.PUT && op !== WAL_OP.DEL) {
    throw new Error(`Invalid WAL op code: ${op}`);
  }

  const keyBuf = Buffer.from(key, 'utf8');
  const valBuf = op === WAL_OP.PUT && value !== null ? Buffer.from(value, 'utf8') : Buffer.alloc(0);

  const totalLength = HEADER_SIZE + keyBuf.length + valBuf.length;
  const frame = Buffer.allocUnsafe(totalLength);

  // Write header fields starting at offset 4 (CRC32 goes into bytes 0..3 afterwards)
  frame.writeBigUInt64BE(BigInt(seq), 4);
  frame.writeUInt8(op, 12);
  frame.writeUInt32BE(keyBuf.length, 13);
  frame.writeUInt32BE(valBuf.length, 17);

  keyBuf.copy(frame, HEADER_SIZE);
  if (valBuf.length > 0) {
    valBuf.copy(frame, HEADER_SIZE + keyBuf.length);
  }

  // Compute CRC32 over everything after the 4-byte checksum field
  const checksum = computeCrc32(frame.subarray(4));
  frame.writeUInt32BE(checksum, 0);

  return frame;
}

/**
 * Decodes sequential binary WAL records from a Buffer.
 * Stops safely on incomplete trailing records or corrupted entries, returning valid byte offset.
 * @param {Buffer} buffer
 * @param {{ strict?: boolean, fileName?: string }} [options]
 */
export function decodeWalBuffer(buffer, { strict = false, fileName = 'unknown.wal' } = {}) {
  const records = [];
  let offset = 0;
  let truncatedBytes = 0;
  let corruptedEntries = 0;

  while (offset < buffer.length) {
    const remaining = buffer.length - offset;

    // 1. Check for incomplete trailing header (power cut mid-header write)
    if (remaining < HEADER_SIZE) {
      truncatedBytes = remaining;
      if (strict) {
        throw new WALCorruptionError(
          `Incomplete WAL header in ${fileName} at byte offset ${offset} (${remaining} trailing bytes)`,
          { fileName, offset, remaining }
        );
      }
      break;
    }

    const expectedCrc = buffer.readUInt32BE(offset);
    const seqBig = buffer.readBigUInt64BE(offset + 4);
    const op = buffer.readUInt8(offset + 12);
    const keyLen = buffer.readUInt32BE(offset + 13);
    const valLen = buffer.readUInt32BE(offset + 17);

    // 2. Validate op code and frame bounds before slicing payload
    if (op !== WAL_OP.PUT && op !== WAL_OP.DEL) {
      corruptedEntries++;
      truncatedBytes = remaining;
      if (strict) {
        throw new WALCorruptionError(
          `Invalid WAL op code (${op}) in ${fileName} at byte offset ${offset}`,
          { fileName, offset, op }
        );
      }
      break;
    }

    const recordSize = HEADER_SIZE + keyLen + valLen;

    // 3. Check for incomplete trailing payload (power cut mid-payload write)
    if (offset + recordSize > buffer.length) {
      truncatedBytes = remaining;
      if (strict) {
        throw new WALCorruptionError(
          `Truncated WAL record in ${fileName} at byte offset ${offset}: expected ${recordSize} bytes, found ${remaining}`,
          { fileName, offset, recordSize, remaining }
        );
      }
      break;
    }

    // 4. Verify CRC32 checksum across header metadata + key + value
    const payloadToCheck = buffer.subarray(offset + 4, offset + recordSize);
    const actualCrc = computeCrc32(payloadToCheck);

    if (actualCrc !== expectedCrc) {
      corruptedEntries++;
      truncatedBytes = remaining;
      if (strict) {
        throw new WALCorruptionError(
          `CRC32 mismatch in ${fileName} at byte offset ${offset}: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
          { fileName, offset, expectedCrc, actualCrc }
        );
      }
      break;
    }

    const keyStart = offset + HEADER_SIZE;
    const valStart = keyStart + keyLen;
    const key = buffer.toString('utf8', keyStart, valStart);
    const value = op === WAL_OP.PUT ? buffer.toString('utf8', valStart, valStart + valLen) : null;

    records.push({
      seq: Number(seqBig),
      op,
      key,
      value,
    });

    offset += recordSize;
  }

  return {
    records,
    validBytes: offset,
    truncatedBytes,
    corruptedEntries,
  };
}

function formatSegmentName(segmentId) {
  return `${String(segmentId).padStart(6, '0')}.wal`;
}

/**
 * Multi-segment binary Write-Ahead Log with CRC32 verification and safe log rotation.
 */
export class WriteAheadLog {
  /**
   * @param {string} walDir - Directory storing *.wal segment files
   * @param {object} [options]
   * @param {boolean} [options.syncOnWrite=true] - Whether to call fsync after each append
   * @param {boolean} [options.strictRecovery=false] - Throw instead of truncating on corruption/torn tail
   */
  constructor(walDir, { syncOnWrite = true, strictRecovery = false } = {}) {
    this.walDir = path.resolve(walDir);
    this.syncOnWrite = syncOnWrite;
    this.strictRecovery = strictRecovery;

    this.currentSegmentId = 1;
    /** @type {import('node:fs/promises').FileHandle | null} */
    this.activeHandle = null;
    this.isOpen = false;
  }

  #segmentPath(segmentId) {
    return path.join(this.walDir, formatSegmentName(segmentId));
  }

  /**
   * Discovers existing WAL segments in chronological order.
   * @returns {Promise<number[]>}
   */
  async listSegmentIds() {
    let entries;
    try {
      entries = await fs.readdir(this.walDir);
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }

    const ids = [];
    for (const name of entries) {
      const match = SEGMENT_FILE_REGEX.exec(name);
      if (match) {
        ids.push(Number.parseInt(match[1], 10));
      }
    }
    ids.sort((a, b) => a - b);
    return ids;
  }

  /**
   * Opens the WAL directory, replays and repairs all existing segments in order,
   * and opens the latest segment for appending.
   */
  async open() {
    if (this.isOpen) {
      return { records: [], maxSeq: 0, repairedSegments: [] };
    }

    await fs.mkdir(this.walDir, { recursive: true });
    const segmentIds = await this.listSegmentIds();

    const allRecords = [];
    const repairedSegments = [];
    let maxSeq = 0;

    for (const segId of segmentIds) {
      const segName = formatSegmentName(segId);
      const segPath = this.#segmentPath(segId);
      const fileBuffer = await fs.readFile(segPath);

      const { records, validBytes, truncatedBytes, corruptedEntries } = decodeWalBuffer(
        fileBuffer,
        { strict: this.strictRecovery, fileName: segName }
      );

      // Automatically truncate torn/corrupted trailing bytes so future appends stay aligned
      if (validBytes < fileBuffer.length) {
        await fs.truncate(segPath, validBytes);
        repairedSegments.push({
          segmentId: segId,
          fileName: segName,
          validBytes,
          truncatedBytes,
          corruptedEntries,
        });
      }

      for (const record of records) {
        allRecords.push(record);
        if (record.seq > maxSeq) {
          maxSeq = record.seq;
        }
      }
    }

    this.currentSegmentId = segmentIds.length > 0 ? segmentIds[segmentIds.length - 1] : 1;
    this.activeHandle = await fs.open(this.#segmentPath(this.currentSegmentId), 'a');
    this.isOpen = true;

    return {
      records: allRecords,
      maxSeq,
      repairedSegments,
    };
  }

  /**
   * Appends a single record to the active WAL segment.
   * @param {{ seq: number, op: number, key: string, value?: string | null }} entry
   * @returns {Promise<number>} Number of bytes written
   */
  async append(entry) {
    if (!this.isOpen || !this.activeHandle) {
      throw new Error('WAL is not open. Call await wal.open() first.');
    }

    const frame = encodeWalRecord(entry);
    await this.activeHandle.write(frame);

    if (this.syncOnWrite) {
      await this.activeHandle.sync();
    }

    return frame.length;
  }

  /**
   * Safely rotates the WAL: syncs and closes the current segment, opens a new numbered segment,
   * and returns the frozen segment ID (which can be deleted once its MemTable flushes to disk).
   * @returns {Promise<number>} The frozen segment ID
   */
  async rotate() {
    if (!this.isOpen || !this.activeHandle) {
      throw new Error('WAL is not open. Call await wal.open() first.');
    }

    await this.activeHandle.sync();
    await this.activeHandle.close();
    this.activeHandle = null;

    const frozenSegmentId = this.currentSegmentId;
    this.currentSegmentId += 1;
    this.activeHandle = await fs.open(this.#segmentPath(this.currentSegmentId), 'a');

    return frozenSegmentId;
  }

  /**
   * Deletes an obsolete, already-flushed WAL segment.
   * Refuses to delete the currently active segment.
   * @param {number} segmentId
   */
  async deleteSegment(segmentId) {
    if (segmentId === this.currentSegmentId) {
      throw new Error(`Refusing to delete active WAL segment ${formatSegmentName(segmentId)}`);
    }
    await fs.rm(this.#segmentPath(segmentId), { force: true });
  }

  /**
   * Flushes and closes the active file handle cleanly (prevents Windows file locks).
   */
  async close() {
    if (this.activeHandle) {
      if (this.syncOnWrite) {
        await this.activeHandle.sync();
      }
      await this.activeHandle.close();
      this.activeHandle = null;
    }
    this.isOpen = false;
  }
}