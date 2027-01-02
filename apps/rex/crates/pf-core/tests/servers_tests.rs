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
        ..Default::default()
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
        ..Default::default()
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
fn save_normalizes_urls_active_and_omits_none_fields() {
    let dir = temp_path("normalize");
    let path = dir.join("servers.json");
    let token_path = dir.join("local.token");
    let store = ServerStore {
        active: Some("local".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "  local  ".into(),
            url: "https://Local.Example:4790/".into(),
            token: Some("   ".into()), // whitespace-only normalizes to None
            token_file: Some(format!("  {}  ", token_path.display())),
            token_env: Some("  PF_TOKEN  ".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    save_to(&path, &store).expect("save");
    let raw = std::fs::read_to_string(&path).expect("read");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(
        json["active"], "a",
        "name-based active must canonicalize to id"
    );
    assert_eq!(json["servers"][0]["name"], "local");
    assert_eq!(json["servers"][0]["url"], "https://Local.Example:4790");
    assert!(json["servers"][0].get("token").is_none());
    assert_eq!(
        json["servers"][0]["tokenFile"],
        token_path.to_string_lossy().as_ref()
    );
    assert_eq!(json["servers"][0]["tokenEnv"], "PF_TOKEN");
    let expected = ServerStore {
        active: Some("a".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "local".into(),
            url: "https://Local.Example:4790".into(),
            token: None,
            token_file: Some(token_path.to_string_lossy().into_owned()),
            token_env: Some("PF_TOKEN".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    assert_eq!(load_from(&path).expect("reload"), expected);

    // None active is omitted rather than serialized as JSON null.
    let no_active = ServerStore {
        active: None,
        servers: expected.servers.clone(),
        ..Default::default()
    };
    save_to(&path, &no_active).expect("save without active");
    let raw = std::fs::read_to_string(&path).expect("read");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("json");
    assert!(
        json.get("active").is_none(),
        "active must be omitted when None, got: {raw}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn save_rejects_plaintext_token_while_parse_remains_backwards_readable() {
    let dir = temp_path("no-plaintext");
    let path = dir.join("servers.json");
    let clean = ServerStore {
        active: Some("a".into()),
        servers: vec![profile("a", "local", "http://127.0.0.1:4790")],
        ..Default::default()
    };
    save_to(&path, &clean).expect("seed clean");

    let with_token = ServerStore {
        active: Some("a".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "local".into(),
            url: "http://127.0.0.1:4790".into(),
            token: Some("secret-token".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let err = save_to(&path, &with_token).expect_err("plaintext token must fail save");
    assert!(
        err.to_string().contains("plaintext 'token' is not allowed"),
        "unexpected error: {err}"
    );
    // Existing clean file is untouched.
    assert_eq!(load_from(&path).expect("existing survives"), clean);

    // Legacy files with plaintext token remain readable so users are not bricked.
    let parsed = parse_store(
        r#"{"active":"a","servers":[{"id":"a","name":"local","url":"http://127.0.0.1:4790","token":"legacy"}]}"#,
        &path,
    )
    .expect("legacy parse");
    assert_eq!(parsed.servers[0].token.as_deref(), Some("legacy"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn write_profile_token_file_uses_private_perms_and_rejects_bad_ids() {
    use pf_core::servers::write_profile_token_file;

    let dir = temp_path("token-write");
    let servers_path = dir.join("servers.json");
    let token_path =
        write_profile_token_file(&servers_path, "srv_1", "  my-secret \n").expect("write token");
    assert_eq!(token_path, dir.join("tokens/srv_1.token"));
    assert_eq!(
        std::fs::read_to_string(&token_path).expect("read token"),
        "my-secret\n"
    );
    #[cfg(unix)]
    {
        assert_eq!(mode_of(&token_path), 0o600);
        assert_eq!(mode_of(&dir.join("tokens")), 0o700);
    }
    assert!(write_profile_token_file(&servers_path, "../escape", "x").is_err());
    assert!(write_profile_token_file(&servers_path, "a/b", "x").is_err());
    assert!(write_profile_token_file(&servers_path, "srv_2", "   ").is_err());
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
        ..Default::default()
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
            ..Default::default()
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

#[test]
fn active_resolution_prefers_exact_id_over_earlier_name_match() {
    let dir = temp_path("active-precedence");
    let path = dir.join("servers.json");
    let store = ServerStore {
        active: Some("target".into()),
        servers: vec![
            profile("p1", "target", "http://127.0.0.1:4790"),
            profile("target", "second", "http://127.0.0.1:4791"),
        ],
        ..Default::default()
    };
    save_to(&path, &store).expect("save");
    let reloaded = load_from(&path).expect("reload");
    assert_eq!(reloaded.active.as_deref(), Some("target"));

    // Case-insensitive name fallback still works when no exact id matches.
    let by_name = ServerStore {
        active: Some("SECOND".into()),
        servers: store.servers.clone(),
        ..Default::default()
    };
    save_to(&path, &by_name).expect("save by name");
    assert_eq!(
        load_from(&path).expect("reload").active.as_deref(),
        Some("target")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn validate_server_url_rejects_credentials_query_fragment_and_controls() {
    use pf_core::servers::validate_server_url;
    let path = std::path::Path::new("memory://servers.json");

    assert_eq!(
        validate_server_url("https://example.com:4790///", path).expect("valid"),
        "https://example.com:4790"
    );
    assert_eq!(
        validate_server_url("HTTP://example.com:4790/", path).expect("uppercase scheme valid"),
        "HTTP://example.com:4790"
    );
    for bad in [
        "",
        "http:example.com",
        "https:example.com",
        "ftp://example.com:4790",
        "http://user:pass@example.com:4790",
        "http://user@example.com:4790",
        "http://example.com:4790?token=abc",
        "http://example.com:4790?",
        "http://example.com:4790#frag",
        "http://example.com:4790#",
        "http://example.com\n:4790",
        "http://example.com:4790\x07",
    ] {
        assert!(
            validate_server_url(bad, path).is_err(),
            "expected URL to be rejected: {bad:?}"
        );
    }
    assert!(matches!(
        parse_store(
            r#"{"servers":[{"id":"a","name":"A","url":"http://u:p@example.com:4790"}]}"#,
            path
        ),
        Err(ServersError::Corrupt { .. })
    ));
    assert!(matches!(
        parse_store(
            r#"{"servers":[{"id":"a","name":"A","url":"http://example.com:4790?x=1"}]}"#,
            path
        ),
        Err(ServersError::Corrupt { .. })
    ));
    assert!(matches!(
        parse_store(
            r#"{"servers":[{"id":"a","name":"A","url":"http://example.com:4790#top"}]}"#,
            path
        ),
        Err(ServersError::Corrupt { .. })
    ));
}

#[test]
fn write_profile_token_file_refuses_overwrite_and_symlinks() {
    use pf_core::servers::write_profile_token_file;

    let dir = temp_path("token-collision");
    std::fs::create_dir_all(&dir).expect("mkdir");
    let servers_path = dir.join("servers.json");

    // Pre-existing regular file must never be overwritten.
    let existing =
        write_profile_token_file(&servers_path, "srv_1", "original-secret").expect("first write");
    let err = write_profile_token_file(&servers_path, "srv_1", "new-secret")
        .expect_err("must refuse overwrite");
    assert!(
        err.to_string().contains("already exists"),
        "unexpected error: {err}"
    );
    assert_eq!(
        std::fs::read_to_string(&existing).expect("read original"),
        "original-secret\n"
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        // Dangling symlink at destination must be rejected without creating target.
        let dangling_target = dir.join("should-not-exist.token");
        let dangling = dir.join("tokens/srv_2.token");
        std::os::unix::fs::symlink(&dangling_target, &dangling).expect("symlink");
        assert!(write_profile_token_file(&servers_path, "srv_2", "evil").is_err());
        assert!(!dangling_target.exists());

        // Symlinked tokens/ directory must be rejected and never chmod'd.
        let sym_root = temp_path("token-symdir");
        let real_target = sym_root.join("outside");
        std::fs::create_dir_all(&real_target).expect("mkdir outside");
        std::fs::set_permissions(&real_target, std::fs::Permissions::from_mode(0o755))
            .expect("chmod outside");
        let fake_cfg = sym_root.join("cfg");
        std::fs::create_dir_all(&fake_cfg).expect("mkdir cfg");
        std::os::unix::fs::symlink(&real_target, fake_cfg.join("tokens")).expect("symlink dir");
        let err = write_profile_token_file(&fake_cfg.join("servers.json"), "srv_1", "secret")
            .expect_err("symlink tokens dir must fail");
        assert!(
            err.to_string().contains("symlink"),
            "unexpected error: {err}"
        );
        assert_eq!(
            mode_of(&real_target),
            0o755,
            "must never chmod symlink target"
        );
        assert!(!real_target.join("srv_1.token").exists());
        let _ = std::fs::remove_dir_all(&sym_root);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn rejects_top_level_token_and_forbidden_keys_in_parse_and_serialize() {
    use pf_core::servers::serialize_store;
    let path = std::path::Path::new("memory://servers.json");

    // Top-level token rejected on parse.
    assert!(matches!(
        parse_store(r#"{"token":"secret","servers":[]}"#, path),
        Err(ServersError::Corrupt { .. })
    ));
    // Reserved prototype keys rejected on parse (top-level, profile, and nested).
    for bad in [
        r#"{"__proto__":{"x":1},"servers":[]}"#,
        r#"{"servers":[{"id":"a","name":"A","url":"http://127.0.0.1:4790","constructor":{}}]}"#,
        r#"{"servers":[{"id":"a","name":"A","url":"http://127.0.0.1:4790","baseWiki":{"source":"/x","prototype":1}}]}"#,
    ] {
        assert!(
            matches!(parse_store(bad, path), Err(ServersError::Corrupt { .. })),
            "expected Corrupt for {bad}"
        );
    }

    // Also rejected on serialize if injected into extra maps.
    let mut top_tok = ServerStore::default();
    top_tok
        .extra
        .insert("token".into(), serde_json::json!("secret"));
    assert!(matches!(
        serialize_store(&top_tok),
        Err(ServersError::Corrupt { .. })
    ));

    let mut proto_extra = ServerStore::default();
    proto_extra
        .extra
        .insert("__proto__".into(), serde_json::json!({}));
    assert!(matches!(
        serialize_store(&proto_extra),
        Err(ServersError::Corrupt { .. })
    ));
}

#[cfg(unix)]
#[test]
fn load_from_rejects_symlink_and_fifo_without_blocking() {
    use std::sync::mpsc;
    use std::time::Duration;

    let dir = temp_path("load-safe");
    std::fs::create_dir_all(&dir).expect("mkdir");
    let real = dir.join("real.json");
    std::fs::write(&real, r#"{"servers":[]}"#).expect("write");
    let link = dir.join("link.json");
    std::os::unix::fs::symlink(&real, &link).expect("symlink");

    assert!(matches!(load_from(&link), Err(ServersError::Io { .. })));

    let fifo = dir.join("servers.fifo");
    let status = std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .expect("mkfifo");
    assert!(status.success(), "mkfifo failed: {status}");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(load_from(&fifo));
    });
    let res = rx
        .recv_timeout(Duration::from_secs(2))
        .expect("load_from FIFO must fail immediately without blocking");
    assert!(matches!(res, Err(ServersError::Io { .. })));

    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn write_profile_token_file_tightens_existing_tokens_dir_to_0700() {
    use pf_core::servers::write_profile_token_file;
    use std::os::unix::fs::PermissionsExt;

    let dir = temp_path("tokens-chmod");
    let tokens_dir = dir.join("tokens");
    std::fs::create_dir_all(&tokens_dir).expect("mkdir");
    std::fs::set_permissions(&tokens_dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    let servers_path = dir.join("servers.json");

    write_profile_token_file(&servers_path, "srv_chmod", "secret-val").expect("write");
    assert_eq!(mode_of(&tokens_dir), 0o700);
    assert_eq!(mode_of(&tokens_dir.join("srv_chmod.token")), 0o600);

    let _ = std::fs::remove_dir_all(&dir);
}
