//! Shared `servers.json` store: atomic `0o600` saves, load/parse failures, and
//! legacy fallback when the file does not exist.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use pf_core::servers::{ServerProfile, ServerStore, ServersError, load_from, parse_store, save_to};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_path(label: &str) -> PathBuf {
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    let mut dir = std::env::temp_dir();
    dir.push(format!("pf-servers-{label}-{}-{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

fn profile(id: &str, name: &str, url: &str) -> ServerProfile {
    ServerProfile {
        id: id.to_string(),
        name: name.to_string(),
        url: url.to_string(),
        token: None,
        token_file: None,
        token_env: None,
    }
}

#[cfg(unix)]
fn mode_of(path: &PathBuf) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).expect("stat").permissions().mode() & 0o777
}

#[test]
fn atomic_save_is_0600_roundtrips_and_leaves_no_temp_files() {
    let dir = temp_path("atomic");
    // Parent dirs are created for us, including nested ones.
    let path = dir.join("nested/config/servers.json");
    let store = ServerStore {
        active: Some("b".into()),
        servers: vec![
            profile("a", "local", "http://127.0.0.1:4790"),
            profile("b", "staging", "https://staging.example"),
        ],
    };

    save_to(&path, &store).expect("save");
    #[cfg(unix)]
    {
        assert_eq!(mode_of(&path), 0o600, "servers.json must be owner-only");
        let meta = std::fs::metadata(&path).expect("stat");
        assert!(meta.is_file());
    }
    let raw = std::fs::read_to_string(&path).expect("read");
    assert!(raw.ends_with('\n'));
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
    assert_eq!(parsed["active"], "b");
    assert_eq!(parsed["servers"][0]["url"], "http://127.0.0.1:4790");
    assert!(parsed["servers"][1]["token"].is_null());

    let reloaded = load_from(&path).expect("reload");
    assert_eq!(reloaded, store);

    let leftovers: Vec<_> = std::fs::read_dir(path.parent().expect("parent"))
        .expect("readdir")
        .filter_map(Result::ok)
        .collect();
    assert_eq!(leftovers.len(), 1, "only servers.json may remain");

    // Overwrites keep 0o600 even when the existing file was looser.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");
        save_to(&path, &store).expect("rewrite");
        assert_eq!(mode_of(&path), 0o600);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn save_normalizes_urls_and_token_whitespace() {
    let dir = temp_path("normalize");
    let path = dir.join("servers.json");
    let store = ServerStore {
        active: Some("a".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "local".into(),
            url: "https://Local.Example:4790/".into(),
            token: Some("  secret\n".into()),
            token_file: None,
            token_env: None,
        }],
    };
    save_to(&path, &store).expect("save");
    let raw = std::fs::read_to_string(&path).expect("read");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(json["servers"][0]["name"], "local");
    assert_eq!(json["servers"][0]["url"], "https://Local.Example:4790");
    assert_eq!(json["servers"][0]["token"], "secret");
    let expected = ServerStore {
        active: Some("a".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "local".into(),
            url: "https://Local.Example:4790".into(),
            token: Some("secret".into()),
            token_file: None,
            token_env: None,
        }],
    };
    assert_eq!(load_from(&path).expect("reload"), expected);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn missing_file_is_an_empty_store_for_legacy_fallback() {
    let dir = temp_path("legacy");
    let missing = dir.join("pitchfork/servers.json");
    let loaded = load_from(&missing).expect("missing file must not fail");
    assert!(loaded.servers.is_empty());
    assert_eq!(loaded.active, None);
    assert_eq!(loaded.active_index(), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn corrupt_file_is_rejected_and_never_overwritten() {
    let dir = temp_path("corrupt");
    let path = dir.join("servers.json");
    std::fs::create_dir_all(&dir).expect("mkdir");
    std::fs::write(&path, "{ definitely not json").expect("write");

    let err = load_from(&path).expect_err("corrupt file must error");
    assert!(matches!(err, ServersError::Corrupt { .. }), "{err}");
    assert_eq!(
        std::fs::read_to_string(&path).expect("read"),
        "{ definitely not json"
    );

    let wrong_shape = dir.join("shape.json");
    std::fs::write(
        &wrong_shape,
        r#"{"active":"a","servers":[{"id":"a","name":"A","url":"not-a-url"}]}"#,
    )
    .expect("write");
    assert!(matches!(
        parse_store(
            &std::fs::read_to_string(&wrong_shape).expect("read"),
            &wrong_shape,
        ),
        Err(ServersError::Corrupt { .. })
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn save_failure_does_not_destroy_the_previous_profiles() {
    let dir = temp_path("rollback");
    let path = dir.join("servers.json");
    let store = ServerStore {
        active: Some("a".into()),
        servers: vec![profile("a", "local", "http://127.0.0.1:4790")],
    };
    save_to(&path, &store).expect("seed");

    // A target that is a directory cannot be renamed over; the original survives.
    let blocked = dir.join("blocked.json");
    std::fs::create_dir(&blocked).expect("mkdir blocker");
    let err = save_to(&blocked, &store).expect_err("rename over dir must fail");
    assert!(matches!(err, ServersError::Io { .. }));
    assert!(blocked.is_dir());
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .expect("readdir")
        .filter_map(Result::ok)
        .collect();
    assert!(
        leftovers
            .iter()
            .all(|e| e.file_name() != ".servers.json-tmp"),
        "temp files must be cleaned up: {leftovers:?}"
    );
    assert_eq!(load_from(&path).expect("original"), store);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn concurrent_saves_keep_the_file_valid_and_owner_only() {
    let dir = temp_path("concurrent");
    let path = dir.join("servers.json");
    let mut handles = Vec::new();
    for i in 0..8 {
        let store = ServerStore {
            active: Some("a".into()),
            servers: vec![profile(
                "a",
                &format!("server-{i}"),
                "http://127.0.0.1:4790",
            )],
        };
        let thread_path = path.clone();
        handles.push(std::thread::spawn(move || save_to(&thread_path, &store)));
    }
    for h in handles {
        h.join().expect("thread").expect("save");
    }
    let loaded = load_from(&path).expect("valid after concurrent saves");
    assert_eq!(loaded.servers.len(), 1);
    assert_eq!(mode_of(&path), 0o600);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn token_file_rejects_symlinks_and_non_regular_files_and_formats_env_label() {
    use pf_core::servers::{auth_source_label, resolve_profile_token};

    let dir = temp_path("token-safe");
    std::fs::create_dir_all(&dir).expect("mkdir");
    let real = dir.join("real.token");
    std::fs::write(&real, "secret-token\n").expect("write");

    let mut p = profile("a", "staging", "https://staging.example:4790");
    p.token_env = Some("MY_TOKEN".into());
    assert_eq!(auth_source_label(&p), "tokenEnv:MY_TOKEN");

    // Regular file succeeds.
    p.token_env = None;
    p.token_file = Some(real.to_string_lossy().into_owned());
    assert_eq!(
        resolve_profile_token(&p, &|_| None)
            .expect("regular file")
            .as_deref(),
        Some("secret-token")
    );

    // Directory is rejected.
    p.token_file = Some(dir.to_string_lossy().into_owned());
    assert!(
        matches!(
            resolve_profile_token(&p, &|_| None),
            Err(ServersError::Io { .. })
        ),
        "directory must be rejected as tokenFile"
    );

    // Symlink is rejected on Unix.
    #[cfg(unix)]
    {
        let link = dir.join("link.token");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        p.token_file = Some(link.to_string_lossy().into_owned());
        let err = resolve_profile_token(&p, &|_| None).expect_err("symlink must fail");
        assert!(matches!(err, ServersError::Io { .. }), "{err}");
    }

    // Oversized file (>64 KiB) is rejected.
    let huge = dir.join("huge.token");
    std::fs::write(&huge, vec![b'a'; 64 * 1024 + 8]).expect("huge");
    p.token_file = Some(huge.to_string_lossy().into_owned());
    assert!(matches!(
        resolve_profile_token(&p, &|_| None),
        Err(ServersError::Io { .. })
    ));

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn token_file_rejects_fifo_without_blocking() {
    use pf_core::servers::resolve_profile_token;
    use std::sync::mpsc;
    use std::time::Duration;

    let dir = temp_path("token-fifo");
    std::fs::create_dir_all(&dir).expect("mkdir");
    let fifo = dir.join("pipe.token");
    let status = std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .expect("mkfifo");
    assert!(status.success(), "mkfifo failed: {status}");

    let mut p = profile("a", "staging", "https://staging.example:4790");
    p.token_file = Some(fifo.to_string_lossy().into_owned());

    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(resolve_profile_token(&p, &|_| None));
    });
    let res = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("tokenFile FIFO open must fail immediately instead of blocking");
    assert!(
        matches!(res, Err(ServersError::Io { .. })),
        "FIFO must be rejected as tokenFile: {res:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
