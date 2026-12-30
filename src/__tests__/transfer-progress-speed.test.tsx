import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransferItem } from '@/lib/transfer-queue-reducer';
import { IntegratedFileBrowser } from '@/components/integrated-file-browser';
import { FileBrowserView } from '@/components/file-browser-view';

type ProgressPayload = {
  connection_id: string;
  transfer_id?: string | null;
  bytes: number;
};

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  open: vi.fn(),
  listen: vi.fn(),
  latestTransfers: [] as TransferItem[],
  progressListeners: [] as Array<(event: { payload: ProgressPayload }) => void>,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: mocks.open,
  save: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/lib/async-retry', () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock('@/lib/use-webview-file-drop', () => ({
  useWebviewFileDrop: () => ({ isDragging: false }),
}));

vi.mock('@/components/directory-tree', () => ({
  DirectoryTree: () => <div data-testid="directory-tree" />,
}));

vi.mock('@/components/file-panel', () => ({
  FilePanel: React.forwardRef((_props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) => {
    React.useImperativeHandle(ref, () => ({
      refresh: vi.fn(),
      getCurrentPath: () => '/',
      getSelectedEntries: () => [],
    }));
    return <div data-testid="file-panel" />;
  }),
}));

vi.mock('@/components/transfer-controls', () => ({
  TransferControls: () => <div data-testid="transfer-controls" />,
}));

vi.mock('@/components/transfer-queue', () => ({
  TransferQueue: ({ transfers }: { transfers: TransferItem[] }) => {
    mocks.latestTransfers = transfers;
    return <div data-testid="transfer-queue">{transfers.length}</div>;
  },
}));

vi.mock('@/components/directory-transfer-dialog', () => ({
  DirectoryTransferDialog: () => null,
}));

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuSeparator: () => <hr />,
}));

vi.mock('@/components/ui/resizable', () => ({
  ResizableHandle: () => <div data-testid="resize-handle" />,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function emitProgress(payload: ProgressPayload) {
  act(() => {
    for (const cb of mocks.progressListeners) {
      cb({ payload });
    }
  });
}

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.open.mockReset();
  mocks.listen.mockReset();
  mocks.latestTransfers = [];
  mocks.progressListeners = [];

  mocks.listen.mockImplementation(
    async (eventName: string, handler: (event: { payload: ProgressPayload }) => void) => {
      if (eventName === 'transfer-progress') {
        mocks.progressListeners.push(handler);
      }
      return () => {
        mocks.progressListeners = mocks.progressListeners.filter((h) => h !== handler);
      };
    },
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Transfer progress speed window guard', () => {
  it('IntegratedFileBrowser preserves progressStateRef baseline across <50ms events and computes non-zero speed', async () => {
    let nowMs = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    let capturedTransferId: string | undefined;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'upload_remote_file') {
        capturedTransferId = args?.transferId as string | undefined;
        // Keep transfer in-flight while we emit progress events.
        return new Promise(() => {});
      }
      return Promise.resolve([]);
    });
    mocks.open.mockResolvedValue(['/tmp/large-file.bin']);

    render(
      <IntegratedFileBrowser
        connectionId="conn-integrated"
        isConnected={true}
        onClose={() => {}}
      />,
    );

    await waitFor(() => {
      expect(mocks.progressListeners.length).toBeGreaterThan(0);
    });

    // Click the Upload Files toolbar button to enqueue a transfer.
    const uploadButton = screen.getByTitle(/upload files/i);
    fireEvent.click(uploadButton);

    await waitFor(() => {
      expect(capturedTransferId).toBeDefined();
      expect(mocks.latestTransfers.length).toBe(1);
    });

    const transferId = capturedTransferId!;
    const CHUNK = 32 * 1024;

    // t = 0 ms: first sample establishes the baseline (bytes = 32 KiB, speed still 0).
    emitProgress({ connection_id: 'conn-integrated', transfer_id: transferId, bytes: CHUNK });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    // t = 20 ms (< 50 ms): must NOT overwrite the t=0 baseline.
    nowMs += 20;
    emitProgress({ connection_id: 'conn-integrated', transfer_id: transferId, bytes: CHUNK * 2 });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    // t = 40 ms (< 50 ms): still within 50 ms of t=0 baseline.
    nowMs += 20;
    emitProgress({ connection_id: 'conn-integrated', transfer_id: transferId, bytes: CHUNK * 3 });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    // t = 60 ms (> 50 ms since t=0 baseline): computes speed from (4 - 1) chunks / 0.06 s.
    nowMs += 20;
    emitProgress({ connection_id: 'conn-integrated', transfer_id: transferId, bytes: CHUNK * 4 });
    const expectedSpeed = (CHUNK * 3) / 0.06;
    expect(mocks.latestTransfers[0].speed).toBeGreaterThan(0);
    expect(mocks.latestTransfers[0].speed).toBeCloseTo(expectedSpeed, 2);
  });

  it('FileBrowserView preserves progressStateRef baseline across <50ms events and computes non-zero speed', async () => {
    let nowMs = 20_000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    let capturedTransferId: string | undefined;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'upload_remote_file') {
        capturedTransferId = args?.transferId as string | undefined;
        return new Promise(() => {});
      }
      return Promise.resolve([]);
    });

    render(
      <FileBrowserView
        connectionId="conn-standalone"
        protocol="SFTP"
        host="example.com"
        username="user"
        isConnected={true}
      />,
    );

    await waitFor(() => {
      expect(mocks.progressListeners.length).toBeGreaterThan(0);
    });

    // Enqueue a file transfer via the drop-transfer custom event.
    act(() => {
      document.dispatchEvent(
        new CustomEvent('rshell-drop-transfer', {
          detail: {
            targetMode: 'remote',
            targetPath: '/remote',
            sourcePath: '/local',
            files: [{ name: 'archive.tar', file_type: 'File', size: 10 * 1024 * 1024 }],
          },
        }),
      );
    });

    await waitFor(() => {
      expect(capturedTransferId).toBeDefined();
      expect(mocks.latestTransfers.length).toBe(1);
    });

    const transferId = capturedTransferId!;
    const CHUNK = 32 * 1024;

    // t = 0 ms: first sample establishes the baseline.
    emitProgress({ connection_id: 'conn-standalone', transfer_id: transferId, bytes: CHUNK });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    // t = 20 ms & t = 40 ms: rapid events (< 50 ms) preserve the t=0 baseline.
    nowMs += 20;
    emitProgress({ connection_id: 'conn-standalone', transfer_id: transferId, bytes: CHUNK * 2 });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    nowMs += 20;
    emitProgress({ connection_id: 'conn-standalone', transfer_id: transferId, bytes: CHUNK * 3 });
    expect(mocks.latestTransfers[0].speed).toBe(0);

    // t = 60 ms (> 50 ms since t=0): computes non-zero speed across the preserved baseline.
    nowMs += 20;
    emitProgress({ connection_id: 'conn-standalone', transfer_id: transferId, bytes: CHUNK * 4 });
    const expectedSpeed = (CHUNK * 3) / 0.06;
    expect(mocks.latestTransfers[0].speed).toBeGreaterThan(0);
    expect(mocks.latestTransfers[0].speed).toBeCloseTo(expectedSpeed, 2);
  });
});
