import { KeyValueDatabase } from './database.js';

async function main() {
  const dbPath = './data/phase1-demo';

  console.log('--- Session 1: Writing data to disk ---');
  const db1 = new KeyValueDatabase(dbPath);
  await db1.open();

  await db1.put('user:1', 'Aarav');
  await db1.put('user:2', 'Priya');
  await db1.put('user:1', 'Aarav (Updated)'); // Overwrite existing key
  await db1.delete('user:2'); // Tombstone delete

  console.log('Session 1 -> user:1:', await db1.get('user:1'));
  console.log('Session 1 -> user:2:', await db1.get('user:2'));
  console.log('Session 1 -> live keys:', db1.size());
  await db1.close();

  console.log('\n--- Session 2: Reopening database from disk ---');
  const db2 = new KeyValueDatabase(dbPath);
  await db2.open();

  console.log('Session 2 -> user:1:', await db2.get('user:1'));
  console.log('Session 2 -> user:2:', await db2.get('user:2'));
  console.log('Session 2 -> live keys:', db2.size());
  await db2.close();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});