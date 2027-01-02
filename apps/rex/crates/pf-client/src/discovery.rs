//! `fkd` daemon discovery from explicit flags, environment variables, or `daemon.json`.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use pf_core::servers::{self, ServerProfile, ServerStore, ServersError};

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub base_url: String,
    pub token: Option<String>,
    pub source: String,
}

/// Process environment values used during resolution (injectable for tests).
#[derive(Debug, Clone, Default)]
pub struct DiscoveryEnv {
    /// `PITCHFORK_URL` or `FK_URL`.
    pub pitchfork_url: Option<String>,
    /// `PITCHFORK_TOKEN`, `PITCHFORK_API_TOKEN`, or `FK_TOKEN`.
    pub pitchfork_token: Option<String>,
    /// `PITCHFORK_DATA_DIR` (daemon.json discovery directory).
    pub pitchfork_data_dir: Option<String>,
    /// `PITCHFORK_SERVERS_FILE` (exact shared profiles path).
    pub pitchfork_servers_file: Option<String>,
    /// Injectable env var overrides for profile `tokenEnv` lookups (tests).
    pub env_overrides: std::collections::BTreeMap<String, String>,
}

impl DiscoveryEnv {
    pub fn from_process() -> Self {
        Self {
            pitchfork_url: std::env::var("PITCHFORK_URL")
                .ok()
                .or_else(|| std::env::var("FK_URL").ok()),
            pitchfork_token: std::env::var("PITCHFORK_TOKEN")
                .ok()
                .or_else(|| std::env::var("PITCHFORK_API_TOKEN").ok())
                .or_else(|| std::env::var("FK_TOKEN").ok()),
            pitchfork_data_dir: std::env::var("PITCHFORK_DATA_DIR").ok(),
            pitchfork_servers_file: std::env::var("PITCHFORK_SERVERS_FILE").ok(),
            env_overrides: std::collections::BTreeMap::new(),
        }
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.trim().is_empty())
}

