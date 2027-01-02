import React from 'react';
import i18n from 'i18next';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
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

import { Button } from '../components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { TransferQueue } from '../components/transfer-queue';
import { LogMonitor } from '../components/log-monitor';
import { SystemMonitor } from '../components/system-monitor';
import type { TransferItem } from '../lib/transfer-queue-reducer';

const SAMPLE_TRANSFER: TransferItem = {
  id: 'tr-1',
  fileName: 'archive.tar.gz',
  localPath: '/tmp/archive.tar.gz',
  remotePath: '/srv/archive.tar.gz',
  direction: 'upload',
  status: 'completed',
  progress: 100,
  bytesTransferred: 1024,
  totalBytes: 1024,
  speed: 0,
  startedAt: 1000,
};

describe('Compact primitive variants and monitoring panel controls accessibility', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.invoke.mockReset();
  });

  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('adds 24px xs size variant to Button while preserving default and sm sizes', () => {
    render(
      <div>
        <Button size="xs">Compact</Button>
        <Button size="sm">Small</Button>
        <Button>Default</Button>
      </div>,
    );

    const xsBtn = screen.getByRole('button', { name: 'Compact' });
    const smBtn = screen.getByRole('button', { name: 'Small' });
    const defaultBtn = screen.getByRole('button', { name: 'Default' });

    expect(xsBtn.className).toContain('h-6');
    expect(xsBtn.className).toContain('min-h-6');
    expect(smBtn.className).toContain('h-8');
    expect(defaultBtn.className).toContain('h-9');
  });

  it('adds 24px xs size variant to SelectTrigger while preserving default and sm sizes', () => {
    render(
      <div>
        <Select defaultValue="a">
          <SelectTrigger size="xs" aria-label="Compact select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">A</SelectItem>
          </SelectContent>
        </Select>
        <Select defaultValue="a">
          <SelectTrigger size="sm" aria-label="Small select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">A</SelectItem>
          </SelectContent>
        </Select>
        <Select defaultValue="a">
          <SelectTrigger aria-label="Default select">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="a">A</SelectItem>
          </SelectContent>
        </Select>
      </div>,
    );

    const xsTrigger = screen.getByRole('combobox', { name: 'Compact select' });
    const smTrigger = screen.getByRole('combobox', { name: 'Small select' });
    const defaultTrigger = screen.getByRole('combobox', { name: 'Default select' });

    expect(xsTrigger.getAttribute('data-size')).toBe('xs');
    expect(xsTrigger.className).toContain('data-[size=xs]:h-6');
    expect(xsTrigger.className).toContain('data-[size=xs]:min-h-6');
    expect(smTrigger.getAttribute('data-size')).toBe('sm');
    expect(smTrigger.className).toContain('data-[size=sm]:h-8');
    expect(defaultTrigger.getAttribute('data-size')).toBe('default');
    expect(defaultTrigger.className).toContain('data-[size=default]:h-9');
  });

  it('renders TransferQueue header toggle and Clear button as sibling 24px buttons without nesting', () => {
    const dispatch = vi.fn();
    const onToggleExpanded = vi.fn();

    const { container } = render(
      <TransferQueue
        transfers={[SAMPLE_TRANSFER]}
        dispatch={dispatch}
        expanded={false}
        onToggleExpanded={onToggleExpanded}
      />,
    );

    // Zero nested buttons
    expect(container.querySelectorAll('button button')).toHaveLength(0);

    const toggleBtn = screen.getByRole('button', { name: /Transfers/i });
    const clearBtn = screen.getByRole('button', { name: 'Clear' });

    // Sibling controls in DOM order
    expect(toggleBtn.contains(clearBtn)).toBe(false);
    expect(clearBtn.contains(toggleBtn)).toBe(false);
    expect(toggleBtn.parentElement).toBe(clearBtn.parentElement);

    // Compliant 24px height via Button size="xs" (no h-5 override)
    expect(clearBtn.className).toContain('h-6');
    expect(clearBtn.className).toContain('min-h-6');
    expect(clearBtn.className).not.toContain('h-5');
    expect(clearBtn.getAttribute('type')).toBe('button');
    expect(clearBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    expect(toggleBtn.className).toContain('min-h-6');
    expect(toggleBtn.getAttribute('type')).toBe('button');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');

    // Activating Clear dispatches CLEAR_COMPLETED without toggling the collapsible panel
    fireEvent.click(clearBtn);
    expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_COMPLETED' });
    expect(onToggleExpanded).not.toHaveBeenCalled();

    // Pressing Enter / Space on Clear does not bubble into the collapsible trigger
    fireEvent.keyDown(clearBtn, { key: 'Enter' });
    fireEvent.keyDown(clearBtn, { key: ' ' });
    expect(onToggleExpanded).not.toHaveBeenCalled();

    // Activating the header toggle expands the panel
    fireEvent.click(toggleBtn);
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['en', '3s', '5s', 'Auto-refresh interval: 3s', 'Auto-refresh interval: 5s'],
    ['zh-CN', '3秒', '5秒', '自动刷新间隔：3秒', '自动刷新间隔：5秒'],
  ])('retains the visible interval in the accessible name and exposes scroll lock in %s', async (lang, initialLabel, nextLabel, initialName, nextName) => {
    await i18n.changeLanguage(lang);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'discover_log_sources') {
        return {
          success: true,
          sources: [
            {
              id: 'file:/var/log/syslog',
              name: 'syslog',
              path: '/var/log/syslog',
              source_type: 'file',
            },
          ],
        };
      }
      if (command === 'read_log') {
        return { success: true, output: 'INFO started\n' };
      }
      return { success: true, output: '' };
    });

    render(
      <LogMonitor
        connectionId="conn-log"
        externalLogPath="/var/log/syslog"
        externalLogPathKey={1}
      />,
    );

    // Scroll-lock control uses IconToggle with 24x24px target, aria-label, and aria-pressed
    const scrollLockBtn = screen.getByRole('button', { name: i18n.t('logMonitor.a11y.toggleScrollLock') });
    expect(scrollLockBtn.getAttribute('type')).toBe('button');
    expect(scrollLockBtn.getAttribute('aria-pressed')).toBe('true');
    expect(scrollLockBtn.className).toContain('min-h-6');
    expect(scrollLockBtn.className).toContain('min-w-6');
    expect(scrollLockBtn.className).toContain('h-6');
    expect(scrollLockBtn.className).toContain('w-6');
    expect(scrollLockBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(scrollLockBtn);
    expect(scrollLockBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(scrollLockBtn);
    expect(scrollLockBtn.getAttribute('aria-pressed')).toBe('true');

    // Enable live tail to reveal the refresh-interval PopoverTrigger
    const liveTailBtn = await screen.findByRole('button', { name: i18n.t('logMonitor.liveTail') });
    await waitFor(() => {
      expect((liveTailBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(liveTailBtn);

    const intervalTrigger = await screen.findByRole('button', {
      name: initialName,
    });
    expect(intervalTrigger.textContent?.trim()).toBe(initialLabel);
    expect(intervalTrigger.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    // Changing the interval updates the accessible name dynamically
    fireEvent.click(intervalTrigger);
    const fiveSecOption = await screen.findByRole('button', { name: nextLabel });
    fireEvent.click(fiveSecOption);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: nextName }).textContent?.trim(),
      ).toBe(nextLabel);
    });
  });

  it('renders SystemMonitor GPU and network interface SelectTriggers at 24px size xs with accessible names', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_system_stats') {
        return {
          cpu_percent: 12.5,
          memory: { total: 8192, used: 2048, free: 4096, available: 6144 },
          swap: { total: 1024, used: 0, free: 1024, available: 1024 },
          disk: { total: '50G', used: '10G', available: '40G', use_percent: 20 },
          uptime: 'up 2 days',
          load_average: '0.10, 0.20, 0.30',
        };
      }
      if (cmd === 'get_processes') {
        return { success: true, processes: [] };
      }
      if (cmd === 'get_disk_usage') {
        return { success: true, disks: [] };
      }
      if (cmd === 'detect_gpu') {
        return {
          available: true,
          vendor: 'nvidia',
          detection_method: 'nvidia-smi',
          gpus: [
            { index: 0, name: 'RTX 4090', memory_total_mb: 24576 },
            { index: 1, name: 'RTX 4090', memory_total_mb: 24576 },
          ],
        };
      }
      if (cmd === 'get_gpu_stats') {
        return { success: true, gpus: [] };
      }
      if (cmd === 'get_network_bandwidth') {
        return {
          success: true,
          bandwidth: [
            { interface: 'eth0', rx_bytes_per_sec: 1024, tx_bytes_per_sec: 512 },
            { interface: 'wlan0', rx_bytes_per_sec: 0, tx_bytes_per_sec: 0 },
          ],
        };
      }
      if (cmd === 'get_network_latency') {
        return { success: true, latency_ms: 8 };
      }
      return {};
    });

    render(<SystemMonitor connectionId="conn-sys" active />);

    const gpuTrigger = await screen.findByRole('combobox', { name: 'Select GPU' });
    const netTrigger = await screen.findByRole('combobox', { name: 'Select network interface' });

    for (const trigger of [gpuTrigger, netTrigger]) {
      expect(trigger.getAttribute('data-size')).toBe('xs');
      expect(trigger.className).toContain('data-[size=xs]:h-6');
      expect(trigger.className).toContain('data-[size=xs]:min-h-6');
      expect(trigger.className).not.toContain('h-[18px]');
    }
  });
});
