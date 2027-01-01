import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { FileViewerWindow } from '../FileViewerWindow';
import { StatusBar } from '../components/status-bar';
import { TransferQueue } from '../components/transfer-queue';
import { DesktopViewer } from '../components/desktop-viewer';
import { DirectoryTree } from '../components/directory-tree';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { FOCUS_VISIBLE_RING_CLASS } from '../components/ui/utils';
import { resetAnnouncer } from '../lib/live-announcer';
import type { TransferItem } from '../lib/transfer-queue-reducer';

vi.mock('../components/file-editor-view', () => ({
  FileEditorView: ({ fileName }: { fileName: string }) => (
    <div data-testid="mock-file-editor">{fileName}</div>
  ),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn().mockResolvedValue(''),
  writeText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/websocket-endpoint', () => ({
  getWebSocketUrl: vi.fn(() => new Promise(() => {})),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

describe('Accessibility: landmarks, focus rings, ARIA roles, and live announcements', () => {
  beforeEach(() => {
    resetAnnouncer();
    vi.restoreAllMocks();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
  });

  afterEach(() => {
    cleanup();
    resetAnnouncer();
  });

  it('FileViewerWindow wraps FileEditorView in a main landmark', () => {
    render(<FileViewerWindow />);
    const main = screen.getByRole('main');
    expect(main).toBeTruthy();
    expect(main.querySelector('[data-testid="mock-file-editor"]')).toBeTruthy();
  });

  it('StatusBar exposes role="status" and announces connection state transitions politely', () => {
    const { rerender } = render(
      <StatusBar
        activeConnection={{
          name: 'prod-web',
          protocol: 'SSH',
          host: '10.0.0.1',
          status: 'connecting',
        }}
      />,
    );

    // The visible connection label must not duplicate the centralized announcement.
    expect(screen.getByText('prod-web').closest('[aria-live], [role="status"]')).toBeNull();

    rerender(
      <StatusBar
        activeConnection={{
          name: 'prod-web',
          protocol: 'SSH',
          host: '10.0.0.1',
          status: 'connected',
        }}
      />,
    );

    const liveStatus = document.body.querySelector('div.sr-only[role="status"]');
    expect(liveStatus?.textContent).toContain('prod-web');
    expect(liveStatus?.textContent).toContain('Connected');
  });

  it('TransferQueue exposes progressbar, status, alert roles and announces milestones, completions, and failures', () => {
    const dispatch = vi.fn();
    const baseItem: TransferItem = {
      id: 'tx-1',
      fileName: 'backup.tar.gz',
      sourcePath: '/tmp/backup.tar.gz',
      destinationPath: '/remote/backup.tar.gz',
      direction: 'upload',
      status: 'transferring',
      progress: 50,
      bytesTransferred: 512,
      totalBytes: 1024,
      speed: 256,
    };

    const { container, rerender } = render(
      <TransferQueue
        transfers={[baseItem]}
        dispatch={dispatch}
        expanded={true}
        onToggleExpanded={vi.fn()}
      />,
    );

    const progressbar = screen.getByRole('progressbar');
    expect(progressbar.getAttribute('aria-valuenow')).toBe('50');
    expect(progressbar.getAttribute('aria-valuemin')).toBe('0');
    expect(progressbar.getAttribute('aria-valuemax')).toBe('100');

    const politeLive = document.body.querySelector('div.sr-only[role="status"]');
    expect(politeLive?.textContent).toContain('backup.tar.gz');
    expect(politeLive?.textContent).toContain('50%');

    // Transition to completed
    rerender(
      <TransferQueue
        transfers={[{ ...baseItem, status: 'completed', progress: 100 }]}
        dispatch={dispatch}
        expanded={true}
        onToggleExpanded={vi.fn()}
      />,
    );
    expect(politeLive?.textContent).toContain('Transfer completed: backup.tar.gz');

    // Add a failed transfer
    rerender(
      <TransferQueue
        transfers={[
          { ...baseItem, status: 'completed', progress: 100 },
          {
            ...baseItem,
            id: 'tx-2',
            fileName: 'secret.key',
            status: 'failed',
            error: 'Permission denied',
          },
        ]}
        dispatch={dispatch}
        expanded={true}
        onToggleExpanded={vi.fn()}
      />,
    );

    expect(within(container).getByText('Permission denied')).toBeTruthy();
    expect(within(container).queryByRole('alert')).toBeNull();

    const assertiveLive = document.body.querySelector('div.sr-only[role="alert"]');
    expect(assertiveLive?.getAttribute('aria-live')).toBe('assertive');
    expect(assertiveLive?.textContent).toContain('secret.key');
    expect(assertiveLive?.textContent).toContain('Permission denied');
  });

  it('DesktopViewer applies FOCUS_VISIBLE_RING_CLASS, renders loading overlay, and announces each connection transition once', () => {
    const { container, rerender } = render(
      <DesktopViewer
        connectionId="rdp-1"
        connectionName="WinBox"
        host="10.0.0.5"
        protocol="RDP"
        isConnected={true}
      />,
    );

    const focusableWrapper = container.querySelector('[tabindex="0"]');
    expect(focusableWrapper).toBeTruthy();
    for (const token of FOCUS_VISIBLE_RING_CLASS.split(' ')) {
      expect(focusableWrapper?.className).toContain(token);
    }

    expect(within(container).getByText('Connecting to WinBox...')).toBeTruthy();
    expect(within(container).queryByRole('status')).toBeNull();

    const politeLive = document.body.querySelector('div.sr-only[role="status"]');
    expect(politeLive?.textContent).toContain('Connecting to WinBox');

    rerender(
      <DesktopViewer
        connectionId="rdp-1"
        connectionName="WinBox"
        host="10.0.0.5"
        protocol="RDP"
        isConnected={false}
      />,
    );
    expect(politeLive?.textContent).toContain('Desktop Disconnected');
  });

  it('TabsContent applies shared FOCUS_VISIBLE_RING_CLASS', () => {
    render(
      <Tabs defaultValue="tab1">
        <TabsList>
          <TabsTrigger value="tab1">Tab 1</TabsTrigger>
        </TabsList>
        <TabsContent value="tab1">Panel 1</TabsContent>
      </Tabs>,
    );

    const panel = screen.getByRole('tabpanel');
    for (const token of FOCUS_VISIBLE_RING_CLASS.split(' ')) {
      expect(panel.className).toContain(token);
    }
  });

  it('DirectoryTree applies FOCUS_VISIBLE_RING_CLASS and aria-selected on every treeitem', async () => {
    render(
      <DirectoryTree
        loadDirectory={async (path) => (path === '/' ? ['etc', 'var'] : [])}
        currentPath="/"
        onNavigate={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByRole('treeitem').length).toBeGreaterThanOrEqual(3);
    });

    const tree = screen.getByRole('tree', { name: 'Directories' });
    expect(tree.hasAttribute('aria-labelledby')).toBe(true);

    const items = screen.getAllByRole('treeitem');
    for (const item of items) {
      for (const token of FOCUS_VISIBLE_RING_CLASS.split(' ')) {
        expect(item.className).toContain(token);
      }
      expect(['true', 'false']).toContain(item.getAttribute('aria-selected'));
    }
    expect(items[0].getAttribute('aria-selected')).toBe('true');
    expect(items[1].getAttribute('aria-selected')).toBe('false');
  });

  it('globals.css defines a prefers-reduced-motion: reduce media query', () => {
    const css = readFileSync(
      resolve(__dirname, '../styles/globals.css'),
      'utf8',
    );
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('.animate-pulse');
    expect(css).toContain('.fade-in');
    expect(css).toContain('.status-dot.connecting::after');
  });
});
