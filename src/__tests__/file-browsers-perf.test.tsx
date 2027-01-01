import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';
import { FilePanel, type FilePanelRef } from '../components/file-panel';
import type { FileEntry } from '../lib/file-entry-types';
import * as fileSorting from '../lib/file-sorting';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  writeText: vi.fn().mockResolvedValue(undefined),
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

  it('keeps ties stable and never mutates input, even when a remote date is invalid', () => {
    const template = { type: 'file' as const, size: 1, permissions: '', owner: '' };
    const files = Object.freeze([
      { ...template, name: 'SAME', modified: 'invalid' },
      { ...template, name: 'same', modified: '2020-01-01' },
      { ...template, name: 'c', modified: 'invalid' },
      { ...template, name: 'b', modified: '2024-01-01' },
    ]);
    expect(fileSorting.sortIntegratedFiles(files, 'name', 'asc').slice(-2)).toEqual([files[0], files[1]]);
    expect(fileSorting.sortIntegratedFiles(files, 'modified', 'asc')).toEqual([files[1], files[3], files[0], files[2]]);
    expect(fileSorting.sortIntegratedFiles(files, 'modified', 'desc')).toEqual([files[3], files[1], files[0], files[2]]);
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

describe('IntegratedFileBrowser list memoization', () => {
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
    expect(sortSpy).toHaveBeenCalled();
    sortSpy.mockClear();
    filterSpy.mockClear();

    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    const fileRow = rows.find((row) => row.textContent?.includes('file_0020.txt'))!;

    // Row click (Ctrl+Click selects)
    fireEvent.click(fileRow, { ctrlKey: true });
    expect(fileRow.getAttribute('aria-selected')).toBe('true');

    // ArrowDown focus move
    act(() => rows[0].focus());
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });

    // Column resize via keyboard
    const nameSeparator = screen.getByRole('separator', { name: 'Resize Name column' });
    fireEvent.keyDown(nameSeparator, { key: 'ArrowRight' });

    expect(sortSpy).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });
});

describe('FilePanel list memoization', () => {
  it('Ctrl+A selection through the panel ref uses the latest filtered rows', async () => {
    const ref = React.createRef<FilePanelRef>();
    const entries = buildFilePanelEntries(25);
    render(
      <FilePanel
        ref={ref}
        mode="remote"
        label="Remote"
        initialPath="/home"
        isActive
        onFocus={vi.fn()}
        onLoadDirectory={vi.fn(async () => entries)}
      />,
    );
    await screen.findByText('item_0020.log');
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter files' }), {
      target: { value: 'item_0020' },
    });
    expect(screen.queryByText('item_0021.log')).toBeNull();
    expect(ref.current?.getSelectedEntries()).toEqual([]);
    act(() => ref.current?.selectAll());
    expect(ref.current?.getSelectedEntries().map(entry => entry.name)).toEqual(['item_0020.log']);
    expect(screen.getByText('item_0020.log').closest('tr')?.getAttribute('aria-selected')).toBe('true');
  });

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
    expect(sortSpy).toHaveBeenCalled();
    sortSpy.mockClear();

    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    fireEvent.click(rows[0]);
    act(() => rows[0].focus());
    fireEvent.keyDown(rows[0], { key: 'ArrowDown' });

    const sizeSeparator = screen.getByRole('separator', { name: 'Resize Size column' });
    fireEvent.keyDown(sizeSeparator, { key: 'ArrowLeft' });

    expect(sortSpy).not.toHaveBeenCalled();
  });
});
