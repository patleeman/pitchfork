//! Shared `servers.json` profile store (`~/.config/pitchfork/servers.json`).
//!
//! The file is portable across `fk`, `fk-rex`, and Desktop: `PITCHFORK_SERVERS_FILE`
//! wins for deterministic testing, then `XDG_CONFIG_HOME`, then `$HOME/.config`.
//! Writes are atomic (same-dir temp file + rename) and `0o600` on Unix. A missing
//! file is a valid empty store (legacy single-daemon fallback); a corrupt file is
//! reported, never silently overwritten with empty data.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// Relative location of the shared profiles file under the config home.
pub const SERVERS_RELATIVE_PATH: &str = "pitchfork/servers.json";

/// Neutral id prefix for profiles added inside Rex (no personal defaults).
pub const GENERATED_ID_PREFIX: &str = "srv_";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    /// Base URL without a trailing slash (normalized on load/save).
    pub url: String,
    /// Legacy read-only inline bearer token. Never serialized to `servers.json`
    /// (`serialize_store` / `save_to` reject plaintext tokens); use `tokenFile`
    /// or `tokenEnv` for shared files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Path to a file holding the bearer token (whitespace-trimmed on read).
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "tokenFile")]
    pub token_file: Option<String>,
    /// Environment variable name holding the bearer token.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "tokenEnv")]
    pub token_env: Option<String>,
    /// Profile kind (`"local"` or `"remote"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Curated palette token (never raw hex).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
    /// Honest isolation descriptor (`same-user`, `isolated-env`, `isolated-home`, `separate-user`, `remote-host`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<String>,
    /// Managed local daemon data directory.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "dataDir")]
    pub data_dir: Option<String>,
    /// Managed OS service unit/label name (`pitchfork.service`, `pitchfork@<id>.service`, `com.pitchfork.fkd.<id>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    /// Immutable daemon instance identity persisted in `<dataDir>/instance.json`.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "instanceId"
    )]
    pub instance_id: Option<String>,
    /// Optional default working directory seeded into the profile's settings.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "defaultCwd"
    )]
    pub default_cwd: Option<String>,
    /// Optional one-way base wiki seed metadata.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "baseWiki")]
    pub base_wiki: Option<serde_json::Value>,
    /// Preserves unknown future keys across parse → mutate → serialize round-trips.
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl ServerProfile {
    /// Display name: explicit name, else the URL.
    pub fn display_name(&self) -> String {
        if self.name.trim().is_empty() {
            self.url.clone()
        } else {
            self.name.trim().to_string()
        }
    }

    /// Non-negative trimmed URL used for matching and display.
    pub fn normalized_url(&self) -> String {
        self.url.trim().trim_end_matches('/').to_string()
    }

    /// Whether the URL points at a loopback daemon (used for the header badge).
    pub fn is_loopback(&self) -> bool {
        is_loopback_url(&self.url)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ServerStore {
    /// Active default server id (never required; omitted when `None`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<String>,
    pub servers: Vec<ServerProfile>,
    /// Preserves unknown top-level keys across parse → mutate → serialize round-trips.
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, serde_json::Value>,
}

impl ServerStore {
    pub fn new(servers: Vec<ServerProfile>) -> Self {
        Self {
            active: None,
            servers,
            extra: BTreeMap::new(),
        }
    }

    fn normalize(&mut self) {
        for p in &mut self.servers {
            p.id = p.id.trim().to_string();
            p.name = p.name.trim().to_string();
            p.url = p.normalized_url();
            p.token = p
                .token
                .take()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty());
            p.token_file = p
                .token_file
                .take()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty());
            p.token_env = p
                .token_env
                .take()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty());
            p.kind = p
                .kind
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.accent = p
                .accent
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.isolation = p
                .isolation
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.data_dir = p
                .data_dir
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.service = p
                .service
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.instance_id = p
                .instance_id
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
            p.default_cwd = p
                .default_cwd
                .take()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty());
        }
        self.active = self.active.as_deref().and_then(|key| {
            let trimmed = key.trim();
            if trimmed.is_empty() {
                return None;
            }
            self.servers
                .iter()
                .find(|p| p.id == trimmed)
                .or_else(|| {
                    self.servers
                        .iter()
                        .find(|p| p.name.eq_ignore_ascii_case(trimmed))
                })
                .map(|p| p.id.clone())
        });
    }

    /// Finds a profile by id or name (case-insensitive exact match).
    pub fn find(&self, key: &str) -> Option<&ServerProfile> {
        let key = key.trim();
        if key.is_empty() {
            return None;
        }
        let key_l = key.to_ascii_lowercase();
        self.servers
            .iter()
            .find(|p| p.id.to_ascii_lowercase() == key_l || p.name.to_ascii_lowercase() == key_l)
    }

    pub fn find_index(&self, key: &str) -> Option<usize> {
        let key_l = key.trim().to_ascii_lowercase();
        if key_l.is_empty() {
            return None;
        }
        self.servers.iter().position(|p| {
            p.id.to_ascii_lowercase() == key_l || p.name.to_ascii_lowercase() == key_l
        })
    }

    pub fn active_index(&self) -> Option<usize> {
        let id = self.active.as_deref()?;
        self.find_index(id)
    }

    pub fn active_profile(&self) -> Option<&ServerProfile> {
        self.active_index().map(|i| &self.servers[i])
    }

    pub fn set_active(&mut self, id: &str) {
        if let Some(i) = self.find_index(id) {
            self.active = Some(self.servers[i].id.clone());
        }
    }

    /// Inserts a new profile or replaces the one with the same id.
    pub fn upsert(&mut self, profile: ServerProfile) {
        match self.servers.iter().position(|p| p.id == profile.id) {
            Some(i) => self.servers[i] = profile,
            None => self.servers.push(profile),
        }
    }

    /// Removes by id or name. Clears `active` to `None` when the active profile
    /// is removed rather than silently promoting another profile.
    pub fn remove(&mut self, key: &str) -> Option<ServerProfile> {
        let idx = self.find_index(key)?;
        let active_going = self.active_index() == Some(idx);
        let removed = self.servers.remove(idx);
        if active_going {
            self.active = None;
        }
        Some(removed)
    }

    /// Next neutral generated id (`srv_1`, `srv_2`, …) avoiding collisions.
    pub fn next_generated_id(&self) -> String {
        let mut n = self.servers.len() + 1;
        while self
            .servers
            .iter()
            .any(|p| p.id == format!("{GENERATED_ID_PREFIX}{n}"))
        {
            n += 1;
        }
        format!("{GENERATED_ID_PREFIX}{n}")
    }

    /// Resolves the profile token using the process environment.
    pub fn resolved_token(&self, profile: &ServerProfile) -> Result<Option<String>, ServersError> {
        resolve_profile_token(profile, &|key| std::env::var(key).ok())
    }
}

