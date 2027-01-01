//! Versioned local UI bundle cache, SHA-256 verification, atomic swap,
//! Tauri `Assets<R>` override (preserving `tauri://localhost`, `invoke()`, and CSP),
//! and boot-health watchdog with instant fallback to compiled-in embedded assets.

use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{AppHandle, Assets, Emitter, EventTarget, Manager, Runtime, State, Webview};

use crate::client;
use crate::sha256::sha256_hex;

const POINTER_FILE: &str = "current.json";
const MANIFEST_FILE: &str = "manifest.json";
const MAX_FAILED_HASHES: usize = 16;
const MAX_BOOT_ATTEMPTS: u32 = 2;
pub const WATCHDOG_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundleFileEntry {
    pub path: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleManifest {
    pub available: bool,
    #[serde(default)]
    pub hash: Option<String>,
    #[serde(default)]
    pub built_at: Option<String>,
    #[serde(default)]
    pub files: Vec<BundleFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CachePointer {
    #[serde(default)]
    hash: Option<String>,
    #[serde(default)]
    previous_hash: Option<String>,
    #[serde(default)]
    built_at: Option<String>,
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    boot_attempts: u32,
    #[serde(default)]
    failed_hashes: Vec<String>,
}

#[derive(Debug, Clone)]
struct ActiveBundle {
    hash: String,
    dir: PathBuf,
    files: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleStateResponse {
    pub active_hash: Option<String>,
    pub staged_hash: Option<String>,
    pub previous_hash: Option<String>,
    pub built_at: Option<String>,
    pub using_cached: bool,
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBundleResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub built_at: Option<String>,
    pub downloaded_files: usize,
    pub reused_files: usize,
}

pub fn default_cache_root(identifier: &str) -> PathBuf {
    let base = {
        #[cfg(target_os = "macos")]
        {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join("Library").join("Application Support"))
        }
        #[cfg(target_os = "windows")]
        {
            std::env::var_os("APPDATA").map(PathBuf::from)
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        {
            std::env::var_os("XDG_DATA_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .or_else(|| {
                    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
                })
        }
    };
    base.unwrap_or_else(std::env::temp_dir)
        .join(identifier)
        .join("ui-cache")
}

pub fn is_valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    if rel.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.is_empty() {
        return false;
    }
    for part in parts {
        if part.is_empty() || part == "." || part == ".." {
            return false;
        }
    }
    let p = Path::new(rel);
    for comp in p.components() {
        if !matches!(comp, Component::Normal(_)) {
            return false;
        }
    }
    true
}

fn normalize_asset_key(raw: &str) -> String {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() {
        "index.html".to_string()
    } else {
        trimmed.to_string()
    }
}

fn encode_uri_path(rel: &str) -> String {
    let mut out = String::with_capacity(rel.len());
    for (idx, seg) in rel.split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        for b in seg.bytes() {
            if matches!(
                b,
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~'
            ) {
                out.push(b as char);
            } else {
                out.push('%');
                out.push(HEX_UPPER[(b >> 4) as usize] as char);
                out.push(HEX_UPPER[(b & 0x0f) as usize] as char);
            }
        }
    }
    out
}

const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn write_file_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Target file has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Failed to create dir: {e}"))?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file"),
        now_millis()
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("Failed to write temp file: {e}"))?;
    fs::rename(&tmp, target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to rename temp file: {e}")
    })
}

fn compute_manifest_hash(files: &[BundleFileEntry]) -> String {
    let mut sorted = files.to_vec();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let mut input = String::new();
    for f in sorted {
        input.push_str(&format!("{}:{}:{}\n", f.path, f.size, f.sha256));
    }
    sha256_hex(input.as_bytes())
}

fn push_failed_hash(list: &mut Vec<String>, hash: &str) {
    if !is_valid_hash(hash) {
        return;
    }
    if !list.iter().any(|h| h == hash) {
        list.push(hash.to_string());
    }
    while list.len() > MAX_FAILED_HASHES {
        list.remove(0);
    }
}

const TAILSCALE_STATUS_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_TAILSCALE_STATUS_BYTES: u64 = 16 * 1024 * 1024;
const TAILSCALE_CLI_CANDIDATES: &[&str] = &[
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/usr/bin/tailscale",
    "tailscale",
];

#[derive(Debug, Deserialize)]
struct TailscaleStatusJson {
    #[serde(rename = "BackendState")]
    backend_state: Option<String>,
    #[serde(rename = "TUN")]
    tun: Option<bool>,
    #[serde(rename = "Self")]
    self_node: Option<TailscalePeerJson>,
    #[serde(rename = "Peer")]
    peers: Option<HashMap<String, TailscalePeerJson>>,
}

#[derive(Debug, Deserialize)]
struct TailscalePeerJson {
    #[serde(rename = "DNSName")]
    dns_name: Option<String>,
    #[serde(rename = "TailscaleIPs")]
    tailscale_ips: Option<Vec<String>>,
}

fn normalize_host(host: &str) -> String {
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn is_loopback_host(host: &str) -> bool {
    let lower = normalize_host(host);
    matches!(lower.as_str(), "localhost" | "127.0.0.1" | "::1")
}

fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    // RFC 6598 CGNAT range used by Tailscale: 100.64.0.0/10
    octets[0] == 100 && (octets[1] & 0xc0) == 64
}

fn is_tailscale_ipv6(ip: Ipv6Addr) -> bool {
    // Tailscale ULA range: fd7a:115c:a1e0::/48
    let segs = ip.segments();
    segs[0] == 0xfd7a && segs[1] == 0x115c && segs[2] == 0xa1e0
}

fn is_tailscale_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_tailscale_ipv4(v4),
        IpAddr::V6(v6) => is_tailscale_ipv6(v6),
    }
}

fn is_tailscale_host(host: &str) -> bool {
    let lower = normalize_host(host);
    if let Some(prefix) = lower.strip_suffix(".ts.net") {
        if !prefix.is_empty()
            && !prefix.starts_with('.')
            && !prefix.ends_with('.')
            && prefix
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.'))
        {
            return true;
        }
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        if is_tailscale_ip(ip) {
            return true;
        }
    }
    false
}

fn rewrite_url_host(base_url: &str, verified_ip: IpAddr) -> Result<String, String> {
    let parsed = client::parse_url(base_url)?;
    let host_str = match verified_ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => format!("[{v6}]"),
    };
    let default_port = (parsed.scheme == "http" && parsed.port == 80)
        || (parsed.scheme == "https" && parsed.port == 443);
    let authority = if default_port {
        host_str
    } else {
        format!("{host_str}:{}", parsed.port)
    };
    let path_suffix = if parsed.path == "/" {
        ""
    } else {
        parsed.path.trim_end_matches('/')
    };
    Ok(format!("{}://{authority}{path_suffix}", parsed.scheme))
}

fn extract_verified_tailscale_ips(peer: &TailscalePeerJson) -> Vec<IpAddr> {
    peer.tailscale_ips
        .iter()
        .flatten()
        .filter_map(|raw| raw.trim().parse::<IpAddr>().ok())
        .filter(|ip| is_tailscale_ip(*ip))
        .collect()
}

fn pick_preferred_tailscale_ip(ips: &[IpAddr]) -> Option<IpAddr> {
    ips.iter()
        .copied()
        .find(|ip| matches!(ip, IpAddr::V4(_)))
        .or_else(|| ips.iter().copied().next())
}

/// Validates that `host` matches an authenticated `Self` or `Peer` entry in
/// `tailscale status --json` with `BackendState == "Running"` and `TUN == true`,
/// returning the verified Tailscale IP to connect to (preventing DNS spoofing / rebinding).
pub fn resolve_verified_tailscale_peer_from_status_json(
    host: &str,
    status_json: &str,
) -> Result<IpAddr, String> {
    let target = normalize_host(host);
    if target.is_empty() {
        return Err("Target host is empty".into());
    }
    if !is_tailscale_host(&target) {
        return Err(format!(
            "Host '{host}' is not a valid Tailscale peer (*.ts.net, 100.64.0.0/10, or fd7a:115c:a1e0::/48)."
        ));
    }

    let status: TailscaleStatusJson = serde_json::from_str(status_json)
        .map_err(|e| format!("Failed to parse Tailscale status JSON: {e}"))?;

    let backend_state = status.backend_state.as_deref().unwrap_or("unknown");
    if backend_state != "Running" {
        return Err(format!(
            "Tailscale is not running (BackendState: {backend_state}). Start Tailscale or use https:// with a bearer token."
        ));
    }
    if status.tun != Some(true) {
        return Err(
            "Tailscale TUN networking is disabled. Enable Tailscale TUN or use https:// with a bearer token."
                .into(),
        );
    }

    let target_ip = target.parse::<IpAddr>().ok();
    let nodes = status
        .self_node
        .iter()
        .chain(status.peers.iter().flat_map(|map| map.values()));

    for node in nodes {
        let verified_ips = extract_verified_tailscale_ips(node);
        if verified_ips.is_empty() {
            continue;
        }
        if let Some(tip) = target_ip {
            if verified_ips.contains(&tip) {
                return Ok(tip);
            }
            continue;
        }
        if let Some(dns_name) = node.dns_name.as_deref() {
            let norm_dns = normalize_host(dns_name);
            if !norm_dns.is_empty() && norm_dns == target {
                if let Some(ip) = pick_preferred_tailscale_ip(&verified_ips) {
                    return Ok(ip);
                }
            }
        }
    }

    Err(format!(
        "Host '{host}' is not an authenticated peer in local Tailscale status. Confirm it belongs to your tailnet or use https:// with a bearer token."
    ))
}

