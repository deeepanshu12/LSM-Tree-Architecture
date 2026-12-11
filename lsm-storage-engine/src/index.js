import fs from 'node:fs/promises';
import path from 'node:path';
import { KeyValueDatabase } from './database.js';

async function main() {
  const dbDir = './data/phase3-demo';
  await fs.rm(dbDir, { recursive: true, force: true });

  console.log('--- Step 1: Writing records with Binary WAL & Sequence Numbers ---');
  const db1 = new KeyValueDatabase(dbDir, { syncWal: true });
  await db1.open();

  const seq1 = await db1.put('account:100', 'balance=5000');
  const seq2 = await db1.put('account:200', 'balance=9200');
  const seq3 = await db1.put('account:100', 'balance=4750');
  console.log(`Assigned sequence numbers: ${seq1}, ${seq2}, ${seq3}`);

  // Rotate WAL to segment 000002.wal
  const frozenSegment = await db1.rotateWal();
  console.log(`Rotated WAL -> frozen segment #${frozenSegment}, now writing to segment #2`);

  const seq4 = await db1.put('account:300', 'balance=1500');
  console.log(`Assigned sequence number in segment #2: ${seq4}`);
  await db1.close();

  console.log('\n--- Step 2: Simulating Power Cut (Appending 11 Torn Bytes to 000002.wal) ---');
  const seg2Path = path.join(dbDir, 'wal', '000002.wal');
  await fs.appendFile(seg2Path, Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]));

  console.log('\n--- Step 3: Reopening Database & Running Crash Recovery ---');
  const db2 = new KeyValueDatabase(dbDir, { syncWal: true });
  await db2.open();

  console.log('Recovery report:', JSON.stringify(db2.lastRecoveryReport, null, 2));
  console.log('Recovered account:100 ->', await db2.get('account:100'));
  console.log('Recovered account:200 ->', await db2.get('account:200'));
  console.log('Recovered account:300 ->', await db2.get('account:300'));
  console.log('Resumed sequenceNumber ->', db2.currentSequenceNumber());

  await db2.close();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});