/// Maximum bytes read from a `tokenFile` (guards against accidental huge files).
const MAX_TOKEN_FILE_BYTES: u64 = 64 * 1024;
/// Maximum bytes read from `servers.json`.
const MAX_SERVERS_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Prototype-pollution keys forbidden anywhere inside `servers.json` (matching TS).
const FORBIDDEN_JSON_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

fn assert_no_forbidden_json_keys(
    value: &serde_json::Value,
    json_path: &str,
    store_path: &Path,
) -> Result<(), ServersError> {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if FORBIDDEN_JSON_KEYS.contains(&k.as_str()) {
                    return Err(ServersError::Corrupt {
                        path: store_path.to_path_buf(),
                        message: format!("forbidden key '{k}' at {json_path}.{k}"),
                    });
                }
                assert_no_forbidden_json_keys(v, &format!("{json_path}.{k}"), store_path)?;
            }
        }
        serde_json::Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                assert_no_forbidden_json_keys(item, &format!("{json_path}[{i}]"), store_path)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn read_regular_file_safe(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<String, ServersError> {
    use std::io::Read as _;

    let sym_meta = std::fs::symlink_metadata(path).map_err(|e| ServersError::Io {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    if sym_meta.file_type().is_symlink() {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("refusing to read {label} symlink"),
        });
    }
    if !sym_meta.file_type().is_file() {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("{label} must be a regular file"),
        });
    }
    let file = open_token_file(path)?;
    let file_meta = file.metadata().map_err(|e| ServersError::Io {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    if !file_meta.file_type().is_file() {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("{label} must be a regular file"),
        });
    }
    if file_meta.len() > max_bytes {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("{label} exceeds size limit ({max_bytes} bytes)"),
        });
    }
    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| ServersError::Io {
            path: path.to_path_buf(),
            message: e.to_string(),
        })?;
    if buf.len() as u64 > max_bytes {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("{label} exceeds size limit ({max_bytes} bytes)"),
        });
    }
    if buf.contains(&0) {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: format!("{label} contains NUL bytes"),
        });
    }
    String::from_utf8(buf).map_err(|e| ServersError::Io {
        path: path.to_path_buf(),
        message: format!("{label} is not valid UTF-8: {e}"),
    })
}

