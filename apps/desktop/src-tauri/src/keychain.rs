//! Credential storage for fkd bearer tokens.
//! - On macOS: native macOS Keychain via `keyring` (`apple-native`, `SecItem*` APIs),
//!   service `"com.pitchfork.desktop"`, account keyed by normalized daemon URL.
//! - On non-macOS targets: atomic `0o600` file-backed fallback inside the Pitchfork
//!   data directory (`desktop-secrets.json`) so Linux tokens persist across restarts
//!   without ever logging secret values.

use tauri::Webview;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "com.pitchfork.desktop";

pub fn normalize_account(raw: &str) -> Result<String, String> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Account identifier contains invalid characters".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Account identifier cannot be empty".into());
    }
    if trimmed.len() > 512 {
        return Err("Account identifier is too long".into());
    }
    // Strip trailing slashes and any query/fragment so the same daemon URL always maps cleanly.
    let without_frag = trimmed.split(['#', '?']).next().unwrap_or(trimmed);
    let normalized = without_frag.trim_end_matches('/');
    if normalized.is_empty() {
        return Err("Account identifier cannot be empty".into());
    }
    Ok(normalized.to_ascii_lowercase())
}

#[cfg(target_os = "macos")]
mod backend {
    use super::KEYCHAIN_SERVICE;

