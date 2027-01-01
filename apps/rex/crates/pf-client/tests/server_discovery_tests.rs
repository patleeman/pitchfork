//! Startup resolution with shared `servers.json` profiles and `--server` flags:
//! profile isolation, legacy fallback, and fail-closed error handling.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use pf_client::{DiscoveryEnv, discover_daemon_with_server_in};
use pf_core::servers::ServersError;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(label: &str) -> PathBuf {
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    let mut dir = std::env::temp_dir();
    dir.push(format!("pf-discovery-{label}-{}-{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn write_store(dir: &Path, json: &str) -> PathBuf {
    let path = dir.join("servers.json");
    std::fs::write(&path, json).expect("write");
    path
}

fn env_for(path: &Path) -> DiscoveryEnv {
    DiscoveryEnv {
        pitchfork_servers_file: Some(path.to_string_lossy().into_owned()),
        ..DiscoveryEnv::default()
    }
}

const TWO_PROFILES: &str = r#"{"active":"local","servers":[{"id":"local","name":"local","url":"http://127.0.0.1:4790"},{"id":"srv_2","name":"staging","url":"https://staging.example:4790","tokenFile":"TOKEN_FILE"}]}"#;

#[test]
fn server_flag_selects_profile_and_token_file() {
    let dir = temp_dir("flag");
    let token_path = dir.join("staging.token");
    std::fs::write(&token_path, "  staging-secret\n").expect("token");
    let path = write_store(
        &dir,
        &TWO_PROFILES.replace("TOKEN_FILE", &token_path.to_string_lossy()),
    );

    let cfg = discover_daemon_with_server_in(None, None, None, Some("staging"), &env_for(&path))
        .expect("resolve by name");
    assert_eq!(cfg.base_url, "https://staging.example:4790");
    assert_eq!(cfg.token.as_deref(), Some("staging-secret"));
    assert_eq!(cfg.source, "server:staging");

    let by_id = discover_daemon_with_server_in(None, None, None, Some("srv_2"), &env_for(&path))
        .expect("resolve by id");
    assert_eq!(by_id.base_url, "https://staging.example:4790");
    assert_eq!(by_id.token.as_deref(), Some("staging-secret"));

    let active = discover_daemon_with_server_in(None, None, None, None, &env_for(&path))
        .expect("active default");
    assert_eq!(active.base_url, "http://127.0.0.1:4790");
    assert_eq!(active.source, "servers.json");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn missing_token_file_fails_closed() {
    let dir = temp_dir("missing-token");
    let path = write_store(
        &dir,
        &TWO_PROFILES.replace("TOKEN_FILE", &dir.join("absent.token").to_string_lossy()),
    );
    let err = discover_daemon_with_server_in(None, None, None, Some("staging"), &env_for(&path));
    assert!(matches!(err, Err(ServersError::Io { .. })), "{err:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn saved_profiles_never_inherit_ambient_or_daemon_json_tokens() {
    let dir = temp_dir("profile-isolation");
    std::fs::write(dir.join("token"), "daemon-file-token\n").expect("token file");
    let legacy = write_store(
        &dir,
        r#"{"active":"local","servers":[{"id":"local","name":"local","url":"http://127.0.0.1:4790/"}]}"#,
    );
    let mut env = env_for(&legacy);
    env.pitchfork_token = Some("ambient-token".into());
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &env).expect("loopback");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4790");
    assert_eq!(cfg.source, "servers.json");
    assert_eq!(
        cfg.token, None,
        "loopback saved profile must not inherit ambient or daemon.json tokens"
    );

    let remote = write_store(
        &dir,
        r#"{"active":"staging","servers":[{"id":"staging","name":"staging","url":"https://staging.example:4790"}]}"#,
    );
    let mut env = env_for(&remote);
    env.pitchfork_token = Some("ambient-token".into());
    env.pitchfork_url = Some("http://127.0.0.1:4799".into());
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &env).expect("remote");
    assert_eq!(cfg.base_url, "https://staging.example:4790");
    assert_eq!(
        cfg.token, None,
        "remote profile must not inherit env or daemon.json token"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn legacy_env_url_preserves_pitchfork_token() {
    let dir = temp_dir("legacy-env-token");
    let mut env = env_for(&dir.join("absent.json"));
    env.pitchfork_url = Some("http://127.0.0.1:4888/".into());
    env.pitchfork_token = Some("legacy-env-token".into());
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &env).expect("env");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4888");
    assert_eq!(cfg.source, "env");
    assert_eq!(cfg.token.as_deref(), Some("legacy-env-token"));

    std::fs::write(dir.join("token"), "legacy-file-token\n").expect("token file");
    env.pitchfork_token = None;
    let cfg =
        discover_daemon_with_server_in(None, None, Some(&dir), None, &env).expect("env file tok");
    assert_eq!(cfg.source, "env");
    assert_eq!(cfg.token.as_deref(), Some("legacy-file-token"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn explicit_url_beats_profiles_but_unknown_server_fails_closed() {
    let dir = temp_dir("precedence");
    let path = write_store(&dir, TWO_PROFILES);
    let cfg = discover_daemon_with_server_in(
        Some("http://127.0.0.1:4999/"),
        Some("cli-token"),
        None,
        Some("staging"),
        &env_for(&path),
    )
    .expect("explicit url");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4999");
    assert_eq!(cfg.source, "cli");
    assert_eq!(cfg.token.as_deref(), Some("cli-token"));

    let err = discover_daemon_with_server_in(None, None, None, Some("nope"), &env_for(&path))
        .expect_err("unknown profile must error");
    assert!(matches!(err, ServersError::ProfileNotFound { .. }), "{err}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn missing_file_and_no_env_fall_back_to_legacy_discovery() {
    let dir = temp_dir("legacy");
    let mut env = env_for(&dir.join("absent.json"));
    env.pitchfork_url = Some("http://127.0.0.1:4888/".into());
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &env).expect("env");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4888");
    assert_eq!(cfg.source, "env");

    let mut bare = env_for(&dir.join("absent.json"));
    bare.pitchfork_url = None;
    bare.pitchfork_token = None;
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &bare).expect("default");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4790");
    assert_eq!(cfg.source, "default");
    assert_eq!(cfg.token, None);

    std::fs::write(
        dir.join("daemon.json"),
        r#"{"pid":1,"url":"http://127.0.0.1:4870"}"#,
    )
    .expect("daemon.json");
    let cfg = discover_daemon_with_server_in(None, None, Some(&dir), None, &bare).expect("file");
    assert_eq!(cfg.base_url, "http://127.0.0.1:4870");
    assert_eq!(cfg.source, "daemon.json");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn corrupt_profiles_file_errors_instead_of_silent_fallback() {
    let dir = temp_dir("corrupt");
    let path = write_store(&dir, "{ nope");
    let err = discover_daemon_with_server_in(None, None, None, None, &env_for(&path));
    assert!(matches!(err, Err(ServersError::Corrupt { .. })), "{err:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn token_env_uses_only_the_named_variable_and_never_leaks_ambient_token() {
    let dir = temp_dir("env-token");
    let path = write_store(
        &dir,
        r#"{"active":"staging","servers":[{"id":"staging","name":"staging","url":"https://staging.example:4790","tokenEnv":"PF_TEST_TOKEN"}]}"#,
    );
    let mut env = env_for(&path);
    let cfg = discover_daemon_with_server_in(None, None, None, None, &env).expect("unset");
    assert_eq!(cfg.token, None, "unset tokenEnv must stay empty");

    env.pitchfork_token = Some("ambient-token".into());
    let cfg = discover_daemon_with_server_in(None, None, None, None, &env).expect("ambient");
    assert_eq!(
        cfg.token, None,
        "unset tokenEnv must never inherit ambient PITCHFORK_TOKEN on remote profiles"
    );

    env.env_overrides
        .insert("PF_TEST_TOKEN".into(), "  named-token\n".into());
    let cfg = discover_daemon_with_server_in(None, None, None, None, &env).expect("named");
    assert_eq!(cfg.token.as_deref(), Some("named-token"));
    let _ = std::fs::remove_dir_all(&dir);
}