/// Opens a `tokenFile` with `O_NONBLOCK | O_NOFOLLOW` on Linux/macOS so symlinks
/// fail immediately (`ELOOP`) and FIFOs never block during `open`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn open_token_file(path: &Path) -> Result<std::fs::File, ServersError> {
    use std::os::unix::fs::OpenOptionsExt;

    #[cfg(target_os = "linux")]
    const OPEN_FLAGS: i32 = 0o4000 | 0o400000; // O_NONBLOCK | O_NOFOLLOW
    #[cfg(target_os = "macos")]
    const OPEN_FLAGS: i32 = 0x0004 | 0x0100; // O_NONBLOCK | O_NOFOLLOW

    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(OPEN_FLAGS)
        .open(path)
        .map_err(|e| ServersError::Io {
            path: path.to_path_buf(),
            message: e.to_string(),
        })
}

/// Fallback safe opener for platforms without hardcoded `O_NONBLOCK | O_NOFOLLOW`.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn open_token_file(path: &Path) -> Result<std::fs::File, ServersError> {
    let sym_meta = std::fs::symlink_metadata(path).map_err(|e| ServersError::Io {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    if sym_meta.file_type().is_symlink() {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: "refusing to read tokenFile symlink".to_string(),
        });
    }
    if !sym_meta.file_type().is_file() {
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: "tokenFile must be a regular file".to_string(),
        });
    }
    let file = std::fs::File::open(path).map_err(|e| ServersError::Io {
        path: path.to_path_buf(),
        message: e.to_string(),
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let file_meta = file.metadata().map_err(|e| ServersError::Io {
            path: path.to_path_buf(),
            message: e.to_string(),
        })?;
        if sym_meta.dev() != file_meta.dev() || sym_meta.ino() != file_meta.ino() {
            return Err(ServersError::Io {
                path: path.to_path_buf(),
                message: "tokenFile changed while opening".to_string(),
            });
        }
    }
    Ok(file)
}

/// Reads a `tokenFile` safely: rejects symlinks, rejects non-regular files
/// (including FIFOs without blocking), and caps the read size.
fn read_token_file_safe(raw_path: &str) -> Result<Option<String>, ServersError> {
    use std::io::Read as _;

    let path = PathBuf::from(raw_path);
    let file = open_token_file(&path)?;
    let file_meta = file.metadata().map_err(|e| ServersError::Io {
        path: path.clone(),
        message: e.to_string(),
    })?;
    if !file_meta.file_type().is_file() {
        return Err(ServersError::Io {
            path,
            message: "tokenFile must be a regular file".to_string(),
        });
    }
    if file_meta.len() > MAX_TOKEN_FILE_BYTES {
        return Err(ServersError::Io {
            path,
            message: "tokenFile exceeds 64 KiB limit".to_string(),
        });
    }
    let mut buf = Vec::new();
    file.take(MAX_TOKEN_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| ServersError::Io {
            path: path.clone(),
            message: e.to_string(),
        })?;
    if buf.len() as u64 > MAX_TOKEN_FILE_BYTES {
        return Err(ServersError::Io {
            path,
            message: "tokenFile exceeds 64 KiB limit".to_string(),
        });
    }
    let raw = String::from_utf8(buf).map_err(|e| ServersError::Io {
        path,
        message: format!("tokenFile is not valid UTF-8: {e}"),
    })?;
    let trimmed = raw.trim();
    Ok(if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    })
}

/// Resolves a profile token with an injectable environment lookup:
/// inline token > `tokenFile` > `tokenEnv` > no token.
pub fn resolve_profile_token(
    profile: &ServerProfile,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<Option<String>, ServersError> {
    if let Some(t) = profile.token.as_deref()
        && !t.trim().is_empty()
    {
        return Ok(Some(t.trim().to_string()));
    }
    if let Some(path) = profile.token_file.as_deref()
        && !path.trim().is_empty()
    {
        return read_token_file_safe(path.trim());
    }
    if let Some(var) = profile.token_env.as_deref()
        && !var.trim().is_empty()
    {
        return Ok(env(var.trim())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()));
    }
    Ok(None)
}

/// True for loopback hostnames (drives the subtle header badge).
pub fn is_loopback_host(host: &str) -> bool {
    matches!(host.trim(), "127.0.0.1" | "localhost" | "::1" | "[::1]")
}

