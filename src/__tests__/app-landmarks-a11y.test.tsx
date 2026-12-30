import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TerminalGroupState, TerminalTab } from '../lib/terminal-group-types';
import App from '../App';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), message: vi.fn() },
  activeConnections: [] as Array<{ id: string; name: string; host: string; protocol: string }>,
}));

let mockState: TerminalGroupState;

function makeTabState(): TerminalGroupState {
  const tab: TerminalTab = {
    id: 'conn-1',
    name: 'Prod Server',
    protocol: 'SSH',
    host: 'example.com',
    username: 'root',
    connectionStatus: 'connected',
    reconnectCount: 0,
  };
  return {
    groups: { 'group-1': { id: 'group-1', tabs: [tab], activeTabId: 'conn-1' } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap: { 'conn-1': 'group-1' },
  };
}

vi.mock('@/lib/terminal-group-context', async () => {
  const ReactModule = await import('react');
  const { terminalGroupReducer } = await import('@/lib/terminal-group-reducer');
  const Ctx = ReactModule.createContext<unknown>(null);

  return {
    TerminalGroupProvider: ({ children }: { children: React.ReactNode }) => {
      const [state, dispatch] = ReactModule.useReducer(terminalGroupReducer, mockState);
      const activeGroup = state.groups[state.activeGroupId] ?? null;
      const activeTab =
        activeGroup?.tabs.find((t) => t.id === activeGroup.activeTabId) ?? null;
      const activeConnection = activeTab
        ? {
            connectionId: activeTab.id,
            name: activeTab.name,
            protocol: activeTab.protocol ?? 'SSH',
            host: activeTab.host ?? '',
            username: activeTab.username ?? '',
            status: activeTab.connectionStatus,
          }
        : null;
      return ReactModule.createElement(
        Ctx.Provider,
        { value: { state, dispatch, activeGroup, activeTab, activeConnection } },
        children,
      );
    },
    useTerminalGroups: () => ReactModule.useContext(Ctx),
  };
});

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    toggleMaximize: vi.fn(),
  }),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  exit: vi.fn(),
}));

vi.mock('sonner', () => ({
  Toaster: () => null,
  toast: mocks.toast,
}));

vi.mock('../components/host-key-dialog', () => ({ HostKeyDialog: () => null }));
vi.mock('../components/update-checker', () => ({ UpdateChecker: () => null }));
vi.mock('../components/connection-manager', () => ({
  ConnectionManager: () => <div data-testid="mock-connection-manager">Connections</div>,
}));
vi.mock('../components/terminal/grid-renderer', () => ({
  GridRenderer: () => <div data-testid="mock-grid-renderer">Grid</div>,
}));
vi.mock('../components/system-monitor', () => ({
  SystemMonitor: () => <div data-testid="mock-system-monitor">Monitor</div>,
}));
vi.mock('../components/log-monitor', () => ({
  LogMonitor: () => <div data-testid="mock-log-monitor">Logs</div>,
}));
vi.mock('../components/integrated-file-browser', () => ({
  IntegratedFileBrowser: () => <div data-testid="mock-file-browser">Files</div>,
}));
vi.mock('../components/connection-dialog', () => ({ ConnectionDialog: () => null }));
vi.mock('../components/settings-modal', () => ({ SettingsModal: () => null }));

vi.mock('../components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children, id }: { children: React.ReactNode; id?: string }) => (
    <div id={id}>{children}</div>
  ),
  ResizableHandle: () => <div />,
}));

vi.mock('../lib/connection-storage', () => ({
  ActiveConnectionsManager: {
    getActiveConnections: () => mocks.activeConnections,
    saveActiveConnections: vi.fn(),
    clearActiveConnections: vi.fn(),
  },
  ConnectionStorageManager: {
    getConnections: () => [],
    getConnection: (id: string) => ({
      id,
      name: 'Restore Host',
      host: '10.0.0.9',
      port: 22,
      protocol: 'SSH',
      username: 'root',
      authType: 'password',
      password: 'secret',
    }),
    getRecentConnections: () => [],
    getFolders: () => [],
    saveConnection: vi.fn(),
    updateLastConnected: vi.fn(),
  },
}));

vi.mock('../lib/connection-backup', () => ({
  backupConnectionsNow: vi.fn().mockResolvedValue(undefined),
  restoreConnectionsIfEmpty: vi.fn().mockResolvedValue(false),
}));

describe('App shell landmarks, skip link, and restoration dialog', () => {
  beforeEach(() => {
    localStorage.clear();
    mockState = makeTabState();
    mocks.activeConnections = [];
    mocks.invoke.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
  });

  it('renders semantic header, nav, main, aside, and footer landmarks and supports skip-to-main-content', () => {
    render(<App />);

    expect(screen.getByRole('banner')).toBeTruthy(); // <header>
    expect(screen.getByRole('navigation', { name: 'Connections' })).toBeTruthy(); // <nav>
    const main = screen.getByRole('main'); // <main>
    expect(main.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('complementary', { name: 'Monitor and Logs' })).toBeTruthy(); // <aside>
    expect(screen.getByRole('contentinfo')).toBeTruthy(); // <footer>

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink.getAttribute('href')).toBe('#main-workspace');
    expect(main.id).toBe('main-workspace');

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(main);
  });

  it('exposes role="dialog", aria-modal, aria-labelledby on restoration overlay and moves focus to cancel button', async () => {
    // Trigger restoration flow by providing a saved active connection and hanging ssh_connect
    mocks.activeConnections = [
      { id: 'saved-1', name: 'Restore Host', host: '10.0.0.9', protocol: 'SSH' },
    ];
    mocks.invoke.mockImplementation(() => new Promise(() => {}));

    render(<App />);

    const dialog = await screen.findByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const labelledBy = dialog.getAttribute('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: /Bringing your connections back online/ })).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toContain(
      'Bringing your connections back online',
    );

    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    await waitFor(() => {
      expect(document.activeElement).toBe(cancelButton);
    });
    expect(screen.queryByRole('main')).toBeNull();
    const background = document.getElementById('main-workspace')!;
    background.focus();
    expect(document.activeElement).toBe(cancelButton);
    fireEvent.click(cancelButton);
    await waitFor(() => expect(document.activeElement).toBe(background));
  });
});
