import React, { Profiler } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';
import { FilePanel } from '../components/file-panel';
import type { FileEntry } from '../lib/file-entry-types';
import * as fileSorting from '../lib/file-sorting';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  writeText: vi.fn().mockResolvedValue(undefined),
  onOpenChangeCallback: null as ((open: boolean) => void) | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  writeText: mocks.writeText,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('../lib/async-retry', () => ({
  CancelledError: class CancelledError extends Error {},
  withRetry: (operation: () => Promise<unknown>) => operation(),
}));

vi.mock('../components/directory-tree', () => ({
  DirectoryTree: () => <div data-testid="directory-tree" />,
}));

vi.mock('../components/transfer-queue', () => ({
  TransferQueue: () => null,
}));

vi.mock('../components/ui/context-menu', () => ({
  ContextMenu: ({
    children,
    onOpenChange,
  }: {
    children: React.ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) => {
    mocks.onOpenChangeCallback = onOpenChange ?? null;
    return <div data-testid="ctx-root">{children}</div>;
  },
  ContextMenuContent: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="ctx-content" className={className}>
      {children}
    </div>
  ),
  ContextMenuItem: ({
    children,
    onClick,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSeparator: () => <hr />,
}));

vi.mock('../components/ui/resizable', () => ({
  ResizableHandle: () => <div data-testid="resize-handle" />,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.writeText.mockReset();
  mocks.writeText.mockResolvedValue(undefined);
  mocks.onOpenChangeCallback = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

function buildRemoteFixtures(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: i < 20 ? `dir_${String(i).padStart(4, '0')}` : `file_${String(i).padStart(4, '0')}.txt`,
    size: i < 20 ? 0 : (i + 1) * 128,
    modified: `2026-01-${String((i % 28) + 1).padStart(2, '0')} 12:00:00`,
    permissions: i < 20 ? 'drwxr-xr-x' : '-rw-r--r--',
    file_type: i < 20 ? 'Directory' : 'File',
  }));
}

function buildFilePanelEntries(count: number): FileEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    name: i < 20 ? `folder_${String(i).padStart(4, '0')}` : `item_${String(i).padStart(4, '0')}.log`,
    size: i < 20 ? 0 : (i + 1) * 256,
    modified: `2026-02-${String((i % 28) + 1).padStart(2, '0')} 08:30:00`,
    permissions: i < 20 ? 'drwxr-xr-x' : '-rw-r--r--',
    file_type: i < 20 ? 'Directory' : 'File',
  }));
}

