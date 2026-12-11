import { describe, it, expect } from 'vitest';
import { SortedArrayMemTable, SkipListMemTable } from '../src/memtable.js';

const implementations = [
  { name: 'SortedArrayMemTable', create: () => new SortedArrayMemTable() },
  { name: 'SkipListMemTable', create: () => new SkipListMemTable() },
];

for (const { name, create } of implementations) {
  describe(`Phase 2 & 3: ${name}`, () => {
    it('maintains strict ascending lexicographical order regardless of insertion order', () => {
      const mem = create();
      mem.put('user:30', 'Charlie');
      mem.put('user:10', 'Alice');
      mem.put('user:40', 'Diana');
      mem.put('user:20', 'Bob');

      const keys = [...mem.entries()].map((e) => e.key);
      expect(keys).toEqual(['user:10', 'user:20', 'user:30', 'user:40']);
    });

    it('overwrites existing keys in place without duplicating entries or leaking byteSize', () => {
      const mem = create();
      mem.put('config:theme', 'light');
      const initialBytes = mem.byteSize;

      mem.put('config:theme', 'dark-mode-high-contrast');
      const expandedBytes = mem.byteSize;
      expect(expandedBytes).toBeGreaterThan(initialBytes);
      expect(mem.size()).toBe(1);
      expect(mem.get('config:theme')).toBe('dark-mode-high-contrast');

      // Shrink value back to same length as 'light' (5 chars)
      mem.put('config:theme', 'solar');
      expect(mem.byteSize).toBe(initialBytes);
      expect(mem.size()).toBe(1);
    });

    it('distinguishes between absent keys and tombstoned keys', () => {
      const mem = create();
      mem.put('k1', 'v1');
      mem.delete('k1');
      mem.delete('k2'); // Deleting a key not yet in MemTable still records a tombstone

      expect(mem.get('k1')).toBeUndefined();
      expect(mem.get('k2')).toBeUndefined();
      expect(mem.get('never-existed')).toBeUndefined();

      expect(mem.getEntry('k1')).toEqual({ key: 'k1', value: null, deleted: true, seq: 0 });
      expect(mem.getEntry('k2')).toEqual({ key: 'k2', value: null, deleted: true, seq: 0 });
      expect(mem.getEntry('never-existed')).toBeUndefined();
    });

    it('tracks sequence numbers on puts, updates, and tombstone deletes', () => {
      const mem = create();
      mem.put('order:1', 'pending', false, 10);
      expect(mem.getEntry('order:1')).toEqual({
        key: 'order:1',
        value: 'pending',
        deleted: false,
        seq: 10,
      });

      mem.put('order:1', 'shipped', false, 25);
      expect(mem.getEntry('order:1')).toEqual({
        key: 'order:1',
        value: 'shipped',
        deleted: false,
        seq: 25,
      });

      mem.delete('order:1', 30);
      expect(mem.getEntry('order:1')).toEqual({
        key: 'order:1',
        value: null,
        deleted: true,
        seq: 30,
      });
    });

    it('supports inclusive range scans with startKey and endKey', () => {
      const mem = create();
      for (const ch of ['e', 'a', 'd', 'b', 'c']) {
        mem.put(`item:${ch}`, ch.toUpperCase());
      }

      const range = [...mem.entries('item:b', 'item:d')].map((e) => [e.key, e.value]);
      expect(range).toEqual([
        ['item:b', 'B'],
        ['item:c', 'C'],
        ['item:d', 'D'],
      ]);
    });

    it('handles 5,000 random insertions and lookups accurately', () => {
      const mem = create();
      const expected = new Map();

      for (let i = 0; i < 5000; i++) {
        const key = `k-${(i * 7919) % 3000}`; // Intentional collisions/overwrites
        const val = `val-${i}`;
        mem.put(key, val);
        expected.set(key, val);
      }

      expect(mem.size()).toBe(expected.size);

      for (const [k, v] of expected) {
        expect(mem.get(k)).toBe(v);
      }

      const allEntries = [...mem.entries()];
      for (let i = 1; i < allEntries.length; i++) {
        expect(allEntries[i - 1].key < allEntries[i].key).toBe(true);
      }
    });
  });
}