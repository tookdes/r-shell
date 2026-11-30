//! AES-256-GCM encryption for credentials stored by the frontend.
//!
//! New writes use a random app master key and the versioned payload
//! `v3:<nonce-b64>:<ciphertext-b64>`. On macOS the master key is file-backed
//! under the app data directory and new saves never touch Keychain; other
//! platforms keep using the OS keychain. Older v2 payloads remain readable.
//! Legacy payloads remain readable with the historical
//! `{data_dir}/r-shell/.secrets_key` so existing saved credentials are not
//! lost during migration.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;
const V2_PREFIX: &str = "v2:";
const V3_PREFIX: &str = "v3:";
const MASTER_KEY_SERVICE: &str = "com.aiden.r-shell.dataprotection";
const MASTER_KEY_USER: &str = "connection-secrets";
const FILE_MASTER_KEY_NAME: &str = ".master_key";

static MASTER_KEY_CACHE: Mutex<Option<[u8; KEY_LEN]>> = Mutex::new(None);

fn data_dir() -> PathBuf {
    if let Some(dir) = dirs::data_dir() {
        return dir.join("r-shell");
    }
    PathBuf::from(".").join("r-shell-data")
}

fn legacy_key_path() -> PathBuf {
    data_dir().join(".secrets_key")
}

fn file_master_key_path() -> PathBuf {
    data_dir().join(FILE_MASTER_KEY_NAME)
}

fn decode_file_master_key(bytes: &[u8], path: &Path) -> Result<[u8; KEY_LEN], String> {
    if bytes.len() != KEY_LEN {
        return Err(format!(
            "file-backed master key at {} has wrong length",
            path.display()
        ));
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(bytes);
    Ok(key)
}

fn read_file_master_key(path: &Path) -> Result<Option<[u8; KEY_LEN]>, String> {
    match fs::read(path) {
        Ok(bytes) => decode_file_master_key(&bytes, path).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "failed to read file-backed master key at {}: {e}",
            path.display()
        )),
    }
}

fn persist_file_master_key(path: &Path, key: &[u8; KEY_LEN]) -> Result<[u8; KEY_LEN], String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "failed to create master key directory {}: {e}",
                parent.display()
            )
        })?;
    }

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    match options.open(path) {
        Ok(mut file) => {
            file.write_all(key).map_err(|e| {
                format!(
                    "failed to write file-backed master key at {}: {e}",
                    path.display()
                )
            })?;
            file.sync_all().map_err(|e| {
                format!(
                    "failed to sync file-backed master key at {}: {e}",
                    path.display()
                )
            })?;
            Ok(*key)
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => read_file_master_key(path)?
            .ok_or_else(|| {
                format!(
                    "file-backed master key disappeared while creating {}",
                    path.display()
                )
            }),
        Err(e) => Err(format!(
            "failed to create file-backed master key at {}: {e}",
            path.display()
        )),
    }
}

fn load_or_create_file_master_key(
    path: &Path,
    seed: Option<[u8; KEY_LEN]>,
) -> Result<[u8; KEY_LEN], String> {
    if let Some(key) = read_file_master_key(path)? {
        return Ok(key);
    }

    let key = match seed {
        Some(key) => key,
        None => {
            let mut key = [0u8; KEY_LEN];
            random_fill(&mut key)?;
            key
        }
    };
    persist_file_master_key(path, &key)
}

fn random_fill(buf: &mut [u8]) -> Result<(), String> {
    getrandom::fill(buf).map_err(|e| format!("rng failed: {e}"))
}

fn decode_keychain_master_key(stored: &str) -> Result<[u8; KEY_LEN], String> {
    let decoded = BASE64
        .decode(stored.trim())
        .map_err(|e| format!("stored master key is corrupt: {e}"))?;
    if decoded.len() != KEY_LEN {
        return Err("stored master key has wrong length".into());
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&decoded);
    Ok(key)
}

fn read_keychain_master_key() -> Result<Option<[u8; KEY_LEN]>, String> {
    let entry = keyring::Entry::new(MASTER_KEY_SERVICE, MASTER_KEY_USER)
        .map_err(|e| format!("failed to open OS keychain entry: {e}"))?;
    match entry.get_password() {
        Ok(stored) => decode_keychain_master_key(&stored).map(Some),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("failed to read master key from OS keychain: {e}")),
    }
}

