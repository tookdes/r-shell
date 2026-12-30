import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LogMonitor } from '../components/log-monitor';

const invoke = vi.hoisted(() => vi.fn(async (name: string, _args: unknown) =>
  name === 'discover_log_sources' ? { success: true, sources: [] } : { success: true, output: 'ok' }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
afterEach(() => { cleanup(); invoke.mockClear(); });

it('restores a custom log only on its owning host and never reads it while hidden', async () => {
  const { rerender } = render(<LogMonitor connectionId="A" externalLogPath="/a.log" externalLogPathKey={1} />);
  const reads = () => invoke.mock.calls.filter(([name]) => name === 'read_log');
  await waitFor(() => expect(reads().length).toBeGreaterThan(0));
  rerender(<LogMonitor connectionId="B" active={false} />);
  const before = reads().length;
  rerender(<LogMonitor connectionId="A" active={false} />);
  expect(reads()).toHaveLength(before);
  rerender(<LogMonitor connectionId="A" />);
  await waitFor(() => expect(reads().length).toBeGreaterThan(before));
  expect(reads().every(([, args]) => (args as { connectionId: string }).connectionId === 'A')).toBe(true);
});