    pub fn get(account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(err.to_string()),
        }
    }

    pub fn set(account: &str, token: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())?;
        entry.set_password(token).map_err(|e| e.to_string())
    }

    pub fn delete(account: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod backend {
    use std::collections::HashMap;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant, SystemTime};

    fn store_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    const FILE_LOCK_TIMEOUT: Duration = Duration::from_secs(5);
    const FILE_LOCK_STALE_AFTER: Duration = Duration::from_secs(30);

    #[derive(Debug)]
    pub(super) struct FileLockGuard {
        lock_path: PathBuf,
    }

    impl Drop for FileLockGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.lock_path);
        }
    }

    pub(super) fn acquire_file_lock_with_timeout(
        path: &Path,
        timeout: Duration,
        stale_after: Duration,
    ) -> Result<FileLockGuard, String> {
        let parent = path
            .parent()
            .ok_or_else(|| "Invalid secrets file path".to_string())?;
        ensure_private_dir(parent)?;
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("desktop-secrets.json");
        let lock_path = parent.join(format!(".{file_name}.lock"));
        let deadline = Instant::now() + timeout;
        loop {
            if Instant::now() >= deadline {
                return Err("Timed out waiting for secrets store lock".into());
            }
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&lock_path) {
                Ok(mut f) => {
                    let _ = writeln!(f, "{}", std::process::id());
                    return Ok(FileLockGuard { lock_path });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Ok(meta) = fs::metadata(&lock_path) {
                        if let Ok(modified) = meta.modified() {
                            if SystemTime::now()
                                .duration_since(modified)
                                .unwrap_or_default()
                                > stale_after
                            {
                                if fs::remove_file(&lock_path).is_ok() {
                                    if Instant::now() >= deadline {
                                        return Err(
                                            "Timed out waiting for secrets store lock".into()
                                        );
                                    }
                                    continue;
                                }
                                if Instant::now() >= deadline {
                                    return Err("Timed out waiting for secrets store lock".into());
                                }
                            }
                        }
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Err("Timed out waiting for secrets store lock".into());
                    }
                    std::thread::sleep(remaining.min(Duration::from_millis(10)));
                }
                Err(_) => return Err("Failed to acquire secrets store lock".into()),
            }
        }
    }

    fn acquire_file_lock(path: &Path) -> Result<FileLockGuard, String> {
        acquire_file_lock_with_timeout(path, FILE_LOCK_TIMEOUT, FILE_LOCK_STALE_AFTER)
    }

    fn ensure_private_dir(parent: &Path) -> Result<(), String> {
        fs::create_dir_all(parent).map_err(|_| "Failed to create secrets directory".to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|_| "Failed to secure secrets directory".to_string())?;
        }
        Ok(())
    }

    pub fn secrets_file_path() -> Result<PathBuf, String> {
        if let Ok(data_dir) = std::env::var("PITCHFORK_DATA_DIR") {
            let trimmed = data_dir.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("desktop-secrets.json"));
            }
        }
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed)
                    .join("pitchfork")
                    .join("desktop-secrets.json"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed)
                    .join(".local")
                    .join("share")
                    .join("pitchfork")
                    .join("desktop-secrets.json"));
            }
        }
        Err("Unable to resolve data directory for secret storage".into())
    }

    fn read_map(path: &Path) -> Result<HashMap<String, String>, String> {
        match fs::read_to_string(path) {
            Ok(raw) => {
                if raw.trim().is_empty() {
                    return Ok(HashMap::new());
                }
                serde_json::from_str::<HashMap<String, String>>(&raw)
                    .map_err(|_| "Stored secrets file is malformed".to_string())
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(_) => Err("Failed to read stored secrets file".into()),
        }
    }

    fn write_map_atomic(path: &Path, map: &HashMap<String, String>) -> Result<(), String> {
        let parent = path
            .parent()
            .ok_or_else(|| "Invalid secrets file path".to_string())?;
        ensure_private_dir(parent)?;

        let payload = serde_json::to_vec_pretty(map)
            .map_err(|_| "Failed to serialize secrets store".to_string())?;
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("desktop-secrets.json");
        let tmp_path = parent.join(format!(".{file_name}.{}.{nonce}.tmp", std::process::id()));

        let write_result = (|| -> Result<(), String> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts
                .open(&tmp_path)
                .map_err(|_| "Failed to open temporary secrets file".to_string())?;
            file.write_all(&payload)
                .map_err(|_| "Failed to write temporary secrets file".to_string())?;
            file.sync_all()
                .map_err(|_| "Failed to sync temporary secrets file".to_string())?;
            drop(file);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                    .map_err(|_| "Failed to secure temporary secrets file".to_string())?;
            }
            fs::rename(&tmp_path, path).map_err(|_| "Failed to commit secrets file".to_string())?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = fs::remove_file(&tmp_path);
        }
        write_result
    }

    pub fn get_at(path: &Path, account: &str) -> Result<Option<String>, String> {
        let _guard = store_lock()
            .lock()
            .map_err(|_| "Keychain store lock poisoned".to_string())?;
        Ok(read_map(path)?.get(account).cloned())
    }

    pub fn set_at(path: &Path, account: &str, token: &str) -> Result<(), String> {
        let _guard = store_lock()
            .lock()
            .map_err(|_| "Keychain store lock poisoned".to_string())?;
        let _file_lock = acquire_file_lock(path)?;
        let mut map = read_map(path)?;
        map.insert(account.to_string(), token.to_string());
        write_map_atomic(path, &map)
    }

    pub fn delete_at(path: &Path, account: &str) -> Result<(), String> {
        let _guard = store_lock()
            .lock()
            .map_err(|_| "Keychain store lock poisoned".to_string())?;
        let _file_lock = acquire_file_lock(path)?;
        let mut map = read_map(path)?;
        if map.remove(account).is_some() {
            write_map_atomic(path, &map)?;
        }
        Ok(())
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        get_at(&secrets_file_path()?, account)
    }

    pub fn set(account: &str, token: &str) -> Result<(), String> {
        set_at(&secrets_file_path()?, account, token)
    }

    pub fn delete(account: &str) -> Result<(), String> {
        delete_at(&secrets_file_path()?, account)
    }
}

pub fn get_token(account: &str) -> Result<Option<String>, String> {
    let key = normalize_account(account)?;
    backend::get(&key)
}

pub fn set_token(account: &str, token: &str) -> Result<(), String> {
    let key = normalize_account(account)?;
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return backend::delete(&key);
    }
    backend::set(&key, trimmed)
}

pub fn delete_token(account: &str) -> Result<(), String> {
    let key = normalize_account(account)?;
    backend::delete(&key)
}

