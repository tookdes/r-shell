import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActionMenu,
  ActionMenuContextArea,
  ActionMenuItem,
  ActionMenuTriggerButton,
} from '../components/ui/action-menu';
import { ConnectionTabs } from '../components/connection-tabs';
import { GroupTabBar } from '../components/terminal/group-tab-bar';
import { ConnectionManager } from '../components/connection-manager';
import { FilePanel } from '../components/file-panel';
import { IntegratedFileBrowser } from '../components/integrated-file-browser';
import { TerminalContextMenu } from '../components/terminal/terminal-context-menu';
import { ConnectionStorageManager } from '../lib/connection-storage';
import type { TerminalTab } from '../lib/terminal-group-types';
import type { FileEntry } from '../lib/file-entry-types';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  invoke: vi.fn(),
  announce: vi.fn(),
  writeClipboardText: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../lib/terminal-group-context', () => ({
  useTerminalGroups: () => ({ state: {}, dispatch: mocks.dispatch }),
}));

vi.mock('../lib/live-announcer', () => ({
  announce: mocks.announce,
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
  writeText: mocks.writeClipboardText,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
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

// jsdom lacks ResizeObserver / PointerEvent polyfills needed by Radix Popper
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function openDropdownByKeyboard(button: HTMLElement) {
  button.focus();
  fireEvent.keyDown(button, { key: 'Enter' });
}

beforeEach(() => {
  localStorage.clear();
  mocks.dispatch.mockClear();
  mocks.invoke.mockReset();
  mocks.announce.mockClear();
  mocks.writeClipboardText.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('ActionMenu shared primitive', () => {
  it('opens via visible button with ARIA attributes, activates items, and returns focus to button on Escape', async () => {
    const onRun = vi.fn();
    render(
      <ActionMenu
        menuContent={
          <ActionMenuItem onClick={onRun}>Run Action</ActionMenuItem>
        }
      >
        <ActionMenuContextArea>
          <div className="group" tabIndex={0} data-testid="target-row">
            <span>Row 1</span>
            <ActionMenuTriggerButton aria-label="Actions for Row 1" />
          </div>
        </ActionMenuContextArea>
      </ActionMenu>,
    );

    const triggerBtn = screen.getByRole('button', { name: 'Actions for Row 1' });
    expect(triggerBtn.getAttribute('aria-haspopup')).toBe('menu');
    expect(triggerBtn.getAttribute('aria-expanded')).toBe('false');
    expect(triggerBtn.className).toContain('group-focus-within:opacity-100');
    expect(triggerBtn.className).toContain('focus-visible:opacity-100');

    // Open with keyboard Enter on button
    openDropdownByKeyboard(triggerBtn);
    const menuItem = await screen.findByRole('menuitem', { name: 'Run Action' });
    expect(triggerBtn.getAttribute('aria-expanded')).toBe('true');

    // Press Escape to close and return focus to button
    fireEvent.keyDown(menuItem, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: 'Run Action' })).toBeNull();
      expect(document.activeElement).toBe(triggerBtn);
    });

    // Re-open with Space and activate item
    fireEvent.keyDown(triggerBtn, { key: ' ' });
    const itemAgain = await screen.findByRole('menuitem', { name: 'Run Action' });
    fireEvent.click(itemAgain);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it.each(['F10', 'ContextMenu'])('opens directly on a focused action button with %s and isolates portal input', async (key) => {
    const rowPointer = vi.fn(), rowClick = vi.fn(), rowKey = vi.fn(), run = vi.fn();
    render(<ActionMenu menuContent={<ActionMenuItem onClick={run}>Run</ActionMenuItem>}>
      <ActionMenuContextArea>
        <div onPointerDown={rowPointer} onClick={rowClick} onKeyDown={rowKey}>
          <ActionMenuTriggerButton aria-label="Row actions" />
        </div>
      </ActionMenuContextArea>
    </ActionMenu>);
    const button = screen.getByRole('button', { name: 'Row actions' });
    button.focus();
    fireEvent.keyDown(button, { key, shiftKey: key === 'F10' });
    const item = await screen.findByRole('menuitem', { name: 'Run' });
    fireEvent.pointerDown(item);
    fireEvent.keyDown(item, { key: 'ArrowDown' });
    fireEvent.click(item);
    expect(run).toHaveBeenCalledTimes(1);
    expect(rowClick).not.toHaveBeenCalled();
    expect(rowKey).not.toHaveBeenCalled();
    expect(rowPointer).not.toHaveBeenCalled();
  });

  it('opens via Shift+F10 and ContextMenu key on focused target and returns focus to that exact target on Escape', async () => {
    const onRun = vi.fn();
    render(
      <ActionMenu
        menuContent={
          <ActionMenuItem onClick={onRun}>Rename Item</ActionMenuItem>
        }
      >
        <ActionMenuContextArea>
          <div className="group" tabIndex={0} data-testid="target-row">
            <span>Item A</span>
            <ActionMenuTriggerButton aria-label="Actions for Item A" />
          </div>
        </ActionMenuContextArea>
      </ActionMenu>,
    );

    const row = screen.getByTestId('target-row');
    row.focus();

    // Open with Shift+F10
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    const item = await screen.findByRole('menuitem', { name: 'Rename Item' });

    // Escape returns focus to the row (not the trigger button)
    fireEvent.keyDown(item, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('menuitem', { name: 'Rename Item' })).toBeNull();
      expect(document.activeElement).toBe(row);
    });

    // Open with ContextMenu key
    fireEvent.keyDown(row, { key: 'ContextMenu' });
    const item2 = await screen.findByRole('menuitem', { name: 'Rename Item' });
    fireEvent.click(item2);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('stops propagation on nested menus so inner Shift+F10 never opens the outer menu', async () => {
    render(
      <ActionMenu
        menuContent={<ActionMenuItem>Outer Empty Space Action</ActionMenuItem>}
      >
        <ActionMenuTriggerButton aria-label="Outer actions" revealOnHover={false} />
        <ActionMenuContextArea>
          <div data-testid="outer-area">
            <ActionMenu
              menuContent={<ActionMenuItem>Inner Row Action</ActionMenuItem>}
            >
              <ActionMenuContextArea>
                <div tabIndex={0} data-testid="inner-row">
                  <span>File.txt</span>
                  <ActionMenuTriggerButton aria-label="Actions for File.txt" />
                </div>
              </ActionMenuContextArea>
            </ActionMenu>
          </div>
        </ActionMenuContextArea>
      </ActionMenu>,
    );

    const innerRow = screen.getByTestId('inner-row');
    innerRow.focus();
    fireEvent.keyDown(innerRow, { key: 'F10', shiftKey: true });

    expect(await screen.findByRole('menuitem', { name: 'Inner Row Action' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Outer Empty Space Action' })).toBeNull();
  });

  it('ignores Shift+F10 and ContextMenu inside editable inputs and .xterm containers', () => {
    render(
      <ActionMenu menuContent={<ActionMenuItem>Should Not Open</ActionMenuItem>}>
        <ActionMenuTriggerButton aria-label="Area actions" revealOnHover={false} />
        <ActionMenuContextArea>
          <div>
            <input aria-label="Editable input" />
            <div className="xterm">
              <div tabIndex={0} data-testid="xterm-inner" />
            </div>
          </div>
        </ActionMenuContextArea>
      </ActionMenu>,
    );

    const input = screen.getByRole('textbox', { name: 'Editable input' });
    input.focus();
    fireEvent.keyDown(input, { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menuitem', { name: 'Should Not Open' })).toBeNull();

    const xtermInner = screen.getByTestId('xterm-inner');
    xtermInner.focus();
    fireEvent.keyDown(xtermInner, { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menuitem', { name: 'Should Not Open' })).toBeNull();
  });
});

describe('ConnectionTabs keyboard ActionMenu', () => {
  it('supports button trigger, Shift+F10 on tab, item activation, and Escape focus return', async () => {
    const onReconnect = vi.fn();
    const onCloseOthers = vi.fn();

    render(
      <ConnectionTabs
        tabs={[
          { id: 'c1', name: 'Web-1', protocol: 'SSH', isActive: true, connectionStatus: 'connected' },
          { id: 'c2', name: 'DB-1', protocol: 'SSH', isActive: false, connectionStatus: 'connected' },
        ]}
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onNewTab={vi.fn()}
        onReconnect={onReconnect}
        onCloseOthers={onCloseOthers}
      />,
    );

    const webTab = screen.getByRole('tab', { name: /Web-1/ });
    const actionsBtn = screen.getByRole('button', { name: 'Actions for Web-1' });
    expect(webTab.contains(actionsBtn)).toBe(false);
    expect(actionsBtn.getAttribute('aria-haspopup')).toBe('menu');

    // Open via Shift+F10 on tab and Escape returns focus to tab
    webTab.focus();
    fireEvent.keyDown(webTab, { key: 'F10', shiftKey: true });
    const reconnectItem = await screen.findByRole('menuitem', { name: /Reconnect/i });
    fireEvent.keyDown(reconnectItem, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(webTab);
    });

    // Open via visible button and invoke Close Other Tabs
    openDropdownByKeyboard(actionsBtn);
    const closeOthers = await screen.findByRole('menuitem', { name: /Close Other Tabs/i });
    fireEvent.click(closeOthers);
    expect(onCloseOthers).toHaveBeenCalledWith('c1');
  });
});

describe('GroupTabBar keyboard ActionMenu', () => {
  function makeTab(id: string, name = id): TerminalTab {
    return { id, name, connectionStatus: 'connected', reconnectCount: 0 };
  }

  it('supports button trigger, Shift+F10 on tab, item activation, and Escape focus return', async () => {
    const onReconnect = vi.fn();
    render(
      <GroupTabBar
        groupId="g1"
        tabs={[makeTab('t1', 'Prod'), makeTab('t2', 'Staging')]}
        activeTabId="t1"
        onReconnect={onReconnect}
      />,
    );

    const prodTab = screen.getByRole('tab', { name: /Prod/ });
    const actionsBtn = screen.getByRole('button', { name: 'Actions for Prod' });
    expect(prodTab.contains(actionsBtn)).toBe(false);
    expect(actionsBtn.getAttribute('aria-haspopup')).toBe('menu');

    // Open via Shift+F10 on tab and Escape returns focus to prodTab
    prodTab.focus();
    fireEvent.keyDown(prodTab, { key: 'F10', shiftKey: true });
    const moveToNewGroup = await screen.findByRole('menuitem', { name: /Move Tab to New Group/i });
    expect(moveToNewGroup).toBeTruthy();

    fireEvent.keyDown(moveToNewGroup, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(prodTab);
    });

    // Open via button and invoke Reconnect
    openDropdownByKeyboard(actionsBtn);
    const reconnect = await screen.findByRole('menuitem', { name: /Reconnect/i });
    fireEvent.click(reconnect);
    expect(onReconnect).toHaveBeenCalledWith('t1');
  });
});

describe('ConnectionManager keyboard ActionMenu', () => {
  beforeEach(() => {
    localStorage.setItem(
      'r-shell-connection-folders',
      JSON.stringify([
        { id: 'folder-work', name: 'Work', path: 'Work', parentPath: undefined, sortOrder: 0, createdAt: new Date().toISOString() },
      ]),
    );
    localStorage.setItem(
      'r-shell-connections',
      JSON.stringify([
        { id: 'conn-alpha', name: 'Alpha', host: '10.0.0.1', port: 22, username: 'root', protocol: 'SSH', folder: 'Work', sortOrder: 0, createdAt: new Date().toISOString() },
        { id: 'conn-beta', name: 'Beta', host: '10.0.0.2', port: 22, username: 'root', protocol: 'SSH', folder: 'Work', sortOrder: 1, createdAt: new Date().toISOString() },
      ]),
    );
    ConnectionStorageManager.initialize();
  });

  it('opens connection and folder menus via Shift+F10 and visible button while preserving roving tabindex', async () => {
    const onEditConnection = vi.fn();
    render(
      <ConnectionManager
        onConnectionSelect={vi.fn()}
        onEditConnection={onEditConnection}
        selectedConnectionId={null}
        activeConnections={new Set()}
      />,
    );

    const treeItems = screen.getAllByRole('treeitem');
    const betaItem = treeItems.find((el) => el.textContent?.includes('Beta'))!;
    const workFolder = treeItems.find((el) => el.textContent?.includes('Work'))!;

    // Only the active treeitem's action button has tabIndex=0
    const betaBtn = screen.getByRole('button', { name: 'Actions for Beta' });
    expect(betaBtn.tabIndex).toBe(-1);

    // Focus Beta treeitem -> roving tabindex updates both treeitem and its action button
    act(() => {
      betaItem.focus();
    });
    expect(betaItem.tabIndex).toBe(0);
    expect(betaBtn.tabIndex).toBe(0);

    // Open connection menu via Shift+F10 and Escape returns focus to Beta treeitem
    fireEvent.keyDown(betaItem, { key: 'F10', shiftKey: true });
    const editItem = await screen.findByRole('menuitem', { name: /Edit/i });
    fireEvent.keyDown(editItem, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(betaItem);
    });

    // Open via visible button and invoke Edit
    openDropdownByKeyboard(betaBtn);
    const editAgain = await screen.findByRole('menuitem', { name: /Edit/i });
    fireEvent.click(editAgain);
    expect(onEditConnection).toHaveBeenCalledWith(expect.objectContaining({ id: 'conn-beta', name: 'Beta' }));

    // Open folder menu via ContextMenu key
    act(() => {
      workFolder.focus();
    });
    fireEvent.keyDown(workFolder, { key: 'ContextMenu' });
    const renameFolder = await screen.findByRole('menuitem', { name: /Rename Folder/i });
    expect(renameFolder).toBeTruthy();
    fireEvent.keyDown(renameFolder, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(workFolder);
    });
  });
});

describe('FilePanel keyboard ActionMenu', () => {
  it.each(['button', 'context'] as const)('transfers the intended file and keeps selection through the %s menu', async (kind) => {
    const entries: FileEntry[] = ['a.txt', 'b.txt'].map(name => ({
      name, size: 1, file_type: 'File', modified: null, permissions: null,
    }));
    const transfer = vi.fn();
    render(<FilePanel mode="remote" label="Remote" initialPath="/home" isActive
      onFocus={vi.fn()} onLoadDirectory={async () => entries} onTransferToOther={transfer} />);
    const a = (await screen.findByText('a.txt')).closest('tr')!;
    const b = screen.getByText('b.txt').closest('tr')!;
    const performTransfer = async () => {
      if (kind === 'button') {
        openDropdownByKeyboard(screen.getByRole('button', { name: 'Actions for b.txt' }));
      } else {
        fireEvent.contextMenu(b, { button: 2, clientX: 10, clientY: 10 });
      }
      fireEvent.click(await screen.findByRole('menuitem', { name: /Download to Local/i }));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    };
    fireEvent.click(a);
    await performTransfer();
    expect(transfer).toHaveBeenLastCalledWith([entries[1]], '/home');
    expect(a.getAttribute('aria-selected')).toBe('true');
    expect(b.getAttribute('aria-selected')).toBe('false');
    fireEvent.click(b, { ctrlKey: true });
    await performTransfer();
    expect(transfer).toHaveBeenLastCalledWith(entries, '/home');
    expect(a.getAttribute('aria-selected')).toBe('true');
    expect(b.getAttribute('aria-selected')).toBe('true');
  });

  it('opens row menu without bubbling to empty-space menu and exposes toolbar directory actions', async () => {
    const entries: FileEntry[] = [
      { name: 'notes.txt', size: 42, modified: '2026-01-02', permissions: '-rw-r--r--', file_type: 'File' },
      { name: 'app.ts', size: 100, modified: '2026-01-03', permissions: '-rw-r--r--', file_type: 'File' },
    ];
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

    await screen.findByText('notes.txt');

    const dataRows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    const notesRow = dataRows.find((r) => r.textContent?.includes('notes.txt'))!;
    const notesBtn = screen.getByRole('button', { name: 'Actions for notes.txt' });
    const appBtn = screen.getByRole('button', { name: 'Actions for app.ts' });

    // Roving tabindex: only one row's action button is tabIndex=0
    expect(notesBtn.tabIndex + appBtn.tabIndex).toBe(-1);

    // Shift+F10 on row opens ONLY row menu (never empty-space Create Directory)
    notesRow.focus();
    fireEvent.keyDown(notesRow, { key: 'F10', shiftKey: true });
    const copyPath = await screen.findByRole('menuitem', { name: /Copy Path/i });
    expect(screen.queryByRole('menuitem', { name: /Create Directory/i })).toBeNull();

    // Escape returns focus to the row
    fireEvent.keyDown(copyPath, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(notesRow);
    });

    // Toolbar directory actions button exposes empty-space actions
    const dirActionsBtn = screen.getByRole('button', { name: 'Directory actions' });
    openDropdownByKeyboard(dirActionsBtn);
    const refreshItem = await screen.findByRole('menuitem', { name: /Refresh/i });
    const callsBefore = onLoadDirectory.mock.calls.length;
    fireEvent.click(refreshItem);
    await waitFor(() => {
      expect(onLoadDirectory.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });
});

describe('IntegratedFileBrowser keyboard ActionMenu', () => {
  it('opens row menu without bubbling and exposes empty-space actions via toolbar button', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_files') {
        return [
          { name: 'readme.md', size: 512, modified: null, permissions: '-rw-r--r--', file_type: 'File' },
        ];
      }
      return undefined;
    });

    render(
      <IntegratedFileBrowser
        connectionId="conn-action-menu"
        isConnected
        onClose={vi.fn()}
      />,
    );

    await screen.findByText('readme.md');

    const rows = screen.getAllByRole('row').filter((row) => row.hasAttribute('aria-selected'));
    const readmeRow = rows.find((row) => row.textContent?.includes('readme.md'))!;

    // Shift+F10 on row opens ONLY row menu and never bubbles to empty-space menu
    readmeRow.focus();
    fireEvent.keyDown(readmeRow, { key: 'F10', shiftKey: true });
    const copyPathItem = await screen.findByRole('menuitem', { name: /Copy Path/i });
    expect(screen.queryByRole('menuitem', { name: /New File/i })).toBeNull();

    // Escape returns focus to the exact row
    fireEvent.keyDown(copyPathItem, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(readmeRow);
    });

    // Toolbar Directory actions button exposes empty-space actions
    const dirActionsBtn = screen.getByRole('button', { name: 'Directory actions' });
    openDropdownByKeyboard(dirActionsBtn);
    expect(await screen.findByRole('menuitem', { name: /New File/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /New Folder/i })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Clear Selection/i })).toBeTruthy();
  });
});

describe('TerminalContextMenu keyboard ActionMenu', () => {
  it('exposes focusable Terminal actions button outside xterm canvas and runs actions via keyboard', async () => {
    const onClear = vi.fn();
    const onSaveToFile = vi.fn();
    const onReconnect = vi.fn();

    render(
      <TerminalContextMenu
        onCopy={vi.fn()}
        onPaste={vi.fn()}
        onClear={onClear}
        onClearScrollback={vi.fn()}
        onSearch={vi.fn()}
        onSelectAll={vi.fn()}
        onSaveToFile={onSaveToFile}
        onReconnect={onReconnect}
        hasSelection={false}
      >
        <div data-testid="terminal-container">
          <div className="xterm" data-testid="xterm-canvas" />
        </div>
      </TerminalContextMenu>,
    );

    const terminalActionsBtn = screen.getByRole('button', { name: 'Terminal actions' });
    const xtermCanvas = screen.getByTestId('xterm-canvas');
    expect(xtermCanvas.contains(terminalActionsBtn)).toBe(false);
    expect(terminalActionsBtn.getAttribute('aria-haspopup')).toBe('menu');

    // Open via keyboard Enter on button
    openDropdownByKeyboard(terminalActionsBtn);
    const saveItem = await screen.findByRole('menuitem', { name: /Save Output to File/i });

    // Escape returns focus to Terminal actions button
    fireEvent.keyDown(saveItem, { key: 'Escape' });
    await waitFor(() => {
      expect(document.activeElement).toBe(terminalActionsBtn);
    });

    // Re-open and invoke Clear Terminal
    openDropdownByKeyboard(terminalActionsBtn);
    const clearItem = await screen.findByRole('menuitem', { name: /Clear Terminal/i });
    fireEvent.click(clearItem);
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