/// True for loopback/localhost daemon URLs (drives the subtle header badge).
pub fn is_loopback_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Non-secret auth source label shown in the switcher (never echoes token bytes).
pub fn auth_source_label(profile: &ServerProfile) -> String {
    if profile
        .token
        .as_deref()
        .is_some_and(|t| !t.trim().is_empty())
    {
        return "token (inline)".to_string();
    }
    if let Some(path) = profile.token_file.as_deref()
        && !path.trim().is_empty()
    {
        return format!("tokenFile:{}", path.trim());
    }
    if let Some(var) = profile.token_env.as_deref()
        && !var.trim().is_empty()
    {
        return format!("tokenEnv:{}", var.trim());
    }
    "no token".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServersError {
    Io { path: PathBuf, message: String },
    Corrupt { path: PathBuf, message: String },
    ProfileNotFound { key: String },
}

impl std::error::Error for ServersError {}

impl std::fmt::Display for ServersError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ServersError::Io { path, message } => {
                write!(f, "{}: {message}", path.display())
            }
            ServersError::Corrupt { path, message } => {
                write!(
                    f,
                    "{} is not a valid servers.json: {message}",
                    path.display()
                )
            }
            ServersError::ProfileNotFound { key } => {
                write!(f, "no saved server profile matches '{key}'")
            }
        }
    }
}

/// Resolves the profiles file path from injectable environment values.
/// `override_path` is `PITCHFORK_SERVERS_FILE` (exact path, test hook).
pub fn servers_file_from(
    override_path: Option<String>,
    xdg_config_home: Option<String>,
    home: Option<String>,
) -> Option<PathBuf> {
    let override_path = override_path.unwrap_or_default();
    if !override_path.trim().is_empty() {
        return Some(PathBuf::from(override_path.trim()));
    }
    let base = match xdg_config_home
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        Some(dir) => PathBuf::from(dir),
        None => {
            let home = home
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())?;
            PathBuf::from(home).join(".config")
        }
    };
    let mut path = base;
    for segment in SERVERS_RELATIVE_PATH.split('/') {
        path.push(segment);
    }
    Some(path)
}

/// Resolves `~/.config/pitchfork/servers.json` from the process environment.
pub fn servers_file() -> Option<PathBuf> {
    servers_file_from(
        std::env::var("PITCHFORK_SERVERS_FILE").ok(),
        std::env::var("XDG_CONFIG_HOME").ok(),
        std::env::var("HOME").ok(),
    )
}

/// Loads the store; a missing file yields an empty store (legacy fallback).
pub fn load() -> Result<ServerStore, ServersError> {
    match servers_file() {
        Some(path) => load_from(&path),
        None => Err(ServersError::Io {
            path: PathBuf::from(SERVERS_RELATIVE_PATH),
            message: "no config home (set HOME or XDG_CONFIG_HOME)".to_string(),
        }),
    }
}

pub fn load_from(path: &Path) -> Result<ServerStore, ServersError> {
    match std::fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(ServerStore::default()),
        Err(err) => {
            return Err(ServersError::Io {
                path: path.to_path_buf(),
                message: err.to_string(),
            });
        }
        Ok(_) => {}
    }
    let raw = read_regular_file_safe(path, MAX_SERVERS_FILE_BYTES, "servers.json")?;
    parse_store(&raw, path)
}

/// Validates and normalizes a daemon URL strictly to `http://` or `https://`
/// without control characters, embedded credentials, query strings, or fragments
/// (matching `packages/cli/src/servers-store.ts`).
pub fn validate_server_url(raw: &str, path: &Path) -> Result<String, ServersError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message: format!("invalid server url '{raw}'"),
        });
    }
    let has_http_prefix = trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || trimmed
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"));
    if !has_http_prefix {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message: format!("invalid server url '{raw}': must start with http:// or https://"),
        });
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| ServersError::Corrupt {
        path: path.to_path_buf(),
        message: format!("invalid server url '{raw}': {e}"),
    })?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message: format!("server url must be an http(s) host: '{raw}'"),
        });
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message: "server url must not embed credentials; use tokenFile or tokenEnv".to_string(),
        });
    }
    if parsed.query().is_some()
        || parsed.fragment().is_some()
        || trimmed.contains('?')
        || trimmed.contains('#')
    {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message: "server url must not include query string or fragment".to_string(),
        });
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Parses and validates a profiles document. Unknown fields are preserved in
/// `extra` so newer writers (CLI/Desktop) can add keys without data loss.
pub fn parse_store(raw: &str, path: &Path) -> Result<ServerStore, ServersError> {
    let raw_value: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| ServersError::Corrupt {
            path: path.to_path_buf(),
            message: e.to_string(),
        })?;
    assert_no_forbidden_json_keys(&raw_value, "$", path)?;
    let mut store: ServerStore =
        serde_json::from_value(raw_value).map_err(|e| ServersError::Corrupt {
            path: path.to_path_buf(),
            message: e.to_string(),
        })?;
    if store.extra.contains_key("token") {
        return Err(ServersError::Corrupt {
            path: path.to_path_buf(),
            message:
                "top-level plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv' per profile"
                    .to_string(),
        });
    }
    store.normalize();
    for (i, p) in store.servers.iter().enumerate() {
        if p.id.is_empty() || p.name.is_empty() {
            return Err(ServersError::Corrupt {
                path: path.to_path_buf(),
                message: format!("server #{i} must have a non-empty id and name"),
            });
        }
        if p.extra.contains_key("token") {
            return Err(ServersError::Corrupt {
                path: path.to_path_buf(),
                message: format!(
                    "servers[{i}]: plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv'"
                ),
            });
        }
        validate_server_url(&p.url, path).map_err(|err| match err {
            ServersError::Corrupt { message, .. } => ServersError::Corrupt {
                path: path.to_path_buf(),
                message: format!("server '{}': {message}", p.name),
            },
            other => other,
        })?;
    }
    Ok(store)
}

