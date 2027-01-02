import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Progress } from '../components/ui/progress';
import { AccessibleChartFrame } from '../components/ui/accessible-chart-frame';
import { SystemMonitor } from '../components/system-monitor';
import { DirectoryTransferDialog } from '../components/directory-transfer-dialog';
import { SyncDialog } from '../components/sync-dialog';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/lib/async-retry', () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock('recharts', () => {
  const ContainerStub = ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="recharts-stub">{children}</div>
  );
  const ChartStub = ({ children }: { children?: React.ReactNode }) => (
    <svg data-testid="recharts-svg">{children}</svg>
  );
  return {
    ResponsiveContainer: ContainerStub,
    LineChart: ChartStub,
    AreaChart: ChartStub,
    Line: () => null,
    Area: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
    ReferenceLine: () => null,
  };
});

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// Compile-time type checks ensuring accessible names are mandatory.
function _typeCheckProgressRequiresAccessibleName() {
  // @ts-expect-error Progress requires aria-label or aria-labelledby
  const _missingLabel = <Progress value={42} />;
  const _withAriaLabel = <Progress value={42} aria-label="CPU" />;
  const _withAriaLabelledBy = <Progress value={42} aria-labelledby="cpu-label" />;
  return [_missingLabel, _withAriaLabel, _withAriaLabelledBy];
}

function _typeCheckChartFrameRequiresAccessibleName() {
  const _missingLabel = (
    // @ts-expect-error AccessibleChartFrame requires aria-label or aria-labelledby
    <AccessibleChartFrame summary="Summary">
      <div />
    </AccessibleChartFrame>
  );
  const _withAriaLabel = (
    <AccessibleChartFrame aria-label="Network chart" summary="Summary">
      <div />
    </AccessibleChartFrame>
  );
  return [_missingLabel, _withAriaLabel];
}
void _typeCheckProgressRequiresAccessibleName;
void _typeCheckChartFrameRequiresAccessibleName;

describe('Progress primitive accessibility', () => {
  afterEach(cleanup);

  it('forwards value to ProgressPrimitive.Root and exposes ARIA progressbar semantics', () => {
    render(<Progress value={42} aria-label="CPU" />);

    const bar = screen.getByRole('progressbar', { name: 'CPU' });
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-label')).toBe('CPU');
    expect(bar.getAttribute('data-state')).toBe('loading');
  });

  it('uses the same finite maximum for the visible and accessible progress', () => {
    render(<Progress value={50} max={Infinity} aria-label="CPU" />);
    const bar = screen.getByRole('progressbar', { name: 'CPU' });
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuetext')).toBe('50%');
    expect((bar.querySelector('[data-slot="progress-indicator"]') as HTMLElement).style.transform).toBe('translateX(-50%)');
  });

  it('supports aria-labelledby, complete state, indeterminate state, and clamping', () => {
    const { rerender } = render(
      <>
        <span id="mem-heading">Memory</span>
        <Progress value={100} aria-labelledby="mem-heading" />
      </>,
    );

    const bar = screen.getByRole('progressbar', { name: 'Memory' });
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(bar.getAttribute('data-state')).toBe('complete');

    rerender(
      <>
        <span id="mem-heading">Memory</span>
        <Progress value={145} aria-labelledby="mem-heading" />
      </>,
    );
    expect(bar.getAttribute('aria-valuenow')).toBe('100');

    rerender(
      <>
        <span id="mem-heading">Memory</span>
        <Progress value={null} aria-labelledby="mem-heading" />
      </>,
    );
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.getAttribute('data-state')).toBe('indeterminate');
  });
});