describe('file-sorting helpers', () => {
  it('pins ".." at top, keeps directories before files, and sorts all IntegratedFileBrowser fields', () => {
    const items: fileSorting.IntegratedSortableFile[] = [
      { name: 'zeta.txt', type: 'file', size: 100, modified: new Date('2026-01-03T00:00:00Z'), permissions: '-rw-r--r--', owner: 'bob' },
      { name: 'Alpha.txt', type: 'file', size: 500, modified: new Date('2026-01-01T00:00:00Z'), permissions: '-rwxr-xr-x', owner: 'alice' },
      { name: '..', type: 'directory', size: 0, modified: new Date('2026-01-05T00:00:00Z'), permissions: 'drwxr-xr-x', owner: 'root' },
      { name: 'docs', type: 'directory', size: 0, modified: new Date('2026-01-02T00:00:00Z'), permissions: 'drwxr-xr-x', owner: 'root' },
      { name: 'Assets', type: 'directory', size: 0, modified: new Date('2026-01-04T00:00:00Z'), permissions: 'drwx------', owner: 'carol' },
    ];

    expect(fileSorting.sortIntegratedFiles(items, 'name', 'asc').map((f) => f.name)).toEqual([
      '..',
      'Assets',
      'docs',
      'Alpha.txt',
      'zeta.txt',
    ]);

    expect(fileSorting.sortIntegratedFiles(items, 'name', 'desc').map((f) => f.name)).toEqual([
      '..',
      'docs',
      'Assets',
      'zeta.txt',
      'Alpha.txt',
    ]);

    expect(fileSorting.sortIntegratedFiles(items, 'size', 'asc').map((f) => f.name)).toEqual([
      '..',
      'docs',
      'Assets',
      'zeta.txt',
      'Alpha.txt',
    ]);

    expect(fileSorting.sortIntegratedFiles(items, 'modified', 'desc').map((f) => f.name)).toEqual([
      '..',
      'Assets',
      'docs',
      'zeta.txt',
      'Alpha.txt',
    ]);

    expect(fileSorting.sortIntegratedFiles(items, 'owner', 'asc').map((f) => f.name)).toEqual([
      '..',
      'Assets',
      'docs',
      'Alpha.txt',
      'zeta.txt',
    ]);
  });

  it('filters case-insensitively and sorts FilePanel entries with directories first', () => {
    const entries: FileEntry[] = [
      { name: 'README.md', size: 300, modified: '2026-01-03', permissions: null, file_type: 'File' },
      { name: 'beta.txt', size: 100, modified: '2026-01-01', permissions: null, file_type: 'File' },
      { name: 'src', size: 0, modified: '2026-01-02', permissions: null, file_type: 'Directory' },
      { name: 'App', size: 0, modified: null, permissions: null, file_type: 'Directory' },
    ];

    expect(fileSorting.filterAndSortFileEntries(entries, '', 'name', 'asc').map((e) => e.name)).toEqual([
      'App',
      'src',
      'beta.txt',
      'README.md',
    ]);

    expect(fileSorting.filterAndSortFileEntries(entries, '', 'size', 'desc').map((e) => e.name)).toEqual([
      'src',
      'App',
      'README.md',
      'beta.txt',
    ]);

    expect(fileSorting.filterAndSortFileEntries(entries, 'RE', 'name', 'asc').map((e) => e.name)).toEqual([
      'README.md',
    ]);
  });
});

