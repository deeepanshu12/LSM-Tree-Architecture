import fs from 'node:fs/promises';
import path from 'node:path';
import { SkipListMemTable } from './memtable.js';
import { WriteAheadLog, WAL_OP } from './wal.js';

export class KeyValueDatabase {
  /**
   * @param {string} dataDir - Directory where database files will be stored
   * @param {object} [options]
   * @param {number} [options.memTableMaxBytes=4194304] - Flush threshold (default 4 MB)
   * @param {boolean} [options.syncWal=true] - Call fsync after each WAL write
   * @param {boolean} [options.strictRecovery=false] - Throw on corrupted/torn WAL tail instead of truncating
   */
  constructor(
    dataDir,
    { memTableMaxBytes = 4 * 1024 * 1024, syncWal = true, strictRecovery = false } = {}
  ) {
    if (!dataDir || typeof dataDir !== 'string') {
      throw new Error('dataDir must be a non-empty string');
    }

    this.dataDir = path.resolve(dataDir);
    this.walDir = path.join(this.dataDir, 'wal');
    this.memTableMaxBytes = memTableMaxBytes;

    this.wal = new WriteAheadLog(this.walDir, { syncOnWrite: syncWal, strictRecovery });
    this.memTable = new SkipListMemTable();
    this.sequenceNumber = 0;
    this.lastRecoveryReport = null;
    this.isOpen = false;
  }

  /**
   * Initializes storage directories, replays binary WAL segments, and recovers sequence state.
   */
  async open() {
    if (this.isOpen) return;

    await fs.mkdir(this.dataDir, { recursive: true });
    this.memTable.clear();

    const { records, maxSeq, repairedSegments } = await this.wal.open();

    for (const record of records) {
      if (record.op === WAL_OP.PUT) {
        this.memTable.put(record.key, record.value, false, record.seq);
      } else if (record.op === WAL_OP.DEL) {
        this.memTable.delete(record.key, record.seq);
      }
    }

    this.sequenceNumber = maxSeq;
    this.lastRecoveryReport = {
      recoveredRecords: records.length,
      maxSeq,
      repairedSegments,
    };
    this.isOpen = true;
  }

  #ensureOpen() {
    if (!this.isOpen) {
      throw new Error('Database is not open. Call await db.open() first.');
    }
  }

  #validateKey(key) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('Key must be a non-empty string');
    }
  }

  /**
   * Persists a PUT record to the WAL first, then inserts into the sorted MemTable.
   * @param {string} key
   * @param {string} value
   * @returns {Promise<number>} Assigned sequence number
   */
  async put(key, value) {
    this.#ensureOpen();
    this.#validateKey(key);

    if (typeof value !== 'string') {
      throw new TypeError('Value must be a string');
    }

    const nextSeq = this.sequenceNumber + 1;
    await this.wal.append({ seq: nextSeq, op: WAL_OP.PUT, key, value });
    this.memTable.put(key, value, false, nextSeq);
    this.sequenceNumber = nextSeq;

    return nextSeq;
  }

  /**
   * Retrieves a live value by key from the sorted MemTable.
   * @param {string} key
   * @returns {Promise<string | undefined>}
   */
  async get(key) {
    this.#ensureOpen();
    this.#validateKey(key);

    const entry = this.memTable.getEntry(key);
    if (!entry || entry.deleted) {
      return undefined;
    }
    return entry.value;
  }

  /**
   * Persists a DEL tombstone to the WAL first, then records the tombstone in the MemTable.
   * @param {string} key
   * @returns {Promise<number>} Assigned sequence number
   */
  async delete(key) {
    this.#ensureOpen();
    this.#validateKey(key);

    const nextSeq = this.sequenceNumber + 1;
    await this.wal.append({ seq: nextSeq, op: WAL_OP.DEL, key });
    this.memTable.delete(key, nextSeq);
    this.sequenceNumber = nextSeq;

    return nextSeq;
  }

  /**
   * Returns live [key, value] pairs in ascending sorted key order within [startKey, endKey].
   * @param {string | null} [startKey=null]
   * @param {string | null} [endKey=null]
   * @returns {Promise<Array<[string, string]>>}
   */
  async scan(startKey = null, endKey = null) {
    this.#ensureOpen();

    const results = [];
    for (const entry of this.memTable.entries(startKey, endKey)) {
      if (!entry.deleted) {
        results.push([entry.key, entry.value]);
      }
    }
    return results;
  }

  /**
   * Rotates the active WAL segment, returning the frozen segment ID.
   */
  async rotateWal() {
    this.#ensureOpen();
    return this.wal.rotate();
  }

  /**
   * Deletes an obsolete WAL segment after its contents have been durably flushed.
   * @param {number} segmentId
   */
  async deleteWalSegment(segmentId) {
    this.#ensureOpen();
    return this.wal.deleteSegment(segmentId);
  }

  currentSequenceNumber() {
    return this.sequenceNumber;
  }

  size() {
    let liveCount = 0;
    for (const entry of this.memTable.entries()) {
      if (!entry.deleted) {
        liveCount++;
      }
    }
    return liveCount;
  }

  memTableBytes() {
    return this.memTable.byteSize;
  }

  /**
   * Syncs and closes the WAL file handle and clears in-memory structures.
   */
  async close() {
    await this.wal.close();
    this.memTable.clear();
    this.isOpen = false;
  }
}