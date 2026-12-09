import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { KeyValueDatabase } from '../src/database.js';

describe('Phase 1: KeyValueDatabase', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lsm-phase1-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('stores and retrieves key-value pairs', async () => {
    const db = new KeyValueDatabase(tempDir);
    await db.open();

    await db.put('lang', 'JavaScript');
    await db.put('engine', 'LSM-Tree');

    expect(await db.get('lang')).toBe('JavaScript');
    expect(await db.get('engine')).toBe('LSM-Tree');
    expect(await db.get('missing')).toBeUndefined();

    await db.close();
  });

  it('overwrites older values with newer values', async () => {
    const db = new KeyValueDatabase(tempDir);
    await db.open();

    await db.put('version', '1.0');
    await db.put('version', '2.0');

    expect(await db.get('version')).toBe('2.0');
    expect(db.size()).toBe(1);

    await db.close();
  });

  it('deletes keys and ensures they do not reappear after restart', async () => {
    const db1 = new KeyValueDatabase(tempDir);
    await db1.open();

    await db1.put('session:token', 'abc-123');
    await db1.delete('session:token');
    expect(await db1.get('session:token')).toBeUndefined();
    await db1.close();

    // Simulate process restart
    const db2 = new KeyValueDatabase(tempDir);
    await db2.open();

    expect(await db2.get('session:token')).toBeUndefined();
    expect(db2.size()).toBe(0);
    await db2.close();
  });

  it('recovers persisted data across restarts', async () => {
    const db1 = new KeyValueDatabase(tempDir);
    await db1.open();

    await db1.put('k1', 'v1');
    await db1.put('k2', 'v2');
    await db1.put('k1', 'v1-updated');
    await db1.close();

    const db2 = new KeyValueDatabase(tempDir);
    await db2.open();

    expect(await db2.get('k1')).toBe('v1-updated');
    expect(await db2.get('k2')).toBe('v2');
    expect(db2.size()).toBe(2);
    await db2.close();
  });

  it('throws if operations are called before open()', async () => {
    const db = new KeyValueDatabase(tempDir);
    await expect(db.put('a', 'b')).rejects.toThrow('Database is not open');
    await expect(db.get('a')).rejects.toThrow('Database is not open');
  });
});