fn spawn_tailscale_status_cmd() -> Result<std::process::Child, String> {
    let mut last_err: Option<String> = None;
    for candidate in TAILSCALE_CLI_CANDIDATES {
        if candidate.starts_with('/') && !Path::new(candidate).exists() {
            continue;
        }
        match Command::new(candidate)
            .args(["status", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(child) => return Ok(child),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                last_err = Some(format!("{candidate}: {e}"));
            }
        }
    }
    Err(match last_err {
        Some(err) => format!(
            "Failed to run Tailscale CLI to verify peer ({err}). Install/start Tailscale or use https:// with a bearer token."
        ),
        None => "Tailscale CLI not found to verify peer. Install/start Tailscale or use https:// with a bearer token.".into(),
    })
}

fn kill_and_reap_bounded(child: &mut std::process::Child, max_wait: Duration) {
    let _ = child.kill();
    let deadline = Instant::now() + max_wait;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

fn run_tailscale_status_json(timeout: Duration) -> Result<String, String> {
    let mut child = spawn_tailscale_status_cmd()?;
    let stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture Tailscale CLI stdout".to_string())?;
    let stderr_pipe = child.stderr.take();

    // Send pipe reads over sync channels and receive with `recv_timeout` so a leaked
    // descendant FD holding stdout/stderr open can never block past `timeout`.
    let (stdout_tx, stdout_rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let res = stdout_pipe
            .take(MAX_TAILSCALE_STATUS_BYTES)
            .read_to_end(&mut buf)
            .map(|_| buf)
            .map_err(|e| format!("Failed to read Tailscale CLI stdout: {e}"));
        let _ = stdout_tx.send(res);
    });

    let stderr_rx = stderr_pipe.map(|pipe| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(1);
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.take(64 * 1024).read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        rx
    });

    let deadline = Instant::now() + timeout;
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_and_reap_bounded(&mut child, Duration::from_millis(200));
                    return Err(format!(
                        "Tailscale CLI status check timed out after {}s.",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                kill_and_reap_bounded(&mut child, Duration::from_millis(200));
                return Err(format!("Failed while waiting for Tailscale CLI: {e}"));
            }
        }
    };

    let stdout_bytes = match stdout_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(res) => res?,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            return Err(format!(
                "Tailscale CLI status output read timed out after {}s.",
                timeout.as_secs()
            ));
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            return Err("Tailscale CLI stdout reader stopped unexpectedly.".into());
        }
    };

    let stderr_bytes = stderr_rx
        .and_then(|rx| rx.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok())
        .unwrap_or_default();

    if !exit_status.success() {
        let stderr_text = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        let detail = if stderr_text.is_empty() {
            format!("exit status {exit_status}")
        } else {
            stderr_text
        };
        return Err(format!("Tailscale CLI status failed: {detail}"));
    }

    String::from_utf8(stdout_bytes)
        .map_err(|e| format!("Tailscale CLI status was not valid UTF-8: {e}"))
}

fn verify_local_tailscale_peer(host: &str) -> Result<IpAddr, String> {
    let status_json = run_tailscale_status_json(TAILSCALE_STATUS_TIMEOUT)?;
    resolve_verified_tailscale_peer_from_status_json(host, &status_json)
}

/// Enforces the static transport trust boundary for executable UI bundle updates:
/// - `https://` allowed on any host (non-empty bearer token required outside loopback and Tailscale)
/// - `http://` allowed ONLY on loopback or Tailscale-shaped peers (`*.ts.net` or `100.64.0.0/10`)
/// - Tokenless sync is permitted on loopback and Tailscale peers; all other origins require a non-empty bearer token.
/// Note: `sync_from_server` additionally performs live local `tailscale status --json` peer verification
/// for any non-loopback Tailscale `http://` or tokenless `https://` origin, and `fkd` enforces `--api-token`
/// server-side when configured.
pub fn validate_bundle_server_url(server_url: &str, token: &str) -> Result<String, String> {
    let base = server_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Server URL is required".into());
    }
    let parsed = client::parse_url(base)?;
    let loopback = is_loopback_host(&parsed.host);
    let tailscale = is_tailscale_host(&parsed.host);

    match parsed.scheme.as_str() {
        "https" => {}
        "http" => {
            if !loopback && !tailscale {
                return Err(format!(
                    "Refusing to sync executable UI bundle over untrusted cleartext HTTP host '{}'. Use https://, loopback, or a Tailscale peer (*.ts.net / 100.64.0.0/10).",
                    parsed.host
                ));
            }
        }
        other => {
            return Err(format!("Unsupported UI bundle server scheme: {other}"));
        }
    }

    if !loopback && !tailscale && token.trim().is_empty() {
        return Err(format!(
            "A non-empty bearer token is required to sync UI bundles from non-loopback, non-Tailscale host '{}'.",
            parsed.host
        ));
    }

    Ok(base.to_string())
}

/// Validates that `root` itself is a non-symlink directory, every path component
/// in `rel` exists without symlinks, and the canonical target stays strictly within
/// the canonical `root`.
fn resolve_no_symlink_under(root: &Path, rel: &str, expect_dir: bool) -> Option<PathBuf> {
    let root_meta = fs::symlink_metadata(root).ok()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return None;
    }
    let canonical_root = fs::canonicalize(root).ok()?;

    if rel.is_empty() {
        return if expect_dir {
            Some(canonical_root)
        } else {
            None
        };
    }

    if !is_valid_rel_path(rel) {
        return None;
    }

    let parts: Vec<&str> = rel.split('/').collect();
    let mut cursor = root.to_path_buf();
    for (idx, part) in parts.iter().enumerate() {
        cursor.push(part);
        let meta = fs::symlink_metadata(&cursor).ok()?;
        if meta.file_type().is_symlink() {
            return None;
        }
        let is_last = idx + 1 == parts.len();
        if is_last {
            if expect_dir && !meta.is_dir() {
                return None;
            }
            if !expect_dir && !meta.is_file() {
                return None;
            }
        } else if !meta.is_dir() {
            return None;
        }
    }

    let canonical_target = fs::canonicalize(&cursor).ok()?;
    if !canonical_target.starts_with(&canonical_root) || canonical_target == canonical_root {
        return None;
    }
    Some(canonical_target)
}

fn ensure_no_symlink_dir(root: &Path, rel_dir: &str) -> Result<PathBuf, String> {
    let root_meta = fs::symlink_metadata(root)
        .map_err(|e| format!("Failed to inspect directory '{}': {e}", root.display()))?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err("Refusing to traverse symlinked cache directory".into());
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| format!("Failed to canonicalize '{}': {e}", root.display()))?;
    if rel_dir.is_empty() {
        return Ok(canonical_root);
    }
    if !is_valid_rel_path(rel_dir) {
        return Err(format!("Invalid relative directory: {rel_dir}"));
    }
    let mut cursor = root.to_path_buf();
    for part in rel_dir.split('/') {
        cursor.push(part);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err("Refusing to write through symlink or non-directory".into());
                }
            }
            Err(_) => {
                fs::create_dir(&cursor)
                    .map_err(|e| format!("Failed to create directory: {e}"))?;
            }
        }
    }
    let canonical_target = fs::canonicalize(&cursor)
        .map_err(|e| format!("Failed to canonicalize target dir: {e}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Staged directory escaped cache root".into());
    }
    Ok(canonical_target)
}

fn load_verified_bundle(cache_root: &Path, expected_hash: &str) -> Option<ActiveBundle> {
    if !is_valid_hash(expected_hash) {
        return None;
    }
    let canonical_bundle_dir = resolve_no_symlink_under(cache_root, expected_hash, true)?;
    let manifest_path = resolve_no_symlink_under(&canonical_bundle_dir, MANIFEST_FILE, false)?;
    let raw = fs::read(&manifest_path).ok()?;
    let manifest: BundleManifest = serde_json::from_slice(&raw).ok()?;
    if !manifest.available || manifest.hash.as_deref() != Some(expected_hash) {
        return None;
    }
    if compute_manifest_hash(&manifest.files) != expected_hash {
        return None;
    }
    let mut files = HashMap::with_capacity(manifest.files.len());
    for entry in &manifest.files {
        if !is_valid_rel_path(&entry.path) || !is_valid_hash(&entry.sha256) {
            return None;
        }
        let fp = resolve_no_symlink_under(&canonical_bundle_dir, &entry.path, false)?;
        let bytes = fs::read(&fp).ok()?;
        if bytes.len() as u64 != entry.size {
            return None;
        }
        if sha256_hex(&bytes) != entry.sha256 {
            return None;
        }
        files.insert(entry.path.clone(), entry.sha256.clone());
    }
    if !files.contains_key("index.html") {
        return None;
    }
    Some(ActiveBundle {
        hash: expected_hash.to_string(),
        dir: canonical_bundle_dir,
        files,
    })
}

