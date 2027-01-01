use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::routing::get;
use futures_util::SinkExt;
use pf_client::{FkdClient, WsControl, WsNotification, spawn_ws_loop};
use pf_core::{AppState, ServerEvent};
use proptest::prelude::*;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

#[derive(Debug, Clone)]
enum Frame {
    LedgerEntry { seq: u64, text: String },
    Malformed(String),
}

fn arbitrary_text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            any::<char>(),
            Just('é'),
            Just('😀'),
            Just('\u{1B}'),
            Just('\u{200B}'),
            Just('\r'),
            Just('\n'),
        ],
        0..40,
    )
    .prop_map(|chars| chars.into_iter().collect())
}

fn frame_strategy() -> impl Strategy<Value = Frame> {
    prop_oneof![
        (1u64..30, arbitrary_text()).prop_map(|(seq, text)| Frame::LedgerEntry { seq, text }),
        arbitrary_text().prop_map(Frame::Malformed),
        Just(Frame::Malformed("".to_owned())),
        Just(Frame::Malformed("{not-json".to_owned())),
        Just(Frame::Malformed("null".to_owned())),
    ]
}

fn frame_message(frame: &Frame) -> String {
    match frame {
        Frame::LedgerEntry { seq, text } => json!({
            "type": "ledger_entry",
            "entry": {
                "seq": seq,
                "id": format!("ent_{seq}"),
                "kind": "message",
                "role": "human",
                "text": text,
            }
        })
        .to_string(),
        Frame::Malformed(text) => text.clone(),
    }
}