describe('IntegratedFileBrowser memoization and delegated context menu', () => {
  it('does not re-run sort or filter on row click, ArrowDown, or column resize', async () => {
    const sortSpy = vi.spyOn(fileSorting, 'sortIntegratedFiles');
    const filterSpy = vi.spyOn(fileSorting, 'filterFilesByName');

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return buildRemoteFixtures(40);
      }
      return undefined;
    });

    render(
      <IntegratedFileBrowser
        connectionId="conn-memo-1"
        isConnected
        onClose={() => {}}
      />,
    );

    await screen.findByText('file_0020.txt');
    sortSpy.mockClear();
    filterSpy.mockClear();

    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    const fileRow = rows.find((row) => row.textContent?.includes('file_0020.txt'))!;

    // Row click (Ctrl+Click selects)
    fireEvent.click(fileRow, { ctrlKey: true });
    expect(fileRow.getAttribute('aria-selected')).toBe('true');

    // ArrowDown focus move
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });

    // Column resize via keyboard
    const nameSeparator = screen.getByRole('separator', { name: 'Resize Name column' });
    fireEvent.keyDown(nameSeparator, { key: 'ArrowRight' });

    expect(sortSpy).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('mounts only one ContextMenu root for 500 entries and memoizes row renders on focus/selection updates', async () => {
    const commits: Array<{ actualDuration: number; baseDuration: number }> = [];
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return buildRemoteFixtures(500);
      }
      return undefined;
    });

    render(
      <Profiler
        id="integrated-browser"
        onRender={(_id, phase, actualDuration, baseDuration) => {
          if (phase === 'update') {
            commits.push({ actualDuration, baseDuration });
          }
        }}
      >
        <IntegratedFileBrowser
          connectionId="conn-500"
          isConnected
          onClose={() => {}}
        />
      </Profiler>,
    );

    await screen.findByText('file_0499.txt');
    expect(screen.getAllByTestId('ctx-root')).toHaveLength(1);

    commits.length = 0;
    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    rows[0].focus();
    for (let i = 0; i < 5; i++) {
      fireEvent.keyDown(rows[i], { key: 'ArrowDown' });
    }
    fireEvent.click(rows[25], { ctrlKey: true });

    expect(commits.length).toBeGreaterThan(0);
    const medianActual = [...commits.map((c) => c.actualDuration)].sort((a, b) => a - b)[Math.floor(commits.length / 2)];
    const medianBase = [...commits.map((c) => c.baseDuration)].sort((a, b) => a - b)[Math.floor(commits.length / 2)];
    expect(medianActual).toBeLessThan(medianBase);
  });

  it('delegates context menu for file, directory, "..", and empty space with right-click selection lifecycle', async () => {
    const onOpenInEditor = vi.fn();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return [
          { name: 'docs', size: 0, modified: '2026-01-01 00:00:00', permissions: 'drwxr-xr-x', file_type: 'Directory' },
          { name: 'notes.md', size: 128, modified: '2026-01-02 00:00:00', permissions: '-rw-r--r--', file_type: 'File' },
        ];
      }
      return undefined;
    });

    const { container } = render(
      <IntegratedFileBrowser
        connectionId="conn-ctx"
        isConnected
        onClose={() => {}}
        onOpenInEditor={onOpenInEditor}
      />,
    );

    await screen.findByText('notes.md');
    const ctxContent = screen.getByTestId('ctx-content');

    // 1. Right-click file row
    const fileRow = screen.getByText('notes.md').closest('[role="row"]')!;
    fireEvent.contextMenu(fileRow);
    expect(fileRow.getAttribute('aria-selected')).toBe('true');
    expect(within(ctxContent).getByText('Open')).toBeTruthy();
    expect(within(ctxContent).getByText('Download')).toBeTruthy();
    expect(within(ctxContent).getByText('Delete')).toBeTruthy();

    fireEvent.click(within(ctxContent).getByText('Copy Path'));
    await waitFor(() => {
      expect(mocks.writeText).toHaveBeenCalledWith('/home/notes.md');
    });

    // Closing delegated row menu clears right-click selection
    mocks.onOpenChangeCallback?.(false);
    await waitFor(() => {
      expect(fileRow.getAttribute('aria-selected')).toBe('false');
    });

    // 2. Right-click directory row
    const dirRow = screen.getByText('docs').closest('[role="row"]')!;
    fireEvent.contextMenu(dirRow);
    expect(within(ctxContent).getByText('Open Folder')).toBeTruthy();
    expect(within(ctxContent).getByText('Download directory')).toBeTruthy();
    expect(within(ctxContent).queryByText('Download')).toBeNull();

    // 3. Right-click ".." row
    const parentRow = screen.getByText('..').closest('[role="row"]')!;
    fireEvent.contextMenu(parentRow);
    expect(within(ctxContent).getByText('Copy Path')).toBeTruthy();
    expect(within(ctxContent).getByText('File Info')).toBeTruthy();
    expect(within(ctxContent).queryByText('Delete')).toBeNull();
    expect(within(ctxContent).queryByText('Rename')).toBeNull();

    // 4. Right-click empty background container
    const columnsContainer = container.querySelector('[data-columns-container]')!;
    fireEvent.contextMenu(columnsContainer);
    expect(within(ctxContent).getByText('New File')).toBeTruthy();
    expect(within(ctxContent).getByText('New Folder')).toBeTruthy();
    expect(within(ctxContent).getByText('Clear Selection')).toBeTruthy();
  });
});