describe('AccessibleChartFrame accessibility', () => {
  afterEach(cleanup);

  it('renders role="img", accessible name, sr-only summary via aria-describedby, and hides inner canvas from AT', () => {
    const { rerender } = render(
      <AccessibleChartFrame
        aria-label="Network Latency"
        summary="Current 15 ms, range 10–25 ms, average 16 ms"
        className="h-24"
      >
        <svg data-testid="chart-svg" />
      </AccessibleChartFrame>,
    );

    const frame = screen.getByRole('img', { name: 'Network Latency' });
    expect(frame.getAttribute('aria-live')).toBeNull();

    const describedById = frame.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const summaryEl = document.getElementById(describedById!);
    expect(summaryEl).toBeTruthy();
    expect(summaryEl?.className).toContain('sr-only');
    expect(summaryEl?.textContent).toBe('Current 15 ms, range 10–25 ms, average 16 ms');

    const canvasWrapper = frame.querySelector('[data-slot="accessible-chart-canvas"]');
    expect(canvasWrapper?.getAttribute('aria-hidden')).toBe('true');

    rerender(
      <AccessibleChartFrame
        aria-label="Network Latency"
        summary="Current 28 ms, range 10–28 ms, average 19 ms"
        className="h-24"
      >
        <svg data-testid="chart-svg" />
      </AccessibleChartFrame>,
    );
    expect(summaryEl?.textContent).toBe('Current 28 ms, range 10–28 ms, average 19 ms');
  });

  it('supports aria-labelledby and preserves custom aria-describedby tokens', () => {
    render(
      <>
        <h3 id="chart-title">GPU History</h3>
        <p id="extra-desc">Updated every 3 seconds</p>
        <AccessibleChartFrame
          aria-labelledby="chart-title"
          aria-describedby="extra-desc"
          summary="GPU 0: 50.0%"
        >
          <svg />
        </AccessibleChartFrame>
      </>,
    );

    const frame = screen.getByRole('img', { name: 'GPU History' });
    const ids = (frame.getAttribute('aria-describedby') || '').split(/\s+/);
    expect(ids).toContain('extra-desc');
    expect(ids.length).toBe(2);
  });
});

