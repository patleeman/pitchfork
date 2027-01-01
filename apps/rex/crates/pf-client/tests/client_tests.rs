use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Json};
use axum::routing::{get, patch, post};
use pf_client::{FkdClient, WsControl, WsNotification, spawn_ws_loop};
use pf_core::{OwnershipMode, ReviewItemInput, SendReviewRequest, TopicPatch};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Clone)]
struct MockState {
    token: String,
    review_saw_async: Arc<AtomicBool>,
    patch_saw_null_goal: Arc<AtomicBool>,
    merge_saw_source_ids: Arc<AtomicBool>,
    queue_saw_owner_param: Arc<AtomicBool>,
    ledger_page_calls: Arc<AtomicU64>,
}

fn check_auth(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h == format!("Bearer {expected}"))
}

async fn spawn_mock_server() -> (String, MockState) {
    let state = MockState {
        token: "test-secret".to_string(),
        review_saw_async: Arc::new(AtomicBool::new(false)),
        patch_saw_null_goal: Arc::new(AtomicBool::new(false)),
        merge_saw_source_ids: Arc::new(AtomicBool::new(false)),
        queue_saw_owner_param: Arc::new(AtomicBool::new(false)),
        ledger_page_calls: Arc::new(AtomicU64::new(0)),
    };

    let app = Router::new()
        .route(
            "/health",
            get(|| async {
                Json(json!({
                    "ok": true,
                    "latestSeq": 12,
                    "wikiCommit": "abc1234",
                    "activeThreads": 1,
                    "activeTurns": 0,
                    "providers": ["codex"]
                }))
            }),
        )
        .route(
            "/api/v1/skills",
            get(|State(st): State<MockState>, headers: HeaderMap| async move {
                if !check_auth(&headers, &st.token) {
                    return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                        .into_response();
                }
                Json(json!({
                    "skills": [
                        { "slug": "swarm", "title": "Swarm", "summary": "Parallel slices", "source": "installed" }
                    ],
                    "skillDirs": ["/tmp/skills"]
                }))
                .into_response()
            }),
        )
        .route(
            "/api/v1/topics/{id}",
            patch(
                |State(st): State<MockState>,
                 headers: HeaderMap,
                 Path(id): Path<String>,
                 Json(body): Json<Value>| async move {
                    if !check_auth(&headers, &st.token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    if body.get("standingBar") == Some(&Value::Null) {
                        st.patch_saw_null_goal.store(true, Ordering::SeqCst);
                    }
                    Json(json!({
                        "topic": {
                            "id": id,
                            "title": "Updated",
                            "status": "active",
                            "ownershipMode": "delegated",
                            "standingBar": null,
                            "summary": "ok",
                            "threadIds": [],
                            "pageIds": []
                        }
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/api/v1/topics/merge",
            post(
                |State(st): State<MockState>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    if !check_auth(&headers, &st.token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    let has_source_ids = body
                        .get("sourceIds")
                        .and_then(|v| v.as_array())
                        .is_some_and(|arr| arr.len() == 2);
                    let has_target_id = body.get("targetId").and_then(|v| v.as_str()) == Some("top_dst");
                    let no_legacy_key = body.get("sourceId").is_none();
                    if has_source_ids && has_target_id && no_legacy_key {
                        st.merge_saw_source_ids.store(true, Ordering::SeqCst);
                    }
                    Json(json!({
                        "target": {
                            "id": "top_dst",
                            "title": "Merged Target",
                            "status": "active",
                            "summary": "merged",
                            "messageCount": 4,
                            "threadIds": [],
                            "pageIds": []
                        },
                        "sources": []
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/api/v1/queue",
            get(
                |State(st): State<MockState>,
                 headers: HeaderMap,
                 Query(params): Query<std::collections::HashMap<String, String>>| async move {
                    if !check_auth(&headers, &st.token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    if params.get("owner").map(String::as_str) == Some("main")
                        && !params.contains_key("ownerId")
                    {
                        st.queue_saw_owner_param.store(true, Ordering::SeqCst);
                    }
                    Json(json!({
                        "ownerId": "main",
                        "items": []
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/api/v1/ledger",
            get(
                |State(st): State<MockState>,
                 headers: HeaderMap,
                 Query(params): Query<std::collections::HashMap<String, String>>| async move {
                    if !check_auth(&headers, &st.token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    st.ledger_page_calls.fetch_add(1, Ordering::SeqCst);
                    let after_seq = params
                        .get("after_seq")
                        .and_then(|s| s.parse::<u64>().ok())
                        .unwrap_or(0);
                    let limit = params
                        .get("limit")
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(200);
                    let total = 450_u64;
                    let start = after_seq + 1;
                    let end = (after_seq + limit as u64).min(total);
                    let entries: Vec<Value> = if start > total {
                        Vec::new()
                    } else {
                        (start..=end)
                            .map(|seq| {
                                json!({
                                    "seq": seq,
                                    "id": format!("ent_{seq}"),
                                    "actor": "assistant",
                                    "createdAt": "2026-12-30T21:50:00Z",
                                    "refs": [],
                                    "kind": "message",
                                    "role": "assistant",
                                    "text": format!("missed {seq}")
                                })
                            })
                            .collect()
                    };
                    Json(json!({
                        "entries": entries,
                        "latestSeq": total
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/api/v1/topics/{id}/quiet-read",
            post(|Path(_id): Path<String>| async {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "simulated failure" })),
                )
            }),
        )
        .route(
            "/api/v1/reviews/send",
            post(
                |State(st): State<MockState>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    if !check_auth(&headers, &st.token) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" })))
                            .into_response();
                    }
                    let valid_items = body
                        .get("items")
                        .and_then(|v| v.as_array())
                        .is_some_and(|items| {
                            !items.is_empty()
                                && items.iter().all(|item| {
                                    item.get("commentIds")
                                        .and_then(|c| c.as_array())
                                        .is_some_and(|ids| {
                                            !ids.is_empty()
                                                && ids.iter().all(|id| {
                                                    id.as_str().is_some_and(|s| !s.is_empty())
                                                })
                                        })
                                })
                        });
                    if !valid_items {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({ "error": "commentIds must be non-empty" })),
                        )
                            .into_response();
                    }
                    if body.get("async") == Some(&Value::Bool(true)) {
                        st.review_saw_async.store(true, Ordering::SeqCst);
                    }
                    Json(json!({
                        "ok": true,
                        "reviewBatchId": "batch_1",
                        "targetThreadId": "main",
                        "sentCount": 1,
                        "sentCommentIds": ["cmt_explicit_1"],
                        "fallbackToMain": false
                    }))
                    .into_response()
                },
            ),
        )
        .route(
            "/api/ws",
            get(
                |State(st): State<MockState>,
                 Query(params): Query<std::collections::HashMap<String, String>>,
                 ws: WebSocketUpgrade| async move {
                    let ok = params.get("token").map(String::as_str) == Some(st.token.as_str());
                    if !ok {
                        return StatusCode::UNAUTHORIZED.into_response();
                    }
                    ws.on_upgrade(handle_ws).into_response()
                },
            ),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state)
}

async fn handle_ws(mut socket: WebSocket) {
    let frame = json!({
        "type": "ledger_entry",
        "entry": {
            "seq": 15,
            "id": "ent_ws_15",
            "actor": "assistant",
            "createdAt": "2026-12-30T21:50:00Z",
            "refs": [],
            "kind": "message",
            "role": "assistant",
            "text": "hello from mock ws"
        }
    });
    let _ = socket.send(Message::Text(frame.to_string().into())).await;
    let _ = socket.recv().await;
}

#[tokio::test]
async fn client_rest_auth_null_patch_and_async_review() {
    let (url, state) = spawn_mock_server().await;
    let client = FkdClient::new(&url, Some("test-secret".into())).expect("client");

    let health = client.health().await.expect("health");
    assert!(health.ok);
    assert_eq!(health.latest_seq, 12);

    let skills = client.skills().await.expect("skills");
    assert_eq!(skills.skills.len(), 1);
    assert_eq!(skills.skills[0].slug, "swarm");

    let updated = client
        .patch_topic(
            "top_1",
            &TopicPatch {
                ownership_mode: Some(OwnershipMode::Delegated),
                standing_bar: Some(None),
                ..TopicPatch::default()
            },
        )
        .await
        .expect("patch topic");
    assert!(state.patch_saw_null_goal.load(Ordering::SeqCst));
    assert_eq!(updated.standing_bar, None);

    let merged = client
        .merge_topics(&["top_a".into(), "top_b".into()], "top_dst")
        .await
        .expect("merge topics");
    assert!(state.merge_saw_source_ids.load(Ordering::SeqCst));
    assert_eq!(merged.id, "top_dst");
    assert_eq!(merged.message_count, Some(4));

    let q = client.queue("main").await.expect("queue");
    assert!(q.items.is_empty());
    assert!(state.queue_saw_owner_param.load(Ordering::SeqCst));

    let missed = client.ledger_since(0, 200).await.expect("ledger_since");
    assert_eq!(missed.len(), 450);
    assert_eq!(missed.first().map(|e| e.seq), Some(1));
    assert_eq!(missed.last().map(|e| e.seq), Some(450));
    assert_eq!(state.ledger_page_calls.load(Ordering::SeqCst), 3);

    let err = client
        .mark_topic_quiet_read("top_1")
        .await
        .expect_err("should fail");
    assert!(err.to_string().contains("500"));

    // Even if caller sets is_async: false, FkdClient enforces async: true,
    // and explicit non-empty commentIds are required.
    let review = client
        .send_review(SendReviewRequest {
            items: vec![ReviewItemInput {
                artifact_kind: "page".into(),
                artifact_id: "pg_1".into(),
                comment_ids: vec!["cmt_explicit_1".into()],
            }],
            target_thread_id: "main".into(),
            is_async: false,
        })
        .await
        .expect("send review");
    assert!(review.ok);
    assert!(state.review_saw_async.load(Ordering::SeqCst));
    assert_eq!(review.sent_comment_ids, vec!["cmt_explicit_1".to_string()]);

    let missing_ids = client
        .send_review(SendReviewRequest {
            items: vec![ReviewItemInput {
                artifact_kind: "page".into(),
                artifact_id: "pg_1".into(),
                comment_ids: Vec::new(),
            }],
            target_thread_id: "main".into(),
            is_async: true,
        })
        .await
        .expect_err("missing commentIds must be rejected by mock server");
    assert!(missing_ids.to_string().contains("400"));

    let bad_client = FkdClient::new(&url, Some("wrong".into())).expect("bad client");
    let auth_err = bad_client.skills().await.expect_err("auth error");
    assert!(auth_err.is_auth_error());
}

#[tokio::test]
async fn client_ws_receives_events_and_tracks_latest_seq() {
    let (url, _state) = spawn_mock_server().await;
    let client = FkdClient::new(&url, Some("test-secret".into())).expect("client");
    let generation_id = client.current_generation();
    let latest_seq = Arc::new(AtomicU64::new(14));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();

    let handle = spawn_ws_loop(client, generation_id, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut state = pf_core::AppState::new();
    state.latest_seq = 14;
    let mut got_event = false;
    let mut got_initial_resync = false;
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::NeedsResync { generation, after_seq, .. }) => {
                        assert_eq!(generation, generation_id);
                        assert_eq!(after_seq, 14);
                        got_initial_resync = true;
                    }
                    Some(WsNotification::Event { generation, event: ref event @ pf_core::ServerEvent::LedgerEntry { ref entry } }) => {
                        assert_eq!(generation, generation_id);
                        assert_eq!(entry.seq, 15);
                        state.apply_server_event(event.clone());
                        latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                        got_event = true;
                        if got_initial_resync {
                            break;
                        }
                    }
                    Some(_) => {}
                    None => break,
                }
            }
        }
    }

    let _ = ctrl_tx.send(WsControl::Shutdown);
    let _ = handle.await;

    assert!(
        got_initial_resync,
        "expected initial NeedsResync on first WS connect"
    );
    assert!(got_event, "expected ledger_entry WS frame");
    assert_eq!(latest_seq.load(Ordering::SeqCst), 15);
}

#[tokio::test]
async fn client_ws_gap_does_not_advance_cursor() {
    let gap_release = Arc::new(tokio::sync::Notify::new());
    let gap_ack = Arc::clone(&gap_release);
    let app = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| async move {
            ws.on_upgrade(move |mut socket| async move {
                gap_ack.notified().await;
                use futures_util::SinkExt;
                for text in [
                    r#"{"type":"ledger_entry","entry":{"seq":12,"id":"ent_12","kind":"message","role":"human","text":"one"}}"#,
                    r#"{"type":"ledger_entry","entry":{"seq":14,"id":"ent_14","kind":"message","role":"human","text":"three"}}"#,
                    "{not-json",
                    r#"{"type":"ledger_entry","entry":{"seq":13,"id":"ent_13","kind":"message","role":"human","text":"two"}}"#,
                ] {
                    let _ = socket.send(Message::Text(text.to_owned().into())).await;
                }
                let _ = socket.close().await;
            })
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async {
        let _ = axum::serve(listener, app).await;
    });

    let client = FkdClient::new(format!("http://{addr}"), None).expect("client");
    let latest_seq = Arc::new(AtomicU64::new(10));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
    let handle = spawn_ws_loop(client, 1, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut initial_resync_count = 0;
    let mut gap_resync_count = 0;
    let mut ledger_events = Vec::new();
    let deadline = tokio::time::sleep(Duration::from_secs(2));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::NeedsResync { after_seq: 10, resync_id, .. }) => {
                        if resync_id == 1 {
                            initial_resync_count += 1;
                            let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                                generation: 1,
                                connection_id: 1,
                                resync_id: 1,
                                after_seq: 10,
                            });
                            gap_release.notify_waiters();
                        } else {
                            gap_resync_count += 1;
                        }
                    }
                    Some(WsNotification::Event { event: pf_core::ServerEvent::LedgerEntry { entry }, .. }) => {
                        ledger_events.push(entry.seq);
                    }
                    Some(WsNotification::Disconnected { .. }) => {
                        let _ = ctrl_tx.send(WsControl::Shutdown);
                        break;
                    }
                    None => break,
                    _ => {}
                }
            }
        }
    }

    let _ = handle.await;
    server.abort();
    assert_eq!(
        initial_resync_count, 1,
        "drain the initial connect resync first"
    );
    assert_eq!(
        gap_resync_count, 1,
        "the gap itself must request one resync"
    );
    assert_eq!(ledger_events, vec![12, 14, 13]);
    assert_eq!(latest_seq.load(Ordering::SeqCst), 10);
}

#[tokio::test]
async fn client_milestone_2_and_3_endpoints_and_ws_events() {
    let saw_thumb_rev = Arc::new(AtomicBool::new(false));
    let saw_put_fallback = Arc::new(AtomicBool::new(false));
    let saw_cull_trigger = Arc::new(AtomicBool::new(false));

    let rev_flag = Arc::clone(&saw_thumb_rev);
    let put_flag = Arc::clone(&saw_put_fallback);
    let cull_flag = Arc::clone(&saw_cull_trigger);

    let app = Router::new()
        .route(
            "/api/v1/designs/{id}/thumbnail",
            get(move |Query(q): Query<std::collections::HashMap<String, String>>| {
                let flag = Arc::clone(&rev_flag);
                async move {
                    if q.get("v").map(String::as_str) == Some("trev_42") {
                        flag.store(true, Ordering::SeqCst);
                    }
                    (StatusCode::OK, vec![137_u8, 80, 78, 71])
                }
            }),
        )
        .route(
            "/api/v1/designs/oversized/thumbnail",
            get(|| async {
                (StatusCode::OK, vec![0_u8; 16 * 1024 * 1024 + 64])
            }),
        )
        .route(
            "/api/v1/pages/pagesRead",
            post(|| async {
                Json(json!({
                    "id": "pg_1",
                    "rev": "r1",
                    "title": "Spec",
                    "body": "# Spec\n\nEnd-to-end doc",
                    "comments": []
                }))
            }),
        )
        .route(
            "/api/v1/pages/pagesCommentAdd",
            post(|| async {
                Json(json!({
                    "id": "cmt_1",
                    "pageId": "pg_1",
                    "body": "Looks good",
                    "state": "draft",
                    "status": "open"
                }))
            }),
        )
        .route(
            "/api/v1/pages/pagesCommentReply",
            post(|| async {
                Json(json!({
                    "id": "cmt_1",
                    "pageId": "pg_1",
                    "body": "Looks good",
                    "replies": [{ "id": "rep_1", "author": "human", "body": "Agreed" }]
                }))
            }),
        )
        .route(
            "/api/v1/pages/pagesCommentResolve",
            post(|| async {
                Json(json!({
                    "id": "cmt_1",
                    "pageId": "pg_1",
                    "status": "resolved",
                    "state": "resolved"
                }))
            }),
        )
        .route(
            "/api/v1/designs/{id}",
            get(|Path(id): Path<String>| async move {
                Json(json!({
                    "id": id,
                    "title": "Shell Design",
                    "rev": "drev_1",
                    "screens": [],
                    "comments": []
                }))
            }),
        )
        .route(
            "/api/v1/designs/commentAdd",
            post(|| async {
                Json(json!({
                    "id": "dcmt_1",
                    "designId": "des_1",
                    "screenId": "scr_1",
                    "body": "Tighten spacing",
                    "pin": 1,
                    "state": "draft"
                }))
            }),
        )
        .route(
            "/api/v1/wiki/node",
            get(|| async {
                Json(json!({
                    "wikiCommit": "abc1234",
                    "node": {
                        "path": "/root.md",
                        "raw": "---\ntitle: Root\n---\n# Root\n",
                        "title": "Root",
                        "summary": "Operating root"
                    }
                }))
            })
            .post(|| async { (StatusCode::METHOD_NOT_ALLOWED, Json(json!({ "error": "use PUT" }))) })
            .put(move || {
                let flag = Arc::clone(&put_flag);
                async move {
                    flag.store(true, Ordering::SeqCst);
                    Json(json!({
                        "gitCommit": "def5678",
                        "node": {
                            "path": "/root.md",
                            "raw": "# Root\nUpdated\n",
                            "title": "Root",
                            "summary": "Operating root"
                        }
                    }))
                }
            }),
        )
        .route(
            "/api/v1/wiki/usage",
            get(|| async {
                Json(json!({
                    "count": 1,
                    "rows": [{ "path": "/root.md", "reads": 4, "mounts": 2, "hints": 1, "totalHits": 7 }]
                }))
            }),
        )
        .route(
            "/api/v1/wiki/cull",
            post(move || {
                let flag = Arc::clone(&cull_flag);
                async move {
                    flag.store(true, Ordering::SeqCst);
                    Json(json!({ "ok": true, "batchId": "cull_2" }))
                }
            }),
        )
        .route(
            "/api/v1/settings",
            get(|| async { Json(json!({ "theme": "dark" })) }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = FkdClient::new(format!("http://{addr}"), None).expect("client");

    let thumb = client
        .design_thumbnail("des_1", Some("trev_42"))
        .await
        .expect("thumbnail");
    assert_eq!(thumb, vec![137_u8, 80, 78, 71]);
    assert!(saw_thumb_rev.load(Ordering::SeqCst));

    let page = client.page_read("pg_1").await.expect("page read");
    assert_eq!(page.title, "Spec");
    let c = client
        .page_comment_add("pg_1", "Looks good", None, None, Some("draft"))
        .await
        .expect("comment add");
    assert_eq!(c.id, "cmt_1");
    let rep = client
        .page_comment_reply("pg_1", "cmt_1", "Agreed")
        .await
        .expect("reply");
    assert_eq!(rep.replies.len(), 1);
    let res = client
        .page_comment_resolve("pg_1", "cmt_1", None)
        .await
        .expect("resolve");
    assert!(res.is_resolved());

    let design = client.design_read("des_1").await.expect("design read");
    assert_eq!(design.title, "Shell Design");
    let dc = client
        .design_comment_add("des_1", "scr_1", "Tighten spacing", Some("draft"))
        .await
        .expect("design comment");
    assert_eq!(dc.pin, 1);

    let node = client.wiki_node("/root.md").await.expect("wiki node");
    assert_eq!(node.wiki_commit.as_deref(), Some("abc1234"));
    let saved = client
        .wiki_node_save("/root.md", "# Root\nUpdated\n", "Update rule")
        .await
        .expect("wiki save via PUT fallback");
    assert!(saw_put_fallback.load(Ordering::SeqCst));
    assert_eq!(saved.wiki_commit.as_deref(), Some("def5678"));

    let rows = client.wiki_usage_rows(false).await.expect("wiki usage");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].reads, 4);

    let _ = client
        .wiki_cull_trigger(Some("check stale"))
        .await
        .expect("cull trigger");
    assert!(saw_cull_trigger.load(Ordering::SeqCst));

    let settings = client.settings().await.expect("settings");
    assert_eq!(settings.get("theme").and_then(Value::as_str), Some("dark"));

    let too_big = client
        .design_thumbnail("oversized", None)
        .await
        .expect_err("oversized thumbnail must fail");
    assert!(too_big.to_string().contains("413") || too_big.to_string().contains("byte limit"));

    // Verify WS events trigger live refresh flags on AppState
    let mut st = pf_core::AppState::new();
    st.apply_server_event(
        serde_json::from_value(json!({ "type": "designs_updated" })).expect("designs_updated"),
    );
    assert!(st.designs_dirty);
    assert_eq!(st.thumbnail_bump, 1);

    st.apply_server_event(
        serde_json::from_value(json!({
            "type": "extension_updated",
            "extensionId": "wiki-cull"
        }))
        .expect("extension_updated"),
    );
    assert!(st.wiki_cull_dirty);

    st.apply_server_event(
        serde_json::from_value(json!({
            "type": "ledger_summary_updated",
            "summary": {
                "key": "thr:thr_1",
                "kind": "thread",
                "sourceHash": "h1",
                "headline": "Build shell",
                "summary": "Calm recap",
                "recap": "Finished wiring cleanly.",
                "source": "deterministic",
                "updatedAt": "2026-12-30T21:00:00Z"
            }
        }))
        .expect("ledger_summary_updated"),
    );
    assert_eq!(
        st.ledger_summaries
            .get("thr:thr_1")
            .map(|s| s.summary.as_str()),
        Some("Calm recap")
    );
}

#[tokio::test]
async fn snapshot_decodes_ledger_summaries_map() {
    let app = Router::new().route(
        "/api/v1/snapshot",
        get(|| async {
            Json(json!({
                "status": {
                    "latestSeq": 5,
                    "wikiCommit": "abc1234",
                    "defaultProvider": "codex"
                },
                "ledger": { "entries": [], "latestSeq": 5 },
                "threads": [],
                "ledgerSummaries": {
                    "thr:thr_alpha": {
                        "key": "thr:thr_alpha",
                        "kind": "thread",
                        "sourceHash": "h42",
                        "headline": "Build Rex shell",
                        "summary": "Calm single-line recap",
                        "recap": "Verified across wide and narrow viewports.",
                        "source": "llm",
                        "model": "small",
                        "updatedAt": "2026-12-30T22:00:00Z"
                    }
                }
            }))
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = FkdClient::new(format!("http://{addr}"), None).expect("client");
    let snap = client.snapshot().await.expect("snapshot");
    let sum = snap
        .ledger_summaries
        .get("thr:thr_alpha")
        .expect("ledger summary present");
    assert_eq!(sum.key, "thr:thr_alpha");
    assert_eq!(sum.headline, "Build Rex shell");
    assert_eq!(sum.summary, "Calm single-line recap");
    assert_eq!(
        sum.recap.as_deref(),
        Some("Verified across wide and narrow viewports.")
    );
}