#[tauri::command]
pub async fn secret_get_token(webview: Webview, account: String) -> Result<Option<String>, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may read secrets".into());
    }
    tauri::async_runtime::spawn_blocking(move || get_token(&account))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn secret_set_token(
    webview: Webview,
    account: String,
    token: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may store secrets".into());
    }
    tauri::async_runtime::spawn_blocking(move || set_token(&account, &token))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn secret_delete_token(webview: Webview, account: String) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may delete secrets".into());
    }
    tauri::async_runtime::spawn_blocking(move || delete_token(&account))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_daemon_account_keys() {
        assert_eq!(
            normalize_account("HTTP://127.0.0.1:4790/").unwrap(),
            "http://127.0.0.1:4790"
        );
        assert_eq!(
            normalize_account("https://Atlas.Tailnet.ts.net///?foo=bar").unwrap(),
            "https://atlas.tailnet.ts.net"
        );
        assert!(normalize_account("   ").is_err());
        assert!(normalize_account("http://127.0.0.1:4790\n").is_err());
    }

    #[test]
    fn round_trips_and_deletes_tokens() {
        #[cfg(not(target_os = "macos"))]
        {
            let dir = std::env::temp_dir().join(format!("pf-keychain-test-{}", std::process::id()));
            let path = dir.join("desktop-secrets.json");
            let acct = normalize_account("https://unit-test.ts.net:4790").unwrap();
            let _ = std::fs::remove_dir_all(&dir);

            assert_eq!(backend::get_at(&path, &acct).unwrap(), None);
            backend::set_at(&path, &acct, "secret-bearer-42").unwrap();
            assert_eq!(
                backend::get_at(&path, &acct).unwrap().as_deref(),
                Some("secret-bearer-42")
            );
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
                assert_eq!(dir_mode, 0o700);
                let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600);
            }
            // Verify concurrent writes preserve both accounts under file locking.
            let p1 = path.clone();
            let p2 = path.clone();
            let h1 = std::thread::spawn(move || {
                backend::set_at(&p1, "https://one.ts.net:4790", "tok-one").unwrap();
            });
            let h2 = std::thread::spawn(move || {
                backend::set_at(&p2, "https://two.ts.net:4790", "tok-two").unwrap();
            });
            h1.join().unwrap();
            h2.join().unwrap();
            assert_eq!(
                backend::get_at(&path, "https://one.ts.net:4790")
                    .unwrap()
                    .as_deref(),
                Some("tok-one")
            );
            assert_eq!(
                backend::get_at(&path, "https://two.ts.net:4790")
                    .unwrap()
                    .as_deref(),
                Some("tok-two")
            );
            backend::delete_at(&path, &acct).unwrap();
            assert_eq!(backend::get_at(&path, &acct).unwrap(), None);
            let _ = std::fs::remove_dir_all(&dir);
        }
        #[cfg(target_os = "macos")]
        {
            let acct = "https://unit-test.ts.net:4790";
            delete_token(acct).unwrap();
            assert_eq!(get_token(acct).unwrap(), None);

            set_token(acct, "  secret-bearer-42  ").unwrap();
            assert_eq!(
                get_token("HTTPS://UNIT-TEST.TS.NET:4790/")
                    .unwrap()
                    .as_deref(),
                Some("secret-bearer-42")
            );

            // Setting empty token deletes the entry cleanly.
            set_token(acct, "   ").unwrap();
            assert_eq!(get_token(acct).unwrap(), None);
        }
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn enforces_deadline_on_held_and_unremovable_stale_lockfiles() {
        use std::time::{Duration, Instant};

        let dir = std::env::temp_dir().join(format!("pf-lock-test-{}", std::process::id()));
        let path = dir.join("desktop-secrets.json");
        let lock_path = dir.join(".desktop-secrets.json.lock");
        let _ = std::fs::remove_dir_all(&dir);

        // 1. Held lockfile: bypass in-process Mutex by holding FileLockGuard directly.
        let held = backend::acquire_file_lock_with_timeout(
            &path,
            Duration::from_millis(80),
            Duration::from_secs(30),
        )
        .unwrap();
        let start = Instant::now();
        let err = backend::acquire_file_lock_with_timeout(
            &path,
            Duration::from_millis(60),
            Duration::from_secs(30),
        )
        .unwrap_err();
        let elapsed = start.elapsed();
        assert!(err.contains("Timed out"));
        assert!(elapsed >= Duration::from_millis(55));
        assert!(elapsed < Duration::from_millis(500));
        drop(held);

        // 2. Unremovable stale lockfile (non-empty directory causes remove_file to fail).
        std::fs::create_dir_all(lock_path.join("nested")).unwrap();
        std::fs::write(lock_path.join("nested").join("keep"), "x").unwrap();
        let start_stale = Instant::now();
        let err_stale = backend::acquire_file_lock_with_timeout(
            &path,
            Duration::from_millis(60),
            Duration::ZERO,
        )
        .unwrap_err();
        let elapsed_stale = start_stale.elapsed();
        assert!(err_stale.contains("Timed out"));
        assert!(elapsed_stale >= Duration::from_millis(55));
        assert!(elapsed_stale < Duration::from_millis(500));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