describe('FilePanel memoization and delegated context menu', () => {
  it('does not re-run sort or filter on row click, ArrowDown, or column resize', async () => {
    const sortSpy = vi.spyOn(fileSorting, 'filterAndSortFileEntries');
    const entries = buildFilePanelEntries(40);
    const onLoadDirectory = vi.fn(async () => entries);

    render(
      <FilePanel
        mode="remote"
        label="Remote"
        initialPath="/home"
        isActive
        onFocus={vi.fn()}
        onLoadDirectory={onLoadDirectory}
      />,
    );

    await screen.findByText('item_0020.log');
    sortSpy.mockClear();

    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    fireEvent.click(rows[0]);
    rows[0].focus();
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });

    const sizeSeparator = screen.getByRole('separator', { name: 'Resize Size column' });
    fireEvent.keyDown(sizeSeparator, { key: 'ArrowLeft' });

    expect(sortSpy).not.toHaveBeenCalled();
  });

  it('mounts only one ContextMenu root for 500 entries and memoizes row renders on focus/selection updates', async () => {
    const commits: Array<{ actualDuration: number; baseDuration: number }> = [];
    const entries = buildFilePanelEntries(500);
    const onLoadDirectory = vi.fn(async () => entries);

    render(
      <Profiler
        id="file-panel"
        onRender={(_id, phase, actualDuration, baseDuration) => {
          if (phase === 'update') {
            commits.push({ actualDuration, baseDuration });
          }
        }}
      >
        <FilePanel
          mode="remote"
          label="Remote"
          initialPath="/home"
          isActive
          onFocus={vi.fn()}
          onLoadDirectory={onLoadDirectory}
        />
      </Profiler>,
    );

    await screen.findByText('item_0499.log');
    expect(screen.getAllByTestId('ctx-root')).toHaveLength(1);

    commits.length = 0;
    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    fireEvent.click(rows[5]);
    rows[5].focus();
    for (let i = 5; i < 10; i++) {
      fireEvent.keyDown(rows[i], { key: 'ArrowDown' });
    }

    expect(commits.length).toBeGreaterThan(0);
    const medianActual = [...commits.map((c) => c.actualDuration)].sort((a, b) => a - b)[Math.floor(commits.length / 2)];
    const medianBase = [...commits.map((c) => c.baseDuration)].sort((a, b) => a - b)[Math.floor(commits.length / 2)];
    expect(medianActual).toBeLessThan(medianBase);
  });

  it('delegates context menu for file row, directory row, and empty background space', async () => {
    const entries: FileEntry[] = [
      { name: 'projects', size: 0, modified: '2026-01-01', permissions: 'drwxr-xr-x', file_type: 'Directory' },
      { name: 'notes.txt', size: 42, modified: '2026-01-02', permissions: '-rw-r--r--', file_type: 'File' },
    ];
    const onLoadDirectory = vi.fn(async () => entries);
    const onTransferDirectoryToOther = vi.fn();

    render(
      <FilePanel
        mode="remote"
        label="Remote"
        initialPath="/home"
        isActive
        onFocus={vi.fn()}
        onLoadDirectory={onLoadDirectory}
        onTransferToOther={vi.fn()}
        onTransferDirectoryToOther={onTransferDirectoryToOther}
      />,
    );

    await screen.findByText('notes.txt');
    const ctxContent = screen.getByTestId('ctx-content');

    // 1. Right-click file row
    const fileRow = screen.getByText('notes.txt').closest('tr')!;
    fireEvent.contextMenu(fileRow);
    expect(within(ctxContent).getByText('Download to local')).toBeTruthy();
    expect(within(ctxContent).queryByText('Download directory to local')).toBeNull();
    fireEvent.click(within(ctxContent).getByText('Copy path'));
    await waitFor(() => {
      expect(mocks.writeText).toHaveBeenCalledWith('/home/notes.txt');
    });

    // 2. Right-click directory row
    const dirRow = screen.getByText('projects').closest('tr')!;
    fireEvent.contextMenu(dirRow);
    const downloadDirBtn = within(ctxContent).getByText('Download directory to local');
    fireEvent.click(downloadDirBtn);
    expect(onTransferDirectoryToOther).toHaveBeenCalledWith('projects', '/home');

    // 3. Right-click empty background container
    const scrollContainer = screen.getByRole('grid').parentElement!;
    fireEvent.contextMenu(scrollContainer);
    expect(within(ctxContent).getByText('Create directory')).toBeTruthy();
    onLoadDirectory.mockClear();
    fireEvent.click(within(ctxContent).getByText('Refresh'));
    await waitFor(() => {
      expect(onLoadDirectory).toHaveBeenCalledWith('/home');
    });
  });
});
