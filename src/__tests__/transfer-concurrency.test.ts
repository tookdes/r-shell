import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSFER_CONCURRENCY,
  getPathDepth,
  groupByPathDepth,
  runWithConcurrency,
} from '../lib/transfer-concurrency';

describe('transfer-concurrency helpers', () => {
  it('computes path depth across slash formats', () => {
    expect(getPathDepth('')).toBe(0);
    expect(getPathDepth('file.txt')).toBe(1);
    expect(getPathDepth('a/b')).toBe(2);
    expect(getPathDepth('/a/b/c/')).toBe(3);
    expect(getPathDepth('a\\b\\c\\d')).toBe(4);
  });

  it('groups items by ascending and descending path depth', () => {
    const items = ['a/b/c', 'a', 'b', 'a/b', 'b/d'];

    const asc = groupByPathDepth(items, (p) => p, 'asc');
    expect(asc).toEqual([
      ['a', 'b'],
      ['a/b', 'b/d'],
      ['a/b/c'],
    ]);

    const desc = groupByPathDepth(items, (p) => p, 'desc');
    expect(desc).toEqual([
      ['a/b/c'],
      ['a/b', 'b/d'],
      ['a', 'b'],
    ]);
  });

  it('runs workers concurrently up to the configured bound', async () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;
    const processed: number[] = [];

    const result = await runWithConcurrency(items, {
      concurrency: DEFAULT_TRANSFER_CONCURRENCY,
      worker: async (item) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        processed.push(item);
        inFlight -= 1;
      },
    });

    expect(result.cancelled).toBe(false);
    expect(maxInFlight).toBe(DEFAULT_TRANSFER_CONCURRENCY);
    expect(processed.sort((a, b) => a - b)).toEqual(items);
  });

  it('stops dispatching new work immediately when cancelled', async () => {
    const items = Array.from({ length: 8 }, (_, i) => i);
    let cancelled = false;
    const started: number[] = [];
    const resolvers: Array<() => void> = [];

    const promise = runWithConcurrency(items, {
      concurrency: 2,
      isCancelled: () => cancelled,
      worker: async (item) => {
        started.push(item);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    // Wait for initial batch of 2 workers to start
    await Promise.resolve();
    expect(started).toEqual([0, 1]);

    cancelled = true;
    resolvers.forEach((resolve) => resolve());

    const result = await promise;
    expect(result.cancelled).toBe(true);
    expect(started).toEqual([0, 1]);
  });
});
