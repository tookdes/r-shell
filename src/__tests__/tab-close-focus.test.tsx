import React, { useReducer, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  computeTabCloseFocusTarget,
  useTabCloseFocus,
  type TabGroupFocusSnapshot,
} from '@/hooks/use-tab-close-focus';
import { GroupTabBar } from '@/components/terminal/group-tab-bar';
import { TerminalCallbacksProvider } from '@/lib/terminal-callbacks-context';
import { terminalGroupReducer } from '@/lib/terminal-group-reducer';
import type { TerminalGroupState, TerminalTab } from '@/lib/terminal-group-types';

const groupContextHolder: {
  state: TerminalGroupState;
  dispatch: React.Dispatch<Parameters<typeof terminalGroupReducer>[1]>;
} = {
  state: {
    activeGroupId: 'group-1',
    groups: {},
    tabToGroupMap: {},
    gridLayout: { type: 'group', groupId: 'group-1' },
  },
  dispatch: () => {},
};

vi.mock('@/lib/terminal-group-context', () => ({
  useTerminalGroups: () => ({
    state: groupContextHolder.state,
    dispatch: groupContextHolder.dispatch,
  }),
}));

vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuShortcut: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div role="menu">{children}</div>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" role="menuitem" onClick={onClick}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSub: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function makeTab(id: string, name: string): TerminalTab {
  return {
    id,
    name,
    tabType: 'terminal',
    connectionStatus: 'connected',
    reconnectCount: 0,
  };
}

function makeInitialState(tabs: TerminalTab[], activeTabId: string | null = tabs[0]?.id ?? null): TerminalGroupState {
  const tabToGroupMap: Record<string, string> = {};
  for (const tab of tabs) {
    tabToGroupMap[tab.id] = 'group-1';
  }
  return {
    activeGroupId: 'group-1',
    groups: {
      'group-1': {
        id: 'group-1',
        tabs,
        activeTabId,
      },
    },
    tabToGroupMap,
    gridLayout: { type: 'group', groupId: 'group-1' },
  };
}

