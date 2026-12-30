import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager } from '../components/connection-manager';
import { ConnectionStorageManager } from '../lib/connection-storage';

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
}));

vi.mock('../lib/live-announcer', () => ({
  announce: mocks.announce,
}));

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

describe('ConnectionManager keyboard tree and move actions', () => {
  const folderWorkId = 'folder-work';
  const folderPersonalId = 'folder-personal';
  const connAlphaId = 'conn-alpha';
  const connBetaId = 'conn-beta';

  beforeEach(() => {
    localStorage.clear();
    mocks.announce.mockClear();

    localStorage.setItem(
      'r-shell-connection-folders',
      JSON.stringify([
        { id: folderWorkId, name: 'Work', path: 'Work', parentPath: undefined, sortOrder: 0, createdAt: new Date().toISOString() },
        { id: folderPersonalId, name: 'Personal', path: 'Personal', parentPath: undefined, sortOrder: 1, createdAt: new Date().toISOString() },
      ]),
    );

    localStorage.setItem(
      'r-shell-connections',
      JSON.stringify([
        { id: connAlphaId, name: 'Alpha', host: '10.0.0.1', port: 22, username: 'root', protocol: 'SSH', folder: 'Work', sortOrder: 0, createdAt: new Date().toISOString() },
        { id: connBetaId, name: 'Beta', host: '10.0.0.2', port: 22, username: 'root', protocol: 'SSH', folder: 'Work', sortOrder: 1, createdAt: new Date().toISOString() },
      ]),
    );

    ConnectionStorageManager.initialize();
  });

  afterEach(() => {
    cleanup();
  });

  it('supports WAI-ARIA tree roles, roving tabIndex, arrow navigation, expand/collapse, and Enter to connect', () => {
    const onSelect = vi.fn();
    const onConnect = vi.fn();
    const foldersRead = vi.spyOn(ConnectionStorageManager, 'getValidFolders');

    render(
      <ConnectionManager
        onConnectionSelect={onSelect}
        onConnectionConnect={onConnect}
        selectedConnectionId={null}
        activeConnections={new Set()}
      />,
    );

    expect(foldersRead).not.toHaveBeenCalled();
    foldersRead.mockRestore();
    const tree = screen.getByRole('tree', { name: 'Saved connections' });
    expect(tree).toBeTruthy();

    const treeItems = screen.getAllByRole('treeitem');
    expect(treeItems.length).toBeGreaterThanOrEqual(4);
    expect(treeItems[0].tabIndex).toBe(0);
    expect(treeItems[1].tabIndex).toBe(-1);

    const workFolder = treeItems.find((el) => el.textContent?.includes('Work'))!;
    expect(workFolder.getAttribute('aria-expanded')).toBe('true');

    // Focus Work folder and collapse with ArrowLeft
    workFolder.focus();
    fireEvent.keyDown(workFolder, { key: 'ArrowLeft' });
    expect(workFolder.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Alpha')).toBeNull();

    // Expand with ArrowRight
    fireEvent.keyDown(workFolder, { key: 'ArrowRight' });
    expect(workFolder.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Alpha')).toBeTruthy();

    // ArrowRight on expanded folder moves to first child (Alpha)
    fireEvent.keyDown(workFolder, { key: 'ArrowRight' });
    const alphaItem = screen.getAllByRole('treeitem').find((el) => el.textContent?.includes('Alpha'))!;
    expect(document.activeElement).toBe(alphaItem);
    expect(alphaItem.tabIndex).toBe(0);

    // ArrowDown moves to Beta
    fireEvent.keyDown(alphaItem, { key: 'ArrowDown' });
    const betaItem = screen.getAllByRole('treeitem').find((el) => el.textContent?.includes('Beta'))!;
    expect(document.activeElement).toBe(betaItem);

    fireEvent.keyDown(betaItem, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(betaItem, { key: 'Enter', keyCode: 229 });
    expect(onConnect).not.toHaveBeenCalled();
    expect(document.getElementById(workFolder.getAttribute('aria-owns')!)?.contains(alphaItem)).toBe(true);
    // Enter on connection invokes onConnectionConnect
    fireEvent.keyDown(betaItem, { key: 'Enter' });
    expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ id: connBetaId, name: 'Beta' }));
  });

  it('provides Move Up and Move Down context menu actions and announces moves', async () => {
    render(
      <ConnectionManager
        onConnectionSelect={vi.fn()}
        selectedConnectionId={null}
        activeConnections={new Set()}
      />,
    );

    const betaLabel = screen.getByText('Beta');
    fireEvent.contextMenu(betaLabel);

    const moveUp = await screen.findByText('Move Up');
    fireEvent.click(moveUp);

    expect(mocks.announce).toHaveBeenCalledWith('Beta moved to position 1 of 2');
    const stored = ConnectionStorageManager.getConnectionsByFolder('Work')
      .slice()
      .sort((a, b) => (a.sortOrder ?? Infinity) - (b.sortOrder ?? Infinity));
    expect(stored.map((c) => c.name)).toEqual(['Beta', 'Alpha']);
  });
});
