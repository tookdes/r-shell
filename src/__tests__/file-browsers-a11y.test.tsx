import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';
import { FilePanel } from '../components/file-panel';
import { FileBrowserView } from '../components/file-browser-view';
import { SortableColumnHeader } from '../components/ui/sortable-column-header';
import type { FileEntry } from '../lib/file-entry-types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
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
  writeText: vi.fn().mockResolvedValue(undefined),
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
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div data-testid="ctx-content">{children}</div>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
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
});

afterEach(() => {
  cleanup();
});

describe('SortableColumnHeader', () => {
  it('renders native sort button with aria-sort and keyboard-operable resize separator', () => {
    const onSort = vi.fn();
    const onResizeStep = vi.fn();

    render(
      <div role="grid">
        <div role="row">
          <SortableColumnHeader
            as="div"
            label="Name"
            sortDirection="asc"
            onSort={onSort}
            resizable
            resizeLabel="Resize Name column"
            resizeValueNow={200}
            resizeValueMin={50}
            resizeValueMax={500}
            onResizeStep={onResizeStep}
          />
        </div>
      </div>,
    );

    const header = screen.getByRole('columnheader');
    expect(header.getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(onSort).toHaveBeenCalledTimes(1);

    const separator = screen.getByRole('separator', { name: 'Resize Name column' });
    expect(separator.getAttribute('aria-orientation')).toBe('vertical');
    expect(separator.getAttribute('aria-valuenow')).toBe('200');
    expect(separator.tabIndex).toBe(0);

    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(onResizeStep).toHaveBeenCalledWith(10);
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(onResizeStep).toHaveBeenCalledWith(-10);
    fireEvent.keyDown(separator, { key: ' ' });
    expect(screen.getByRole('dialog', {name:'Resize Name column'})).toBeTruthy();
    expect(onSort).toHaveBeenCalledTimes(1);
  });

  it('opens click-triggered resize popover, steps width, resets, suppresses drag, and restores focus on Escape', async () => {
    const onResizeStep = vi.fn();
    const onResizeReset = vi.fn();

    render(
      <div role="grid">
        <div role="row">
          <SortableColumnHeader
            as="div"
            label="Name"
            resizable
            resizeLabel="Resize Name column"
            resizeValueNow={200}
            resizeValueMin={50}
            resizeValueMax={500}
            onResizeStep={onResizeStep}
            onResizeReset={onResizeReset}
          />
        </div>
      </div>,
    );

    const separator = screen.getByRole('separator', { name: 'Resize Name column' });

    // Dragging >= 4px should NOT open the popover
    fireEvent.mouseDown(separator, { button: 0, clientX: 200, clientY: 10 });
    fireEvent.mouseMove(window, { clientX: 210, clientY: 10 });
    fireEvent.mouseUp(window, { clientX: 210, clientY: 10 });
    fireEvent.click(separator);
    expect(screen.queryByRole('dialog', { name: 'Resize Name column' })).toBeNull();

    // Single non-drag click (< 4px) opens the popover
    fireEvent.mouseDown(separator, { button: 0, clientX: 200, clientY: 10 });
    fireEvent.mouseMove(window, { clientX: 201, clientY: 10 });
    fireEvent.mouseUp(window, { clientX: 201, clientY: 10 });

    const dialog = await screen.findByRole('dialog', { name: 'Resize Name column' });
    expect(screen.getByText('200 px')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Wider (Resize Name column)' }));
    expect(onResizeStep).toHaveBeenCalledWith(10);

    fireEvent.click(screen.getByRole('button', { name: 'Narrower (Resize Name column)' }));
    expect(onResizeStep).toHaveBeenCalledWith(-10);

    fireEvent.click(screen.getByRole('button', { name: 'Reset width (Resize Name column)' }));
    expect(onResizeReset).toHaveBeenCalledTimes(1);

    // Escape closes popover and returns focus to separator
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Resize Name column' })).toBeNull();
    });
    expect(document.activeElement).toBe(separator);
  });
});

