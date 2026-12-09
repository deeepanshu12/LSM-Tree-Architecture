// Fixed per-entry metadata overhead  in bytes
const ENTRY_OVERHEAD_BYTES = 16;

function measureEntryBytes(key, value) {
  const keyBytes = Buffer.byteLength(key, 'utf8');
  const valBytes = value === null ? 0 : Buffer.byteLength(value, 'utf8');
  return keyBytes + valBytes + ENTRY_OVERHEAD_BYTES;
}

/**
 
 * Demonstrates O(log N) binary search vs. O(N) splice insertion cost.
 */
export class SortedArrayMemTable {
  constructor() {
    /** @type {Array<{ key: string, value: string | null, deleted: boolean }>} */
    this.items = [];
    this.byteSize = 0;
  }

  /**
   * Binary search for exact key or insertion index.
   * Uses standard UTF-16 code-unit comparison (< / >) for deterministic ordering.
   * @param {string} key
   */
  #findIndex(key) {
    let low = 0;
    let high = this.items.length - 1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const midKey = this.items[mid].key;

      if (midKey === key) {
        return { found: true, index: mid };
      }
      if (midKey < key) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    return { found: false, index: low };
  }

  /**
   * Inserts or updates an entry in sorted key order.
   * @param {string} key
   * @param {string | null} value
   * @param {boolean} [deleted=false]
   */
  put(key, value, deleted = false) {
    const { found, index } = this.#findIndex(key);
    const newBytes = measureEntryBytes(key, value);

    if (found) {
      const existing = this.items[index];
      const oldBytes = measureEntryBytes(existing.key, existing.value);
      existing.value = value;
      existing.deleted = deleted;
      this.byteSize += newBytes - oldBytes;
    } else {
      this.items.splice(index, 0, { key, value, deleted });
      this.byteSize += newBytes;
    }
  }

  /**
   * Records a tombstone deletion marker for the key.
   * @param {string} key
   */
  delete(key) {
    this.put(key, null, true);
  }

  /**
   * Returns the internal entry ({ key, value, deleted }) or undefined if absent.
   * @param {string} key
   */
  getEntry(key) {
    const { found, index } = this.#findIndex(key);
    if (!found) return undefined;
    const entry = this.items[index];
    return { key: entry.key, value: entry.value, deleted: entry.deleted };
  }

  /**
   * Returns the live string value, or undefined if absent or tombstoned.
   * @param {string} key
   */
  get(key) {
    const entry = this.getEntry(key);
    if (!entry || entry.deleted) return undefined;
    return entry.value;
  }

  /**
   * Yields entries in ascending lexicographical key order.
   * @param {string | null} [startKey=null] - Inclusive lower bound
   * @param {string | null} [endKey=null] - Inclusive upper bound
   */
  *entries(startKey = null, endKey = null) {
    let startIndex = 0;
    if (startKey !== null) {
      startIndex = this.#findIndex(startKey).index;
    }

    for (let i = startIndex; i < this.items.length; i++) {
      const entry = this.items[i];
      if (endKey !== null && entry.key > endKey) {
        break;
      }
      yield { key: entry.key, value: entry.value, deleted: entry.deleted };
    }
  }

  size() {
    return this.items.length;
  }

  clear() {
    this.items = [];
    this.byteSize = 0;
  }
}

class SkipListNode {
  /**
   * @param {string | null} key
   * @param {string | null} value
   * @param {boolean} deleted
   * @param {number} level
   */
  constructor(key, value, deleted, level) {
    this.key = key;
    this.value = value;
    this.deleted = deleted;
    /** @type {Array<SkipListNode | null>} */
    this.next = new Array(level + 1).fill(null);
  }
}

/**
 * Production MemTable backed by a probabilistic SkipList.
 * Achieves O(log N) expected search, insert, and tombstone updates without array shifts.
 */
