import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  WriteAheadLog,
  WAL_OP,
  WALCorruptionError,
  encodeWalRecord,
  decodeWalBuffer,
} from '../src/wal.js';

describe('Phase 3: Binary Write-Ahead Log (WAL)', () => {
  let tempDir;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lsm-wal-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('encodes and decodes binary PUT and DEL records with sequence numbers and UTF-8 text', () => {
    const buf1 = encodeWalRecord({ seq: 1, op: WAL_OP.PUT, key: 'user:1', value: 'Aarav 🚀' });
    const buf2 = encodeWalRecord({ seq: 2, op: WAL_OP.DEL, key: 'user:1' });

    const combined = Buffer.concat([buf1, buf2]);
    const result = decodeWalBuffer(combined);

    expect(result.corruptedEntries).toBe(0);
    expect(result.truncatedBytes).toBe(0);
    expect(result.validBytes).toBe(combined.length);
    expect(result.records).toEqual([
      { seq: 1, op: WAL_OP.PUT, key: 'user:1', value: 'Aarav 🚀' },
      { seq: 2, op: WAL_OP.DEL, key: 'user:1', value: null },
    ]);
  });

  it('recovers valid records and truncates incomplete trailing header or payload after simulated crash', async () => {
    const wal = new WriteAheadLog(tempDir, { syncOnWrite: false });
    await wal.open();
    await wal.append({ seq: 1, op: WAL_OP.PUT, key: 'k1', value: 'value-one' });
    await wal.append({ seq: 2, op: WAL_OP.PUT, key: 'k2', value: 'value-two' });
    await wal.close();

    // Simulate power failure mid-write of a 3rd record (write only 15 bytes of a ~35 byte frame)
    const seg1Path = path.join(tempDir, '000001.wal');
    const partialFrame = encodeWalRecord({ seq: 3, op: WAL_OP.PUT, key: 'k3', value: 'incomplete' }).subarray(0, 15);
    await fs.appendFile(seg1Path, partialFrame);

    // Reopen WAL -> should recover records 1 & 2 and truncate the 15-byte torn tail
    const recoveredWal = new WriteAheadLog(tempDir, { syncOnWrite: false });
    const report = await recoveredWal.open();

    expect(report.records).toHaveLength(2);
    expect(report.maxSeq).toBe(2);
    expect(report.repairedSegments).toHaveLength(1);
    expect(report.repairedSegments[0].truncatedBytes).toBe(15);

    // Verify subsequent writes append cleanly after truncation
    await recoveredWal.append({ seq: 3, op: WAL_OP.PUT, key: 'k3', value: 'clean-after-crash' });
    await recoveredWal.close();

    const finalWal = new WriteAheadLog(tempDir, { syncOnWrite: false });
    const finalReport = await finalWal.open();
    expect(finalReport.records).toHaveLength(3);
    expect(finalReport.records[2]).toEqual({
      seq: 3,
      op: WAL_OP.PUT,
      key: 'k3',
      value: 'clean-after-crash',
    });
    await finalWal.close();
  });

  it('detects single-bit corruption via CRC32 checksum in both tolerant and strict modes', async () => {
    const wal = new WriteAheadLog(tempDir, { syncOnWrite: false });
    await wal.open();
    await wal.append({ seq: 1, op: WAL_OP.PUT, key: 'good', value: 'intact' });
    await wal.append({ seq: 2, op: WAL_OP.PUT, key: 'victim', value: 'corrupt-me' });
    await wal.close();

    // Flip 1 bit in the last byte of the file (inside record #2's value)
    const seg1Path = path.join(tempDir, '000001.wal');
    const raw = await fs.readFile(seg1Path);
    raw[raw.length - 1] ^= 0x01;
    await fs.writeFile(seg1Path, raw);

    // 1. Strict mode must throw WALCorruptionError
    const strictWal = new WriteAheadLog(tempDir, { strictRecovery: true });
    await expect(strictWal.open()).rejects.toThrow(WALCorruptionError);

    // 2. Tolerant mode recovers record #1 and truncates the corrupted record #2
    const tolerantWal = new WriteAheadLog(tempDir, { strictRecovery: false });
    const report = await tolerantWal.open();
    expect(report.records).toEqual([{ seq: 1, op: WAL_OP.PUT, key: 'good', value: 'intact' }]);
    expect(report.repairedSegments[0].corruptedEntries).toBe(1);
    await tolerantWal.close();
  });

  it('rotates segments safely and replays multiple segments in chronological order', async () => {
    const wal = new WriteAheadLog(tempDir, { syncOnWrite: false });
    await wal.open();

    await wal.append({ seq: 1, op: WAL_OP.PUT, key: 'a', value: '1' });
    const frozenId1 = await wal.rotate();
    expect(frozenId1).toBe(1);

    await wal.append({ seq: 2, op: WAL_OP.PUT, key: 'b', value: '2' });
    const frozenId2 = await wal.rotate();
    expect(frozenId2).toBe(2);

    await wal.append({ seq: 3, op: WAL_OP.PUT, key: 'c', value: '3' });
    await wal.close();

    // Reopen across all 3 segments (000001.wal, 000002.wal, 000003.wal)
    const wal2 = new WriteAheadLog(tempDir, { syncOnWrite: false });
    const report = await wal2.open();
    expect(report.records.map((r) => r.key)).toEqual(['a', 'b', 'c']);
    expect(report.maxSeq).toBe(3);

    // Simulate SSTable flush completion for segment #1 -> safe to delete segment #1, cannot delete active #3
    await wal2.deleteSegment(1);
    await expect(wal2.deleteSegment(3)).rejects.toThrow('Refusing to delete active WAL segment');
    expect(await wal2.listSegmentIds()).toEqual([2, 3]);

    await wal2.close();
  });
});