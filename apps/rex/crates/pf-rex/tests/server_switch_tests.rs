//! M2c-2 live server switching: shared `servers.json` profiles, per-server token
//! isolation, monotonic connection generation (stale Server A responses dropped),
//! full state reset, keyboard switcher rendering, and header server indicator.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use pf_core::attention::AttentionItem;
use pf_core::servers::{ServerProfile, ServerStore};
use pf_core::{AppState, LedgerEntry, LedgerPayload, MainSurface, ToastLevel};
use pf_media::{GraphicsMode, MediaCapability};
use pf_rex::app::{App, AsyncAction};
use pf_rex::ui::server_switcher::{ServerFormMode, active_server_badge};
use ratatui::Terminal;
use ratatui::backend::TestBackend;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn test_cap() -> MediaCapability {
    MediaCapability {
        mode: GraphicsMode::TextOnly,
        terminal: "test".into(),
        in_tmux: false,
        over_ssh: false,
        tmux_passthrough_hint: None,
    }
}

fn key(code: KeyCode, mods: KeyModifiers) -> KeyEvent {
    KeyEvent::new(code, mods)
}

fn ctrl(code: KeyCode) -> KeyEvent {
    key(code, KeyModifiers::CONTROL)
}

fn temp_dir(label: &str) -> PathBuf {
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    let mut dir = std::env::temp_dir();
    dir.push(format!(
        "pf-rex-switch-{label}-{}-{seq}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn profile(id: &str, name: &str, url: &str, token: &str) -> ServerProfile {
    ServerProfile {
        id: id.to_string(),
        name: name.to_string(),
        url: url.to_string(),
        token: Some(token.to_string()),
        token_file: None,
        token_env: None,
    }
}

fn attention_item(id: &str, title: &str) -> AttentionItem {
    AttentionItem {
        id: id.to_string(),
        title: title.to_string(),
        ..Default::default()
    }
}

fn ledger_entry(seq: u64, id: &str, text: &str) -> LedgerEntry {
    LedgerEntry {
        seq,
        id: id.to_string(),
        actor: "main".into(),
        created_at: "2027-01-01T00:00:00Z".into(),
        refs: vec![],
        payload: LedgerPayload::Message {
            role: "main".into(),
            text: text.into(),
            quoted_text: None,
            reply_to_entry_id: None,
            concurrent_fork: None,
            provider: None,
            model: None,
            attachment_blobs: Vec::new(),
            tool_calls: Vec::new(),
            visibility: None,
            quiet: None,
            topic_id: None,
            trace_ref: None,
        },
    }
}

struct MockServer {
    token: String,
    latest_seq: u64,
    attention: Vec<AttentionItem>,
    auth_log: Arc<tokio::sync::Mutex<Vec<String>>>,
    paths_log: Arc<tokio::sync::Mutex<Vec<String>>>,
    delay: Duration,
}

impl MockServer {
    fn new(token: &str, latest_seq: u64, attention: Vec<AttentionItem>, delay: Duration) -> Self {
        Self {
            token: token.to_string(),
            latest_seq,
            attention,
            auth_log: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            paths_log: Arc::new(tokio::sync::Mutex::new(Vec::new())),
            delay,
        }
    }

    async fn spawn(&self) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr: SocketAddr = listener.local_addr().expect("addr");
        let server = Arc::new(MockServer {
            token: self.token.clone(),
            latest_seq: self.latest_seq,
            attention: self.attention.clone(),
            auth_log: self.auth_log.clone(),
            paths_log: self.paths_log.clone(),
            delay: self.delay,
        });
        let url = format!("http://{addr}");
        let s = server.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let s = s.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16_384];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                    let head = raw.split("\r\n\r\n").next().unwrap_or("");
                    let mut lines = head.lines();
                    let req_line = lines.next().unwrap_or("");
                    let path = req_line.split_whitespace().nth(1).unwrap_or("").to_string();
                    let auth = lines.find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        (k.trim().eq_ignore_ascii_case("authorization"))
                            .then(|| v.trim().to_string())
                    });
                    if let Some(auth) = auth {
                        s.auth_log.lock().await.push(auth.clone());
                    }
                    s.paths_log.lock().await.push(path.clone());
                    if !s.delay.is_zero() {
                        tokio::time::sleep(s.delay).await;
                    }
                    let body = if path == "/api/v1/snapshot" {
                        format!(
                            r#"{{"status":{{"latestSeq":{seq},"wikiCommit":"commit-b"}},"ledger":{{"entries":[]}}}}"#,
                            seq = s.latest_seq
                        )
                    } else if path.starts_with("/api/v1/attention") {
                        let items: Vec<String> = s
                            .attention
                            .iter()
                            .map(|i| {
                                format!(
                                    r#"{{"id":"{}","kind":"notice","title":"{}","body":""}}"#,
                                    i.id, i.title
                                )
                            })
                            .collect();
                        format!("{{\"items\":[{}]}}", items.join(","))
                    } else if path == "/api/v1/topics" {
                        r#"{"topics":[]}"#.into()
                    } else if path == "/api/v1/library" {
                        r#"{"pages":[],"designs":[]}"#.into()
                    } else if path == "/api/v1/skills" {
                        r#"{"skills":[],"skillDirs":[]}"#.into()
                    } else if path == "/api/v1/providers" {
                        r#"{"providers":[]}"#.into()
                    } else {
                        r#"{"error":"not found"}"#.into()
                    };
                    let status = if path.starts_with("/api/v1/wiki")
                        || path.starts_with("/api/v1/providers")
                    {
                        "404 Not Found"
                    } else {
                        "200 OK"
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        url
    }
}