pub struct UiBundleManager {
    app_data_root: PathBuf,
    cache_root: PathBuf,
    active: RwLock<Option<ActiveBundle>>,
    pointer_lock: Mutex<()>,
    pending_hash: Mutex<Option<String>>,
    watchdog_gen: AtomicU64,
    sync_epoch: AtomicU64,
}

impl UiBundleManager {
    pub fn new(cache_root: PathBuf) -> Self {
        let app_data_root = cache_root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| cache_root.clone());
        Self {
            app_data_root,
            cache_root,
            active: RwLock::new(None),
            pointer_lock: Mutex::new(()),
            pending_hash: Mutex::new(None),
            watchdog_gen: AtomicU64::new(0),
            sync_epoch: AtomicU64::new(0),
        }
    }

    /// Validates that neither `app_data_root` nor any component from `app_data_root`
    /// down to `cache_root` is a symlink, and that `cache_root` stays strictly under
    /// canonical `app_data_root` (when `cache_root` exists).
    fn validate_cache_root_chain(&self, require_exists: bool) -> Result<(), String> {
        let parent_meta = match fs::symlink_metadata(&self.app_data_root) {
            Ok(m) => m,
            Err(_) if !require_exists => return Ok(()),
            Err(e) => return Err(format!("App data root unavailable: {e}")),
        };
        if parent_meta.file_type().is_symlink() || !parent_meta.is_dir() {
            return Err("Refusing to use symlinked or non-directory app data root".into());
        }
        let canonical_app = fs::canonicalize(&self.app_data_root)
            .map_err(|e| format!("Failed to canonicalize app data root: {e}"))?;

        let rel = match self.cache_root.strip_prefix(&self.app_data_root) {
            Ok(r) => r,
            Err(_) => return Err("UI cache root is outside app data root".into()),
        };

        let mut cursor = self.app_data_root.clone();
        for comp in rel.components() {
            cursor.push(comp);
            match fs::symlink_metadata(&cursor) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err("Refusing to use symlinked UI cache directory".into());
                    }
                }
                Err(_) if !require_exists => return Ok(()),
                Err(e) => return Err(format!("UI cache directory unavailable: {e}")),
            }
        }

        if let Ok(canonical_cache) = fs::canonicalize(&self.cache_root) {
            if !canonical_cache.starts_with(&canonical_app) {
                return Err("UI cache root escaped app data root".into());
            }
        }
        Ok(())
    }

    fn pointer_path(&self) -> PathBuf {
        self.cache_root.join(POINTER_FILE)
    }

    fn bundle_dir(&self, hash: &str) -> PathBuf {
        self.cache_root.join(hash)
    }

    fn read_pointer_unlocked(&self) -> CachePointer {
        if self.validate_cache_root_chain(true).is_err() {
            return CachePointer::default();
        }
        let Some(ptr_path) = resolve_no_symlink_under(&self.cache_root, POINTER_FILE, false) else {
            return CachePointer::default();
        };
        let Ok(bytes) = fs::read(ptr_path) else {
            return CachePointer::default();
        };
        serde_json::from_slice(&bytes).unwrap_or_default()
    }

    fn write_pointer_unlocked(&self, pointer: &CachePointer) -> Result<(), String> {
        self.validate_cache_root_chain(false)?;
        let bytes = serde_json::to_vec_pretty(pointer)
            .map_err(|e| format!("Failed to serialize pointer: {e}"))?;
        write_file_atomic(&self.pointer_path(), &bytes)
    }

    fn prune_unlocked(&self, keep_current: Option<&str>, keep_prev: Option<&str>) {
        let Ok(entries) = fs::read_dir(&self.cache_root) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if name_str == POINTER_FILE {
                continue;
            }
            if keep_current == Some(name_str) || keep_prev == Some(name_str) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() && (is_valid_hash(name_str) || name_str.starts_with(".staging-")) {
                let _ = fs::remove_dir_all(path);
            }
        }
    }

    /// Loads the active cached bundle on startup with crash-loop rollback protection.
    pub fn load_initial(&self) {
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut pointer = self.read_pointer_unlocked();

        let Some(candidate_hash) = pointer.hash.clone() else {
            return;
        };

        if !is_valid_hash(&candidate_hash) || pointer.failed_hashes.iter().any(|h| h == &candidate_hash) {
            self.rollback_pointer_unlocked(&mut pointer, Some(&candidate_hash));
            return;
        }

        if !pointer.confirmed && pointer.boot_attempts >= MAX_BOOT_ATTEMPTS {
            push_failed_hash(&mut pointer.failed_hashes, &candidate_hash);
            self.rollback_pointer_unlocked(&mut pointer, Some(&candidate_hash));
            return;
        }

        let Some(bundle) = load_verified_bundle(&self.cache_root, &candidate_hash) else {
            push_failed_hash(&mut pointer.failed_hashes, &candidate_hash);
            self.rollback_pointer_unlocked(&mut pointer, Some(&candidate_hash));
            return;
        };

        if !pointer.confirmed {
            pointer.boot_attempts = pointer.boot_attempts.saturating_add(1);
            let _ = self.write_pointer_unlocked(&pointer);
            if let Ok(mut pending) = self.pending_hash.lock() {
                *pending = Some(candidate_hash.clone());
            }
        }

        if let Ok(mut active) = self.active.write() {
            *active = Some(bundle);
        }
        self.prune_unlocked(pointer.hash.as_deref(), pointer.previous_hash.as_deref());
    }

    fn rollback_pointer_unlocked(&self, pointer: &mut CachePointer, failed_hash: Option<&str>) {
        if let Some(bad) = failed_hash {
            push_failed_hash(&mut pointer.failed_hashes, bad);
        }

        let prev_candidate = pointer.previous_hash.clone().filter(|h| {
            is_valid_hash(h)
                && failed_hash != Some(h.as_str())
                && !pointer.failed_hashes.iter().any(|f| f == h)
        });

        let restored = prev_candidate.and_then(|prev_hash| {
            load_verified_bundle(&self.cache_root, &prev_hash)
        });

        if let Some(bundle) = restored {
            pointer.hash = Some(bundle.hash.clone());
            pointer.previous_hash = None;
            pointer.confirmed = true;
            pointer.boot_attempts = 0;
            let _ = self.write_pointer_unlocked(pointer);
            if let Ok(mut active) = self.active.write() {
                *active = Some(bundle);
            }
        } else {
            pointer.hash = None;
            pointer.previous_hash = None;
            pointer.built_at = None;
            pointer.confirmed = false;
            pointer.boot_attempts = 0;
            let _ = self.write_pointer_unlocked(pointer);
            if let Ok(mut active) = self.active.write() {
                *active = None;
            }
        }
        if let Ok(mut pending) = self.pending_hash.lock() {
            *pending = None;
        }
        self.prune_unlocked(pointer.hash.as_deref(), pointer.previous_hash.as_deref());
    }

    pub fn active_hash(&self) -> Option<String> {
        self.active.read().ok().and_then(|g| g.as_ref().map(|b| b.hash.clone()))
    }

    pub fn pending_hash(&self) -> Option<String> {
        self.pending_hash.lock().ok().and_then(|g| g.clone())
    }

    pub fn state(&self) -> BundleStateResponse {
        let active_hash = self.active_hash();
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let pointer = self.read_pointer_unlocked();
        BundleStateResponse {
            using_cached: active_hash.is_some(),
            active_hash,
            staged_hash: pointer.hash,
            previous_hash: pointer.previous_hash,
            built_at: pointer.built_at,
            confirmed: pointer.confirmed,
        }
    }

    pub fn read_active_asset(&self, raw_key: &str) -> AssetReadOutcome {
        let norm = normalize_asset_key(raw_key);
        let bundle_opt = self.active.read().ok().and_then(|g| g.clone());
        let Some(bundle) = bundle_opt else {
            return AssetReadOutcome::UseEmbedded;
        };

        if !is_valid_rel_path(&norm) {
            return AssetReadOutcome::NotFoundInCached;
        }

        let Some(expected_sha) = bundle.files.get(&norm) else {
            if norm == "index.html" {
                self.fallback_to_embedded(Some(&bundle.hash));
                return AssetReadOutcome::UseEmbedded;
            }
            return AssetReadOutcome::NotFoundInCached;
        };

        let Some(file_path) = resolve_no_symlink_under(&bundle.dir, &norm, false) else {
            self.fallback_to_embedded(Some(&bundle.hash));
            return AssetReadOutcome::UseEmbedded;
        };
        match fs::read(&file_path) {
            Ok(bytes) => {
                if sha256_hex(&bytes) != *expected_sha {
                    self.fallback_to_embedded(Some(&bundle.hash));
                    return AssetReadOutcome::UseEmbedded;
                }
                AssetReadOutcome::Found(bytes)
            }
            Err(_) => {
                self.fallback_to_embedded(Some(&bundle.hash));
                AssetReadOutcome::UseEmbedded
            }
        }
    }

    pub fn fallback_to_embedded(&self, failed_hash: Option<&str>) {
        self.watchdog_gen.fetch_add(1, Ordering::SeqCst);
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut pointer = self.read_pointer_unlocked();
        let target = failed_hash.map(String::from).or_else(|| pointer.hash.clone());
        self.rollback_pointer_unlocked(&mut pointer, target.as_deref());
    }

    pub fn confirm_ready(&self, hash: Option<&str>) -> BundleStateResponse {
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let active_hash = self.active_hash();
        let mut pointer = self.read_pointer_unlocked();

        let pending_opt = self.pending_hash.lock().ok().and_then(|g| g.clone());
        if let Some(pending) = pending_opt {
            // Only clear the boot watchdog when confirmation EXACT-matches the pending bundle hash.
            if hash == Some(pending.as_str()) {
                if pointer.hash.as_deref() == Some(pending.as_str()) && !pointer.confirmed {
                    pointer.confirmed = true;
                    pointer.boot_attempts = 0;
                    let _ = self.write_pointer_unlocked(&pointer);
                }
                if let Ok(mut pending_guard) = self.pending_hash.lock() {
                    if pending_guard.as_deref() == Some(pending.as_str()) {
                        self.watchdog_gen.fetch_add(1, Ordering::SeqCst);
                        *pending_guard = None;
                    }
                }
            }
        } else if let (Some(h), Some(act)) = (hash, active_hash.as_deref()) {
            if h == act && pointer.hash.as_deref() == Some(act) && !pointer.confirmed {
                pointer.confirmed = true;
                pointer.boot_attempts = 0;
                let _ = self.write_pointer_unlocked(&pointer);
            }
        }

        BundleStateResponse {
            using_cached: active_hash.is_some(),
            active_hash,
            staged_hash: pointer.hash,
            previous_hash: pointer.previous_hash,
            built_at: pointer.built_at,
            confirmed: pointer.confirmed,
        }
    }

    /// Cancels an un-reloaded `apply_staged` activation cleanly without blacklisting `hash`.
    pub fn cancel_apply(&self, hash: &str) -> Result<BundleStateResponse, String> {
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut pointer = self.read_pointer_unlocked();
        let is_pending = self
            .pending_hash
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .as_deref()
            == Some(hash);
        if is_pending {
            self.watchdog_gen.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut pending) = self.pending_hash.lock() {
                *pending = None;
            }
            let prev_opt = pointer.previous_hash.clone();
            if let Some(prev_hash) = prev_opt.as_deref() {
                if let Some(prev_bundle) = load_verified_bundle(&self.cache_root, prev_hash) {
                    pointer.hash = Some(prev_hash.to_string());
                    pointer.previous_hash = None;
                    pointer.confirmed = true;
                    pointer.boot_attempts = 0;
                    let _ = self.write_pointer_unlocked(&pointer);
                    if let Ok(mut active) = self.active.write() {
                        *active = Some(prev_bundle);
                    }
                    let active_hash = self.active_hash();
                    return Ok(BundleStateResponse {
                        using_cached: active_hash.is_some(),
                        active_hash,
                        staged_hash: pointer.hash,
                        previous_hash: pointer.previous_hash,
                        built_at: pointer.built_at,
                        confirmed: pointer.confirmed,
                    });
                }
            }
            pointer.boot_attempts = 0;
            let _ = self.write_pointer_unlocked(&pointer);
            if let Ok(mut active) = self.active.write() {
                *active = None;
            }
        }
        let active_hash = self.active_hash();
        Ok(BundleStateResponse {
            using_cached: active_hash.is_some(),
            active_hash,
            staged_hash: pointer.hash,
            previous_hash: pointer.previous_hash,
            built_at: pointer.built_at,
            confirmed: pointer.confirmed,
        })
    }

    /// Switches the in-memory active bundle to an already-verified cached hash
    /// and arms the boot-health watchdog until `confirm_ready` is invoked.
    pub fn apply_staged(&self, hash: &str) -> Result<(u64, BundleStateResponse), String> {
        if !is_valid_hash(hash) {
            return Err("Invalid bundle hash".into());
        }
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut pointer = self.read_pointer_unlocked();
        if pointer.failed_hashes.iter().any(|h| h == hash) {
            return Err("Bundle hash is blacklisted after a previous failed boot".into());
        }
        let bundle = load_verified_bundle(&self.cache_root, hash)
            .ok_or_else(|| "Cached bundle is missing or failed integrity check".to_string())?;

        if pointer.hash.as_deref() != Some(hash) {
            pointer.previous_hash = pointer.hash.clone();
            pointer.hash = Some(hash.to_string());
        }
        pointer.confirmed = false;
        pointer.boot_attempts = 1;
        self.write_pointer_unlocked(&pointer)?;

        if let Ok(mut active) = self.active.write() {
            *active = Some(bundle);
        }
        let gen = self.watchdog_gen.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut pending) = self.pending_hash.lock() {
            *pending = Some(hash.to_string());
        }
        self.prune_unlocked(pointer.hash.as_deref(), pointer.previous_hash.as_deref());

        let active_hash = self.active_hash();
        Ok((
            gen,
            BundleStateResponse {
                using_cached: active_hash.is_some(),
                active_hash,
                staged_hash: pointer.hash,
                previous_hash: pointer.previous_hash,
                built_at: pointer.built_at,
                confirmed: pointer.confirmed,
            },
        ))
    }

    /// Returns the watchdog generation if the watchdog should fire and fallback.
    pub fn current_watchdog_gen(&self) -> u64 {
        self.watchdog_gen.load(Ordering::SeqCst)
    }

    /// Called by the watchdog thread after `WATCHDOG_TIMEOUT`. Returns the failed hash if rolled back.
    pub fn trigger_watchdog_if_pending(&self, expected_gen: u64) -> Option<String> {
        if self.watchdog_gen.load(Ordering::SeqCst) != expected_gen {
            return None;
        }
        let pending = self.pending_hash.lock().ok().and_then(|g| g.clone())?;
        self.fallback_to_embedded(Some(&pending));
        Some(pending)
    }

    /// Invalidates any in-flight sync by advancing `sync_epoch`, clears any staged-but-not-active
    /// pointer in `current.json`, and keeps any currently running active bundle intact so live
    /// lazy chunks keep loading until the next server stages a replacement.
    pub fn clear_staged_bundle(&self) -> Result<BundleStateResponse, String> {
        self.sync_epoch.fetch_add(1, Ordering::SeqCst);
        let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let active_hash = self.active_hash();
        let mut pointer = self.read_pointer_unlocked();
        if pointer.hash != active_hash {
            if let Some(ref act) = active_hash {
                pointer.hash = Some(act.clone());
                pointer.previous_hash = None;
                pointer.confirmed = true;
                pointer.boot_attempts = 0;
            } else {
                pointer.hash = None;
                pointer.previous_hash = None;
                pointer.built_at = None;
                pointer.confirmed = false;
                pointer.boot_attempts = 0;
            }
            self.write_pointer_unlocked(&pointer)?;
            self.prune_unlocked(pointer.hash.as_deref(), pointer.previous_hash.as_deref());
        } else if pointer.boot_attempts > 0 && !pointer.confirmed && active_hash.is_none() {
            pointer.boot_attempts = 0;
            self.write_pointer_unlocked(&pointer)?;
        }
        Ok(BundleStateResponse {
            using_cached: active_hash.is_some(),
            active_hash,
            staged_hash: pointer.hash,
            previous_hash: pointer.previous_hash,
            built_at: pointer.built_at,
            confirmed: pointer.confirmed,
        })
    }

    /// Downloads, verifies every file's SHA-256, atomically stages, and flips `current.json`
    /// WITHOUT changing the live in-memory `active` bundle (so lazy Vite chunks on the current
    /// page never mismatch until `apply_staged` + reload).
    pub fn sync_from_server(&self, server_url: &str, token: &str) -> Result<SyncBundleResult, String> {
        self.sync_from_server_with_verifier(server_url, token, verify_local_tailscale_peer)
    }

    pub fn sync_from_server_with_verifier<F>(
        &self,
        server_url: &str,
        token: &str,
        verify_tailscale_peer: F,
    ) -> Result<SyncBundleResult, String>
    where
        F: Fn(&str) -> Result<IpAddr, String>,
    {
        let epoch = self.sync_epoch.load(Ordering::SeqCst);
        let validated_base = validate_bundle_server_url(server_url, token)?;
        let parsed = client::parse_url(&validated_base)?;
        let loopback = is_loopback_host(&parsed.host);
        let tailscale = is_tailscale_host(&parsed.host);
        let clean_token = token.trim();

        // For any non-loopback Tailscale `http://` origin or tokenless `https://` Tailscale origin,
        // verify the host belongs to the active local WireGuard tailnet before fetching.
        // Rewrite `http://` fetches directly to the verified Tailscale IP to block DNS rebinding;
        // keep the hostname on `https://` so TLS certificate verification binds `*.ts.net`.
        let base = if !loopback && tailscale && (parsed.scheme == "http" || clean_token.is_empty()) {
            let verified_ip = verify_tailscale_peer(&parsed.host)?;
            if parsed.scheme == "http" {
                rewrite_url_host(&validated_base, verified_ip)?
            } else {
                validated_base
            }
        } else {
            validated_base
        };

        let stale_result = || SyncBundleResult {
            status: "stale".into(),
            hash: None,
            active_hash: self.active_hash(),
            built_at: None,
            downloaded_files: 0,
            reused_files: 0,
        };

        self.validate_cache_root_chain(false)?;
        let mut headers = Vec::new();
        if !clean_token.is_empty() {
            headers.push(("Authorization".to_string(), format!("Bearer {clean_token}")));
        }

        let manifest_url = format!("{base}/api/v1/desktop-bundle/manifest");
        let manifest_reply = client::send("GET", &manifest_url, &headers, None, Duration::from_secs(15))?;
        if self.sync_epoch.load(Ordering::SeqCst) != epoch {
            return Ok(stale_result());
        }
        if manifest_reply.status == 404 {
            return Ok(SyncBundleResult {
                status: "unavailable".into(),
                hash: None,
                active_hash: self.active_hash(),
                built_at: None,
                downloaded_files: 0,
                reused_files: 0,
            });
        }
        if manifest_reply.status >= 400 {
            return Err(format!(
                "Manifest request failed ({}): {}",
                manifest_reply.status, manifest_reply.body
            ));
        }

        let manifest: BundleManifest = serde_json::from_str(&manifest_reply.body)
            .map_err(|e| format!("Invalid bundle manifest JSON: {e}"))?;
        if !manifest.available {
            return Ok(SyncBundleResult {
                status: "unavailable".into(),
                hash: None,
                active_hash: self.active_hash(),
                built_at: None,
                downloaded_files: 0,
                reused_files: 0,
            });
        }

        let target_hash = manifest
            .hash
            .clone()
            .filter(|h| is_valid_hash(h))
            .ok_or_else(|| "Manifest is missing a valid SHA-256 hash".to_string())?;

        // Verify the manifest hash itself is self-consistent over the listed files.
        let expected_hash = compute_manifest_hash(&manifest.files);
        if expected_hash != target_hash {
            return Err("Manifest hash does not match listed file digests".into());
        }
        if !manifest.files.iter().any(|f| f.path == "index.html") {
            return Err("Manifest is missing index.html".into());
        }
        for entry in &manifest.files {
            if !is_valid_rel_path(&entry.path) || !is_valid_hash(&entry.sha256) {
                return Err(format!("Invalid manifest entry: {}", entry.path));
            }
        }

        let (failed, current_ptr_hash, previous_ptr_hash) = {
            let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
            let ptr = self.read_pointer_unlocked();
            (ptr.failed_hashes, ptr.hash, ptr.previous_hash)
        };
        let active_hash = self.active_hash();

        if failed.iter().any(|h| h == &target_hash) {
            return Ok(SyncBundleResult {
                status: "blacklisted".into(),
                hash: Some(target_hash),
                active_hash,
                built_at: manifest.built_at,
                downloaded_files: 0,
                reused_files: 0,
            });
        }

        if active_hash.as_deref() == Some(target_hash.as_str()) {
            if self.sync_epoch.load(Ordering::SeqCst) != epoch {
                return Ok(stale_result());
            }
            return Ok(SyncBundleResult {
                status: "up_to_date".into(),
                hash: Some(target_hash),
                active_hash,
                built_at: manifest.built_at,
                downloaded_files: 0,
                reused_files: manifest.files.len(),
            });
        }

        if load_verified_bundle(&self.cache_root, &target_hash).is_some() {
            let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
            if self.sync_epoch.load(Ordering::SeqCst) != epoch {
                return Ok(stale_result());
            }
            let mut ptr = self.read_pointer_unlocked();
            if ptr.hash.as_deref() != Some(target_hash.as_str()) {
                ptr.previous_hash = active_hash.clone().or_else(|| ptr.hash.clone());
                ptr.hash = Some(target_hash.clone());
                ptr.built_at = manifest.built_at.clone();
                ptr.confirmed = false;
                ptr.boot_attempts = 0;
                self.write_pointer_unlocked(&ptr)?;
            }
            self.prune_unlocked(ptr.hash.as_deref(), ptr.previous_hash.as_deref());
            return Ok(SyncBundleResult {
                status: "ready".into(),
                hash: Some(target_hash),
                active_hash,
                built_at: manifest.built_at,
                downloaded_files: 0,
                reused_files: manifest.files.len(),
            });
        }

        let final_dir = self.bundle_dir(&target_hash);
        let reuse_dirs: Vec<PathBuf> = [active_hash.as_deref(), current_ptr_hash.as_deref(), previous_ptr_hash.as_deref()]
            .into_iter()
            .flatten()
            .filter(|h| is_valid_hash(h))
            .filter_map(|h| resolve_no_symlink_under(&self.cache_root, h, true))
            .collect();

        fs::create_dir_all(&self.cache_root)
            .map_err(|e| format!("Failed to create UI cache dir: {e}"))?;
        if resolve_no_symlink_under(&self.cache_root, "", true).is_none() {
            return Err("Refusing to sync into symlinked UI cache root".into());
        }
        let staging_dir = self.cache_root.join(format!(
            ".staging-{}-{}",
            &target_hash[..12],
            now_millis()
        ));
        if staging_dir.exists() {
            let _ = fs::remove_dir_all(&staging_dir);
        }
        fs::create_dir(&staging_dir)
            .map_err(|e| format!("Failed to create staging dir: {e}"))?;

        let mut downloaded_files = 0usize;
        let mut reused_files = 0usize;

        let stage_res = (|| -> Result<(), String> {
            for entry in &manifest.files {
                let rel_parent = Path::new(&entry.path)
                    .parent()
                    .and_then(|p| p.to_str())
                    .unwrap_or("");
                let mut copied = false;
                for reuse_dir in &reuse_dirs {
                    let Some(src) = resolve_no_symlink_under(reuse_dir, &entry.path, false) else {
                        continue;
                    };
                    if let Ok(bytes) = fs::read(&src) {
                        if bytes.len() as u64 == entry.size && sha256_hex(&bytes) == entry.sha256 {
                            let dest_dir = ensure_no_symlink_dir(&staging_dir, rel_parent)?;
                            let dest_name = Path::new(&entry.path)
                                .file_name()
                                .ok_or_else(|| "Invalid asset filename".to_string())?;
                            fs::write(dest_dir.join(dest_name), &bytes)
                                .map_err(|e| format!("Failed to copy cached asset: {e}"))?;
                            reused_files += 1;
                            copied = true;
                            break;
                        }
                    }
                }
                if copied {
                    continue;
                }

                let file_url = format!(
                    "{base}/api/v1/desktop-bundle/files/{}",
                    encode_uri_path(&entry.path)
                );
                let reply = client::send("GET", &file_url, &headers, None, Duration::from_secs(30))?;
                if self.sync_epoch.load(Ordering::SeqCst) != epoch {
                    return Err("__STALE_SYNC__".into());
                }
                if reply.status >= 400 {
                    return Err(format!(
                        "Failed to download '{}' (HTTP {})",
                        entry.path, reply.status
                    ));
                }
                let bytes = match reply.body_base64 {
                    Some(b64) => client::decode_base64(&b64)?,
                    None => reply.body.into_bytes(),
                };
                if bytes.len() as u64 != entry.size {
                    return Err(format!(
                        "Size mismatch for '{}': expected {}, got {}",
                        entry.path,
                        entry.size,
                        bytes.len()
                    ));
                }
                let digest = sha256_hex(&bytes);
                if digest != entry.sha256 {
                    return Err(format!("SHA-256 mismatch for '{}'", entry.path));
                }
                let dest_dir = ensure_no_symlink_dir(&staging_dir, rel_parent)?;
                let dest_name = Path::new(&entry.path)
                    .file_name()
                    .ok_or_else(|| "Invalid asset filename".to_string())?;
                fs::write(dest_dir.join(dest_name), &bytes)
                    .map_err(|e| format!("Failed to write staged asset: {e}"))?;
                downloaded_files += 1;
            }

            let manifest_bytes = serde_json::to_vec_pretty(&manifest)
                .map_err(|e| format!("Failed to serialize manifest: {e}"))?;
            fs::write(staging_dir.join(MANIFEST_FILE), manifest_bytes)
                .map_err(|e| format!("Failed to write staged manifest: {e}"))?;
            Ok(())
        })();

        if let Err(err) = stage_res {
            let _ = fs::remove_dir_all(&staging_dir);
            if err == "__STALE_SYNC__" {
                return Ok(stale_result());
            }
            return Err(err);
        }

        if self.sync_epoch.load(Ordering::SeqCst) != epoch {
            let _ = fs::remove_dir_all(&staging_dir);
            return Ok(stale_result());
        }

        if final_dir.exists() {
            let _ = fs::remove_dir_all(&final_dir);
        }
        if let Err(err) = fs::rename(&staging_dir, &final_dir) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Err(format!("Failed to finalize staged UI bundle: {err}"));
        }

        {
            let _guard = self.pointer_lock.lock().unwrap_or_else(|e| e.into_inner());
            if self.sync_epoch.load(Ordering::SeqCst) != epoch {
                let ptr = self.read_pointer_unlocked();
                let current_active = self.active_hash();
                if ptr.hash.as_deref() != Some(target_hash.as_str())
                    && ptr.previous_hash.as_deref() != Some(target_hash.as_str())
                    && current_active.as_deref() != Some(target_hash.as_str())
                {
                    let _ = fs::remove_dir_all(&final_dir);
                }
                return Ok(stale_result());
            }
            let mut ptr = self.read_pointer_unlocked();
            ptr.previous_hash = active_hash.clone().or_else(|| ptr.hash.clone());
            ptr.hash = Some(target_hash.clone());
            ptr.built_at = manifest.built_at.clone();
            ptr.confirmed = false;
            ptr.boot_attempts = 0;
            self.write_pointer_unlocked(&ptr)?;
            self.prune_unlocked(ptr.hash.as_deref(), ptr.previous_hash.as_deref());
        }

        Ok(SyncBundleResult {
            status: "ready".into(),
            hash: Some(target_hash),
            active_hash,
            built_at: manifest.built_at,
            downloaded_files,
            reused_files,
        })
    }
}