describe('IntegratedFileBrowser accessibility', () => {
  it('supports Edit Path button, aria-sort buttons, keyboard column resize, and roving grid navigation', async () => {
    const onOpenInEditor = vi.fn();
    mocks.invoke.mockImplementation(async (command: string, args: { path?: string }) => {
      if (command === 'list_files') {
        if (args.path === '/var/log') {
          return [{ name: 'syslog', size: 120, modified: null, permissions: '-rw-r--r--', file_type: 'File' }];
        }
        return [
          { name: 'docs', size: 0, modified: null, permissions: 'drwxr-xr-x', file_type: 'Directory' },
          { name: 'readme.md', size: 512, modified: null, permissions: '-rw-r--r--', file_type: 'File' },
        ];
      }
      return undefined;
    });

    render(
      <IntegratedFileBrowser
        connectionId="conn-a11y"
        isConnected
        onClose={() => {}}
        onOpenInEditor={onOpenInEditor}
      />,
    );

    // Wait for rows to load
    await screen.findByText('readme.md');

    // Explicit focusable Edit Path button
    const editPathBtn = screen.getByRole('button', { name: 'Edit path' });
    fireEvent.click(editPathBtn);
    const pathInput = screen.getByRole('textbox', { name: 'Directory path' });
    fireEvent.change(pathInput, { target: { value: '/var/log' } });
    fireEvent.keyDown(pathInput, { key: 'Enter' });

    await screen.findByText('syslog');

    // Sort button toggles aria-sort
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ });
    expect(nameHeader.getAttribute('aria-sort')).toBe('ascending');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(nameHeader.getAttribute('aria-sort')).toBe('descending');

    // Keyboard column resize updates aria-valuenow
    const nameSeparator = screen.getByRole('separator', { name: 'Resize Name column' });
    const initialWidth = Number(nameSeparator.getAttribute('aria-valuenow'));
    fireEvent.keyDown(nameSeparator, { key: 'ArrowRight' });
    expect(Number(nameSeparator.getAttribute('aria-valuenow'))).toBe(initialWidth + 10);

    // Single-pointer click opens column resize popover and supports Wider, Narrower, and Reset
    fireEvent.click(nameSeparator);
    const nameDialog = await screen.findByRole('dialog', { name: 'Resize Name column' });
    fireEvent.click(screen.getByRole('button', { name: 'Wider (Resize Name column)' }));
    expect(Number(nameSeparator.getAttribute('aria-valuenow'))).toBe(initialWidth + 20);
    fireEvent.click(screen.getByRole('button', { name: 'Reset width (Resize Name column)' }));
    expect(Number(nameSeparator.getAttribute('aria-valuenow'))).toBe(initialWidth);
    fireEvent.keyDown(nameDialog, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Resize Name column' })).toBeNull();
    });

    // Roving file grid navigation: Space selects, Enter opens file
    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const fileRow = rows.find((row) => row.textContent?.includes('syslog'))!;
    fileRow.focus();
    fireEvent.keyDown(fileRow, { key: ' ' });
    expect(fileRow.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(fileRow, { key: 'Enter' });
    await waitFor(() => {
      expect(onOpenInEditor).toHaveBeenCalledWith('/var/log/syslog', 'syslog');
    });
  });
});