export class SkipListMemTable {
  /**
   * @param {object} [options]
   * @param {number} [options.maxLevel=16] - Maximum tower height (16 levels at p=0.25 supports 4B+ keys)
   * @param {number} [options.probability=0.25] - Level promotion probability (matches RocksDB)
   */
  constructor({ maxLevel = 16, probability = 0.25 } = {}) {
    this.maxLevel = maxLevel;
    this.probability = probability;
    this.head = new SkipListNode(null, null, false, maxLevel);
    this.currentLevel = 0;
    this.count = 0;
    this.byteSize = 0;
  }

  #randomLevel() {
    let level = 0;
    while (Math.random() < this.probability && level < this.maxLevel) {
      level++;
    }
    return level;
  }

  /**
   * Inserts or updates an entry in sorted key order.
   * @param {string} key
   * @param {string | null} value
   * @param {boolean} [deleted=false]
   */
  put(key, value, deleted = false) {
    const update = new Array(this.maxLevel + 1).fill(null);
    let current = this.head;

    // Descend from highest active express lane to base lane, recording predecessors
    for (let level = this.currentLevel; level >= 0; level--) {
      while (current.next[level] !== null && current.next[level].key < key) {
        current = current.next[level];
      }
      update[level] = current;
    }

    const existing = current.next[0];
    const newBytes = measureEntryBytes(key, value);

    // Key already exists: update in place and adjust byteSize delta
    if (existing !== null && existing.key === key) {
      const oldBytes = measureEntryBytes(existing.key, existing.value);
      existing.value = value;
      existing.deleted = deleted;
      this.byteSize += newBytes - oldBytes;
      return;
    }

    // Key is new: roll tower height and splice forward pointers
    const newLevel = this.#randomLevel();
    if (newLevel > this.currentLevel) {
      for (let level = this.currentLevel + 1; level <= newLevel; level++) {
        update[level] = this.head;
      }
      this.currentLevel = newLevel;
    }

    const newNode = new SkipListNode(key, value, deleted, newLevel);
    for (let level = 0; level <= newLevel; level++) {
      newNode.next[level] = update[level].next[level];
      update[level].next[level] = newNode;
    }

    this.count++;
    this.byteSize += newBytes;
  }

  /**
   * Records a tombstone deletion marker for the key.
   * @param {string} key
   */
  delete(key) {
    this.put(key, null, true);
  }

  /**
   * Returns the internal entry ({ key, value, deleted }) or undefined if absent.
   * @param {string} key
   */
  getEntry(key) {
    let current = this.head;

    for (let level = this.currentLevel; level >= 0; level--) {
      while (current.next[level] !== null && current.next[level].key < key) {
        current = current.next[level];
      }
    }

    const candidate = current.next[0];
    if (candidate !== null && candidate.key === key) {
      return {
        key: candidate.key,
        value: candidate.value,
        deleted: candidate.deleted,
      };
    }

    return undefined;
  }

  /**
   * Returns the live string value, or undefined if absent or tombstoned.
   * @param {string} key
   */
  get(key) {
    const entry = this.getEntry(key);
    if (!entry || entry.deleted) return undefined;
    return entry.value;
  }

  /**
   * Yields entries in ascending lexicographical key order.
   * Seeks to startKey in O(log N) via express lanes, then walks Level 0 linearly.
   * @param {string | null} [startKey=null] - Inclusive lower bound
   * @param {string | null} [endKey=null] - Inclusive upper bound
   */
  *entries(startKey = null, endKey = null) {
    let current = this.head;

    if (startKey !== null) {
      for (let level = this.currentLevel; level >= 0; level--) {
        while (current.next[level] !== null && current.next[level].key < startKey) {
          current = current.next[level];
        }
      }
    }

    current = current.next[0];

    while (current !== null) {
      if (endKey !== null && current.key > endKey) {
        break;
      }
      yield {
        key: current.key,
        value: current.value,
        deleted: current.deleted,
      };
      current = current.next[0];
    }
  }

  size() {
    return this.count;
  }

  clear() {
    this.head = new SkipListNode(null, null, false, this.maxLevel);
    this.currentLevel = 0;
    this.count = 0;
    this.byteSize = 0;
  }
}