pub enum AssetReadOutcome {
    Found(Vec<u8>),
    NotFoundInCached,
    UseEmbedded,
}

pub struct EmptyAssets;

impl<R: Runtime> Assets<R> for EmptyAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub struct DynamicAssets<R: Runtime> {
    embedded: Box<dyn Assets<R>>,
    manager: Arc<UiBundleManager>,
}

impl<R: Runtime> DynamicAssets<R> {
    pub fn new(embedded: Box<dyn Assets<R>>, manager: Arc<UiBundleManager>) -> Self {
        Self { embedded, manager }
    }
}

impl<R: Runtime> Assets<R> for DynamicAssets<R> {
    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        match self.manager.read_active_asset(key.as_ref()) {
            AssetReadOutcome::Found(bytes) => Some(Cow::Owned(bytes)),
            AssetReadOutcome::NotFoundInCached => None,
            AssetReadOutcome::UseEmbedded => self.embedded.get(key),
        }
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.embedded.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        if self.manager.active_hash().is_some() {
            // Keep the static tauri.conf.json CSP intact without injecting stale embedded script hashes.
            Box::new(std::iter::empty())
        } else {
            self.embedded.csp_hashes(html_path)
        }
    }
}

pub fn spawn_boot_watchdog(app: AppHandle, manager: Arc<UiBundleManager>, expected_gen: u64) {
    std::thread::spawn(move || {
        std::thread::sleep(WATCHDOG_TIMEOUT);
        if let Some(failed_hash) = manager.trigger_watchdog_if_pending(expected_gen) {
            let _ = app.emit_to(
                EventTarget::Webview {
                    label: "main".to_string(),
                },
                "ui_bundle_fallback",
                failed_hash,
            );
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.eval("window.location.reload()");
            }
        }
    });
}