/// Serializes with the stable pretty layout shared with the CLI writers.
/// Stores are normalized first so files on disk are always canonical.
/// Refuses plaintext `token` fields to match `fk` CLI's `servers.json` contract.
/// Preserves typed profile fields and unknown `extra` fields across round-trips.
pub fn serialize_store(store: &ServerStore) -> Result<Vec<u8>, ServersError> {
    let default_path = PathBuf::from(SERVERS_RELATIVE_PATH);
    let mut normalized = store.clone();
    normalized.normalize();
    if normalized.extra.contains_key("token") {
        return Err(ServersError::Corrupt {
            path: default_path,
            message:
                "top-level plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv' per profile"
                    .to_string(),
        });
    }
    for (k, v) in &normalized.extra {
        if FORBIDDEN_JSON_KEYS.contains(&k.as_str()) {
            return Err(ServersError::Corrupt {
                path: default_path,
                message: format!("forbidden key '{k}' at $.{k}"),
            });
        }
        assert_no_forbidden_json_keys(v, &format!("$.{k}"), &default_path)?;
    }
    for (i, p) in normalized.servers.iter().enumerate() {
        if p.token.is_some() || p.extra.contains_key("token") {
            return Err(ServersError::Corrupt {
                path: default_path,
                message: format!(
                    "servers[{i}]: plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv'"
                ),
            });
        }
        for (k, v) in &p.extra {
            if FORBIDDEN_JSON_KEYS.contains(&k.as_str()) {
                return Err(ServersError::Corrupt {
                    path: default_path,
                    message: format!("forbidden key '{k}' at $.servers[{i}].{k}"),
                });
            }
            assert_no_forbidden_json_keys(v, &format!("$.servers[{i}].{k}"), &default_path)?;
        }
        if let Some(ref bw) = p.base_wiki {
            assert_no_forbidden_json_keys(bw, &format!("$.servers[{i}].baseWiki"), &default_path)?;
        }
    }
    let mut json = serde_json::to_vec_pretty(&normalized).map_err(|e| ServersError::Corrupt {
        path: default_path,
        message: e.to_string(),
    })?;
    json.push(b'\n');
    Ok(json)
}

/// Verifies `tokens_dir` is a real directory (never a symlink) and enforces
/// `0o700` permissions on Unix (both newly created and pre-existing directories).
fn ensure_tokens_dir(tokens_dir: &Path) -> Result<(), ServersError> {
    let verify_existing = || -> Result<(), ServersError> {
        let meta = std::fs::symlink_metadata(tokens_dir).map_err(|e| ServersError::Io {
            path: tokens_dir.to_path_buf(),
            message: e.to_string(),
        })?;
        if meta.file_type().is_symlink() {
            return Err(ServersError::Io {
                path: tokens_dir.to_path_buf(),
                message: "refusing to use symlinked tokens directory".to_string(),
            });
        }
        if !meta.is_dir() {
            return Err(ServersError::Io {
                path: tokens_dir.to_path_buf(),
                message: "tokens path is not a directory".to_string(),
            });
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(tokens_dir, std::fs::Permissions::from_mode(0o700)).map_err(
                |e| ServersError::Io {
                    path: tokens_dir.to_path_buf(),
                    message: e.to_string(),
                },
            )?;
        }
        Ok(())
    };

    match std::fs::symlink_metadata(tokens_dir) {
        Ok(_) => return verify_existing(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(ServersError::Io {
                path: tokens_dir.to_path_buf(),
                message: e.to_string(),
            });
        }
    }

    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(tokens_dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => verify_existing(),
        Err(e) => Err(ServersError::Io {
            path: tokens_dir.to_path_buf(),
            message: e.to_string(),
        }),
    }
}

