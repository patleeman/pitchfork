//! `fkd` daemon discovery from explicit flags, environment variables, or `daemon.json`.

use std::path::{Path, PathBuf};

use serde::Deserialize;

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub base_url: String,
    pub token: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonDiscoveryRecord {
    pub pid: u64,
    pub url: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub data_dir: Option<String>,
    #[serde(default)]
    pub socket_path: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

pub fn default_data_dir() -> Option<PathBuf> {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
        && !xdg.trim().is_empty()
    {
        return Some(PathBuf::from(xdg).join("pitchfork"));
    }
    let home = std::env::var("HOME").ok()?;
    if home.trim().is_empty() {
        return None;
    }
    Some(
        PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("pitchfork"),
    )
}

pub fn read_discovery_file(data_dir: &Path) -> Option<DaemonDiscoveryRecord> {
    let file = data_dir.join("daemon.json");
    let raw = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(&raw).ok()
}

fn read_token_file(data_dir: &Path) -> Option<String> {
    for name in ["token", "auth.token", "bearer.token"] {
        let path = data_dir.join(name);
        if let Ok(raw) = std::fs::read_to_string(path) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Resolves daemon URL and optional Bearer token using precedence:
/// 1. Explicit CLI arguments
/// 2. `PITCHFORK_URL` / `FK_URL` and `PITCHFORK_TOKEN` / `PITCHFORK_API_TOKEN` / `FK_TOKEN`
/// 3. `<data_dir>/daemon.json` (`--data-dir`, `PITCHFORK_DATA_DIR`, `$XDG_DATA_HOME/pitchfork`, or `~/.local/share/pitchfork`)
/// 4. Default loopback `http://127.0.0.1:4790`
pub fn discover_daemon(explicit_url: Option<&str>, explicit_token: Option<&str>) -> DaemonConfig {
    discover_daemon_with_data_dir(explicit_url, explicit_token, None)
}

pub fn discover_daemon_with_data_dir(
    explicit_url: Option<&str>,
    explicit_token: Option<&str>,
    explicit_data_dir: Option<&Path>,
) -> DaemonConfig {
    let env_url = std::env::var("PITCHFORK_URL")
        .ok()
        .or_else(|| std::env::var("FK_URL").ok())
        .filter(|s| !s.trim().is_empty());
    let env_token = std::env::var("PITCHFORK_TOKEN")
        .ok()
        .or_else(|| std::env::var("PITCHFORK_API_TOKEN").ok())
        .or_else(|| std::env::var("FK_TOKEN").ok())
        .filter(|s| !s.trim().is_empty());

    let data_dir = explicit_data_dir
        .map(Path::to_path_buf)
        .or_else(|| {
            std::env::var("PITCHFORK_DATA_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        })
        .or_else(default_data_dir);
    let discovered = data_dir.as_deref().and_then(read_discovery_file);
    let file_token = data_dir.as_deref().and_then(read_token_file);

    let (base_url, source) = if let Some(u) = explicit_url.filter(|s| !s.trim().is_empty()) {
        (normalize_url(u), "cli".to_string())
    } else if let Some(u) = env_url {
        (normalize_url(&u), "env".to_string())
    } else if let Some(rec) = discovered {
        (normalize_url(&rec.url), "daemon.json".to_string())
    } else {
        ("http://127.0.0.1:4790".to_string(), "default".to_string())
    };

    let token = explicit_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or(env_token)
        .or(file_token);

    DaemonConfig {
        base_url,
        token,
        source,
    }
}

fn normalize_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_data_dir_discovers_daemon_json_and_token() {
        let dir = std::env::temp_dir().join(format!("pf-rex-disc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(
            dir.join("daemon.json"),
            r#"{"pid":1234,"url":"http://127.0.0.1:4812/","dataDir":"/tmp/demo"}"#,
        )
        .expect("write daemon.json");
        std::fs::write(dir.join("token"), "demo-tok\n").expect("write token");

        let cfg = discover_daemon_with_data_dir(None, None, Some(&dir));
        assert_eq!(cfg.base_url, "http://127.0.0.1:4812");
        assert_eq!(cfg.source, "daemon.json");
        assert_eq!(cfg.token.as_deref(), Some("demo-tok"));

        let overridden = discover_daemon_with_data_dir(
            Some("http://127.0.0.1:4999/"),
            Some("cli-tok"),
            Some(&dir),
        );
        assert_eq!(overridden.base_url, "http://127.0.0.1:4999");
        assert_eq!(overridden.source, "cli");
        assert_eq!(overridden.token.as_deref(), Some("cli-tok"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