/// Loads the shared profiles file, treating a missing file as an empty store.
pub fn load_server_store(env: &DiscoveryEnv) -> Result<ServerStore, ServersError> {
    if let Some(path) = non_empty(env.pitchfork_servers_file.clone()) {
        return servers::load_from(Path::new(&path));
    }
    match servers::servers_file() {
        Some(path) => servers::load_from(&path),
        None => Ok(ServerStore::default()),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonDiscoveryRecord {
    pub pid: u64,
    #[serde(default)]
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

impl DaemonDiscoveryRecord {
    /// Resolves the HTTP base URL from `url` or fallback `host`/`port` fields.
    pub fn resolved_url(&self) -> Option<String> {
        let trimmed = self.url.trim();
        if !trimmed.is_empty() {
            return Some(normalize_url(trimmed));
        }
        let port = self.port.filter(|&p| p > 0)?;
        let raw_host = self
            .host
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .unwrap_or("127.0.0.1");
        let host = if raw_host == "0.0.0.0" {
            "127.0.0.1"
        } else if raw_host == "::" || raw_host == "[::]" {
            "[::1]"
        } else if raw_host.contains(':') && !raw_host.starts_with('[') {
            return Some(format!("http://[{raw_host}]:{port}"));
        } else {
            raw_host
        };
        Some(format!("http://{host}:{port}"))
    }
}

/// Returns true when `base_url` targets a loopback address (`127.0.0.1`, `localhost`, or `::1`).
pub fn is_loopback_url(base_url: &str) -> bool {
    let Ok(url) = url::Url::parse(base_url) else {
        return false;
    };
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    lower == "localhost" || lower == "127.0.0.1" || lower == "::1"
}

/// Returns true when `fk-rex` was launched against the default local daemon
/// (not an explicit `--url` or `--server` flag, even empty/whitespace) on a loopback address.
pub fn is_default_local_launch(
    explicit_url: Option<&str>,
    server: Option<&str>,
    base_url: &str,
    source: &str,
) -> bool {
    if explicit_url.is_some() || server.is_some() {
        return false;
    }
    if !matches!(source, "default" | "daemon.json") {
        return false;
    }
    is_loopback_url(base_url)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolves the `fk` CLI binary, preferring a sibling next to `fk-rex` before
/// searching absolute `PATH` directories. Empty or relative `PATH` entries and
/// non-executable files are skipped so auto-start never executes a stray `./fk`.
pub fn find_fk_binary(
    current_exe: Option<&Path>,
    path_env: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    let candidate_names: &[&str] = if cfg!(windows) {
        &["fk.exe", "fk"]
    } else {
        &["fk"]
    };
    if let Some(dir) = current_exe.and_then(Path::parent)
        && dir.is_absolute()
    {
        for name in candidate_names {
            let p = dir.join(name);
            if is_executable_file(&p) {
                return Some(p);
            }
        }
    }
    if let Some(path_os) = path_env {
        for dir in std::env::split_paths(path_os) {
            if dir.as_os_str().is_empty() || !dir.is_absolute() {
                continue;
            }
            for name in candidate_names {
                let p = dir.join(name);
                if is_executable_file(&p) {
                    return Some(p);
                }
            }
        }
    }
    None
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
    } else if let Some(url) = discovered
        .as_ref()
        .and_then(DaemonDiscoveryRecord::resolved_url)
    {
        (url, "daemon.json".to_string())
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

/// Resolves startup config with an optional `--server <name-or-id>` selection
/// from the shared `servers.json` store.
///
/// Precedence: `--server` > `--url` > `PITCHFORK_URL`/`FK_URL` > the store's
/// `active` profile > `daemon.json` > loopback default. Profile tokens are
/// strictly isolated per server: a saved profile (including loopback profiles)
/// only uses its own inline token, `tokenFile`, or `tokenEnv`, and sends no
/// bearer token when none is configured.
pub fn discover_daemon_with_server(
    explicit_url: Option<&str>,
    explicit_token: Option<&str>,
    explicit_data_dir: Option<&Path>,
    server: Option<&str>,
) -> Result<DaemonConfig, ServersError> {
    discover_daemon_with_server_in(
        explicit_url,
        explicit_token,
        explicit_data_dir,
        server,
        &DiscoveryEnv::from_process(),
    )
}

pub fn discover_daemon_with_server_in(
    explicit_url: Option<&str>,
    explicit_token: Option<&str>,
    explicit_data_dir: Option<&Path>,
    server: Option<&str>,
    env: &DiscoveryEnv,
) -> Result<DaemonConfig, ServersError> {
    let store = load_server_store(env)?;
    let server_key = non_empty(server.map(str::to_string));
    let selected: Option<ServerProfile> = match server_key.as_deref() {
        Some(key) => match store.find(key) {
            Some(p) => Some(p.clone()),
            None => {
                return Err(ServersError::ProfileNotFound {
                    key: key.to_string(),
                });
            }
        },
        None => store.active_profile().cloned(),
    };

    let explicit_url = non_empty(explicit_url.map(str::to_string));
    let explicit_token = non_empty(explicit_token.map(str::to_string));
    let env_url = non_empty(env.pitchfork_url.clone());
    let env_token = non_empty(env.pitchfork_token.clone());

    let data_dir = explicit_data_dir
        .map(Path::to_path_buf)
        .or_else(|| non_empty(env.pitchfork_data_dir.clone()).map(PathBuf::from))
        .or_else(default_data_dir);
    let discovered = data_dir.as_deref().and_then(read_discovery_file);
    let file_token = data_dir.as_deref().and_then(read_token_file);

    let (base_url, source, token) = if let Some(u) = explicit_url {
        (
            normalize_url(&u),
            "cli".to_string(),
            explicit_token.or(env_token).or(file_token),
        )
    } else if let Some(profile) = selected {
        let token = servers::resolve_profile_token(&profile, &|key| {
            non_empty(env.env_overrides.get(key).cloned())
                .or_else(|| non_empty(std::env::var(key).ok()))
        })?;
        let source = if server_key.is_some() {
            format!("server:{}", profile.name)
        } else {
            "servers.json".to_string()
        };
        (profile.normalized_url(), source, token)
    } else if let Some(u) = env_url {
        (
            normalize_url(&u),
            "env".to_string(),
            explicit_token.or(env_token).or(file_token),
        )
    } else if let Some(url) = discovered
        .as_ref()
        .and_then(DaemonDiscoveryRecord::resolved_url)
    {
        (
            url,
            "daemon.json".to_string(),
            explicit_token.or(env_token).or(file_token),
        )
    } else {
        (
            "http://127.0.0.1:4790".to_string(),
            "default".to_string(),
            explicit_token.or(env_token).or(file_token),
        )
    };

    Ok(DaemonConfig {
        base_url,
        token,
        source,
    })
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

    #[test]
    fn daemon_json_supports_host_port_fallback_and_loopback_checks() {
        let dir = std::env::temp_dir().join(format!("pf-rex-disc-hp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::write(
            dir.join("daemon.json"),
            r#"{"pid":42,"host":"0.0.0.0","port":39677}"#,
        )
        .expect("write daemon.json");

        let cfg = discover_daemon_with_data_dir(None, None, Some(&dir));
        assert_eq!(cfg.base_url, "http://127.0.0.1:39677");
        assert_eq!(cfg.source, "daemon.json");

        assert!(is_loopback_url("http://127.0.0.1:4790"));
        assert!(is_loopback_url("http://localhost:39677"));
        assert!(is_loopback_url("http://[::1]:4790"));
        assert!(!is_loopback_url("http://host.tailnet.ts.net:4790"));
        assert!(is_default_local_launch(
            None,
            None,
            "http://127.0.0.1:39677",
            "daemon.json"
        ));
        assert!(!is_default_local_launch(
            Some("http://127.0.0.1:39677"),
            None,
            "http://127.0.0.1:39677",
            "cli"
        ));
        assert!(!is_default_local_launch(
            None,
            Some("remote"),
            "http://127.0.0.1:39677",
            "server:remote"
        ));
        // Even empty/whitespace explicit --url or --server must opt out of auto-start.
        assert!(!is_default_local_launch(
            Some("   "),
            None,
            "http://127.0.0.1:4790",
            "default"
        ));
        assert!(!is_default_local_launch(
            Some(""),
            None,
            "http://127.0.0.1:4790",
            "default"
        ));
        assert!(!is_default_local_launch(
            None,
            Some("   "),
            "http://127.0.0.1:4790",
            "default"
        ));
        assert!(!is_default_local_launch(
            None,
            None,
            "http://remote.example:4790",
            "default"
        ));

        let bin_dir = dir.join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir bin");
        let fake_exe = bin_dir.join("fk-rex");
        let fake_fk = bin_dir.join("fk");
        std::fs::write(&fake_exe, "").expect("write exe");
        std::fs::write(&fake_fk, "").expect("write fk");

        // Non-executable file must be rejected on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_fk, std::fs::Permissions::from_mode(0o644))
                .expect("chmod 644");
            assert_eq!(find_fk_binary(Some(&fake_exe), None), None);
            assert_eq!(find_fk_binary(None, Some(bin_dir.as_os_str())), None);
            std::fs::set_permissions(&fake_fk, std::fs::Permissions::from_mode(0o755))
                .expect("chmod 755");
        }

        // Empty and relative PATH entries must be ignored.
        let relative_path = std::env::join_paths(["", ".", "relative/bin"]).expect("join");
        assert_eq!(find_fk_binary(None, Some(&relative_path)), None);

        assert_eq!(find_fk_binary(Some(&fake_exe), None), Some(fake_fk.clone()));
        let mixed_path =
            std::env::join_paths([Path::new("."), Path::new(""), bin_dir.as_path()]).expect("join");
        assert_eq!(find_fk_binary(None, Some(&mixed_path)), Some(fake_fk));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