#[tauri::command]
pub async fn sync_desktop_bundle(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
    server_url: String,
    token: String,
) -> Result<SyncBundleResult, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may sync desktop bundles".into());
    }
    let mgr = Arc::clone(&manager);
    tauri::async_runtime::spawn_blocking(move || mgr.sync_from_server(&server_url, &token))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn apply_desktop_bundle(
    webview: Webview,
    app: AppHandle,
    manager: State<'_, Arc<UiBundleManager>>,
    hash: String,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may apply desktop bundles".into());
    }
    let (gen, state) = manager.apply_staged(&hash)?;
    spawn_boot_watchdog(app, Arc::clone(&manager), gen);
    Ok(state)
}

#[tauri::command]
pub fn confirm_desktop_bundle_ready(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
    hash: Option<String>,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may confirm desktop bundle readiness".into());
    }
    Ok(manager.confirm_ready(hash.as_deref()))
}

#[tauri::command]
pub fn get_desktop_bundle_state(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may read desktop bundle state".into());
    }
    Ok(manager.state())
}

#[tauri::command]
pub fn cancel_desktop_bundle_apply(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
    hash: String,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may cancel desktop bundle apply".into());
    }
    manager.cancel_apply(&hash)
}

#[tauri::command]
pub fn clear_staged_ui_bundle(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may clear staged desktop bundles".into());
    }
    manager.clear_staged_bundle()
}

