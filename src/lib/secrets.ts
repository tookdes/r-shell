/**
 * Credential encryption helpers backed by Tauri AES-256-GCM commands.
 *
 * The outer `enc:v1:` marker remains stable for storage compatibility. New
 * backend payloads start with `v3:` and use a platform master key. macOS
 * persists that key in the app data directory without touching Keychain for
 * new writes; other platforms use the OS keychain. Older `v2:` payloads are
 * decrypted through the compatibility path and re-sealed on the next save.
 */

import { invoke } from '@tauri-apps/api/core';

const ENC_PREFIX = 'enc:v1:';
const CURRENT_PAYLOAD_PREFIX = 'v3:';

export function isEncryptedSecret(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

export function isKeychainEncryptedSecret(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.startsWith(`${ENC_PREFIX}${CURRENT_PAYLOAD_PREFIX}`);
}

export async function encryptSecret(value: string): Promise<string> {
  if (!value) return value;
  if (isKeychainEncryptedSecret(value)) return value;

  // Older encrypted values (including v2 Keychain-backed values) must be
  // opened and immediately re-sealed with the current platform key. This makes
  // migration incremental and keeps normal macOS saves away from Keychain.
  const plaintext = isEncryptedSecret(value) ? await decryptSecret(value) : value;
  const cipher = await invoke<string>('secrets_encrypt', { plaintext });
  return `${ENC_PREFIX}${cipher}`;
}

export async function decryptSecret(value: string | undefined | null): Promise<string> {
  if (!value) return '';
  if (!isEncryptedSecret(value)) return value;
  const cipher = value.slice(ENC_PREFIX.length);
  return invoke<string>('secrets_decrypt', { ciphertext: cipher });
}

export async function decryptConnectionSecrets<T extends {
  password?: string;
  passphrase?: string;
  vncPassword?: string;
  privateKeyData?: string;
  proxyPassword?: string;
}>(connection: T): Promise<T> {
  const next = { ...connection };
  if (next.password) next.password = await decryptSecret(next.password);
  if (next.passphrase) next.passphrase = await decryptSecret(next.passphrase);
  if (next.vncPassword) next.vncPassword = await decryptSecret(next.vncPassword);
  if (next.privateKeyData) next.privateKeyData = await decryptSecret(next.privateKeyData);
  if (next.proxyPassword) next.proxyPassword = await decryptSecret(next.proxyPassword);
  return next;
}

export async function encryptConnectionSecrets<T extends {
  password?: string;
  passphrase?: string;
  vncPassword?: string;
  privateKeyData?: string;
  proxyPassword?: string;
}>(connection: T): Promise<T> {
  const next = { ...connection };
  if (next.password) next.password = await encryptSecret(next.password);
  if (next.passphrase) next.passphrase = await encryptSecret(next.passphrase);
  if (next.vncPassword) next.vncPassword = await encryptSecret(next.vncPassword);
  if (next.privateKeyData) next.privateKeyData = await encryptSecret(next.privateKeyData);
  if (next.proxyPassword) next.proxyPassword = await encryptSecret(next.proxyPassword);
  return next;
}