describe('SystemMonitor progress bars and charts accessibility', () => {
  const originalRequestIdleCallback = window.requestIdleCallback;

  beforeEach(() => {
    mocks.invoke.mockReset();
    window.requestIdleCallback = ((cb: IdleRequestCallback) => {
      cb({ didTimeout: false, timeRemaining: () => 50 });
      return 1;
    }) as typeof window.requestIdleCallback;
  });

  afterEach(() => {
    cleanup();
    window.requestIdleCallback = originalRequestIdleCallback;
  });

  it.each([68, null])('exposes bars and available charts for GPU temperature %s', async (temperature) => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_system_stats') {
        return {
          cpu_percent: 37.5,
          memory: { total: 16384, used: 8192, free: 4096, available: 8192 },
          swap: { total: 2048, used: 512, free: 1536, available: 0 },
          disk: { total: '100G', used: '40G', available: '60G', use_percent: 40 },
          uptime: 'up 2 days',
          load_average: '0.50, 0.40, 0.30',
        };
      }
      if (cmd === 'get_processes') return { success: true, processes: [] };
      if (cmd === 'get_disk_usage') return { success: true, disks: [] };
      if (cmd === 'detect_gpu') {
        return {
          available: true,
          vendor: 'nvidia',
          gpus: [{ index: 0, name: 'RTX 4090', vendor: 'nvidia', cuda_version: '12.4' }],
          detection_method: 'nvidia-smi',
        };
      }
      if (cmd === 'get_gpu_stats') {
        return {
          success: true,
          gpus: [
            {
              index: 0,
              name: 'RTX 4090',
              vendor: 'nvidia',
              utilization: 64,
              memory_used: 12000,
              memory_total: 24000,
              memory_percent: 50,
              temperature,
              power_draw: 220,
              power_limit: 450,
            },
          ],
        };
      }
      if (cmd === 'get_network_bandwidth') {
        return {
          success: true,
          bandwidth: [{ interface: 'eth0', rx_bytes_per_sec: 204800, tx_bytes_per_sec: 51200 }],
        };
      }
      if (cmd === 'get_network_latency') {
        return { success: true, latency_ms: 24 };
      }
      return {};
    });

    render(<SystemMonitor connectionId="conn-single-gpu" active={true} />);

    await waitFor(() => {
      expect(screen.getByRole('progressbar', { name: 'CPU' }).getAttribute('aria-valuenow')).toBe('37.5');
    });

    expect(screen.getByRole('progressbar', { name: 'Memory' }).getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByRole('progressbar', { name: 'Swap' }).getAttribute('aria-valuenow')).toBe('25');

    await waitFor(() => {
      expect(screen.getByRole('progressbar', { name: 'GPU' }).getAttribute('aria-valuenow')).toBe('64');
      expect(screen.getByRole('progressbar', { name: 'VRAM' }).getAttribute('aria-valuenow')).toBe('50');
    });

    // Single-GPU usage history, temperature history, network usage history, and network latency charts
    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'GPU 0 usage history' })).toBeTruthy();
      if (temperature !== null) expect(screen.getByRole('img', { name: 'GPU 0 temperature history' })).toBeTruthy();
      expect(screen.getByRole('img', { name: 'Network usage history' })).toBeTruthy();
      expect(screen.getByRole('img', { name: 'Network Latency' })).toBeTruthy();
    });

    const gpuUsageChart = screen.getByRole('img', { name: 'GPU 0 usage history' });
    const gpuTempChart = screen.queryByRole('img', { name: 'GPU 0 temperature history' });
    const networkChart = screen.getByRole('img', { name: 'Network usage history' });
    const latencyChart = screen.getByRole('img', { name: 'Network Latency' });

    for (const chart of [gpuUsageChart, ...(gpuTempChart ? [gpuTempChart] : []), networkChart, latencyChart]) {
      expect(chart.getAttribute('aria-live')).toBeNull();
      const canvas = chart.querySelector('[data-slot="accessible-chart-canvas"]');
      expect(canvas?.getAttribute('aria-hidden')).toBe('true');
      const descId = chart.getAttribute('aria-describedby');
      expect(descId).toBeTruthy();
      expect(document.getElementById(descId!)?.textContent?.trim().length).toBeGreaterThan(0);
    }

    expect(document.getElementById(gpuUsageChart.getAttribute('aria-describedby')!)?.textContent).toContain('64.0%');
    if (temperature === null) {
      expect(gpuTempChart).toBeNull();
    } else {
      expect(document.getElementById(gpuTempChart!.getAttribute('aria-describedby')!)?.textContent).toContain('68°C');
    }
    expect(document.getElementById(latencyChart.getAttribute('aria-describedby')!)?.textContent).toContain('24 ms');
  });

  it('exposes distinct GPU-indexed labels and combined chart summary in multi-GPU all view', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_system_stats') {
        return {
          cpu_percent: 15,
          memory: { total: 16384, used: 4096, free: 12288, available: 12288 },
          swap: { total: 0, used: 0, free: 0, available: 0 },
          disk: { total: '100G', used: '20G', available: '80G', use_percent: 20 },
          uptime: 'up 1 day',
          load_average: '0.10, 0.10, 0.10',
        };
      }
      if (cmd === 'get_processes') return { success: true, processes: [] };
      if (cmd === 'get_disk_usage') return { success: true, disks: [] };
      if (cmd === 'detect_gpu') {
        return {
          available: true,
          vendor: 'nvidia',
          gpus: [
            { index: 0, name: 'RTX 4090', vendor: 'nvidia' },
            { index: 1, name: 'RTX 4090', vendor: 'nvidia' },
          ],
          detection_method: 'nvidia-smi',
        };
      }
      if (cmd === 'get_gpu_stats') {
        return {
          success: true,
          gpus: [
            {
              index: 0,
              name: 'RTX 4090',
              vendor: 'nvidia',
              utilization: 80,
              memory_used: 16000,
              memory_total: 24000,
              memory_percent: 66,
              temperature: 72,
            },
            {
              index: 1,
              name: 'RTX 4090',
              vendor: 'nvidia',
              utilization: 25,
              memory_used: 6000,
              memory_total: 24000,
              memory_percent: 25,
              temperature: 55,
            },
          ],
        };
      }
      if (cmd === 'get_network_bandwidth') return { success: true, bandwidth: [] };
      if (cmd === 'get_network_latency') return { success: true, latency_ms: 12 };
      return {};
    });

    render(<SystemMonitor connectionId="conn-multi-gpu" active={true} />);

    await waitFor(() => {
      expect(screen.getByRole('progressbar', { name: 'GPU 0 utilization' }).getAttribute('aria-valuenow')).toBe('80');
      expect(screen.getByRole('progressbar', { name: 'GPU 0 VRAM' }).getAttribute('aria-valuenow')).toBe('66');
      expect(screen.getByRole('progressbar', { name: 'GPU 1 utilization' }).getAttribute('aria-valuenow')).toBe('25');
      expect(screen.getByRole('progressbar', { name: 'GPU 1 VRAM' }).getAttribute('aria-valuenow')).toBe('25');
    });

    const combinedChart = await screen.findByRole('img', { name: 'Combined Usage History' });
    expect(combinedChart.getAttribute('aria-live')).toBeNull();
    expect(
      combinedChart.querySelector('[data-slot="accessible-chart-canvas"]')?.getAttribute('aria-hidden'),
    ).toBe('true');

    const summaryText = document.getElementById(combinedChart.getAttribute('aria-describedby')!)?.textContent;
    expect(summaryText).toContain('GPU 0: 80.0%');
    expect(summaryText).toContain('GPU 1: 25.0%');
  });
});

