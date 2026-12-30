/**
 * Shared bounded-concurrency execution helpers for directory sync and
 * recursive folder transfers.
 */

export const DEFAULT_TRANSFER_CONCURRENCY = 4;

/**
 * Returns the path depth (number of non-empty slash-separated segments).
 * Examples:
 * - "a" -> 1
 * - "a/b" -> 2
 * - "/a/b/c/" -> 3
 */
export function getPathDepth(relativePath: string): number {
  return relativePath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment.length > 0).length;
}

/**
 * Groups items into ordered waves by path depth.
 * - `order === "asc"`: shallowest paths first (parents before children, e.g. mkdir).
 * - `order === "desc"`: deepest paths first (children before parents, e.g. delete).
 * Within each wave, items are sorted deterministically by path.
 */
export function groupByPathDepth<T>(
  items: readonly T[],
  getPath: (item: T) => string,
  order: "asc" | "desc" = "asc",
): T[][] {
  if (items.length === 0) {
    return [];
  }

  const buckets = new Map<number, T[]>();
  for (const item of items) {
    const depth = getPathDepth(getPath(item));
    const bucket = buckets.get(depth);
    if (bucket) {
      bucket.push(item);
    } else {
      buckets.set(depth, [item]);
    }
  }

  const depths = Array.from(buckets.keys()).sort((a, b) =>
    order === "asc" ? a - b : b - a,
  );

  return depths.map((depth) => {
    const wave = buckets.get(depth) ?? [];
    return wave.sort((a, b) => getPath(a).localeCompare(getPath(b)));
  });
}

export interface RunWithConcurrencyOptions<T> {
  concurrency?: number;
  isCancelled?: () => boolean;
  worker: (item: T, index: number) => Promise<void>;
}

/**
 * Runs `worker` over `items` with at most `concurrency` in-flight promises.
 * Stops dispatching new items as soon as `isCancelled()` returns `true` and
 * waits for any already-started workers to settle.
 */
export async function runWithConcurrency<T>(
  items: readonly T[],
  options: RunWithConcurrencyOptions<T>,
): Promise<{ cancelled: boolean }> {
  const {
    concurrency = DEFAULT_TRANSFER_CONCURRENCY,
    isCancelled,
    worker,
  } = options;

  if (items.length === 0) {
    return { cancelled: Boolean(isCancelled?.()) };
  }

  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      if (isCancelled?.()) {
        return;
      }
      const index = nextIndex;
      if (index >= items.length) {
        return;
      }
      nextIndex += 1;
      await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return { cancelled: Boolean(isCancelled?.()) };
}
