import { beforeEach, describe, expect, it } from 'vitest';
import {
  ConnectionStorageManager,
  getStorageCorruption,
  resetStorageCorruptionForTests,
} from '../lib/connection-storage';

const CONNECTIONS_KEY = 'r-shell-connections';
const FOLDERS_KEY = 'r-shell-connection-folders';

describe('connection storage corruption guard', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStorageCorruptionForTests();
  });

  it('preserves malformed connection data and blocks replace imports', () => {
    localStorage.setItem(CONNECTIONS_KEY, '{"broken"');

    expect(ConnectionStorageManager.getConnections()).toEqual([]);
    expect(getStorageCorruption().connections).toBe(true);

    expect(() =>
      ConnectionStorageManager.importConnections(
        JSON.stringify({ connections: [], folders: [] }),
        false,
      ),
    ).toThrow(/unreadable/i);

    expect(localStorage.getItem(CONNECTIONS_KEY)).toBe('{"broken"');
  });

  it('keeps a malformed folder store read-only until it is repaired', () => {
    localStorage.setItem(FOLDERS_KEY, '[not-json');

    expect(ConnectionStorageManager.getFolders()).toEqual([]);
    expect(getStorageCorruption().folders).toBe(true);
    expect(() => ConnectionStorageManager.createFolder('must-not-overwrite')).toThrow(
      /write refused/i,
    );
    expect(localStorage.getItem(FOLDERS_KEY)).toBe('[not-json');

    localStorage.setItem(FOLDERS_KEY, '[]');
    expect(ConnectionStorageManager.getFolders()).toEqual([]);
    expect(getStorageCorruption().folders).toBe(false);

    ConnectionStorageManager.createFolder('recovered');
    expect(ConnectionStorageManager.getFolders().map((folder) => folder.name)).toContain(
      'recovered',
    );
  });
});