#[cfg(not(target_os = "macos"))]
fn load_or_create_keychain_master_key() -> Result<[u8; KEY_LEN], String> {
    if let Some(key) = read_keychain_master_key()? {
        return Ok(key);
    }

    let entry = keyring::Entry::new(MASTER_KEY_SERVICE, MASTER_KEY_USER)
        .map_err(|e| format!("failed to open OS keychain entry: {e}"))?;
    let mut key = [0u8; KEY_LEN];
    random_fill(&mut key)?;
    entry
        .set_password(&BASE64.encode(key))
        .map_err(|e| format!("failed to store master key in OS keychain: {e}"))?;
    Ok(key)
}

#[cfg(target_os = "macos")]
fn load_platform_master_key() -> Result<[u8; KEY_LEN], String> {
    // New macOS writes never touch Keychain. Ad-hoc/re-signed builds can lose
    // access to a Keychain item and trigger an authorization prompt on every
    // save. The app-data key is stable across upgrades and avoids that path.
    load_or_create_file_master_key(&file_master_key_path(), None)
}

#[cfg(not(target_os = "macos"))]
fn load_platform_master_key() -> Result<[u8; KEY_LEN], String> {
    load_or_create_keychain_master_key()
}

fn master_key() -> Result<[u8; KEY_LEN], String> {
    if let Some(key) = *MASTER_KEY_CACHE
        .lock()
        .map_err(|e| format!("key cache lock poisoned: {e}"))?
    {
        return Ok(key);
    }

    let key = load_platform_master_key()?;
    *MASTER_KEY_CACHE
        .lock()
        .map_err(|e| format!("key cache lock poisoned: {e}"))? = Some(key);
    Ok(key)
}

fn load_legacy_key() -> Result<[u8; KEY_LEN], String> {
    let path = legacy_key_path();
    let bytes = fs::read(&path).map_err(|e| {
        format!(
            "legacy secrets key is unavailable at {}: {e}",
            path.display()
        )
    })?;
    if bytes.len() != KEY_LEN {
        return Err("legacy secrets key file is corrupted".into());
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&bytes);
    Ok(key)
}

fn encrypt_versioned_with_key(
    version: &str,
    plaintext: &str,
    key: &[u8; KEY_LEN],
) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("aes init: {e}"))?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    random_fill(&mut nonce_bytes)?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_bytes())
        .map_err(|e| format!("encrypt failed: {e}"))?;
    Ok(format!(
        "{}:{}:{}",
        version,
        BASE64.encode(nonce_bytes),
        BASE64.encode(ciphertext)
    ))
}

fn decrypt_versioned_with_key(
    payload: &str,
    version: &str,
    key: &[u8; KEY_LEN],
) -> Result<String, String> {
    let mut parts = payload.splitn(3, ':');
    if parts.next() != Some(version) {
        return Err("unrecognized sealed secret format".into());
    }
    let nonce_b64 = parts.next().ok_or("missing nonce")?;
    let ciphertext_b64 = parts.next().ok_or("missing ciphertext")?;
    let nonce = BASE64
        .decode(nonce_b64)
        .map_err(|e| format!("invalid nonce: {e}"))?;
    if nonce.len() != NONCE_LEN {
        return Err("invalid nonce length".into());
    }
    let ciphertext = BASE64
        .decode(ciphertext_b64)
        .map_err(|e| format!("invalid ciphertext: {e}"))?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("aes init: {e}"))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce), ciphertext.as_ref())
        .map_err(|_| "decrypt failed (wrong key or corrupted data)".to_string())?;
    String::from_utf8(plain).map_err(|e| format!("utf8: {e}"))
}

fn encrypt_v3_with_key(plaintext: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    encrypt_versioned_with_key("v3", plaintext, key)
}

fn decrypt_v3_with_key(payload: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    decrypt_versioned_with_key(payload, "v3", key)
}

fn decrypt_v2_with_key(payload: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    decrypt_versioned_with_key(payload, "v2", key)
}

#[cfg(target_os = "macos")]
fn decrypt_v2_compat(payload: &str) -> Result<String, String> {
    let path = file_master_key_path();

    if let Some(file_key) = read_file_master_key(&path)? {
        match decrypt_v2_with_key(payload, &file_key) {
            Ok(plaintext) => return Ok(plaintext),
            Err(file_error) => {
                // A v2 value may predate the file-backed macOS key. Only in
                // that legacy-decrypt case do we ask Keychain for the old key.
                match read_keychain_master_key() {
                    Ok(Some(keychain_key)) => {
                        return decrypt_v2_with_key(payload, &keychain_key).map_err(|_| file_error);
                    }
                    Ok(None) => return Err(file_error),
                    Err(error) => {
                        tracing::warn!("Unable to read legacy macOS Keychain master key: {error}");
                        return Err(file_error);
                    }
                }
            }
        }
    }

    // No file key exists yet. Try an actual legacy Keychain value first so a
    // successful old credential can migrate to the stable file key. New saves
    // never execute this path because they create the file key directly.
    match read_keychain_master_key() {
        Ok(Some(keychain_key)) => {
            if let Ok(plaintext) = decrypt_v2_with_key(payload, &keychain_key) {
                load_or_create_file_master_key(&path, Some(keychain_key))?;
                return Ok(plaintext);
            }
        }
        Ok(None) => {}
        Err(error) => {
            tracing::warn!("Unable to read legacy macOS Keychain master key: {error}");
        }
    }

    decrypt_v2_with_key(payload, &master_key()?)
}