async fn run_ws_case(frames: Vec<Frame>) -> (u64, Vec<u64>) {
    let frames = Arc::new(frames);
    let sent_frames = Arc::clone(&frames);
    let app = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| async move {
            ws.on_upgrade(move |mut socket| async move {
                for text in sent_frames.iter().map(frame_message) {
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                let _ = socket.close().await;
            })
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async {
        let _ = axum::serve(listener, app).await;
    });

    let client = FkdClient::new(format!("http://{addr}"), None).unwrap();
    let latest_seq = Arc::new(AtomicU64::new(0));
    let mut state = AppState::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
    let handle = spawn_ws_loop(client, 1, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut emitted = Vec::new();
    let mut seen_seqs = HashSet::new();
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::Event { event: ref event @ ServerEvent::LedgerEntry { ref entry }, .. }) => {
                        let seq = entry.seq;
                        let previous = state.latest_seq;
                        state.apply_server_event(event.clone());
                        assert!(state.latest_seq >= previous);
                        seen_seqs.insert(seq);
                        let expected = contiguous_prefix_for_seqs(&seen_seqs);
                        assert_eq!(state.latest_seq, expected, "reducer cursor is not the contiguous prefix");
                        for pair in state.ledger.windows(2) {
                            assert!(pair[0].seq <= pair[1].seq, "unsorted ledger rows");
                        }
                        let row_seqs: HashSet<u64> = state.ledger.iter().map(|entry| entry.seq).collect();
                        assert_eq!(row_seqs.len(), state.ledger.len(), "duplicate ledger row");
                        // The reducer, not the socket layer, owns cursor progress.
                        latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                        assert_eq!(latest_seq.load(Ordering::SeqCst), expected);
                        emitted.push(seq);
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
    (latest_seq.load(Ordering::SeqCst), emitted)
}

fn contiguous_prefix(frames: &[Frame]) -> u64 {
    let entries: HashSet<u64> = frames
        .iter()
        .filter_map(|frame| match frame {
            Frame::LedgerEntry { seq, .. } => Some(*seq),
            _ => None,
        })
        .collect();
    contiguous_prefix_for_seqs(&entries)
}

fn contiguous_prefix_for_seqs(entries: &HashSet<u64>) -> u64 {
    let mut cursor = 0;
    while cursor < u64::MAX {
        let next = match cursor.checked_add(1) {
            Some(next) => next,
            None => break,
        };
        if !entries.contains(&next) {
            break;
        }
        cursor = next;
    }
    cursor
}

#[tokio::test]
async fn resync_completion_unblocks_the_next_contiguous_entry() {
    let app = Router::new()
        .route(
            "/api/v1/ledger",
            get(|| async {
                Json(json!({
                    "entries": [{
                        "seq": 11,
                        "id": "ent_11",
                        "kind": "message",
                        "role": "human",
                        "text": "after resync"
                    }],
                    "latestSeq": 11
                }))
            }),
        )
        .route(
            "/api/ws",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(async |mut socket| {
                    let _ = socket
                        .send(Message::Text("{not-json".to_owned().into()))
                        .await;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let _ = socket
                        .send(Message::Text(
                            json!({
                                "type": "ledger_entry",
                                "entry": {
                                    "seq": 11,
                                    "id": "ent_11",
                                    "kind": "message",
                                    "role": "human",
                                    "text": "after resync"
                                }
                            })
                            .to_string()
                            .into(),
                        ))
                        .await;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let _ = socket
                        .send(Message::Text(
                            json!({
                                "type": "ledger_entry",
                                "entry": {
                                    "seq": 11,
                                    "id": "ent_11-duplicate",
                                    "kind": "message",
                                    "role": "human",
                                    "text": "duplicate"
                                }
                            })
                            .to_string()
                            .into(),
                        ))
                        .await;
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
    let fetch_client = FkdClient::new(format!("http://{addr}"), None).expect("fetch client");
    let latest_seq = Arc::new(AtomicU64::new(10));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
    let handle = spawn_ws_loop(client, 1, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut applied = Vec::new();
    let mut resync_sent = false;
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::NeedsResync { after_seq, .. }) if after_seq == 10 && !resync_sent => {
                        resync_sent = true;
                        let entries = fetch_client.ledger_since(after_seq, 200).await.expect("ledger resync");
                        assert_eq!(entries.len(), 1);
                        let mut state = AppState::new();
                        state.latest_seq = 10;
                        state.upsert_ledger_entries(entries);
                        assert_eq!(state.latest_seq, 11);
                        latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                        let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                            generation: 1,
                            connection_id: 1,
                            resync_id: 1,
                            after_seq: 10,
                        });
                    }
                    Some(WsNotification::Event { event: ServerEvent::LedgerEntry { entry }, .. }) => {
                        applied.push(entry.seq);
                        if applied.len() == 1 {
                            let _ = ctrl_tx.send(WsControl::Shutdown);
                            break;
                        }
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
    assert!(resync_sent);
    assert_eq!(applied, vec![11]);
    assert_eq!(latest_seq.load(Ordering::SeqCst), 11);
}

#[tokio::test]
async fn reconnect_resets_pending_resync_without_reapplying_entries() {
    let connections = Arc::new(AtomicU64::new(0));
    let count = Arc::clone(&connections);
    let app = Router::new().route(
        "/api/ws",
        get(move |ws: WebSocketUpgrade| async move {
            let connection = count.fetch_add(1, Ordering::SeqCst);
            ws.on_upgrade(move |mut socket| async move {
                if connection < 2 {
                    let _ = socket
                        .send(Message::Text(
                            json!({
                                "type": "ledger_entry",
                                "entry": {
                                    "seq": 12,
                                    "id": "ent_12",
                                    "kind": "message",
                                    "role": "human",
                                    "text": "gap"
                                }
                            })
                            .to_string()
                            .into(),
                        ))
                        .await;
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

    let mut resync_count = 0usize;
    let mut resync_ids = Vec::new();
    let mut ledger_events = Vec::new();
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::NeedsResync { connection_id, resync_id, .. }) => {
                        resync_count += 1;
                        resync_ids.push((connection_id, resync_id));
                        if resync_count == 2 {
                            let _ = ctrl_tx.send(WsControl::Shutdown);
                            break;
                        }
                    }
                    Some(WsNotification::Event { event: ServerEvent::LedgerEntry { entry }, .. }) => {
                        ledger_events.push(entry.seq);
                    }
                    None => break,
                    _ => {}
                }
            }
        }
    }

    let _ = handle.await;
    server.abort();
    assert_eq!(resync_count, 2);
    assert_eq!(resync_ids, vec![(1, 1), (2, 2)]);
    assert_eq!(ledger_events, vec![12]);
    assert_eq!(latest_seq.load(Ordering::SeqCst), 10);
}

#[tokio::test]
async fn gap_during_empty_inflight_resync_triggers_followup_and_reconciles() {
    let app = Router::new()
        .route(
            "/api/v1/ledger",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                Json(json!({ "entries": [], "latestSeq": 10 }))
            }),
        )
        .route(
            "/api/ws",
            get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(async |mut socket| {
                    let _ = socket
                        .send(Message::Text(json!({
                            "type": "ledger_entry",
                            "entry": { "seq": 12, "id": "ent_12", "kind": "message", "role": "human", "text": "gap" }
                        }).to_string().into()))
                        .await;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let _ = socket
                        .send(Message::Text(json!({
                            "type": "ledger_entry",
                            "entry": { "seq": 11, "id": "ent_11", "kind": "message", "role": "human", "text": "hole fill" }
                        }).to_string().into()))
                        .await;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    let _ = socket
                        .send(Message::Text(json!({
                            "type": "ledger_entry",
                            "entry": { "seq": 12, "id": "ent_12-duplicate", "kind": "message", "role": "human", "text": "duplicate" }
                        }).to_string().into()))
                        .await;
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
    let fetch_client = FkdClient::new(format!("http://{addr}"), None).expect("fetch client");
    let latest_seq = Arc::new(AtomicU64::new(10));
    let mut state = AppState::new();
    state.latest_seq = 10;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
    let handle = spawn_ws_loop(client, 1, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut followup_seen = false;
    let mut emitted = Vec::new();
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::NeedsResync { after_seq: 10, resync_id: 1, .. }) => {
                        let entries = fetch_client.ledger_since(10, 200).await.expect("empty resync");
                        state.upsert_ledger_entries(entries);
                        latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                        let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                            generation: 1,
                            connection_id: 1,
                            resync_id: 1,
                            after_seq: 10,
                        });
                    }
                    Some(WsNotification::NeedsResync { after_seq: 10, resync_id: 2, .. }) => {
                        followup_seen = true;
                        let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                            generation: 1,
                            connection_id: 1,
                            resync_id: 2,
                            after_seq: 10,
                        });
                    }
                    Some(WsNotification::Event { event: ServerEvent::LedgerEntry { entry }, .. }) => {
                        let seq = entry.seq;
                        state.apply_server_event(ServerEvent::LedgerEntry { entry });
                        latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                        if emitted.is_empty() {
                            assert_eq!(seq, 12);
                            assert_eq!(state.latest_seq, 10, "gap must not advance cursor before hole fill");
                            assert_eq!(latest_seq.load(Ordering::SeqCst), 10);
                        }
                        emitted.push(seq);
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
    assert!(
        followup_seen,
        "dirty gap work must produce an immediate follow-up"
    );
    assert_eq!(emitted, vec![12, 11, 12]);
    assert_eq!(state.ledger.len(), 2);
    assert_eq!(latest_seq.load(Ordering::SeqCst), 12);
}

#[tokio::test]
async fn stale_generation_cannot_publish_or_advance_entries() {
    let app = Router::new().route(
        "/api/ws",
        get(|ws: WebSocketUpgrade| async move {
            ws.on_upgrade(async |mut socket| {
                tokio::time::sleep(Duration::from_millis(50)).await;
                let _ = socket
                    .send(Message::Text(
                        json!({
                            "type": "ledger_entry",
                            "entry": {
                                "seq": 11,
                                "id": "ent_11",
                                "kind": "message",
                                "role": "human",
                                "text": "stale"
                            }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
                tokio::time::sleep(Duration::from_millis(50)).await;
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
    let (_ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
    let handle = spawn_ws_loop(client.clone(), 1, Arc::clone(&latest_seq), tx, ctrl_rx);

    let mut stale_bumped = false;
    let mut ledger_events = Vec::new();
    let deadline = tokio::time::sleep(Duration::from_secs(3));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            _ = &mut deadline => break,
            msg = rx.recv() => {
                match msg {
                    Some(WsNotification::Connected { .. }) if !stale_bumped => {
                        stale_bumped = true;
                        assert_eq!(client.bump_generation(), 2);
                    }
                    Some(WsNotification::Event { event: ServerEvent::LedgerEntry { entry }, .. }) => {
                        ledger_events.push(entry.seq);
                    }
                    Some(WsNotification::Disconnected { .. }) => break,
                    None => break,
                    _ => {}
                }
            }
        }
    }

    let _ = handle.await;
    server.abort();
    assert!(stale_bumped);
    assert!(ledger_events.is_empty());
    assert_eq!(latest_seq.load(Ordering::SeqCst), 10);
}

#[tokio::test]
async fn stale_resync_callbacks_do_not_disturb_a_newer_connection() {
    for fail in [false, true] {
        let connections = Arc::new(AtomicU64::new(0));
        let count = Arc::clone(&connections);
        let malformed_gate = Arc::new(tokio::sync::Notify::new());
        let malformed_wait = Arc::clone(&malformed_gate);
        let app = Router::new()
            .route(
                "/api/v1/ledger",
                get(|| async {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    Json(json!({ "entries": [], "latestSeq": 0 }))
                }),
            )
            .route(
                "/api/ws",
                get(move |ws: WebSocketUpgrade| {
                    let count = Arc::clone(&count);
                    let malformed_wait = Arc::clone(&malformed_wait);
                    async move {
                        let connection = count.fetch_add(1, Ordering::SeqCst);
                        ws.on_upgrade(move |mut socket| async move {
                            if connection == 0 {
                                let _ = socket
                                    .send(Message::Text("{not-json".to_owned().into()))
                                    .await;
                                let _ = socket.close().await;
                            } else {
                                tokio::time::sleep(Duration::from_millis(50)).await;
                                let _ = socket
                                    .send(Message::Text(
                                        json!({
                                            "type": "ledger_entry",
                                            "entry": {
                                                "seq": 1,
                                                "id": "ent_1",
                                                "kind": "message",
                                                "role": "human",
                                                "text": "healthy"
                                            }
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                                // Wait until the test has injected the stale callback and
                                // applied seq 1 before sending the malformed frame.
                                malformed_wait.notified().await;
                                let _ = socket
                                    .send(Message::Text("{not-json".to_owned().into()))
                                    .await;
                                // FIFO barrier: receiving this marker proves ws_loop
                                // already processed {not-json before we acknowledge (2, 2).
                                let _ = socket
                                    .send(Message::Text(
                                        json!({
                                            "type": "text_delta",
                                            "ownerId": "barrier",
                                            "text": "after-malformed"
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await;
                                // Keep the socket open until the test shuts down so a
                                // premature close cannot be confused with teardown.
                                tokio::time::sleep(Duration::from_secs(2)).await;
                            }
                        })
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async {
            let _ = axum::serve(listener, app).await;
        });

        let client = FkdClient::new(format!("http://{addr}"), None).expect("client");
        let fetch_client = FkdClient::new(format!("http://{addr}"), None).expect("fetch client");
        let latest_seq = Arc::new(AtomicU64::new(0));
        let mut state = AppState::new();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (ctrl_tx, ctrl_rx) = mpsc::unbounded_channel();
        let handle = spawn_ws_loop(client, 1, Arc::clone(&latest_seq), tx, ctrl_rx);

        let mut old_fetch = None;
        let mut newer_request = None;
        let mut stale_callback_sent = false;
        let mut malformed_sent = false;
        let mut barrier_seen = false;
        let mut real_ack_sent = false;
        let mut premature_resync = false;
        let mut disconnected_after_callback = false;
        let mut followup_seen = false;
        let deadline = tokio::time::sleep(Duration::from_secs(4));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => break,
                msg = rx.recv() => {
                    match msg {
                        Some(WsNotification::NeedsResync {
                            connection_id: 1,
                            resync_id: 1,
                            after_seq: 0,
                            ..
                        }) if old_fetch.is_none() => {
                            let fetch_client = fetch_client.clone();
                            old_fetch = Some(tokio::spawn(async move {
                                let _ = fetch_client.ledger_since(0, 200).await;
                            }));
                        }
                        Some(WsNotification::NeedsResync {
                            connection_id: 2,
                            resync_id: 2,
                            after_seq: 0,
                            ..
                        }) if newer_request.is_none() => {
                            newer_request = Some((2, 2));
                            if let Some(fetch) = old_fetch.as_mut() {
                                fetch.await.expect("old fetch");
                            }
                            stale_callback_sent = true;
                            if fail {
                                let _ = ctrl_tx.send(WsControl::ResyncFailed {
                                    generation: 1,
                                    connection_id: 1,
                                    resync_id: 1,
                                    after_seq: 0,
                                });
                            } else {
                                let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                                    generation: 1,
                                    connection_id: 1,
                                    resync_id: 1,
                                    after_seq: 0,
                                });
                            }
                        }
                        Some(WsNotification::NeedsResync {
                            connection_id: 2,
                            resync_id: 3,
                            after_seq: 1,
                            ..
                        }) if !followup_seen => {
                            if !real_ack_sent {
                                premature_resync = true;
                                break;
                            }
                            followup_seen = true;
                            let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                                generation: 1,
                                connection_id: 2,
                                resync_id: 3,
                                after_seq: 1,
                            });
                            let _ = ctrl_tx.send(WsControl::Shutdown);
                            break;
                        }
                        Some(WsNotification::NeedsResync { .. }) if stale_callback_sent && !real_ack_sent => {
                            premature_resync = true;
                            break;
                        }
                        Some(WsNotification::Event { event: ServerEvent::LedgerEntry { entry }, .. }) => {
                            state.apply_server_event(ServerEvent::LedgerEntry { entry });
                            latest_seq.fetch_max(state.latest_seq, Ordering::SeqCst);
                            if stale_callback_sent && !malformed_sent {
                                malformed_sent = true;
                                malformed_gate.notify_waiters();
                            }
                        }
                        Some(WsNotification::Event {
                            event: ServerEvent::TextDelta { owner_id, text, .. },
                            ..
                        }) if owner_id == "barrier" && text == "after-malformed" => {
                            // Receiving this FIFO marker proves {not-json was already
                            // processed with zero premature NeedsResync ahead of it.
                            barrier_seen = true;
                            let (connection_id, resync_id) = newer_request.expect("newer request");
                            real_ack_sent = true;
                            let _ = ctrl_tx.send(WsControl::ResyncCompleted {
                                generation: 1,
                                connection_id,
                                resync_id,
                                after_seq: 0,
                            });
                        }
                        Some(WsNotification::Disconnected { .. }) if stale_callback_sent => {
                            disconnected_after_callback = true;
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        let _ = ctrl_tx.send(WsControl::Shutdown);
        let _ = handle.await;
        server.abort();
        assert!(old_fetch.is_some());
        assert!(newer_request.is_some());
        assert!(stale_callback_sent);
        assert!(malformed_sent);
        assert!(barrier_seen);
        assert!(
            !disconnected_after_callback,
            "stale callback broke the newer socket"
        );
        assert!(
            !premature_resync,
            "stale callback cleared newer in-flight resync instead of coalescing into resync_dirty"
        );
        assert!(real_ack_sent);
        assert_eq!(state.latest_seq, 1);
        assert!(
            followup_seen,
            "newer connection must emit resync_id 3 only after real ResyncCompleted for resync_id 2"
        );
        assert_eq!(latest_seq.load(Ordering::SeqCst), 1);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]

    #[test]
    fn random_websocket_frames_never_skip_or_duplicate_applied_entries(
        frames in prop::collection::vec(frame_strategy(), 0..45),
    ) {
        // Every valid entry is buffered by the reducer. Only the contiguous
        // prefix can advance, even when a gap is observed before its predecessor.
        let expected_cursor = contiguous_prefix(&frames);
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (actual_cursor, actual_events) = runtime.block_on(run_ws_case(frames));
        assert_eq!(actual_cursor, expected_cursor);
        let emitted: HashSet<u64> = actual_events.iter().copied().collect();
        assert!(actual_events.iter().all(|seq| *seq != 0));
        for seq in 1..=expected_cursor {
            assert!(emitted.contains(&seq), "missing contiguous entry {seq}");
        }
    }
}
