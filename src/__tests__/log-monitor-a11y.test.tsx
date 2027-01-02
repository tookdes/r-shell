import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAnnouncer } from '../lib/live-announcer';
import { LogMonitor } from '../components/log-monitor';

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

describe('LogMonitor status announcements', () => {
  beforeEach(() => {
    resetAnnouncer();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    invokeMock.mockReset();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    resetAnnouncer();
  });

  it('announces loading state and debounced filter counts / empty states on user filter changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

    const sampleLog = [
      '2026-01-01 00:00:01 ERROR Database connection failed',
      '2026-01-01 00:00:02 WARN Retrying connection',
      '2026-01-01 00:00:03 INFO Connected successfully',
    ].join('\n');

    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'discover_log_sources') {
        return { success: true, sources: [] };
      }
      if (command === 'read_log') {
        return { success: true, output: sampleLog };
      }
      return undefined;
    });

    render(<LogMonitor connectionId="conn-1" externalLogPath="/var/log/app.log" externalLogPathKey={1} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Loading state was announced politely
    const statusRegion = document.querySelector('[role="status"]');
    expect(statusRegion?.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion?.textContent).toBe('Loading logs…');

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' });

    // Rapid typing should be debounced into a single announcement
    fireEvent.change(searchInput, { target: { value: 'D' } });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.change(searchInput, { target: { value: 'Database' } });

    // Still debouncing — text hasn't updated yet
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Loading logs…');

    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Showing 1 of 3 lines');

    // Non-matching filter announces empty filtered state
    fireEvent.change(searchInput, { target: { value: 'no-such-term' } });
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      'No matching lines with current filters',
    );

    // Clearing search and toggling a level filter chip announces filtered count
    fireEvent.change(searchInput, { target: { value: '' } });
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('3 lines');

    const errChip = screen.getByRole('button', { name: 'E' });
    fireEvent.click(errChip);
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(document.querySelector('[role="status"]')?.textContent).toBe('Showing 1 of 3 lines');
  });

  it.each([true, false])('announces an empty log only when the read succeeded (%s)', async (ok) => {
    let finish: ((value: object) => void) | undefined;
    invokeMock.mockImplementation((command: string) => command === 'read_log'
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve({ success: true, sources: [] }));
    render(<LogMonitor active connectionId="conn-1" externalLogPath="/var/log/test.log" externalLogPathKey={1} />);
    await act(async () => { await Promise.resolve(); });
    expect(finish).toBeDefined();
    await act(async () => { finish?.(ok ? { success: true, output: '' } : { success: false, error: 'denied' }); });
    expect(document.querySelector('[role="status"]')?.textContent).toBe(ok ? 'No log content' : 'Loading logs…');
  });

  it('does not announce an old filter after leaving the log panel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    invokeMock.mockImplementation(async (command: string) => command === 'read_log'
      ? { success: true, output: 'first line\nsecond line' }
      : { success: true, sources: [] });
    const panel = (active: boolean) => <LogMonitor active={active} connectionId="conn-1"
      externalLogPath="/var/log/app.log" externalLogPathKey={1} />;
    const { rerender } = render(panel(true));
    await act(async () => { await Promise.resolve(); });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search logs' }), { target: { value: 'first' } });
    rerender(panel(false));
    const previous = document.querySelector('[role="status"]')?.textContent;
    act(() => { vi.advanceTimersByTime(350); });
    expect(document.querySelector('[role="status"]')?.textContent).toBe(previous);
  });

  it('does not spam announcements during autoRefresh background ticks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });

    let tick = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'discover_log_sources') {
        return { success: true, sources: [] };
      }
      if (command === 'read_log') {
        tick += 1;
        return {
          success: true,
          output: Array.from({ length: tick }, (_, i) => `2026-01-01 00:00:0${i} INFO line ${i}`).join('\n'),
        };
      }
      return undefined;
    });

    render(<LogMonitor connectionId="conn-1" externalLogPath="/var/log/live.log" externalLogPathKey={1} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Clear region text after initial load so we can detect any unwanted auto-refresh announcements
    const statusRegion = document.querySelector('[role="status"]');
    if (statusRegion) statusRegion.textContent = '';

    // Enable live tail (autoRefresh, default interval 3s)
    const liveTailBtn = screen.getByRole('button', { name: 'Live tail' });
    fireEvent.click(liveTailBtn);

    // Advance through two auto-refresh ticks
    await act(async () => {
      vi.advanceTimersByTime(6500);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(tick).toBeGreaterThanOrEqual(2);
    expect(document.querySelector('[role="status"]')?.textContent).toBe('');
  });
});
