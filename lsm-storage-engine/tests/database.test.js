import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KeyValueDatabase } from '../src/database.js';

describe('KeyValueDatabase (Phases 1–3)', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lsm-db-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('stores and retrieves key-value pairs', async () => {
    const db = new KeyValueDatabase(tempDir, { syncWal: false });
    await db.open();

    await db.put('lang', 'JavaScript');
    await db.put('engine', 'LSM-Tree');

    expect(await db.get('lang')).toBe('JavaScript');
    expect(await db.get('engine')).toBe('LSM-Tree');
    expect(await db.get('missing')).toBeUndefined();

    await db.close();
  });

  it('overwrites older values with newer values', async () => {
    const db = new KeyValueDatabase(tempDir, { syncWal: false });
    await db.open();

    await db.put('version', '1.0');
    await db.put('version', '2.0');

    expect(await db.get('version')).toBe('2.0');
    expect(db.size()).toBe(1);

    await db.close();
  });

  it('deletes keys and ensures they do not reappear after restart', async () => {
    const db1 = new KeyValueDatabase(tempDir, { syncWal: false });
    await db1.open();

    await db1.put('session:token', 'abc-123');
    await db1.delete('session:token');
    expect(await db1.get('session:token')).toBeUndefined();
    await db1.close();

    const db2 = new KeyValueDatabase(tempDir, { syncWal: false });
    await db2.open();

    expect(await db2.get('session:token')).toBeUndefined();
    expect(db2.size()).toBe(0);
    await db2.close();
  });

  it('recovers persisted data and monotonic sequence numbers across restarts', async () => {
    const db1 = new KeyValueDatabase(tempDir, { syncWal: false });
    await db1.open();

    expect(await db1.put('k1', 'v1')).toBe(1);
    expect(await db1.put('k2', 'v2')).toBe(2);
    expect(await db1.put('k1', 'v1-updated')).toBe(3);
    await db1.close();

    const db2 = new KeyValueDatabase(tempDir, { syncWal: false });
    await db2.open();

    expect(db2.currentSequenceNumber()).toBe(3);
    expect(await db2.put('k3', 'v3')).toBe(4);
    expect(await db2.get('k1')).toBe('v1-updated');
    expect(await db2.get('k2')).toBe('v2');
    expect(await db2.get('k3')).toBe('v3');
    await db2.close();
  });

  it('throws if operations are called before open()', async () => {
    const db = new KeyValueDatabase(tempDir);
    await expect(db.put('a', 'b')).rejects.toThrow('Database is not open');
    await expect(db.get('a')).rejects.toThrow('Database is not open');
  });

  it('returns live entries in sorted order via scan() and tracks MemTable byteSize', async () => {
    const db = new KeyValueDatabase(tempDir, { syncWal: false });
    await db.open();

    expect(db.memTableBytes()).toBe(0);

    await db.put('c', '3');
    await db.put('a', '1');
    await db.put('b', '2');
    await db.delete('b');

    expect(db.memTableBytes()).toBeGreaterThan(0);
    expect(await db.scan()).toEqual([
      ['a', '1'],
      ['c', '3'],
    ]);

    await db.close();
  });
});