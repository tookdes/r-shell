import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  lastResizeHandleProps: null as Record<string, unknown> | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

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

vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div {...props}>{children}</div>
  ),
  Panel: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div {...props}>{children}</div>
  ),
  PanelResizeHandle: ({
    children,
    hitAreaMargins,
    className,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & {
    hitAreaMargins?: { fine?: number; coarse?: number };
  }) => {
    mocks.lastResizeHandleProps = { hitAreaMargins, className, ...props };
    return (
      <div
        role="separator"
        data-hit-area-fine={hitAreaMargins?.fine}
        data-hit-area-coarse={hitAreaMargins?.coarse}
        className={className}
        {...props}
      >
        {children}
      </div>
    );
  },
  disableGlobalCursorStyles: vi.fn(),
}));

vi.mock('../components/directory-tree', () => ({
  DirectoryTree: () => <div data-testid="directory-tree" />,
}));

vi.mock('../components/transfer-queue', () => ({
  TransferQueue: () => null,
}));

vi.mock('../components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSeparator: () => <hr />,
}));

vi.mock('../components/ui/scroll-area', () => ({
  ScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock('../components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
}));

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../components/ui/dialog';
import { Checkbox } from '../components/ui/checkbox';
import { Switch } from '../components/ui/switch';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '../components/ui/resizable';
import { SyncDialog } from '../components/sync-dialog';
import { LogMonitor } from '../components/log-monitor';
import { FilePanel } from '../components/file-panel';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';

describe('WCAG 2.2 SC 2.5.8 compact primitive hit areas', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.invoke.mockReset();
    mocks.lastResizeHandleProps = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('sizes DialogPrimitive.Close to at least 24x24px with centered flex alignment and balanced corner offset', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Dialog body</DialogDescription>
        </DialogContent>
      </Dialog>,
    );

    const closeBtn = screen.getByRole('button', { name: 'Close' });
    expect(closeBtn.className).toContain('min-h-6');
    expect(closeBtn.className).toContain('min-w-6');
    expect(closeBtn.className).toContain('inline-flex');
    expect(closeBtn.className).toContain('items-center');
    expect(closeBtn.className).toContain('justify-center');
    expect(closeBtn.className).toContain('top-3');
    expect(closeBtn.className).toContain('right-3');
  });

  it('keeps Checkbox 16px visual box and adds a centered 24x24px ::after hit area with focus ring on root', () => {
    render(<Checkbox aria-label="Accept terms" />);

    const checkbox = screen.getByRole('checkbox', { name: 'Accept terms' });
    expect(checkbox.className).toContain('size-4');
    expect(checkbox.className).toContain('relative');
    expect(checkbox.className).toContain("after:content-['']");
    expect(checkbox.className).toContain('after:absolute');
    expect(checkbox.className).toContain('after:size-6');
    expect(checkbox.className).toContain('after:top-1/2');
    expect(checkbox.className).toContain('after:left-1/2');
    expect(checkbox.className).toContain('focus-visible:ring-[3px]');
  });

  it('keeps Switch h-[1.15rem] w-8 visual track and adds a 24px tall ::after hit area with focus ring on root', () => {
    render(<Switch aria-label="Enable notifications" />);

    const switchEl = screen.getByRole('switch', { name: 'Enable notifications' });
    expect(switchEl.className).toContain('h-[1.15rem]');
    expect(switchEl.className).toContain('w-8');
    expect(switchEl.className).toContain('relative');
    expect(switchEl.className).toContain("after:content-['']");
    expect(switchEl.className).toContain('after:absolute');
    expect(switchEl.className).toContain('after:inset-x-0');
    expect(switchEl.className).toContain('after:h-6');
    expect(switchEl.className).toContain('focus-visible:ring-[3px]');
  });

  it('removes h-3.5 w-3.5 Checkbox overrides and uses >= 24px table rows in SyncDialog', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_local_files_recursive') {
        return [
          { relative_path: 'a.txt', name: 'a.txt', size: 10, modified: null, file_type: 'File' },
          { relative_path: 'b.txt', name: 'b.txt', size: 20, modified: null, file_type: 'File' },
        ];
      }
      if (command === 'list_remote_files_recursive') {
        return [];
      }
      return undefined;
    });

    render(
      <SyncDialog
        open
        onOpenChange={() => {}}
        connectionId="conn-sync"
        localPath="/local"
        remotePath="/remote"
        onLoadLocalDir={async () => []}
        onLoadRemoteDir={async () => []}
        onCreateRemoteDir={async () => {}}
        onDeleteRemoteItem={async () => {}}
        onSyncComplete={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));

    const rowCheckbox = await screen.findByRole('checkbox', { name: /a\.txt/i });
    const showSkippedCheckbox = screen.getByRole('checkbox', { name: /Show identical/i });

    for (const cb of [rowCheckbox, showSkippedCheckbox]) {
      expect(cb.className).not.toContain('h-3.5');
      expect(cb.className).not.toContain('w-3.5');
      expect(cb.className).toContain('size-4');
      expect(cb.className).toContain('after:size-6');
    }

    const row = rowCheckbox.closest('tr');
    expect(row?.className).toContain('h-6');
    const cell = rowCheckbox.closest('td');
    expect(cell?.className).toContain('py-1');
  });

  it('renders LogMonitor search clear control via IconButton with 24x24px target and localized aria-label', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'discover_log_sources') {
        return { success: true, sources: [] };
      }
      return { success: true, output: '' };
    });

    render(<LogMonitor connectionId="conn-log" />);

    const searchInput = screen.getByRole('textbox', { name: 'Search logs' });
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();

    fireEvent.change(searchInput, { target: { value: 'error' } });

    const clearBtn = screen.getByRole('button', { name: 'Clear search' });
    expect(clearBtn.className).toContain('min-h-6');
    expect(clearBtn.className).toContain('min-w-6');
    expect(clearBtn.className).toContain('h-6');
    expect(clearBtn.className).toContain('w-6');
    expect(clearBtn.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect((searchInput as HTMLInputElement).value).toBe('');
    });
  });

  it('enforces min-h-6 min-w-6 and horizontal padding on breadcrumb buttons in FilePanel and IntegratedFileBrowser', async () => {
    const onLoadDirectory = vi.fn().mockResolvedValue([
      { name: 'app.log', size: 100, modified: null, permissions: '-rw-r--r--', file_type: 'File' },
    ]);

    const { unmount } = render(
      <FilePanel
        mode="remote"
        label="Remote"
        isActive
        initialPath="/var/log"
        onFocus={vi.fn()}
        onPathChange={vi.fn()}
        onLoadDirectory={onLoadDirectory}
        onCreateDirectory={vi.fn()}
        onDelete={vi.fn()}
        onRename={vi.fn()}
        onTransferToOther={vi.fn()}
      />,
    );

    const varBtn = await screen.findByRole('button', { name: 'var' });
    const logBtn = screen.getByRole('button', { name: 'log' });
    for (const btn of [varBtn, logBtn]) {
      expect(btn.className).toContain('min-h-6');
      expect(btn.className).toContain('min-w-6');
      expect(btn.className).toContain('px-1.5');
    }
    unmount();

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return [{ name: 'index.ts', size: 64, modified: null, permissions: '-rw-r--r--', file_type: 'File' }];
      }
      return undefined;
    });

    render(
      <IntegratedFileBrowser
        connectionId="conn-fb"
        isConnected
        onClose={vi.fn()}
      />,
    );

    const rootBtn = await screen.findByRole('button', { name: '/' });
    const homeBtn = screen.getByRole('button', { name: 'home' });
    for (const btn of [rootBtn, homeBtn]) {
      expect(btn.className).toContain('min-h-6');
      expect(btn.className).toContain('min-w-6');
      expect(btn.className).toContain('px-1.5');
    }
  });

  it('configures ResizableHandle with fine=9 (24px) and coarse=12 (30px) hitAreaMargins while keeping 6px visual gutter', () => {
    render(
      <ResizablePanelGroup direction="horizontal">
        <ResizablePanel>Left</ResizablePanel>
        <ResizableHandle />
        <ResizablePanel>Right</ResizablePanel>
      </ResizablePanelGroup>,
    );

    const handle = screen.getByRole('separator');
    expect(handle.getAttribute('data-hit-area-fine')).toBe('9');
    expect(handle.getAttribute('data-hit-area-coarse')).toBe('12');
    expect(handle.className).toContain('w-1.5');
    expect(handle.className).toContain('data-[panel-group-direction=vertical]:h-1.5');
  });
});