describe('FilePanel accessibility', () => {
  it('supports aria-sort, keyboard column resize, and roving row navigation with Space, Enter, and Backspace', async () => {
    const entriesByPath: Record<string, FileEntry[]> = {
      '/home': [
        { name: 'projects', size: 0, modified: '2026-01-01', permissions: 'drwxr-xr-x', file_type: 'Directory' },
        { name: 'notes.txt', size: 42, modified: '2026-01-02', permissions: '-rw-r--r--', file_type: 'File' },
      ],
      '/home/projects': [
        { name: 'app.ts', size: 100, modified: '2026-01-03', permissions: '-rw-r--r--', file_type: 'File' },
      ],
      '/': [
        { name: 'home', size: 0, modified: '2026-01-01', permissions: 'drwxr-xr-x', file_type: 'Directory' },
      ],
    };

    const onLoadDirectory = vi.fn(async (path: string) => entriesByPath[path] ?? []);

    render(
      <FilePanel
        mode="remote"
        label="Remote Server"
        initialPath="/home"
        isActive
        onFocus={vi.fn()}
        onLoadDirectory={onLoadDirectory}
      />,
    );

    await screen.findByText('notes.txt');

    // Sort button toggles aria-sort
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ });
    expect(nameHeader.getAttribute('aria-sort')).toBe('ascending');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(nameHeader.getAttribute('aria-sort')).toBe('descending');

    // Keyboard column resize updates aria-valuenow (inverted for Name|Size handle)
    const sizeSeparator = screen.getByRole('separator', { name: 'Resize Size column' });
    const initialSizeWidth = Number(sizeSeparator.getAttribute('aria-valuenow'));
    fireEvent.keyDown(sizeSeparator, { key: 'ArrowLeft' });
    expect(Number(sizeSeparator.getAttribute('aria-valuenow'))).toBe(initialSizeWidth + 10);

    // Single-pointer click opens column resize popover and adjusts Size column intuitively
    fireEvent.click(sizeSeparator);
    const sizeDialog = await screen.findByRole('dialog', { name: 'Resize Size column' });
    fireEvent.click(screen.getByRole('button', { name: 'Wider (Resize Size column)' }));
    expect(Number(sizeSeparator.getAttribute('aria-valuenow'))).toBe(initialSizeWidth + 20);
    fireEvent.click(screen.getByRole('button', { name: 'Narrower (Resize Size column)' }));
    expect(Number(sizeSeparator.getAttribute('aria-valuenow'))).toBe(initialSizeWidth + 10);
    fireEvent.click(screen.getByRole('button', { name: 'Reset width (Resize Size column)' }));
    expect(Number(sizeSeparator.getAttribute('aria-valuenow'))).toBe(initialSizeWidth);
    fireEvent.keyDown(sizeDialog, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Resize Size column' })).toBeNull();
    });

    // Roving grid rows
    const dataRows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    expect(dataRows).toHaveLength(2);
    expect(dataRows[0].tabIndex).toBe(0);
    expect(dataRows[1].tabIndex).toBe(-1);

    // ArrowDown moves focus to second row, Space selects it
    dataRows[0].focus();
    fireEvent.keyDown(dataRows[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dataRows[1]);
    fireEvent.keyDown(dataRows[1], { key: ' ' });
    expect(dataRows[1].getAttribute('aria-selected')).toBe('true');

    // Backspace navigates to parent directory
    fireEvent.keyDown(dataRows[1], { key: 'Backspace' });
    await waitFor(() => {
      expect(onLoadDirectory).toHaveBeenCalledWith('/');
    });
  });
});

describe('FileBrowserView pane focus', () => {
  it('does not trap Tab or Shift+Tab; F6 focuses the other pane', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'get_home_directory') return '/';
      return [{ name: command === 'list_local_files' ? 'local.txt' : 'remote.txt',
        file_type: 'File', size: 1, modified: null, permissions: null }];
    });
    render(<FileBrowserView connectionId="test" connectionName="test" isConnected />);
    const local = (await screen.findByText('local.txt')).closest('tr')!;
    const remote = (await screen.findByText('remote.txt')).closest('tr')!;
    local.focus();
    expect(fireEvent.keyDown(local, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(local, { key: 'Tab', shiftKey: true })).toBe(true);
    fireEvent.keyDown(local, { key: 'F6' });
    expect(document.activeElement).toBe(remote);
    fireEvent.keyDown(remote, { key: 'F6' });
    expect(document.activeElement).toBe(local);
  });
});