#[tauri::command]
pub fn rollback_desktop_bundle(
    webview: Webview,
    manager: State<'_, Arc<UiBundleManager>>,
) -> Result<BundleStateResponse, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may roll back desktop bundles".into());
    }
    let cur = manager.active_hash();
    manager.fallback_to_embedded(cur.as_deref());
    Ok(manager.state())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn temp_cache_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pf-ui-cache-test-{tag}-{}", now_millis()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_manifest(files: &[(&str, &[u8])]) -> (BundleManifest, String) {
        let entries: Vec<BundleFileEntry> = files
            .iter()
            .map(|(p, data)| BundleFileEntry {
                path: (*p).to_string(),
                sha256: sha256_hex(data),
                size: data.len() as u64,
            })
            .collect();
        let hash = compute_manifest_hash(&entries);
        let manifest = BundleManifest {
            available: true,
            hash: Some(hash.clone()),
            built_at: Some("2026-12-31T17:30:00.000Z".into()),
            files: entries,
        };
        (manifest, hash)
    }

    fn serve_bundle(
        files: Vec<(String, &'static str, Vec<u8>)>,
        manifest_json: String,
    ) -> (u16, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let expected_reqs = 1 + files.len();
        let handle = thread::spawn(move || {
            for _ in 0..expected_reqs {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                if path == "/api/v1/desktop-bundle/manifest" {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                        manifest_json.len(),
                        manifest_json
                    );
                    let _ = stream.write_all(resp.as_bytes());
                } else if let Some(rel) = path.strip_prefix("/api/v1/desktop-bundle/files/") {
                    if let Some((_, ctype, body)) = files.iter().find(|(p, _, _)| p == rel) {
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.write_all(body);
                    } else {
                        let _ = stream.write_all(
                            b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                        );
                    }
                }
            }
        });
        (port, handle)
    }

    #[test]
    fn validates_hashes_and_relative_paths() {
        assert!(is_valid_hash(&"a".repeat(64)));
        assert!(!is_valid_hash(&"A".repeat(64)));
        assert!(!is_valid_hash("short"));
        assert!(!is_valid_hash(&format!("{}../", "a".repeat(61))));

        assert!(is_valid_rel_path("index.html"));
        assert!(is_valid_rel_path("assets/app-123.js"));
        assert!(!is_valid_rel_path(""));
        assert!(!is_valid_rel_path("/index.html"));
        assert!(!is_valid_rel_path("../secret"));
        assert!(!is_valid_rel_path("assets/../../secret"));
        assert!(!is_valid_rel_path("assets\\app.js"));
        assert!(!is_valid_rel_path("assets/./app.js"));
    }

    #[test]
    fn syncs_verifies_applies_confirms_and_rolls_back() {
        let root = temp_cache_dir("lifecycle");
        let manager = UiBundleManager::new(root.clone());

        let html = b"<html><body>v1</body></html>".to_vec();
        let js = b"console.log('v1');".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html), ("assets/app.js", &js)]);
        let manifest_json = serde_json::to_string(&manifest).unwrap();

        let (port, srv) = serve_bundle(
            vec![
                ("index.html".into(), "text/html", html.clone()),
                ("assets/app.js".into(), "text/javascript", js.clone()),
            ],
            manifest_json,
        );

        let sync = manager
            .sync_from_server(&format!("http://127.0.0.1:{port}"), "tok")
            .unwrap();
        srv.join().unwrap();
        assert_eq!(sync.status, "ready");
        assert_eq!(sync.hash.as_deref(), Some(hash.as_str()));
        assert_eq!(sync.downloaded_files, 2);
        assert_eq!(sync.reused_files, 0);
        // Active bundle stays pinned until apply_staged is invoked.
        assert!(manager.active_hash().is_none());

        let (gen, state) = manager.apply_staged(&hash).unwrap();
        assert!(state.using_cached);
        assert_eq!(state.active_hash.as_deref(), Some(hash.as_str()));
        assert!(!state.confirmed);
        assert_eq!(manager.pending_hash().as_deref(), Some(hash.as_str()));

        match manager.read_active_asset("/index.html") {
            AssetReadOutcome::Found(bytes) => assert_eq!(bytes, html),
            _ => panic!("expected cached index.html"),
        }

        // Confirming disarms the watchdog.
        let confirmed = manager.confirm_ready(Some(&hash));
        assert!(confirmed.confirmed);
        assert!(manager.pending_hash().is_none());
        assert!(manager.trigger_watchdog_if_pending(gen).is_none());

        // Simulating a second bad bundle verifies watchdog rollback to v1!
        let html2 = b"<html><body>v2-bad</body></html>".to_vec();
        let (manifest2, hash2) = make_manifest(&[("index.html", &html2), ("assets/app.js", &js)]);
        let manifest2_json = serde_json::to_string(&manifest2).unwrap();
        let (port2, srv2) = serve_bundle(
            vec![("index.html".into(), "text/html", html2.clone())],
            manifest2_json,
        );
        let sync2 = manager
            .sync_from_server(&format!("http://127.0.0.1:{port2}"), "tok")
            .unwrap();
        srv2.join().unwrap();
        assert_eq!(sync2.downloaded_files, 1);
        assert_eq!(sync2.reused_files, 1);

        let (gen2, _) = manager.apply_staged(&hash2).unwrap();
        assert_eq!(manager.trigger_watchdog_if_pending(gen2), Some(hash2));
        // Automatically rolled back to confirmed v1!
        assert_eq!(manager.active_hash().as_deref(), Some(hash.as_str()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_corrupt_download_without_flipping_pointer() {
        let root = temp_cache_dir("corrupt");
        let manager = UiBundleManager::new(root.clone());

        let html = b"<html><body>expected</body></html>".to_vec();
        let (manifest, _hash) = make_manifest(&[("index.html", &html)]);
        let manifest_json = serde_json::to_string(&manifest).unwrap();
        let (port, srv) = serve_bundle(
            vec![("index.html".into(), "text/html", b"<html><body>tampered</body></html>".to_vec())],
            manifest_json,
        );

        let res = manager.sync_from_server(&format!("http://127.0.0.1:{port}"), "");
        srv.join().unwrap();
        assert!(res.is_err());
        assert!(manager.active_hash().is_none());
        assert!(manager.state().staged_hash.is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validates_bundle_transport_trust_boundary() {
        // Allowed URLs (loopback and WireGuard-encrypted Tailscale peers allow tokenless sync)
        assert!(validate_bundle_server_url("https://example.com", "tok").is_ok());
        assert!(validate_bundle_server_url("https://node.tailnet.ts.net:8443", "tok").is_ok());
        assert!(validate_bundle_server_url("https://node.tailnet.ts.net:8443", "").is_ok());
        assert!(validate_bundle_server_url("https://100.64.0.1:8443", "").is_ok());
        assert!(validate_bundle_server_url("http://127.0.0.1:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://localhost:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://[::1]:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://node.tailnet.ts.net:4790", "tok").is_ok());
        assert!(validate_bundle_server_url("http://node.tailnet.ts.net:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://node.tailnet.ts.net:4790", "   ").is_ok());
        assert!(validate_bundle_server_url("http://100.64.0.1:4790", "tok").is_ok());
        assert!(validate_bundle_server_url("http://100.64.0.1:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://100.127.255.254:4790", "tok").is_ok());
        assert!(validate_bundle_server_url("http://100.127.255.254:4790", "").is_ok());
        assert!(validate_bundle_server_url("http://[fd7a:115c:a1e0::42]:4790", "").is_ok());
        assert!(validate_bundle_server_url("https://[fd7a:115c:a1e0::42]:8443", "").is_ok());

        // Rejected cleartext non-loopback/non-tailnet, malformed authority, or missing-token public URLs
        assert!(validate_bundle_server_url("http://example.com:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://192.168.1.5:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://10.0.0.2:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://100.63.255.255:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://100.128.0.0:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://[fe80::1]:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://[fd00::1]:4790", "tok").is_err());
        assert!(validate_bundle_server_url("http://[::ffff:100.64.0.1]:4790", "tok").is_err());
        assert!(validate_bundle_server_url("https://[fd00::1]:8443", "").is_err());
        assert!(validate_bundle_server_url("http://ts.net:4790", "tok").is_err());
        assert!(validate_bundle_server_url("https://example.com", "").is_err());
        assert!(validate_bundle_server_url("https://example.com", "   ").is_err());
        assert!(validate_bundle_server_url("https://ts.net", "").is_err());
        assert!(validate_bundle_server_url("https://100.63.255.255:8443", "").is_err());
        assert!(validate_bundle_server_url("ftp://127.0.0.1:21", "").is_err());
        assert!(validate_bundle_server_url("http://[localhost]", "").is_err());
        assert!(validate_bundle_server_url("http://localhost:+80", "").is_err());
    }

    #[test]
    fn verifies_tailscale_peer_from_status_json_and_rewrites_http_url() {
        let running_json = r#"{
            "BackendState": "Running",
            "TUN": true,
            "Self": {
                "DNSName": "desktop.example-tailnet.ts.net.",
                "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"]
            },
            "Peer": {
                "nodekey:abc": {
                    "DNSName": "daemon.example-tailnet.ts.net.",
                    "TailscaleIPs": ["100.64.0.42", "fd7a:115c:a1e0::42"]
                },
                "nodekey:bad": {
                    "DNSName": "spoof.example-tailnet.ts.net.",
                    "TailscaleIPs": ["192.168.1.99"]
                }
            }
        }"#;

        // Valid Self and Peer DNSName resolve to verified IPv4 Tailscale IP.
        assert_eq!(
            resolve_verified_tailscale_peer_from_status_json(
                "daemon.example-tailnet.ts.net",
                running_json
            )
            .unwrap(),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 42))
        );
        assert_eq!(
            resolve_verified_tailscale_peer_from_status_json(
                "DESKTOP.example-tailnet.ts.net.",
                running_json
            )
            .unwrap(),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 10))
        );
        // Valid exact Tailscale IP (IPv4 and ULA IPv6) accepted.
        assert_eq!(
            resolve_verified_tailscale_peer_from_status_json("100.64.0.42", running_json).unwrap(),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 42))
        );
        assert_eq!(
            resolve_verified_tailscale_peer_from_status_json("100.64.0.10", running_json).unwrap(),
            IpAddr::V4(Ipv4Addr::new(100, 64, 0, 10))
        );
        assert_eq!(
            resolve_verified_tailscale_peer_from_status_json(
                "[fd7a:115c:a1e0::42]",
                running_json
            )
            .unwrap(),
            IpAddr::V6("fd7a:115c:a1e0::42".parse().unwrap())
        );

        // Unknown .ts.net and unknown CGNAT IPs rejected.
        assert!(resolve_verified_tailscale_peer_from_status_json(
            "stranger.example-tailnet.ts.net",
            running_json
        )
        .is_err());
        assert!(resolve_verified_tailscale_peer_from_status_json("100.64.0.99", running_json).is_err());
        // Peer whose only IP is non-Tailscale LAN IP rejected.
        assert!(resolve_verified_tailscale_peer_from_status_json(
            "spoof.example-tailnet.ts.net",
            running_json
        )
        .is_err());

        // Non-Running BackendState rejected.
        let stopped_json = running_json.replace("\"Running\"", "\"Stopped\"");
        assert!(resolve_verified_tailscale_peer_from_status_json(
            "daemon.example-tailnet.ts.net",
            &stopped_json
        )
        .is_err());

        // TUN: false rejected.
        let no_tun_json = running_json.replace("\"TUN\": true", "\"TUN\": false");
        assert!(resolve_verified_tailscale_peer_from_status_json(
            "daemon.example-tailnet.ts.net",
            &no_tun_json
        )
        .is_err());

        // Rewriting http:// URL pins connection to verified Tailscale IP.
        assert_eq!(
            rewrite_url_host(
                "http://daemon.example-tailnet.ts.net:4790",
                IpAddr::V4(Ipv4Addr::new(100, 64, 0, 42))
            )
            .unwrap(),
            "http://100.64.0.42:4790"
        );
        assert_eq!(
            rewrite_url_host(
                "http://daemon.example-tailnet.ts.net:4790",
                IpAddr::V6("fd7a:115c:a1e0::42".parse().unwrap())
            )
            .unwrap(),
            "http://[fd7a:115c:a1e0::42]:4790"
        );
    }

    #[test]
    fn sync_epoch_prevents_stale_sync_from_overwriting_cleared_pointer() {
        let root = temp_cache_dir("sync-epoch");
        let manager = UiBundleManager::new(root.clone());

        let html = b"<html><body>v1</body></html>".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html)]);
        let manifest_json = serde_json::to_string(&manifest).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (manifest_tx, manifest_rx) = std::sync::mpsc::channel::<()>();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = manifest_tx.send(());
            let _ = release_rx.recv();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
                manifest_json.len(),
                manifest_json
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let mgr_bg = Arc::new(manager);
        let mgr_sync = Arc::clone(&mgr_bg);
        let sync_handle = thread::spawn(move || {
            mgr_sync.sync_from_server_with_verifier(
                &format!("http://127.0.0.1:{port}"),
                "",
                |_| unreachable!("loopback should not invoke Tailscale verifier"),
            )
        });

        // Wait until the server received the manifest request, then clear staged state mid-flight.
        manifest_rx.recv().unwrap();
        let cleared = mgr_bg.clear_staged_bundle().unwrap();
        assert!(cleared.staged_hash.is_none());
        let _ = release_tx.send(());

        let sync_res = sync_handle.join().unwrap().unwrap();
        srv.join().unwrap();
        assert_eq!(sync_res.status, "stale");
        assert!(mgr_bg.state().staged_hash.is_none());
        assert!(!root.join(&hash).exists());

        // Also test Tailscale http:// peer rewrite invokes verifier and connects to verified IP.
        let (port2, srv2) = serve_bundle(
            vec![("index.html".into(), "text/html", html.clone())],
            serde_json::to_string(&manifest).unwrap(),
        );
        let verified_calls = std::sync::atomic::AtomicUsize::new(0);
        let res2 = mgr_bg
            .sync_from_server_with_verifier(
                &format!("http://peer.example-tailnet.ts.net:{port2}"),
                "",
                |host| {
                    assert_eq!(host, "peer.example-tailnet.ts.net");
                    verified_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)))
                },
            )
            .unwrap();
        srv2.join().unwrap();
        assert_eq!(verified_calls.load(Ordering::SeqCst), 1);
        assert_eq!(res2.status, "ready");
        assert_eq!(mgr_bg.state().staged_hash.as_deref(), Some(hash.as_str()));

        // Clearing staged bundle removes staged hash when no active cached bundle is loaded.
        let after_clear = mgr_bg.clear_staged_bundle().unwrap();
        assert!(after_clear.staged_hash.is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_cache_root_under_app_data() {
        let app_data = temp_cache_dir("app-data-parent");
        let outside_cache = temp_cache_dir("outside-cache-root");

        let html = b"<html><body>v1</body></html>".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html)]);
        let bdir = outside_cache.join(&hash);
        fs::create_dir_all(&bdir).unwrap();
        fs::write(bdir.join("index.html"), &html).unwrap();
        fs::write(bdir.join(MANIFEST_FILE), serde_json::to_vec(&manifest).unwrap()).unwrap();
        let ptr = CachePointer {
            hash: Some(hash.clone()),
            previous_hash: None,
            built_at: manifest.built_at.clone(),
            confirmed: true,
            boot_attempts: 0,
            failed_hashes: vec![],
        };
        fs::write(outside_cache.join(POINTER_FILE), serde_json::to_vec(&ptr).unwrap()).unwrap();

        let symlinked_cache = app_data.join("ui-cache");
        std::os::unix::fs::symlink(&outside_cache, &symlinked_cache).unwrap();

        let manager = UiBundleManager::new(symlinked_cache);
        manager.load_initial();
        assert!(manager.active_hash().is_none(), "symlinked ui-cache parent must be rejected");
        assert!(manager.sync_from_server("http://127.0.0.1:4790", "").is_err());

        let _ = fs::remove_dir_all(&app_data);
        let _ = fs::remove_dir_all(&outside_cache);
    }

    #[test]
    fn rejects_same_size_mutation_in_confirmed_bundle() {
        let root = temp_cache_dir("confirmed-corrupt");
        let html = b"<html><body>v1-ok</body></html>".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html)]);
        let bdir = root.join(&hash);
        fs::create_dir_all(&bdir).unwrap();
        fs::write(bdir.join("index.html"), &html).unwrap();
        fs::write(bdir.join(MANIFEST_FILE), serde_json::to_vec(&manifest).unwrap()).unwrap();
        let ptr = CachePointer {
            hash: Some(hash.clone()),
            previous_hash: None,
            built_at: manifest.built_at.clone(),
            confirmed: true,
            boot_attempts: 0,
            failed_hashes: vec![],
        };
        fs::write(root.join(POINTER_FILE), serde_json::to_vec(&ptr).unwrap()).unwrap();

        // Load clean confirmed bundle first.
        let mgr_ok = UiBundleManager::new(root.clone());
        mgr_ok.load_initial();
        assert_eq!(mgr_ok.active_hash().as_deref(), Some(hash.as_str()));

        // Mutate 1 byte with exact same file size while active!
        let mut tampered = html.clone();
        tampered[12] = b'X';
        assert_eq!(tampered.len(), html.len());
        fs::write(bdir.join("index.html"), &tampered).unwrap();

        // Runtime read detects same-size corruption immediately and falls back to embedded.
        match mgr_ok.read_active_asset("index.html") {
            AssetReadOutcome::UseEmbedded => {}
            _ => panic!("expected runtime fallback to embedded on same-size corruption"),
        }
        assert!(mgr_ok.active_hash().is_none());

        // Cold load_initial() also rejects same-size corruption even when confirmed: true.
        fs::write(root.join(POINTER_FILE), serde_json::to_vec(&ptr).unwrap()).unwrap();
        let mgr_cold = UiBundleManager::new(root.clone());
        mgr_cold.load_initial();
        assert!(mgr_cold.active_hash().is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_intermediate_directory_symlink_escape() {
        let root = temp_cache_dir("dir-symlink");
        let outside = temp_cache_dir("dir-symlink-outside");

        let html = b"<html><body>v1</body></html>".to_vec();
        let js = b"console.log('ok');".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html), ("assets/app.js", &js)]);

        let bdir = root.join(&hash);
        fs::create_dir_all(&bdir).unwrap();
        fs::write(bdir.join("index.html"), &html).unwrap();
        fs::write(bdir.join(MANIFEST_FILE), serde_json::to_vec(&manifest).unwrap()).unwrap();
        fs::write(outside.join("app.js"), &js).unwrap();
        std::os::unix::fs::symlink(&outside, bdir.join("assets")).unwrap();

        let ptr = CachePointer {
            hash: Some(hash.clone()),
            previous_hash: None,
            built_at: manifest.built_at.clone(),
            confirmed: true,
            boot_attempts: 0,
            failed_hashes: vec![],
        };
        fs::write(root.join(POINTER_FILE), serde_json::to_vec(&ptr).unwrap()).unwrap();

        let manager = UiBundleManager::new(root.clone());
        manager.load_initial();
        assert!(manager.active_hash().is_none(), "intermediate directory symlink must be rejected");

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn watchdog_stays_armed_on_mismatched_confirmation_hash() {
        let root = temp_cache_dir("watchdog-mismatch");
        let html = b"<html><body>pending</body></html>".to_vec();
        let (manifest, hash) = make_manifest(&[("index.html", &html)]);
        let bdir = root.join(&hash);
        fs::create_dir_all(&bdir).unwrap();
        fs::write(bdir.join("index.html"), &html).unwrap();
        fs::write(bdir.join(MANIFEST_FILE), serde_json::to_vec(&manifest).unwrap()).unwrap();

        let manager = UiBundleManager::new(root.clone());
        let (gen, state) = manager.apply_staged(&hash).unwrap();
        assert!(!state.confirmed);
        assert_eq!(manager.pending_hash().as_deref(), Some(hash.as_str()));

        // Mismatched hash and None must NOT disarm the watchdog.
        let wrong = "0".repeat(64);
        let after_wrong = manager.confirm_ready(Some(&wrong));
        assert!(!after_wrong.confirmed);
        assert_eq!(manager.pending_hash().as_deref(), Some(hash.as_str()));

        let after_none = manager.confirm_ready(None);
        assert!(!after_none.confirmed);
        assert_eq!(manager.pending_hash().as_deref(), Some(hash.as_str()));

        // Watchdog STILL fires and rolls back the failed bundle!
        assert_eq!(manager.trigger_watchdog_if_pending(gen), Some(hash));
        assert!(manager.active_hash().is_none());

        let _ = fs::remove_dir_all(&root);
    }
}