describe('DirectoryTransferDialog and SyncDialog progress bar accessibility', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
  });

  afterEach(cleanup);

  it('exposes accessible name and numeric value on DirectoryTransferDialog progress bar', async () => {
    let resolveDownload!: (value: { success: boolean; bytes_transferred: number }) => void;
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'list_remote_files_recursive') {
        return Promise.resolve([
          { relative_path: 'a.bin', name: 'a.bin', size: 100, modified: null, file_type: 'File' },
          { relative_path: 'b.bin', name: 'b.bin', size: 100, modified: null, file_type: 'File' },
        ]);
      }
      if (cmd === 'create_local_directory_confined') {
        return Promise.resolve(undefined);
      }
      if (cmd === 'download_remote_file_confined') {
        return new Promise((resolve) => {
          resolveDownload = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    render(
      <DirectoryTransferDialog
        open
        onOpenChange={() => {}}
        direction="download"
        connectionId="conn-1"
        sourcePath="/srv/data"
        destPath="/tmp/out"
        onComplete={() => {}}
      />,
    );

    const progressBar = await screen.findByRole('progressbar', { name: 'a.bin' });
    expect(progressBar.getAttribute('aria-valuenow')).toBe('0');
    expect(progressBar.getAttribute('aria-valuemin')).toBe('0');
    expect(progressBar.getAttribute('aria-valuemax')).toBe('100');

    await act(async () => {
      resolveDownload({ success: true, bytes_transferred: 100 });
    });

    const secondBar = await screen.findByRole('progressbar', { name: 'b.bin' });
    expect(secondBar.getAttribute('aria-valuenow')).toBe('50');

    await act(async () => {
      resolveDownload({ success: true, bytes_transferred: 100 });
    });
  });

  it('exposes accessible name and numeric value on SyncDialog progress bar', async () => {
    let resolveList!: (value: unknown[]) => void;
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'list_local_files_recursive') {
        return new Promise((resolve) => {
          resolveList = resolve;
        });
      }
      if (cmd === 'list_remote_files_recursive') {
        return Promise.resolve([]);
      }
      return Promise.resolve(undefined);
    });

    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-1"
        localPath="/tmp/local"
        remotePath="/srv/remote"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));

    const progressBar = await screen.findByRole('progressbar', { name: 'Comparing directories…' });
    expect(progressBar.getAttribute('aria-valuenow')).toBe('0');
    expect(progressBar.getAttribute('aria-valuemin')).toBe('0');
    expect(progressBar.getAttribute('aria-valuemax')).toBe('100');

    await act(async () => {
      resolveList([]);
    });
  });
});
