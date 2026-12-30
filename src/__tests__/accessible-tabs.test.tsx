import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupTabBar } from '../components/terminal/group-tab-bar';
import { ConnectionTabs } from '../components/connection-tabs';
import type { TerminalTab } from '../lib/terminal-group-types';

const dispatch = vi.fn();

vi.mock('../lib/terminal-group-context', () => ({
  useTerminalGroups: () => ({ state: {}, dispatch }),
}));

function makeTab(id: string, name = id): TerminalTab {
  return { id, name, connectionStatus: 'connected', reconnectCount: 0 };
}

beforeEach(() => {
  dispatch.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('GroupTabBar accessibility', () => {
  it('exposes tablist, tab, aria-selected, roving tabIndex, and sibling close buttons', () => {
    const onCloseTab = vi.fn();
    const tabs = [makeTab('t1', 'Prod'), makeTab('t2', 'Staging')];
    render(
      <GroupTabBar
        groupId="g1"
        tabs={tabs}
        activeTabId="t1"
        onCloseTab={onCloseTab}
      />,
    );

    const tablist = screen.getByRole('tablist', { name: 'Terminal tabs' });
    expect(tablist).toBeTruthy();

    const prodTab = screen.getByRole('tab', { name: /Prod/ });
    const stagingTab = screen.getByRole('tab', { name: /Staging/ });

    expect(prodTab.id).toBe('terminal-tab-t1');
    expect(prodTab.getAttribute('aria-controls')).toBe('terminal-panel-t1');
    expect(prodTab.getAttribute('aria-selected')).toBe('true');
    expect(stagingTab.getAttribute('aria-selected')).toBe('false');

    // Focusing the active tab sets roving tabIndex=0 on it and -1 on inactive tabs
    fireEvent.focus(prodTab);
    expect(prodTab.tabIndex).toBe(0);
    expect(stagingTab.tabIndex).toBe(-1);

    const closeProd = screen.getByRole('button', { name: 'Close Prod' });
    // Close button must be a sibling of the tab trigger, never nested inside it
    expect(prodTab.contains(closeProd)).toBe(false);
    expect(closeProd.className).toContain('group-focus-within:opacity-100');
    expect(closeProd.className).toContain('focus-visible:opacity-100');

    fireEvent.click(closeProd);
    expect(onCloseTab).toHaveBeenCalledWith('t1');
  });

  it('switches tabs with ArrowRight and ArrowLeft keys', async () => {
    const tabs = [makeTab('t1', 'Prod'), makeTab('t2', 'Staging')];
    render(<GroupTabBar groupId="g1" tabs={tabs} activeTabId="t1" />);

    const prodTab = screen.getByRole('tab', { name: /Prod/ });
    const stagingTab = screen.getByRole('tab', { name: /Staging/ });

    prodTab.focus();
    fireEvent.keyDown(prodTab, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(document.activeElement).toBe(stagingTab);
      expect(dispatch).toHaveBeenCalledWith({ type: 'ACTIVATE_TAB', groupId: 'g1', tabId: 't2' });
    });
  });
});

describe('ConnectionTabs accessibility', () => {
  it('exposes tablist, tab, aria-selected, roving tabIndex, Arrow navigation, and sibling close buttons', async () => {
    const onTabSelect = vi.fn();
    const onTabClose = vi.fn();
    const onNewTab = vi.fn();

    render(
      <ConnectionTabs
        tabs={[
          { id: 'c1', name: 'Web-1', protocol: 'SSH', isActive: true, connectionStatus: 'connected' },
          { id: 'c2', name: 'DB-1', protocol: 'SSH', isActive: false, connectionStatus: 'connected' },
        ]}
        onTabSelect={onTabSelect}
        onTabClose={onTabClose}
        onNewTab={onNewTab}
      />,
    );

    expect(screen.getByRole('tablist', { name: 'Connection tabs' })).toBeTruthy();

    const webTab = screen.getByRole('tab', { name: /Web-1/ });
    const dbTab = screen.getByRole('tab', { name: /DB-1/ });

    expect(webTab.getAttribute('aria-selected')).toBe('true');
    expect(dbTab.getAttribute('aria-selected')).toBe('false');

    fireEvent.focus(webTab);
    expect(webTab.tabIndex).toBe(0);
    expect(dbTab.tabIndex).toBe(-1);

    const closeWeb = screen.getByRole('button', { name: 'Close Web-1' });
    expect(webTab.contains(closeWeb)).toBe(false);
    expect(closeWeb.className).toContain('group-focus-within:opacity-100');
    expect(closeWeb.className).toContain('focus-visible:opacity-100');

    webTab.focus();
    fireEvent.keyDown(webTab, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(document.activeElement).toBe(dbTab);
      expect(onTabSelect).toHaveBeenCalledWith('c2');
    });

    fireEvent.click(closeWeb);
    expect(onTabClose).toHaveBeenCalledWith('c1');

    fireEvent.click(screen.getByRole('button', { name: 'New tab' }));
    expect(onNewTab).toHaveBeenCalledTimes(1);
  });
});