fn token_file_profile(dir: &Path, id: &str, name: &str, url: &str, token: &str) -> ServerProfile {
    let token_path = dir.join(format!("{id}.token"));
    std::fs::write(&token_path, format!("{token}\n")).expect("write token file");
    ServerProfile {
        id: id.to_string(),
        name: name.to_string(),
        url: url.to_string(),
        token: None,
        token_file: Some(token_path.to_string_lossy().into_owned()),
        token_env: None,
    }
}

fn two_profile_store(dir: &Path, a_url: &str, b_url: &str) -> ServerStore {
    ServerStore {
        active: Some("a".into()),
        servers: vec![
            token_file_profile(dir, "a", "local", a_url, "token-a"),
            token_file_profile(dir, "b", "staging", b_url, "token-b"),
        ],
    }
}

fn seed_server_a_state(app: &mut App) {
    app.state.ledger = vec![ledger_entry(7, "ent_a7", "Server A entry")];
    app.state.latest_seq = 7;
    app.latest_seq_atomic.store(7, Ordering::SeqCst);
    app.state.upsert_topic(pf_core::Topic {
        id: "top_a".into(),
        title: "Server A project".into(),
        ..Default::default()
    });
    app.state
        .set_attention_snapshot(vec![attention_item("att_a1", "A approval")]);
    app.state.pages.push(pf_core::PageSummary {
        id: "page_a".into(),
        title: "A page".into(),
        ..Default::default()
    });
    app.discuss_attached = Some("att_a1".into());
    app.attention_open = true;
    app.secret_entry = Some(("att_a1".into(), "secret".into()));
    app.composer.draft = "Server A draft".into();
    app.state.main_surface = MainSurface::Settings;
}

async fn hydrate(app: &mut App) {
    app.hydrate_current_server().await;
}