/// Writes a profile bearer token to `<servers_dir>/tokens/<id>.token` with
/// `0o600` file permissions (inside a non-symlink `0o700` `tokens/` directory)
/// using exclusive creation (`hard_link` from a private temp file). Refuses to
/// overwrite any existing destination (regular file, symlink, FIFO, or dir) so
/// callers only ever own — and roll back — files they newly created.
pub fn write_profile_token_file(
    servers_path: &Path,
    profile_id: &str,
    token: &str,
) -> Result<PathBuf, ServersError> {
    let id = profile_id.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(ServersError::Corrupt {
            path: servers_path.to_path_buf(),
            message: format!("invalid server id '{id}' for token file"),
        });
    }
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(ServersError::Io {
            path: servers_path.to_path_buf(),
            message: "token cannot be empty".to_string(),
        });
    }
    let parent = servers_path.parent().ok_or_else(|| ServersError::Io {
        path: servers_path.to_path_buf(),
        message: "servers.json path has no parent directory".to_string(),
    })?;
    std::fs::create_dir_all(parent).map_err(|e| ServersError::Io {
        path: parent.to_path_buf(),
        message: e.to_string(),
    })?;
    let tokens_dir = parent.join("tokens");
    ensure_tokens_dir(&tokens_dir)?;

    let token_path = tokens_dir.join(format!("{id}.token"));
    let seq = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let tmp = tokens_dir.join(format!(".{id}.token-tmp-{}-{seq}", std::process::id()));
    let mut bytes = trimmed.as_bytes().to_vec();
    bytes.push(b'\n');

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    // Only unlink `tmp` after `create_new` succeeds so a pre-existing file is never deleted.
    let mut file = opts.open(&tmp).map_err(|e| ServersError::Io {
        path: tmp.clone(),
        message: e.to_string(),
    })?;
    if let Err(err) = file.write_all(&bytes).and_then(|()| file.flush()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(ServersError::Io {
            path: tmp,
            message: err.to_string(),
        });
    }
    drop(file);
    // hard_link is atomic, refuses to overwrite any existing entry (including
    // dangling symlinks), and never follows symlinks at the destination.
    let link_res = std::fs::hard_link(&tmp, &token_path);
    let _ = std::fs::remove_file(&tmp);
    link_res.map_err(|e| ServersError::Io {
        path: token_path.clone(),
        message: if e.kind() == std::io::ErrorKind::AlreadyExists {
            format!("token file already exists; refusing to overwrite ({e})")
        } else {
            e.to_string()
        },
    })?;
    Ok(token_path)
}

/// Saves to the process `servers.json` path, atomically with `0o600` permissions.
pub fn save(store: &ServerStore) -> Result<(), ServersError> {
    let path = servers_file().ok_or_else(|| ServersError::Io {
        path: PathBuf::from(SERVERS_RELATIVE_PATH),
        message: "no config home (set HOME or XDG_CONFIG_HOME)".to_string(),
    })?;
    save_to(&path, store)
}

pub fn save_to(path: &Path, store: &ServerStore) -> Result<(), ServersError> {
    let bytes = serialize_store(store)?;
    save_bytes_atomic(path, &bytes)
}

static TEMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Atomic same-directory temp file + rename write, `0o600` on Unix.
pub fn save_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), ServersError> {
    let dir = path.parent().ok_or_else(|| ServersError::Io {
        path: path.to_path_buf(),
        message: "target path has no parent directory".to_string(),
    })?;
    std::fs::create_dir_all(dir).map_err(|e| ServersError::Io {
        path: dir.to_path_buf(),
        message: e.to_string(),
    })?;

    let seq = TEMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("servers.json");
    let tmp = dir.join(format!(".{name}-tmp-{}-{seq}", std::process::id()));
    let write = |p: &Path| -> Result<(), ServersError> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(p).map_err(|e| ServersError::Io {
            path: p.to_path_buf(),
            message: e.to_string(),
        })?;
        file.write_all(bytes).map_err(|e| ServersError::Io {
            path: p.to_path_buf(),
            message: e.to_string(),
        })?;
        file.flush().map_err(|e| ServersError::Io {
            path: p.to_path_buf(),
            message: e.to_string(),
        })?;
        Ok(())
    };
    if let Err(err) = write(&tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(ServersError::Io {
            path: path.to_path_buf(),
            message: err.to_string(),
        });
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(id: &str, name: &str, url: &str) -> ServerProfile {
        ServerProfile {
            id: id.to_string(),
            name: name.to_string(),
            url: url.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn path_resolution_prefers_override_then_xdg_then_home() {
        let overridden = servers_file_from(
            Some("/tmp/explicit/servers.json".into()),
            Some("/tmp/xdg".into()),
            Some("/tmp/home".into()),
        );
        assert_eq!(
            overridden,
            Some(PathBuf::from("/tmp/explicit/servers.json"))
        );

        let xdg = servers_file_from(None, Some("/tmp/xdg".into()), Some("/tmp/home".into()));
        assert_eq!(xdg, Some(PathBuf::from("/tmp/xdg/pitchfork/servers.json")));

        let home = servers_file_from(None, None, Some("/tmp/home".into()));
        assert_eq!(
            home,
            Some(PathBuf::from("/tmp/home/.config/pitchfork/servers.json"))
        );

        assert_eq!(servers_file_from(None, None, None), None);
        assert_eq!(servers_file_from(Some("   ".into()), None, None), None);
        assert_eq!(servers_file_from(None, None, Some(" ".into())), None);
    }

    #[test]
    fn lookup_active_and_remove_repair_active() {
        let mut store = ServerStore::new(vec![
            profile("a", "local", "http://127.0.0.1:4790/"),
            profile("b", "staging", "https://staging.example/"),
        ]);
        assert_eq!(
            store.find("LOCAL").map(|p| p.id.clone()).as_deref(),
            Some("a")
        );
        assert_eq!(store.find("staging.example").map(|p| p.id.clone()), None);
        assert_eq!(store.find("b").map(|p| p.id.clone()).as_deref(), Some("b"));
        assert_eq!(store.servers[0].normalized_url(), "http://127.0.0.1:4790");

        store.set_active("b");
        assert_eq!(
            store.active_profile().map(|p| p.id.clone()).as_deref(),
            Some("b")
        );
        store.remove("b");
        assert_eq!(store.active_profile(), None);
        assert_eq!(store.servers.len(), 1);
        // Active referenced by name (case-insensitive) still clears cleanly.
        store.active = Some("LOCAL".into());
        store.remove("a");
        assert!(store.active.is_none());
        assert!(store.servers.is_empty());
        assert_eq!(store.next_generated_id(), "srv_1");
    }

    #[test]
    fn round_trip_preserves_profile_and_unknown_fields() {
        let path = Path::new("memory://servers.json");
        let raw = r#"{
  "active": "work",
  "futureTopLevel": { "v": 2 },
  "servers": [
    {
      "id": "work",
      "name": "Work",
      "url": "http://127.0.0.1:4791/",
      "kind": "local",
      "accent": "amber",
      "isolation": "isolated-env",
      "dataDir": "/home/user/.local/share/pitchfork-profiles/work",
      "service": "pitchfork@work.service",
      "instanceId": "inst_01TESTINSTANCEID0000000001",
      "defaultCwd": "/home/user/work",
      "baseWiki": { "source": "/home/user/base-wiki", "paths": ["/domains/writing.md"] },
      "futureProfileKey": { "enabled": true }
    }
  ]
}"#;
        let mut store = parse_store(raw, path).expect("parse");
        assert_eq!(store.servers[0].kind.as_deref(), Some("local"));
        assert_eq!(store.servers[0].accent.as_deref(), Some("amber"));
        assert_eq!(store.servers[0].isolation.as_deref(), Some("isolated-env"));
        assert_eq!(
            store.servers[0].service.as_deref(),
            Some("pitchfork@work.service")
        );
        assert_eq!(
            store.servers[0].instance_id.as_deref(),
            Some("inst_01TESTINSTANCEID0000000001")
        );
        assert!(store.extra.contains_key("futureTopLevel"));
        assert!(store.servers[0].extra.contains_key("futureProfileKey"));

        // Mutate and serialize: all typed profile and unknown fields must survive.
        store.servers[0].name = "Work Primary".into();
        let bytes = serialize_store(&store).expect("serialize");
        let roundtripped: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(roundtripped["futureTopLevel"]["v"], 2);
        assert_eq!(roundtripped["servers"][0]["name"], "Work Primary");
        assert_eq!(roundtripped["servers"][0]["url"], "http://127.0.0.1:4791");
        assert_eq!(roundtripped["servers"][0]["kind"], "local");
        assert_eq!(roundtripped["servers"][0]["accent"], "amber");
        assert_eq!(roundtripped["servers"][0]["isolation"], "isolated-env");
        assert_eq!(
            roundtripped["servers"][0]["service"],
            "pitchfork@work.service"
        );
        assert_eq!(
            roundtripped["servers"][0]["instanceId"],
            "inst_01TESTINSTANCEID0000000001"
        );
        assert_eq!(
            roundtripped["servers"][0]["dataDir"],
            "/home/user/.local/share/pitchfork-profiles/work"
        );
        assert_eq!(roundtripped["servers"][0]["defaultCwd"], "/home/user/work");
        assert_eq!(
            roundtripped["servers"][0]["baseWiki"]["source"],
            "/home/user/base-wiki"
        );
        assert_eq!(
            roundtripped["servers"][0]["futureProfileKey"]["enabled"],
            true
        );
    }

    #[test]
    fn loopback_detection_handles_hosts_ports_and_ipv6() {
        assert!(is_loopback_url("http://127.0.0.1:4790"));
        assert!(is_loopback_url("http://127.0.0.2:4790"));
        assert!(is_loopback_url("https://localhost:4790/"));
        assert!(is_loopback_url("http://LOCALHOST:4790/"));
        assert!(is_loopback_url("http://user@127.0.0.1:4790"));
        assert!(is_loopback_url("http://[::1]:4790/api"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(!is_loopback_url("http://localhost@example.invalid"));
        assert!(!is_loopback_url(
            "http://localhost:pass@example.invalid:4790"
        ));
        assert!(!is_loopback_url("http://127.0.0.1@example.invalid"));
        assert!(!is_loopback_url("http://[::1]@example.invalid"));
        assert!(!is_loopback_url("ftp://127.0.0.1:4790"));
        assert!(!is_loopback_url("https://staging.example:4790"));
        assert!(!is_loopback_url("10.0.0.5:4790"));
        assert!(!is_loopback_url("not-a-url"));
    }

    #[test]
    fn token_resolution_precedence_and_injectable_env() {
        let dir = std::env::temp_dir().join("pf-servers-token-check");
        let _ = std::fs::create_dir_all(&dir);
        let token_path = dir.join("token");
        let _ = std::fs::write(&token_path, "  file-token\n");

        let mut p = profile("a", "local", "http://127.0.0.1:4790");
        p.token = Some("inline-token".into());
        p.token_file = Some(token_path.to_string_lossy().into_owned());
        p.token_env = Some("PF_TEST_TOKEN".into());
        let store = ServerStore::new(vec![p]);
        assert_eq!(
            store.resolved_token(&store.servers[0]).unwrap().as_deref(),
            Some("inline-token")
        );

        let env = |key: &str| match key {
            "PF_TEST_TOKEN" => Some("env-token".to_string()),
            _ => None,
        };
        let mut p = profile("a", "local", "http://127.0.0.1:4790");
        p.token = None;
        p.token_file = Some(token_path.to_string_lossy().into_owned());
        p.token_env = Some("PF_TEST_TOKEN".into());
        assert_eq!(
            resolve_profile_token(&p, &env).unwrap().as_deref(),
            Some("file-token")
        );

        p.token_file = None;
        assert_eq!(
            resolve_profile_token(&p, &env).unwrap().as_deref(),
            Some("env-token")
        );
        p.token_env = None;
        assert_eq!(resolve_profile_token(&p, &env).unwrap(), None);

        p.token_file = Some(dir.join("missing").to_string_lossy().into_owned());
        assert!(matches!(
            resolve_profile_token(&p, &env),
            Err(ServersError::Io { .. })
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_rejects_corrupt_documents() {
        let path = Path::new("memory://servers.json");
        assert!(matches!(
            parse_store("{not json", path),
            Err(ServersError::Corrupt { .. })
        ));
        assert!(matches!(
            parse_store(
                r#"{"servers":[{"id":"a","name":"A","url":"ftp://x"}]}"#,
                path
            ),
            Err(ServersError::Corrupt { .. })
        ));
        assert!(matches!(
            parse_store(
                r#"{"servers":[{"id":"a","name":"","url":"http://x"}]}"#,
                path
            ),
            Err(ServersError::Corrupt { .. })
        ));
        let ok = parse_store(
            r#"{"active":"b","servers":[{"id":"a","name":"A","url":"https://x.example/","futureKey":1}]}"#,
            path,
        )
        .expect("valid store");
        assert_eq!(ok.servers.len(), 1);
        assert_eq!(ok.active, None); // dangling active is repaired to None
    }
}
