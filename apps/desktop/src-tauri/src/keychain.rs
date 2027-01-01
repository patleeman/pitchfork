//! Credential storage for fkd bearer tokens.
//! - On macOS: native macOS Keychain via `keyring` (`apple-native`, `SecItem*` APIs),
//!   service `"com.pitchfork.desktop"`, account keyed by normalized daemon URL.
//! - On non-macOS targets: compile-safe in-memory fallback so Linux checks & unit tests pass.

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
    use std::sync::{Mutex, OnceLock};

    fn store() -> &'static Mutex<HashMap<String, String>> {
        static STORE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        STORE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        let guard = store().lock().map_err(|_| "Keychain store lock poisoned".to_string())?;
        Ok(guard.get(account).cloned())
    }

    pub fn set(account: &str, token: &str) -> Result<(), String> {
        let mut guard = store().lock().map_err(|_| "Keychain store lock poisoned".to_string())?;
        guard.insert(account.to_string(), token.to_string());
        Ok(())
    }

    pub fn delete(account: &str) -> Result<(), String> {
        let mut guard = store().lock().map_err(|_| "Keychain store lock poisoned".to_string())?;
        guard.remove(account);
        Ok(())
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
        let acct = "https://unit-test.ts.net:4790";
        delete_token(acct).unwrap();
        assert_eq!(get_token(acct).unwrap(), None);

        set_token(acct, "  secret-bearer-42  ").unwrap();
        assert_eq!(get_token("HTTPS://UNIT-TEST.TS.NET:4790/").unwrap().as_deref(), Some("secret-bearer-42"));

        // Setting empty token deletes the entry cleanly.
        set_token(acct, "   ").unwrap();
        assert_eq!(get_token(acct).unwrap(), None);
    }
}