#[tokio::test]
async fn switch_to_server_b_isolates_state_tokens_and_cursors() {
    let dir = temp_dir("switch");
    let a = MockServer::new(
        "token-a",
        7,
        vec![attention_item("att_a1", "A approval")],
        Duration::ZERO,
    );
    let b = MockServer::new(
        "token-b",
        42,
        vec![attention_item("att_b1", "B approval")],
        Duration::ZERO,
    );
    let a_url = a.spawn().await;
    let b_url = b.spawn().await;

    let mut app = App::new_demo(test_cap());
    app.servers_path = Some(dir.join("servers.json"));
    app.server_store = two_profile_store(&dir, &a_url, &b_url);
    seed_server_a_state(&mut app);
    let old_generation = app.active_generation();

    app.begin_server_switch(app.server_store.servers[1].clone());
    assert_eq!(app.connection_generation, old_generation + 1);
    assert_eq!(app.active_generation(), old_generation + 1);
    assert_eq!(app.server_store.active.as_deref(), Some("b"));
    assert!(app.ws_restart_requested);

    // Server-scoped buffers are already cleared at switch time.
    assert!(app.state.ledger.is_empty());
    assert!(app.state.topics.is_empty());
    assert!(app.state.pages.is_empty());
    assert!(app.state.attention.is_empty());
    assert!(app.secret_entry.is_none());
    assert!(app.discuss_attached.is_none());
    assert!(!app.attention_open);
    assert_eq!(app.state.latest_seq, 0);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 0);
    // Header base_url/host_label update immediately before snapshot returns.
    assert_eq!(app.state.base_url, b_url);
    assert_ne!(app.state.host_label, "local");

    hydrate(&mut app).await;
    assert_eq!(app.state.latest_seq, 42);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 42);
    assert_eq!(
        app.state
            .attention
            .iter()
            .map(|i| i.id.as_str())
            .collect::<Vec<_>>(),
        ["att_b1"]
    );
    assert!(app.state.ledger.is_empty());
    assert!(app.state.pages.is_empty());
    assert_eq!(app.state.base_url, b_url);
    assert_eq!(app.state.mode, Some(pf_core::state::ConnectionMode::Live));
    assert!(
        app.state
            .open_attention_items()
            .iter()
            .any(|i| i.id == "att_b1")
    );
    // Stale Server A generation actions never mutate Server B state.
    let stale_attention_before = app.state.attention.len();
    app.apply_async_action(AsyncAction::AttentionLoaded {
        generation: old_generation,
        items: vec![attention_item("att_a_late", "Stale A")],
    });
    assert_eq!(app.state.attention.len(), stale_attention_before);
    assert!(app.state.attention.iter().all(|i| i.id != "att_a_late"));
    app.apply_async_action(AsyncAction::Toast {
        generation: old_generation,
        message: "stale A toast".into(),
        level: ToastLevel::Error,
    });
    assert_ne!(
        app.state.toast.as_ref().map(|t| t.message.as_str()),
        Some("stale A toast")
    );

    // Strict per-server bearer tokens: B only ever sees token-b; switching back
    // to A sends ONLY token-a (never token-b).
    let b_auth = b.auth_log.lock().await.clone();
    assert!(!b_auth.is_empty());
    assert!(
        b_auth.iter().all(|h| h == "Bearer token-b"),
        "B auth log: {b_auth:?}"
    );
    a.auth_log.lock().await.clear();
    b.auth_log.lock().await.clear();
    app.begin_server_switch(app.server_store.servers[0].clone());
    hydrate(&mut app).await;
    let a_auth_after = a.auth_log.lock().await.clone();
    let b_auth_after = b.auth_log.lock().await.clone();
    assert!(!a_auth_after.is_empty(), "switching back must hit Server A");
    assert!(
        a_auth_after.iter().all(|h| h == "Bearer token-a"),
        "A auth log: {a_auth_after:?}"
    );
    assert!(
        b_auth_after.iter().all(|h| h == "Bearer token-b"),
        "B auth log after switch back: {b_auth_after:?}"
    );
    assert!(
        !a_auth_after.iter().any(|h| h == "Bearer token-b"),
        "Server A must never receive Server B's token"
    );
    assert!(
        !b_auth_after.iter().any(|h| h == "Bearer token-a"),
        "Server B must never receive Server A's token"
    );
    // Switch back to B to verify WS url & active profile persistence.
    app.begin_server_switch(app.server_store.servers[1].clone());
    let ws_url = app
        .client
        .as_ref()
        .expect("client")
        .ws_url()
        .expect("ws url");
    assert!(ws_url.contains("token=token-b"), "ws url: {ws_url}");
    assert!(!ws_url.contains("token-a"));
    assert_ne!(
        app.client.as_ref().expect("client").current_generation(),
        old_generation
    );

    // Active server + tokenFile reference persisted atomically with 0600 perms (no plaintext token).
    let path = app.servers_path.clone().expect("path");
    let raw = std::fs::read_to_string(&path).expect("read");
    let json: serde_json::Value = serde_json::from_str(&raw).expect("json");
    assert_eq!(json["active"], "b");
    assert!(json["servers"][0].get("token").is_none());
    assert!(json["servers"][1].get("token").is_none());
    assert_eq!(
        json["servers"][1]["tokenFile"],
        dir.join("b.token").to_string_lossy().as_ref()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn in_flight_server_a_response_after_switch_is_dropped() {
    let dir = temp_dir("inflight");
    let a_url = MockServer::new(
        "token-a",
        9,
        vec![attention_item("att_a1", "A approval")],
        Duration::from_millis(120),
    )
    .spawn()
    .await;
    let b_url = MockServer::new(
        "token-b",
        3,
        vec![attention_item("att_b1", "B approval")],
        Duration::ZERO,
    )
    .spawn()
    .await;

    let client_a =
        pf_client::FkdClient::new(a_url.clone(), Some("token-a".into())).expect("client a");
    let mut app =
        App::new_live_with_servers_path(client_a, test_cap(), Some(dir.join("servers.json"))).await;
    app.server_store = two_profile_store(&dir, &a_url, &b_url);
    seed_server_a_state(&mut app);

    // A real in-flight HTTP request to Server A, resolved after the switch.
    let old_client = app.client.clone().expect("client");
    let old_generation = old_client.current_generation();
    let tx = app.action_tx.clone();
    let inflight = tokio::spawn(async move {
        if let Ok(snap) = old_client.list_attention().await {
            let _ = tx.send(AsyncAction::AttentionLoaded {
                generation: old_generation,
                items: snap.items,
            });
        }
    });

    app.begin_server_switch(app.server_store.servers[1].clone());
    hydrate(&mut app).await;
    inflight.await.expect("inflight task");

    let action = app.next_action().await.expect("late action");
    let stale_generation = match &action {
        AsyncAction::AttentionLoaded { generation, .. } => *generation,
        _ => panic!("expected AttentionLoaded"),
    };
    assert_eq!(stale_generation, old_generation);
    app.apply_async_action(action);
    assert!(app.state.attention.iter().all(|i| i.id != "att_a1"));
    assert_eq!(app.state.latest_seq, 3);
    assert_eq!(app.connection_generation, old_generation + 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn keyboard_switcher_navigates_adds_and_removes() {
    let dir = temp_dir("keyboard");
    let mut app = App::new_demo(test_cap());
    app.servers_path = Some(dir.join("servers.json"));
    app.server_store = two_profile_store(&dir, "http://127.0.0.1:4790", "http://127.0.0.1:4791");

    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(app.server_switcher.open);
    assert_eq!(app.server_switcher.mode, ServerFormMode::List);
    app.handle_key(key(KeyCode::Char('j'), KeyModifiers::NONE));
    assert_eq!(app.server_switcher.selected, 1);
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert!(!app.server_switcher.open);
    assert_eq!(app.server_store.active.as_deref(), Some("b"));
    assert_eq!(app.connection_generation, 2);

    // Add a third server through the modal (masked token field).
    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
    assert_eq!(app.server_switcher.mode, ServerFormMode::Add);
    for c in "branch".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "http://127.0.0.1:4792".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "token-c".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert_eq!(app.server_switcher.mode, ServerFormMode::List);
    assert_eq!(app.server_store.servers.len(), 3);
    let added = app.server_store.find("branch").expect("added profile");
    assert!(added.token.is_none(), "never keep plaintext token in store");
    let token_file = added.token_file.as_deref().expect("tokenFile must be set");
    assert_eq!(
        std::fs::read_to_string(token_file).expect("read tokenFile"),
        "token-c\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(token_file)
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    let raw = std::fs::read_to_string(dir.join("servers.json")).expect("read");
    assert!(raw.contains("branch"));
    assert!(raw.contains("tokenFile"));
    assert!(
        !raw.contains("token-c"),
        "plaintext token must never be written to servers.json: {raw}"
    );

    // Remove the just-added server again with the confirm step.
    assert_eq!(app.server_switcher.selected, 2);
    for _ in 0..3 {
        app.handle_key(key(KeyCode::Char('j'), KeyModifiers::NONE));
    }
    assert_eq!(app.server_switcher.selected, 2);
    app.handle_key(key(KeyCode::Char('d'), KeyModifiers::NONE));
    assert_eq!(app.server_switcher.mode, ServerFormMode::ConfirmRemove);
    app.handle_key(key(KeyCode::Char('n'), KeyModifiers::NONE));
    assert_eq!(app.server_switcher.mode, ServerFormMode::List);
    app.handle_key(key(KeyCode::Char('d'), KeyModifiers::NONE));
    app.handle_key(key(KeyCode::Char('y'), KeyModifiers::NONE));
    assert_eq!(app.server_store.servers.len(), 2);
    assert!(app.server_store.find("branch").is_none());
    assert!(app.server_store.find("local").is_some());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn switcher_and_badge_render_all_postures_dark_and_light() {
    for (width, height) in [(46u16, 24u16), (80, 24), (140, 40)] {
        for theme in [
            pf_rex::ui::theme::Theme::dark(),
            pf_rex::ui::theme::Theme::light(),
        ] {
            let mut app = App::new_demo(test_cap());
            app.theme = theme;
            app.server_store = ServerStore {
                active: Some("b".into()),
                servers: vec![
                    profile("a", "local", "http://127.0.0.1:4790", "token-a"),
                    profile("b", "staging", "https://staging.example:4790", "token-b"),
                    profile("c", "branch", "http://10.0.0.5:4790", ""),
                ],
            };
            app.server_store.active = Some("b".into());
            app.handle_key(ctrl(KeyCode::Char('s')));
            assert!(app.server_switcher.open);

            let mut term = Terminal::new(TestBackend::new(width, height)).expect("terminal");
            app.draw(&mut term).expect("draw switcher");
            let buf = term.backend().buffer();
            let area = buf.area;
            assert_eq!(area.width, width);
            assert_eq!(area.height, height);
            let mut text = String::new();
            for y in 0..area.height {
                for x in 0..area.width {
                    text.push_str(buf[(x, y)].symbol());
                }
                text.push('\n');
            }
            for line in text.lines() {
                assert_eq!(
                    line.chars().count(),
                    width as usize,
                    "row overflow at {width}x{height}"
                );
            }
            assert!(
                text.contains("Servers"),
                "switcher title at {width}x{height}"
            );
            assert!(text.contains("staging"));
            assert!(text.contains("https://staging.example:4790"));
            assert!(text.contains("active"));
            assert!(text.contains("branch"));
            assert!(text.contains("tokenFile") || text.contains("no token"));
            let _ = app.last_layout.as_ref().expect("layout");
        }
    }

    // Header indicator: active server name, no layout break at 46 columns.
    let mut app = App::new_demo(test_cap());
    app.server_store = ServerStore {
        active: Some("b".into()),
        servers: vec![
            profile("a", "local", "http://127.0.0.1:4790", "token-a"),
            profile("b", "staging", "https://staging.example:4790", "token-b"),
        ],
    };
    app.state.base_url = "https://staging.example:4790".into();
    assert_eq!(
        active_server_badge(&app.state, &app.server_store).as_deref(),
        Some("staging")
    );
    for (width, height) in [(46u16, 24u16), (80, 24), (140, 40)] {
        let mut term = Terminal::new(TestBackend::new(width, height)).expect("terminal");
        app.draw(&mut term).expect("draw badge");
        let buf = term.backend().buffer();
        let header: String = (0..buf.area.width).map(|x| buf[(x, 0)].symbol()).collect();
        assert!(header.contains("[staging]"), "header: {header}");
        assert!(header.contains("Chat"));
        assert!(header.contains("Ledger"));
        for y in 0..buf.area.height {
            for x in 0..buf.area.width {
                assert!(buf[(x, y)].symbol().chars().count() == 1);
            }
        }
    }

    // Single local daemon stays badge-free (legacy layouts unchanged).
    let mut legacy = App::new_demo(test_cap());
    legacy.server_store = ServerStore::default();
    legacy.state.base_url = "http://127.0.0.1:4790".into();
    assert!(active_server_badge(&legacy.state, &legacy.server_store).is_none());
}

#[test]
fn switcher_state_reset_clears_all_server_scoped_surfaces() {
    let dir = temp_dir("state-reset");
    let mut app = App::new_demo(test_cap());
    app.servers_path = Some(dir.join("servers.json"));
    app.state = AppState::new();
    app.state.base_url = "http://127.0.0.1:4790".into();
    app.state.host_label = "127.0.0.1".into();
    app.server_store = two_profile_store(&dir, "http://127.0.0.1:4790", "http://127.0.0.1:4791");
    app.state.main_surface = MainSurface::Settings;
    app.state.queue = HashMap::from([("main".to_string(), vec![])]);
    app.state.pages_dirty = true;
    app.state.designs_dirty = true;
    app.state.wiki_tree_dirty = true;
    app.state.wiki_cull_dirty = true;
    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Char('j'), KeyModifiers::NONE));
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert_eq!(app.state.main_surface, MainSurface::Main);
    assert!(!app.state.pages_dirty);
    assert!(!app.state.designs_dirty);
    assert!(!app.state.wiki_tree_dirty);
    assert!(!app.state.wiki_cull_dirty);
    assert!(app.state.queue.is_empty());
    assert_eq!(
        app.state.mode,
        Some(pf_core::state::ConnectionMode::Connecting)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn demo_app_never_writes_real_servers_json_on_switch_or_add() {
    let mut app = App::new_demo(test_cap());
    assert!(
        app.servers_path.is_none(),
        "App::new_demo must not bind to real servers.json"
    );
    assert!(
        app.server_store.servers.is_empty(),
        "App::new_demo must not load real servers.json"
    );

    // Switching with populated in-memory profiles fails closed without writing to disk.
    app.server_store = ServerStore {
        active: Some("a".into()),
        servers: vec![
            profile("a", "local", "http://127.0.0.1:4790", "token-a"),
            profile("b", "staging", "http://127.0.0.1:4791", "token-b"),
        ],
    };
    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Char('j'), KeyModifiers::NONE));
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert!(
        app.servers_error
            .as_deref()
            .is_some_and(|e| e.contains("disabled")),
        "expected fail-closed persistence error, got: {:?}",
        app.servers_error
    );

    // Adding a server with a token in demo mode also fails closed without touching disk.
    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
    for c in "demo-srv".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "http://127.0.0.1:4799".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "secret-demo".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert_eq!(app.server_store.servers.len(), 2);
    assert!(
        app.server_switcher
            .status
            .as_deref()
            .is_some_and(|s| s.contains("Not saved")),
        "expected Not saved status, got: {:?}",
        app.server_switcher.status
    );
}

#[test]
fn add_server_validates_url_preserves_existing_token_and_cleans_up_new_token_on_save_fail() {
    let dir = temp_dir("add-safety");
    let mut app = App::new_demo(test_cap());
    app.servers_path = Some(dir.join("servers.json"));
    app.server_store = ServerStore::default();

    // 1. Reject URLs with embedded credentials, query string, or fragment.
    for bad_url in [
        "http://user:pass@127.0.0.1:4799",
        "http://127.0.0.1:4799?token=abc",
        "http://127.0.0.1:4799#frag",
    ] {
        app.handle_key(ctrl(KeyCode::Char('s')));
        app.handle_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
        for c in "bad".chars() {
            app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
        app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
        for c in bad_url.chars() {
            app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
        app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
        assert_eq!(app.server_switcher.mode, ServerFormMode::Add);
        assert!(app.server_store.servers.is_empty(), "must reject {bad_url}");
        assert!(
            app.server_switcher.status.is_some(),
            "must show error for {bad_url}"
        );
        app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
        app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
    }

    // 2. Pre-existing tokens/srv_1.token is never overwritten or deleted on failure.
    let tokens_dir = dir.join("tokens");
    std::fs::create_dir_all(&tokens_dir).expect("mkdir tokens");
    let existing_token = tokens_dir.join("srv_1.token");
    std::fs::write(&existing_token, "keep-me\n").expect("seed token");

    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
    for c in "clash".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "http://127.0.0.1:4799".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Tab, KeyModifiers::NONE));
    for c in "new-secret".chars() {
        app.handle_key(key(KeyCode::Char(c), KeyModifiers::NONE));
    }
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert!(app.server_store.servers.is_empty());
    assert!(
        app.server_switcher
            .status
            .as_deref()
            .is_some_and(|s| s.contains("already exists")),
        "status: {:?}",
        app.server_switcher.status
    );
    assert_eq!(
        std::fs::read_to_string(&existing_token).expect("existing preserved"),
        "keep-me\n"
    );
    let _ = std::fs::remove_file(&existing_token);

    // 3. When saving servers.json fails (path is a dir), the newly created token is rolled back.
    std::fs::create_dir_all(dir.join("servers.json")).expect("blocker dir");
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert!(app.server_store.servers.is_empty());
    assert!(
        !existing_token.exists(),
        "newly created token file must be unlinked on save failure"
    );
    assert!(
        app.server_switcher
            .status
            .as_deref()
            .is_some_and(|s| s.contains("Not saved")),
        "status: {:?}",
        app.server_switcher.status
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn switch_clears_raw_image_bytes_lru_and_inflight_media() {
    let dir = temp_dir("media-clear");
    let mut app = App::new_demo(test_cap());
    app.servers_path = Some(dir.join("servers.json"));
    app.server_store = two_profile_store(&dir, "http://127.0.0.1:4790", "http://127.0.0.1:4791");

    let shared_key = "design_thumb:des_1:rev_1";
    app.media_overlay
        .store_raw_bytes(shared_key, vec![0xAA; 128]);
    app.media_overlay
        .inflight
        .insert(format!("{shared_key}@10x5"));
    app.media_overlay.store_encoded_placement(
        format!("{shared_key}@10x5"),
        pf_media::CachedPlacement {
            image_id: 9,
            width_px: 10,
            height_px: 10,
            cols: 10,
            rows: 5,
            transmit_bytes: vec![1, 2, 3],
        },
    );
    assert_eq!(app.media_overlay.raw_resident_bytes(), 128);
    assert!(!app.media_overlay.raw_bytes.is_empty());
    assert!(!app.media_overlay.inflight.is_empty());
    assert!(app.media_overlay.cache.stats().resident_bytes > 0);

    app.begin_server_switch(app.server_store.servers[1].clone());

    assert!(app.media_overlay.raw_bytes.is_empty());
    assert_eq!(app.media_overlay.raw_resident_bytes(), 0);
    assert!(app.media_overlay.inflight.is_empty());
    assert_eq!(app.media_overlay.cache.stats().resident_bytes, 0);
    assert_eq!(app.media_overlay.get_raw_bytes(shared_key), None);
    assert!(
        !app.media_overlay
            .has_cached_placement(shared_key, ratatui::layout::Rect::new(0, 0, 10, 5))
    );

    // Matching key on Server B stores fresh Server B bytes cleanly.
    app.media_overlay
        .store_raw_bytes(shared_key, vec![0xBB; 32]);
    assert_eq!(
        app.media_overlay.get_raw_bytes(shared_key),
        Some(vec![0xBB; 32])
    );
    assert_eq!(app.media_overlay.raw_resident_bytes(), 32);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn removing_active_profile_switches_live_client_to_promoted() {
    let dir = temp_dir("remove-active");
    let a_url = MockServer::new("token-a", 7, vec![], Duration::ZERO)
        .spawn()
        .await;
    let b_url = MockServer::new("token-b", 19, vec![], Duration::ZERO)
        .spawn()
        .await;

    let client_a =
        pf_client::FkdClient::new(a_url.clone(), Some("token-a".into())).expect("client a");
    let mut app =
        App::new_live_with_servers_path(client_a, test_cap(), Some(dir.join("servers.json"))).await;
    app.server_store = two_profile_store(&dir, &a_url, &b_url);
    seed_server_a_state(&mut app);
    let old_gen = app.connection_generation;

    // Remove the currently active profile (a) via switcher confirm flow.
    app.handle_key(ctrl(KeyCode::Char('s')));
    assert_eq!(app.server_switcher.selected, 0);
    app.handle_key(key(KeyCode::Char('d'), KeyModifiers::NONE));
    assert_eq!(app.server_switcher.mode, ServerFormMode::ConfirmRemove);
    app.handle_key(key(KeyCode::Char('y'), KeyModifiers::NONE));

    assert_eq!(app.server_store.servers.len(), 1);
    assert_eq!(app.server_store.active.as_deref(), Some("b"));
    assert!(!app.server_switcher.open);
    assert_eq!(app.connection_generation, old_gen + 1);
    assert!(app.ws_restart_requested);
    assert_eq!(
        app.client.as_ref().expect("client").base_url(),
        b_url.as_str()
    );
    assert_eq!(app.state.base_url, b_url);
    assert!(app.state.ledger.is_empty());
    assert!(app.state.topics.is_empty());
    assert!(app.state.pages.is_empty());

    // Enter still switches cleanly if store.active ever diverges from live client.
    let mut diverged = App::new_live_with_servers_path(
        pf_client::FkdClient::new(a_url.clone(), Some("token-a".into())).expect("client a"),
        test_cap(),
        Some(dir.join("diverged.json")),
    )
    .await;
    diverged.server_store = ServerStore {
        active: Some("b".into()),
        servers: vec![
            token_file_profile(&dir, "a", "local", &a_url, "token-a"),
            token_file_profile(&dir, "b", "staging", &b_url, "token-b"),
        ],
    };
    diverged.handle_key(ctrl(KeyCode::Char('s')));
    assert_eq!(diverged.server_switcher.selected, 1);
    diverged.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert_eq!(
        diverged.client.as_ref().expect("client").base_url(),
        b_url.as_str()
    );

    // Removing active profile fails closed if promoted profile's tokenFile is missing.
    let mut bad = App::new_live_with_servers_path(
        pf_client::FkdClient::new(a_url.clone(), Some("token-a".into())).expect("client a"),
        test_cap(),
        Some(dir.join("bad.json")),
    )
    .await;
    bad.server_store = ServerStore {
        active: Some("a".into()),
        servers: vec![
            token_file_profile(&dir, "a", "local", &a_url, "token-a"),
            ServerProfile {
                id: "b".into(),
                name: "broken".into(),
                url: b_url.clone(),
                token: None,
                token_file: Some(dir.join("missing.token").to_string_lossy().into_owned()),
                token_env: None,
            },
        ],
    };
    bad.handle_key(ctrl(KeyCode::Char('s')));
    bad.handle_key(key(KeyCode::Char('d'), KeyModifiers::NONE));
    bad.handle_key(key(KeyCode::Char('y'), KeyModifiers::NONE));
    assert_eq!(bad.server_store.servers.len(), 2);
    assert_eq!(bad.server_store.active.as_deref(), Some("a"));
    assert_eq!(
        bad.client.as_ref().expect("client").base_url(),
        a_url.as_str()
    );
    assert!(
        bad.server_switcher
            .status
            .as_deref()
            .is_some_and(|s| s.contains("Not removed")),
        "status: {:?}",
        bad.server_switcher.status
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ctrl_s_saves_wiki_in_edit_mode_instead_of_opening_switcher() {
    let mut app = App::new_demo(test_cap());
    app.state.main_surface = MainSurface::Wiki;
    let path = app
        .state
        .wiki_tree
        .first()
        .expect("demo wiki entry")
        .path
        .clone();
    app.wiki_ui.select_path(&app.state, &path);
    app.wiki_ui.editing = true;
    app.wiki_ui.edit_reason_mode = false;
    app.wiki_ui.edit_draft = "# Updated Wiki Page\n".into();

    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(
        !app.server_switcher.open,
        "Ctrl+S in Wiki edit mode must not open Server Switcher"
    );
    assert!(!app.wiki_ui.editing, "Ctrl+S must save and exit edit mode");
    let saved = app.state.wiki_nodes.get(&path).expect("saved wiki node");
    assert_eq!(saved.raw, "# Updated Wiki Page\n");

    // Outside edit mode, Ctrl+S still opens Server Switcher.
    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(app.server_switcher.open);
}

#[test]
fn modal_input_and_render_precedence_agree() {
    fn render_text(app: &mut App) -> String {
        let mut term = Terminal::new(TestBackend::new(100, 32)).expect("terminal");
        app.draw(&mut term).expect("draw");
        let buf = term.backend().buffer();
        let mut out = String::new();
        for y in 0..buf.area.height {
            for x in 0..buf.area.width {
                out.push_str(buf[(x, y)].symbol());
            }
            out.push('\n');
        }
        out
    }

    // 1. Opening Server Switcher via Ctrl+S closes Help and routes keys to Switcher.
    let dir = temp_dir("modal-prec");
    let mut app = App::new_demo(test_cap());
    app.server_store = two_profile_store(&dir, "http://127.0.0.1:4790", "http://127.0.0.1:4791");
    app.help_open = true;
    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(app.server_switcher.open);
    assert!(!app.help_open);
    assert!(render_text(&mut app).contains("Servers"));
    app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
    assert!(!app.server_switcher.open);

    // 2. Opening Server Switcher via Ctrl+S closes Zoom and renders Switcher.
    app.zoom_target = Some(pf_media::ZoomTarget::Image {
        title: "ZoomDiagram".into(),
        subtitle: "preview".into(),
        image_bytes: vec![1, 2, 3],
    });
    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(app.server_switcher.open);
    assert!(app.zoom_target.is_none());
    assert!(render_text(&mut app).contains("Servers"));

    // 3. Even if both Help and Server Switcher are open, Switcher wins BOTH render & input.
    app.help_open = true;
    app.server_switcher.open_on_active(&app.server_store);
    assert!(render_text(&mut app).contains("Servers"));
    app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
    assert!(
        !app.server_switcher.open,
        "Esc must dismiss topmost Server Switcher before Help"
    );
    assert!(app.help_open, "underlying Help remains until next Esc");

    // 4. Even if both Zoom and Server Switcher are open, Zoom wins BOTH render & input.
    app.help_open = false;
    app.server_switcher.open_on_active(&app.server_store);
    app.zoom_target = Some(pf_media::ZoomTarget::Image {
        title: "ZoomTop".into(),
        subtitle: "preview".into(),
        image_bytes: vec![1, 2, 3],
    });
    let text = render_text(&mut app);
    assert!(text.contains("ZoomTop"));
    assert!(!text.contains("Servers (Ctrl+S close)"));
    app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
    assert!(
        app.zoom_target.is_none(),
        "Esc must dismiss topmost Zoom before Server Switcher"
    );
    assert!(app.server_switcher.open);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn same_url_tokenless_profile_drops_ambient_token() {
    let dir = temp_dir("same-url-cred");
    let server = MockServer::new(
        "ambient-token",
        15,
        vec![attention_item("att_a1", "A approval")],
        Duration::ZERO,
    );
    let url = server.spawn().await;

    // Start connected to Server A's URL with an ambient bearer token (e.g. --url + env token).
    let ambient_client =
        pf_client::FkdClient::new(url.clone(), Some("ambient-token".into())).expect("ambient");
    let mut app =
        App::new_live_with_servers_path(ambient_client, test_cap(), Some(dir.join("servers.json")))
            .await;
    app.server_store = ServerStore {
        active: Some("a".into()),
        servers: vec![ServerProfile {
            id: "a".into(),
            name: "local-no-auth".into(),
            url: url.clone(),
            token: None,
            token_file: None,
            token_env: None,
        }],
    };
    seed_server_a_state(&mut app);
    let old_gen = app.connection_generation;
    assert_eq!(
        app.client.as_ref().expect("client").token(),
        Some("ambient-token")
    );

    // Select the saved tokenless profile that shares the exact same URL and profile id.
    app.handle_key(ctrl(KeyCode::Char('s')));
    assert!(app.server_switcher.open);
    assert_eq!(app.server_switcher.selected, 0);
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));

    assert!(!app.server_switcher.open);
    assert_eq!(app.connection_generation, old_gen + 1);
    assert!(app.ws_restart_requested);
    assert_eq!(
        app.client.as_ref().expect("client").base_url(),
        url.as_str()
    );
    assert_eq!(app.client.as_ref().expect("client").token(), None);
    assert!(app.state.ledger.is_empty());
    assert!(app.state.topics.is_empty());
    assert!(app.state.pages.is_empty());
    assert_eq!(app.state.latest_seq, 0);

    let ws_url = app
        .client
        .as_ref()
        .expect("client")
        .ws_url()
        .expect("ws url");
    assert!(!ws_url.contains("ambient-token"), "ws url: {ws_url}");
    assert!(!ws_url.contains("token="), "ws url: {ws_url}");

    // Verify requests after switching carry NO Authorization header.
    server.paths_log.lock().await.clear();
    server.auth_log.lock().await.clear();
    hydrate(&mut app).await;
    let paths = server.paths_log.lock().await.clone();
    let auth = server.auth_log.lock().await.clone();
    assert!(!paths.is_empty(), "expected HTTP hydration requests");
    assert!(
        auth.is_empty(),
        "tokenless profile must send no Authorization header, got: {auth:?}"
    );
    assert_eq!(app.state.latest_seq, 15);

    // Re-selecting the same profile once credentials match is a clean no-op.
    app.ws_restart_requested = false;
    let stable_gen = app.connection_generation;
    app.handle_key(ctrl(KeyCode::Char('s')));
    app.handle_key(key(KeyCode::Enter, KeyModifiers::NONE));
    assert!(!app.server_switcher.open);
    assert_eq!(app.connection_generation, stable_gen);
    assert!(!app.ws_restart_requested);

    let _ = std::fs::remove_dir_all(&dir);
}
