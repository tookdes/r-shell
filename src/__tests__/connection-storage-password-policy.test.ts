import { beforeEach, describe, expect, it } from 'vitest';
import { ConnectionStorageManager } from '../lib/connection-storage';

function savePasswordConnection(id: string) {
  return ConnectionStorageManager.saveConnectionWithId(id, {
    name: 'Password Server',
    host: 'example.com',
    port: 22,
    username: 'root',
    protocol: 'SSH',
    authMethod: 'password',
    password: 'enc:v1:v2:test-ciphertext',
  });
}

describe('connection password persistence policy', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('persists encrypted credentials by default when the setting is absent', () => {
    savePasswordConnection('default-save');
    expect(ConnectionStorageManager.getConnection('default-save')?.password)
      .toBe('enc:v1:v2:test-ciphertext');
  });

  it('migrates the legacy default false value to password saving enabled', () => {
    localStorage.setItem('sshClientSettings', JSON.stringify({ savePasswords: false }));
    savePasswordConnection('legacy-default-false');
    expect(ConnectionStorageManager.getConnection('legacy-default-false')?.password)
      .toBe('enc:v1:v2:test-ciphertext');
  });

  it('strips credentials only when password saving was explicitly disabled by the user', () => {
    localStorage.setItem(
      'sshClientSettings',
      JSON.stringify({ savePasswords: false, savePasswordsExplicit: true }),
    );
    savePasswordConnection('disabled-save');
    expect(ConnectionStorageManager.getConnection('disabled-save')?.password).toBeUndefined();
  });

  it('does not discard credentials because of a malformed settings blob', () => {
    localStorage.setItem('sshClientSettings', '{broken json');
    savePasswordConnection('malformed-settings');
    expect(ConnectionStorageManager.getConnection('malformed-settings')?.password)
      .toBe('enc:v1:v2:test-ciphertext');
  });
});