function TestWorkspaceHarness({
  initialTabs,
  asyncCloseResolver,
}: {
  initialTabs: TerminalTab[];
  asyncCloseResolver?: () => Promise<void>;
}) {
  const [state, dispatch] = useReducer(terminalGroupReducer, initialTabs, (tabs) =>
    makeInitialState(tabs),
  );
  const mainContentRef = useRef<HTMLElement | null>(null);
  groupContextHolder.state = state;
  groupContextHolder.dispatch = dispatch;

  const { prepareTabCloseFocus } = useTabCloseFocus({
    groups: state.groups,
    mainContentRef,
  });

  const group = state.groups['group-1'];

  const handleCloseTab = async (tabId: string, fromShortcut = false) => {
    prepareTabCloseFocus([tabId], { groupId: 'group-1', fromShortcut });
    if (asyncCloseResolver) {
      await asyncCloseResolver();
    }
    dispatch({ type: 'REMOVE_TAB', groupId: 'group-1', tabId });
  };

  const handleCloseTabs = async (tabIds: string[]) => {
    prepareTabCloseFocus(tabIds, { groupId: 'group-1' });
    for (const tabId of tabIds) {
      if (asyncCloseResolver) {
        await asyncCloseResolver();
      }
      dispatch({ type: 'REMOVE_TAB', groupId: 'group-1', tabId });
    }
  };

  const handleCloseAllTabs = async (groupId: string) => {
    const targetGroup = state.groups[groupId];
    if (!targetGroup) return;
    prepareTabCloseFocus(
      targetGroup.tabs.map((tab) => tab.id),
      { groupId },
    );
    if (asyncCloseResolver) {
      await asyncCloseResolver();
    }
    dispatch({ type: 'CLOSE_ALL_TABS', groupId });
  };

  return (
    <div>
      <aside>
        <input aria-label="Sidebar search" />
      </aside>
      <main id="main-workspace" ref={mainContentRef} tabIndex={-1}>
        {group && group.tabs.length > 0 && (
          <TerminalCallbacksProvider
            value={{
              onCloseTabs: handleCloseTabs,
            }}
          >
            <GroupTabBar
              groupId="group-1"
              tabs={group.tabs}
              activeTabId={group.activeTabId}
              onCloseTab={(tabId) => handleCloseTab(tabId, false)}
              onCloseAllTabs={handleCloseAllTabs}
            />
            {group.tabs.map((tab) => (
              <div key={tab.id} id={`terminal-panel-${tab.id}`}>
                <button
                  type="button"
                  onClick={() => {
                    void handleCloseTab(tab.id, true);
                  }}
                >
                  Shortcut close {tab.name}
                </button>
              </div>
            ))}
          </TerminalCallbacksProvider>
        )}
      </main>
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe('computeTabCloseFocusTarget', () => {
  it('picks next sibling, then previous sibling, then another group active tab, then workspace', () => {
    const singleGroup: Record<string, TabGroupFocusSnapshot> = {
      g1: {
        id: 'g1',
        tabs: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
        activeTabId: 't2',
      },
    };

    expect(computeTabCloseFocusTarget(singleGroup, ['t2'], 'g1')).toEqual({
      type: 'tab',
      tabId: 't3',
    });
    expect(computeTabCloseFocusTarget(singleGroup, ['t3'], 'g1')).toEqual({
      type: 'tab',
      tabId: 't2',
    });

    const multiGroup: Record<string, TabGroupFocusSnapshot> = {
      g1: { id: 'g1', tabs: [{ id: 't1' }], activeTabId: 't1' },
      g2: { id: 'g2', tabs: [{ id: 't2' }, { id: 't3' }], activeTabId: 't3' },
    };
    expect(computeTabCloseFocusTarget(multiGroup, ['t1'], 'g1')).toEqual({
      type: 'tab',
      tabId: 't3',
    });

    const lastTabGroup: Record<string, TabGroupFocusSnapshot> = {
      g1: { id: 'g1', tabs: [{ id: 't1' }], activeTabId: 't1' },
    };
    expect(computeTabCloseFocusTarget(lastTabGroup, ['t1'], 'g1')).toEqual({
      type: 'workspace',
    });
  });

  it('keeps focus on surviving active tab during bulk close', () => {
    const groups: Record<string, TabGroupFocusSnapshot> = {
      g1: {
        id: 'g1',
        tabs: [{ id: 't1' }, { id: 't2' }, { id: 't3' }],
        activeTabId: 't1',
      },
    };
    expect(computeTabCloseFocusTarget(groups, ['t2', 't3'], 'g1')).toEqual({
      type: 'tab',
      tabId: 't1',
    });
  });
});

describe('Tab-close post-commit focus restoration', () => {
  it('moves focus to next tab, previous tab, and #main-workspace when closing via TabBarCloseButton', async () => {
    render(
      <TestWorkspaceHarness
        initialTabs={[
          makeTab('t1', 'Alpha'),
          makeTab('t2', 'Beta'),
          makeTab('t3', 'Gamma'),
        ]}
      />,
    );

    // Close middle tab (Beta) -> focus moves to next tab (Gamma)
    const closeBeta = screen.getByRole('button', { name: 'Close Beta' });
    closeBeta.focus();
    fireEvent.click(closeBeta);

    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById('terminal-tab-t3'));
    });

    // Close last tab (Gamma) -> focus moves to previous tab (Alpha)
    const closeGamma = screen.getByRole('button', { name: 'Close Gamma' });
    closeGamma.focus();
    fireEvent.click(closeGamma);

    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById('terminal-tab-t1'));
    });

    // Close only remaining tab (Alpha) -> focus moves to #main-workspace
    const closeAlpha = screen.getByRole('button', { name: 'Close Alpha' });
    closeAlpha.focus();
    fireEvent.click(closeAlpha);

    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById('main-workspace'));
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('restores focus after async disconnect teardown finishes and tab unmounts', async () => {
    let resolveDisconnect!: () => void;
    const asyncCloseResolver = () =>
      new Promise<void>((resolve) => {
        resolveDisconnect = resolve;
      });

    render(
      <TestWorkspaceHarness
        initialTabs={[makeTab('t1', 'Alpha'), makeTab('t2', 'Beta')]}
        asyncCloseResolver={asyncCloseResolver}
      />,
    );

    const closeAlpha = screen.getByRole('button', { name: 'Close Alpha' });
    closeAlpha.focus();
    fireEvent.click(closeAlpha);

    // Before disconnect completes, Alpha is still mounted
    expect(document.getElementById('terminal-tab-t1')).toBeTruthy();

    await act(async () => {
      resolveDisconnect();
    });

    await waitFor(() => {
      expect(document.getElementById('terminal-tab-t1')).toBeNull();
      expect(document.activeElement).toBe(document.getElementById('terminal-tab-t2'));
    });
  });

  it('keeps the newer focus if the user moves into another input during async close', async () => {
    let resolveDisconnect!: () => void;
    render(
      <TestWorkspaceHarness
        initialTabs={[makeTab('t1', 'Alpha'), makeTab('t2', 'Beta')]}
        asyncCloseResolver={() => new Promise<void>((resolve) => { resolveDisconnect = resolve; })}
      />,
    );
    const closing = screen.getByRole('button', { name: 'Close Alpha' });
    closing.focus();
    fireEvent.click(closing);
    const sidebar = screen.getByRole('textbox', { name: 'Sidebar search' });
    sidebar.focus();
    await act(async () => { resolveDisconnect(); });
    expect(document.getElementById('terminal-tab-t1')).toBeNull();
    expect(document.activeElement).toBe(sidebar);
  });

  it('restores focus when closing via action menu (Close Others and Close All)', async () => {
    render(
      <TestWorkspaceHarness
        initialTabs={[
          makeTab('t1', 'Alpha'),
          makeTab('t2', 'Beta'),
          makeTab('t3', 'Gamma'),
        ]}
      />,
    );

    // ActionMenu "Close Other Tabs" on Alpha -> Beta and Gamma close, focus lands on Alpha
    const closeOthersButtons = screen.getAllByRole('menuitem', { name: /Close Other Tabs/i });
    closeOthersButtons[0].focus();
    fireEvent.click(closeOthersButtons[0]);

    await waitFor(() => {
      expect(document.getElementById('terminal-tab-t2')).toBeNull();
      expect(document.getElementById('terminal-tab-t3')).toBeNull();
      expect(document.activeElement).toBe(document.getElementById('terminal-tab-t1'));
    });

    // ActionMenu "Close All Tabs" -> focus lands on #main-workspace
    const closeAllButton = screen.getByRole('menuitem', { name: /Close All Tabs/i });
    closeAllButton.focus();
    fireEvent.click(closeAllButton);

    await waitFor(() => {
      expect(document.getElementById('terminal-tab-t1')).toBeNull();
      expect(document.activeElement).toBe(document.getElementById('main-workspace'));
    });
  });

  it('restores focus when closing via keyboard shortcut from inside the terminal pane', async () => {
    render(
      <TestWorkspaceHarness
        initialTabs={[makeTab('t1', 'Alpha'), makeTab('t2', 'Beta')]}
      />,
    );

    const shortcutBtn = screen.getByRole('button', { name: 'Shortcut close Alpha' });
    shortcutBtn.focus();
    fireEvent.click(shortcutBtn);

    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById('terminal-tab-t2'));
    });
  });

  it('does not steal focus when closing an inactive tab while typing in a sidebar input', async () => {
    render(
      <TestWorkspaceHarness
        initialTabs={[makeTab('t1', 'Alpha'), makeTab('t2', 'Beta')]}
      />,
    );

    const sidebarInput = screen.getByLabelText('Sidebar search');
    sidebarInput.focus();
    expect(document.activeElement).toBe(sidebarInput);

    // Click inactive tab close button without moving focus from sidebar input
    fireEvent.click(screen.getByRole('button', { name: 'Close Beta' }));

    await waitFor(() => {
      expect(document.getElementById('terminal-tab-t2')).toBeNull();
    });
    expect(document.activeElement).toBe(sidebarInput);
  });
});