#[cfg(not(target_os = "macos"))]
fn decrypt_v2_compat(payload: &str) -> Result<String, String> {
    decrypt_v2_with_key(payload, &master_key()?)
}

fn decrypt_legacy_with_key(blob_b64: &str, key: &[u8; KEY_LEN]) -> Result<String, String> {
    let blob = BASE64
        .decode(blob_b64.trim())
        .map_err(|e| format!("invalid legacy ciphertext: {e}"))?;
    if blob.len() < NONCE_LEN + 16 {
        return Err("legacy ciphertext too short".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("aes init: {e}"))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&blob[..NONCE_LEN]), &blob[NONCE_LEN..])
        .map_err(|_| "legacy decrypt failed (wrong key or corrupted data)".to_string())?;
    String::from_utf8(plain).map_err(|e| format!("utf8: {e}"))
}

pub fn encrypt_string(plaintext: &str) -> Result<String, String> {
    encrypt_v3_with_key(plaintext, &master_key()?)
}

pub fn decrypt_string(payload: &str) -> Result<String, String> {
    let payload = payload.trim();
    if payload.starts_with(V3_PREFIX) {
        decrypt_v3_with_key(payload, &master_key()?)
    } else if payload.starts_with(V2_PREFIX) {
        decrypt_v2_compat(payload)
    } else {
        decrypt_legacy_with_key(payload, &load_legacy_key()?)
    }
}

#[allow(dead_code)]
pub fn looks_encrypted(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.starts_with(V2_PREFIX) || trimmed.starts_with(V3_PREFIX) {
        return true;
    }
    if trimmed.len() < 24 {
        return false;
    }
    BASE64
        .decode(trimmed)
        .map(|raw| raw.len() >= NONCE_LEN + 16)
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_master_key_round_trip_is_stable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("master.key");
        let first = load_or_create_file_master_key(&path, None).unwrap();
        let second = load_or_create_file_master_key(&path, None).unwrap();
        assert_eq!(first, second);
        assert_eq!(fs::read(path).unwrap().len(), KEY_LEN);
    }

    #[test]
    fn file_master_key_can_seed_keychain_migration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("master.key");
        let seed = [23u8; KEY_LEN];
        assert_eq!(
            load_or_create_file_master_key(&path, Some(seed)).unwrap(),
            seed
        );
        assert_eq!(read_file_master_key(&path).unwrap(), Some(seed));
    }

    #[test]
    fn file_master_key_rejects_wrong_length() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("master.key");
        fs::write(&path, [1u8; KEY_LEN - 1]).unwrap();
        assert!(read_file_master_key(&path).is_err());
    }

    #[test]
    fn v3_round_trip_is_versioned() {
        let key = [7u8; KEY_LEN];
        let sealed = encrypt_v3_with_key("secret-value", &key).unwrap();
        assert!(sealed.starts_with("v3:"));
        assert_eq!(decrypt_v3_with_key(&sealed, &key).unwrap(), "secret-value");
    }

    #[test]
    fn v3_rejects_wrong_key() {
        let sealed = encrypt_v3_with_key("secret-value", &[7u8; KEY_LEN]).unwrap();
        assert!(decrypt_v3_with_key(&sealed, &[8u8; KEY_LEN]).is_err());
    }

    #[test]
    fn v2_payload_remains_readable_with_its_key() {
        let key = [11u8; KEY_LEN];
        let sealed = encrypt_versioned_with_key("v2", "old-secret", &key).unwrap();
        assert!(sealed.starts_with("v2:"));
        assert_eq!(decrypt_v2_with_key(&sealed, &key).unwrap(), "old-secret");
    }

    #[test]
    fn legacy_format_remains_readable_with_legacy_key() {
        let key = [9u8; KEY_LEN];
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let nonce = [3u8; NONCE_LEN];
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), b"legacy".as_ref())
            .unwrap();
        let mut blob = nonce.to_vec();
        blob.extend_from_slice(&ciphertext);
        let encoded = BASE64.encode(blob);
        assert_eq!(decrypt_legacy_with_key(&encoded, &key).unwrap(), "legacy");
    }
}
