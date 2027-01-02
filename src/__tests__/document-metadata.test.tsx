import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import i18n, { AUTO, applyLanguageFromPreference, changeLanguage } from '../lib/i18n';
import {
  formatDocumentTitle,
  formatFileViewerTitle,
  syncDocumentLanguage,
  syncDocumentTitle,
  useDocumentTitle,
} from '../lib/document-metadata';
import type { TerminalGroupState, TerminalTab } from '../lib/terminal-group-types';
import { FileViewerWindow } from '../FileViewerWindow';
import App from '../App';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), message: vi.fn() },
  fileEditorProps: [] as Array<{ connectionId: string; filePath: string; fileName: string }>,
}));

let mockState: TerminalGroupState;

function makeEmptyState(): TerminalGroupState {
  return {
    groups: { 'group-1': { id: 'group-1', tabs: [], activeTabId: null } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap: {},
  };
}

function makeTabState(tabs: TerminalTab[], activeTabId: string): TerminalGroupState {
  const tabToGroupMap: Record<string, string> = {};
  for (const tab of tabs) {
    tabToGroupMap[tab.id] = 'group-1';
  }
  return {
    groups: { 'group-1': { id: 'group-1', tabs, activeTabId } },
    activeGroupId: 'group-1',
    gridLayout: { type: 'leaf', groupId: 'group-1' },
    nextGroupId: 2,
    tabToGroupMap,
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

vi.mock('../components/file-editor-view', () => ({
  FileEditorView: (props: { connectionId: string; filePath: string; fileName: string }) => {
    mocks.fileEditorProps.push(props);
    return <div data-testid="mock-file-editor">{props.fileName}</div>;
  },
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
vi.mock('../components/welcome-screen', () => ({
  WelcomeScreen: () => <div data-testid="mock-welcome-screen">Welcome</div>,
}));
vi.mock('../components/status-bar', () => ({
  StatusBar: () => <div data-testid="mock-status-bar">Status</div>,
}));
vi.mock('../components/connection-dialog', () => ({ ConnectionDialog: () => null }));
vi.mock('../components/settings-modal', () => ({ SettingsModal: () => null }));
vi.mock('../components/menu-bar', () => ({
  MenuBar: () => <div data-testid="mock-menu-bar">Menu</div>,
}));
vi.mock('../components/ui/resizable', () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}));
vi.mock('../lib/connection-backup', () => ({
  backupConnectionsNow: vi.fn().mockResolvedValue(undefined),
  restoreConnectionsIfEmpty: vi.fn().mockResolvedValue(false),
}));

describe('document-metadata helpers', () => {
  beforeEach(async () => {
    localStorage.clear();
    mocks.invoke.mockReset();
    mocks.invoke.mockRejectedValue(new Error('no tauri bridge'));
    await changeLanguage('en');
    document.title = 'Initial';
    document.documentElement.lang = 'en';
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
  });

  it('syncDocumentLanguage updates documentElement.lang and falls back to en when blank', () => {
    syncDocumentLanguage('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');

    syncDocumentLanguage('   ');
    expect(document.documentElement.lang).toBe('en');

    syncDocumentLanguage(undefined);
    expect(document.documentElement.lang).toBe('en');
  });

  it('syncDocumentTitle ignores blank strings and updates document.title', () => {
    syncDocumentTitle('Prod Server - R-Shell');
    expect(document.title).toBe('Prod Server - R-Shell');

    syncDocumentTitle('   ');
    expect(document.title).toBe('Prod Server - R-Shell');
  });

  it('formats main window and file viewer titles across locales', async () => {
    expect(formatDocumentTitle(i18n.t, null)).toBe('R-Shell - SSH Client');
    expect(formatDocumentTitle(i18n.t, 'Prod Server')).toBe('Prod Server - R-Shell');
    expect(formatFileViewerTitle(i18n.t, 'nginx.conf')).toBe('nginx.conf - R-Shell');
    expect(formatFileViewerTitle(i18n.t, '')).toBe('Untitled - R-Shell');

    await changeLanguage('zh-CN');
    expect(formatDocumentTitle(i18n.t, null)).toBe('R-Shell - SSH 客户端');
    expect(formatDocumentTitle(i18n.t, '生产服务器')).toBe('生产服务器 - R-Shell');
    expect(formatFileViewerTitle(i18n.t, 'nginx.conf')).toBe('nginx.conf - R-Shell');
    expect(formatFileViewerTitle(i18n.t, undefined)).toBe('未命名 - R-Shell');
  });

  it('useDocumentTitle hook updates document.title when prop changes', () => {
    function Harness({ title }: { title: string }) {
      useDocumentTitle(title);
      return null;
    }

    const { rerender } = render(<Harness title="First - R-Shell" />);
    expect(document.title).toBe('First - R-Shell');

    rerender(<Harness title="Second - R-Shell" />);
    expect(document.title).toBe('Second - R-Shell');
  });
});

describe('main window document.title sync', () => {
  beforeEach(async () => {
    localStorage.clear();
    mocks.invoke.mockReset();
    mocks.invoke.mockRejectedValue(new Error('no tauri bridge'));
    await changeLanguage('en');
    mockState = makeEmptyState();
  });

  afterEach(() => {
    cleanup();
  });

  it('falls back to localized application title when no tab is open', async () => {
    mockState = makeEmptyState();
    render(<App />);

    await waitFor(() => {
      expect(document.title).toBe('R-Shell - SSH Client');
    });

    await act(async () => {
      await changeLanguage('zh-CN');
    });

    await waitFor(() => {
      expect(document.title).toBe('R-Shell - SSH 客户端');
      expect(document.documentElement.lang).toBe('zh-CN');
    });
  });

  it('displays the active tab name and application name when a tab is active', async () => {
    mockState = makeTabState(
      [
        {
          id: 'conn-1',
          name: 'Prod Server',
          protocol: 'SSH',
          host: 'example.com',
          username: 'root',
          connectionStatus: 'connected',
          reconnectCount: 0,
        },
      ],
      'conn-1',
    );
    render(<App />);

    await waitFor(() => {
      expect(document.title).toBe('Prod Server - R-Shell');
    });
  });
});

describe('FileViewerWindow document metadata sync', () => {
  beforeEach(async () => {
    localStorage.clear();
    mocks.invoke.mockReset();
    mocks.fileEditorProps = [];
    mocks.invoke.mockRejectedValue(new Error('no tauri bridge'));
    await changeLanguage('en');
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState({}, '', '/');
  });

  it('sets document.title from fileName and application name', async () => {
    window.history.replaceState(
      {},
      '',
      '/?mode=file-viewer&connectionId=conn-1&filePath=%2Fetc%2Fnginx.conf&fileName=nginx.conf',
    );

    render(<FileViewerWindow />);

    await waitFor(() => {
      expect(document.title).toBe('nginx.conf - R-Shell');
    });
  });

  it('preserves the exact file name and path after one URL decoding pass', async () => {
    const name = ' %2F report%20 final ';
    const path = '/docs/' + name;
    const query = new URLSearchParams({ mode: 'file-viewer', connectionId: 'test', filePath: path, fileName: name });
    window.history.replaceState({}, '', '/?' + query);
    render(<FileViewerWindow />);
    await waitFor(() => {
      expect(mocks.fileEditorProps[mocks.fileEditorProps.length - 1]).toMatchObject({ fileName: name, filePath: path });
      expect(document.title).toBe('%2F report%20 final - R-Shell');
    });
  });

  it('does not let a slow AUTO lookup undo a newer explicit preference in another window', async () => {
    localStorage.setItem('r-shell-language', AUTO);
    let resolveLocale!: (value: string) => void;
    const oldLocale = new Promise<string>((resolve) => { resolveLocale = resolve; });
    mocks.invoke.mockImplementation((cmd: string) =>
      cmd === 'get_system_locale' ? oldLocale : Promise.resolve(undefined));
    const first = applyLanguageFromPreference();
    localStorage.setItem('r-shell-language', 'en');
    window.dispatchEvent(new StorageEvent('storage', { key: 'r-shell-language', newValue: 'en' }));
    await Promise.resolve();
    resolveLocale('zh-CN');
    await first;
    expect(document.documentElement.lang).toBe('en');
    expect(i18n.language).toBe('en');
  });

  it('uses localized untitled fallback when fileName is omitted', async () => {
    window.history.replaceState({}, '', '/?mode=file-viewer&connectionId=conn-1');

    render(<FileViewerWindow />);

    await waitFor(() => {
      expect(document.title).toBe('Untitled - R-Shell');
    });

    await act(async () => {
      await changeLanguage('zh-CN');
    });

    await waitFor(() => {
      expect(document.title).toBe('未命名 - R-Shell');
      expect(document.documentElement.lang).toBe('zh-CN');
    });
  });

  it('resolves AUTO OS locale to zh-CN on mount in standalone file viewer window', async () => {
    localStorage.setItem('r-shell-language', AUTO);
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'get_system_locale') return Promise.resolve('zh-CN');
      return Promise.reject(new Error('unexpected command'));
    });
    window.history.replaceState({}, '', '/?mode=file-viewer&connectionId=conn-1');

    render(<FileViewerWindow />);

    await waitFor(() => {
      expect(i18n.language).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(document.title).toBe('未命名 - R-Shell');
    });
  });
});
