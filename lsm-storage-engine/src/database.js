import fs from 'node:fs/promises';
import path from 'node:path';

export class KeyValueDatabase {
  /**
   * @param {string} dataDir - Directory where database files will be stored
   */
  constructor(dataDir) {
    if (!dataDir || typeof dataDir !== 'string') {
      throw new Error('dataDir must be a non-empty string');
    }
    this.dataDir = path.resolve(dataDir);
    this.logFilePath = path.join(this.dataDir, 'data.log');
    this.store = new Map();
    this.isOpen = false;
  }

  /**
   * Initializes the storage directory and replays existing log records into RAM.
   */
  async open() {
    if (this.isOpen) return;

    await fs.mkdir(this.dataDir, { recursive: true });

    try {
      const content = await fs.readFile(this.logFilePath, 'utf8');
      this.#replayLog(content);
    } catch (error) {
      // ENOENT means the database is brand new and data.log does not exist yet
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }

    this.isOpen = true;
  }

  /**
   * Replays newline-delimited JSON records in chronological order.
   * @param {string} content
   */
  #replayLog(content) {
    const lines = content.split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      const record = JSON.parse(line);
      if (record.op === 'PUT') {
        this.store.set(record.key, record.value);
      } else if (record.op === 'DEL') {
        this.store.delete(record.key);
      }
    }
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
   * Inserts or updates a key-value pair persistently.
   * @param {string} key
   * @param {string} value
   */
  async put(key, value) {
    this.#ensureOpen();
    this.#validateKey(key);

    if (typeof value !== 'string') {
      throw new TypeError('Value must be a string');
    }

    const record = JSON.stringify({ op: 'PUT', key, value }) + '\n';
    await fs.appendFile(this.logFilePath, record, 'utf8');
    this.store.set(key, value);
  }

  /**
   * Retrieves a value by key from memory.
   * @param {string} key
   * @returns {string | undefined}
   */
  async get(key) {
    this.#ensureOpen();
    this.#validateKey(key);

    return this.store.get(key);
  }

  /**
   * Deletes a key by appending a tombstone record and removing it from RAM.
   * @param {string} key
   */
  async delete(key) {
    this.#ensureOpen();
    this.#validateKey(key);

    const record = JSON.stringify({ op: 'DEL', key }) + '\n';
    await fs.appendFile(this.logFilePath, record, 'utf8');
    this.store.delete(key);
  }

  /**
   * Returns the count of currently live keys in memory.
   */
  size() {
    return this.store.size;
  }

  /**
   * Closes the database instance.
   */
  async close() {
    this.store.clear();
    this.isOpen = false;
  }
}