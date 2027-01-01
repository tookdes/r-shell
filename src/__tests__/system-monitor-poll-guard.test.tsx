import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { SystemMonitor } from '../components/system-monitor';

const invokeMock = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  LineChart: () => null,
  AreaChart: () => null,
  Line: () => null,
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ReferenceLine: () => null,
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SAMPLE_STATS = {
  cpu_percent: 25.0,
  memory: { total: 8192, used: 2048, free: 4096, available: 6144 },
  swap: { total: 1024, used: 128, free: 896, available: 0 },
  disk: { total: '50G', used: '10G', available: '38G', use_percent: 21.0 },
  uptime: 'up 1 day',
  load_average: '0.10, 0.20, 0.30',
};

describe('SystemMonitor get_system_stats overlap guard', () => {
  const originalRequestIdleCallback = window.requestIdleCallback;

  beforeEach(() => {
    vi.useFakeTimers();
    invokeMock.mockReset();
    // Execute requestIdleCallback synchronously in tests so interval ticks
    // deterministically exercise the guarded poll path.
    window.requestIdleCallback = ((cb: IdleRequestCallback) => {
      cb({ didTimeout: false, timeRemaining: () => 50 });
      return 1;
    }) as typeof window.requestIdleCallback;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    window.requestIdleCallback = originalRequestIdleCallback;
  });

  function setupInvokeQueue(statsQueue: Array<() => Promise<typeof SAMPLE_STATS>>) {
    let statsCallIndex = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'get_system_stats') {
        const factory = statsQueue[statsCallIndex++];
        return factory ? factory() : Promise.resolve(SAMPLE_STATS);
      }
      if (cmd === 'get_processes') {
        return Promise.resolve({ success: true, processes: [] });
      }
      if (cmd === 'get_disk_usage') {
        return Promise.resolve({ success: true, disks: [] });
      }
      if (cmd === 'detect_gpu') {
        return Promise.resolve({ available: false, vendor: 'unknown', gpus: [], detection_method: 'none' });
      }
      if (cmd === 'get_network_bandwidth') {
        return Promise.resolve({ success: true, bandwidth: [] });
      }
      if (cmd === 'get_network_latency') {
        return Promise.resolve({ success: true, latency_ms: 10 });
      }
      return Promise.resolve({});
    });
  }

  function statsCallCount(): number {
    return invokeMock.mock.calls.filter(([cmd]) => cmd === 'get_system_stats').length;
  }

  it('does not invoke get_system_stats again while a previous poll is still pending, and resumes after completion', async () => {
    const firstPoll = createDeferred<typeof SAMPLE_STATS>();
    const secondPoll = createDeferred<typeof SAMPLE_STATS>();
    setupInvokeQueue([() => firstPoll.promise, () => secondPoll.promise]);

    render(<SystemMonitor connectionId="conn-slow" active={true} />);

    // Initial poll fired once and is still pending.
    expect(statsCallCount()).toBe(1);

    // Advance across multiple 5000 ms ticks while the first poll is still in flight.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(1);

    await act(async () => {
      vi.advanceTimersByTime(10000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(1);

    // Resolve the first poll; polling should resume on the next 5000 ms tick.
    await act(async () => {
      firstPoll.resolve(SAMPLE_STATS);
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(2);

    // While the second poll is pending, another 5000 ms tick must not overlap.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(2);

    // Resolve the second poll so cleanup is tidy.
    await act(async () => {
      secondPoll.resolve(SAMPLE_STATS);
      await Promise.resolve();
    });
  });

  it('holds the same host guard across hide/show but starts a different host immediately', async () => {
    const oldPoll = createDeferred<typeof SAMPLE_STATS>();
    const newPoll = createDeferred<typeof SAMPLE_STATS>();
    setupInvokeQueue([() => oldPoll.promise, () => newPoll.promise]);
    const view = render(<SystemMonitor connectionId="old" active />);
    view.rerender(<SystemMonitor connectionId="old" active={false} />);
    view.rerender(<SystemMonitor connectionId="old" active />);
    expect(statsCallCount()).toBe(1);

    view.rerender(<SystemMonitor connectionId="new" active />);
    expect(statsCallCount()).toBe(2);
    await act(async () => {
      newPoll.resolve({ ...SAMPLE_STATS, cpu_percent: 79.1 });
    });
    await act(async () => {
      oldPoll.resolve({ ...SAMPLE_STATS, cpu_percent: 83.2 });
    });
    expect(view.queryAllByText('83.2%')).toHaveLength(0);
    expect(view.queryAllByText('79.1%').length).toBeGreaterThan(0);
  });

  it('resumes polling cleanly after an in-flight get_system_stats poll rejects', async () => {
    const firstPoll = createDeferred<typeof SAMPLE_STATS>();
    const secondPoll = createDeferred<typeof SAMPLE_STATS>();
    const thirdPoll = createDeferred<typeof SAMPLE_STATS>();
    setupInvokeQueue([
      () => firstPoll.promise,
      () => secondPoll.promise,
      () => thirdPoll.promise,
    ]);

    render(<SystemMonitor connectionId="conn-err" active={true} />);
    expect(statsCallCount()).toBe(1);

    // Resolve initial poll so subsequent polls come from the 5000 ms interval.
    await act(async () => {
      firstPoll.resolve(SAMPLE_STATS);
      await Promise.resolve();
    });

    // Trigger interval poll #2.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(2);

    // While poll #2 is pending, a tick at +5000 ms must be skipped.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(2);

    // Reject poll #2; the finally block must clear the in-flight guard.
    await act(async () => {
      secondPoll.reject(new Error('SSH channel timeout'));
      await Promise.resolve();
    });

    // Next 5000 ms tick must resume polling cleanly.
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(statsCallCount()).toBe(3);

    await act(async () => {
      thirdPoll.resolve(SAMPLE_STATS);
      await Promise.resolve();
    });
  });
});
