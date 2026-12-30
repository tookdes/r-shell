import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { GroupTabBar } from '../components/terminal/group-tab-bar';
import { FOCUS_VISIBLE_RING_CLASS } from '../components/ui/utils';
import type { TerminalTab } from '../lib/terminal-group-types';

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
}));

vi.mock('../lib/terminal-group-context', () => ({
  useTerminalGroups: () => ({
    dispatch: mocks.dispatch,
  }),
}));

vi.mock('../components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
  }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

vi.mock('../components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuShortcut: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSub: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSubTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSubContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

function makeTab(
  id: string,
  name: string,
  connectionStatus: TerminalTab['connectionStatus'] = 'connected',
): TerminalTab {
  return {
    id,
    name,
    tabType: 'terminal',
    connectionStatus,
    reconnectCount: 0,
  };
}

describe('GroupTabBar accessibility', () => {
  beforeEach(() => {
    mocks.dispatch.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('applies focus-visible ring to tab containers, focus-visible:opacity-100 to close buttons, and sr-only labels for status dots', () => {
    const tabs = [
      makeTab('tab-1', 'server-a', 'connected'),
      makeTab('tab-2', 'server-b', 'connecting'),
      makeTab('tab-3', 'server-c', 'disconnected'),
    ];

    const { container } = render(
      <GroupTabBar groupId="group-1" tabs={tabs} activeTabId="tab-1" />,
    );

    const tab1 = screen.getByRole('tab', { name: /server-a/ });
    fireEvent.focus(tab1);
    expect(tab1?.getAttribute('tabindex')).toBe('0');
    for (const token of FOCUS_VISIBLE_RING_CLASS.split(' ')) {
      expect(tab1?.className).toContain(token);
    }

    // Keyboard activation selects the tab
    const tab2 = screen.getByRole('tab', { name: /server-b/ });
    fireEvent.keyDown(tab2, { key: 'Enter' });
    expect(mocks.dispatch).toHaveBeenCalledWith({
      type: 'ACTIVATE_TAB',
      groupId: 'group-1',
      tabId: 'tab-2',
    });

    // Close button becomes visible on keyboard focus and has accessible label
    const closeBtn = screen.getByRole('button', { name: 'Close server-a' });
    expect(closeBtn.className).toContain('focus-visible:opacity-100');

    // Status dots have accessible text equivalents
    expect(container.querySelector('[data-tab-id="tab-1"] .sr-only')?.textContent).toBe('Connected');
    expect(container.querySelector('[data-tab-id="tab-2"] .sr-only')?.textContent).toBe('Connecting...');
    expect(container.querySelector('[data-tab-id="tab-3"] .sr-only')?.textContent).toBe('Disconnected');
  });
});
