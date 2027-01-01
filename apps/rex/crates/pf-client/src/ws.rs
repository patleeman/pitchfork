//! Auto-reconnecting WebSocket runner for `GET /api/ws` with generation guards
//! and incremental `latestSeq` resync callbacks.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use pf_core::ServerEvent;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

use crate::http::FkdClient;

#[derive(Debug)]
pub enum WsNotification {
    Connected {
        reconnect: bool,
        generation: u64,
    },
    Disconnected {
        generation: u64,
        reason: String,
    },
    Event {
        generation: u64,
        event: ServerEvent,
    },
    NeedsResync {
        generation: u64,
        connection_id: u64,
        resync_id: u64,
        after_seq: u64,
    },
}

#[derive(Debug)]
pub enum WsControl {
    ClientActivity {
        state: String,
        surface: String,
    },
    ResyncCompleted {
        generation: u64,
        connection_id: u64,
        resync_id: u64,
        after_seq: u64,
    },
    ResyncFailed {
        generation: u64,
        connection_id: u64,
        resync_id: u64,
        after_seq: u64,
    },
    Shutdown,
}

#[derive(Debug, Clone, Copy)]
struct ResyncRequest {
    connection_id: u64,
    resync_id: u64,
    after_seq: u64,
}

impl ResyncRequest {
    fn matches(&self, connection_id: u64, resync_id: u64, after_seq: u64) -> bool {
        self.connection_id == connection_id
            && self.resync_id == resync_id
            && self.after_seq == after_seq
    }
}

pub fn spawn_ws_loop(
    client: FkdClient,
    generation: u64,
    latest_seq: Arc<AtomicU64>,
    tx: mpsc::UnboundedSender<WsNotification>,
    mut ctrl_rx: mpsc::UnboundedReceiver<WsControl>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut attempt: u32 = 0;
        let mut connection_id: u64 = 0;
        let mut next_resync_id: u64 = 0;
        let mut resync_in_flight: Option<ResyncRequest> = None;
        let mut resync_dirty = false;

        loop {
            if client.current_generation() != generation {
                break;
            }
            let ws_url = match client.ws_url() {
                Ok(u) => u,
                Err(err) => {
                    let _ = tx.send(WsNotification::Disconnected {
                        generation,
                        reason: err.to_string(),
                    });
                    break;
                }
            };

            match connect_async(&ws_url).await {
                Ok((stream, _)) => {
                    if client.current_generation() != generation {
                        break;
                    }
                    let is_reconnect = attempt > 0;
                    attempt = 0;
                    if connection_id == 0 {
                        debug_assert!(resync_in_flight.is_none());
                        debug_assert!(!resync_dirty);
                    } else {
                        // The replacement request below supersedes this fetch.
                        let _ = resync_in_flight.take();
                        if resync_dirty {
                            resync_dirty = false;
                        }
                    }
                    connection_id = connection_id.saturating_add(1);
                    let after_seq = latest_seq.load(Ordering::SeqCst);
                    next_resync_id = next_resync_id.saturating_add(1);
                    let request = ResyncRequest {
                        connection_id,
                        resync_id: next_resync_id,
                        after_seq,
                    };
                    resync_in_flight = Some(request);
                    let _ = tx.send(WsNotification::Connected {
                        reconnect: is_reconnect,
                        generation,
                    });
                    let _ = tx.send(WsNotification::NeedsResync {
                        generation,
                        connection_id: request.connection_id,
                        resync_id: request.resync_id,
                        after_seq,
                    });

                    let (mut write, mut read) = stream.split();
                    let mut shutdown = false;

                    loop {
                        tokio::select! {
                            ctrl = ctrl_rx.recv() => {
                                match ctrl {
                                    Some(WsControl::ClientActivity { state, surface }) => {
                                        if client.current_generation() != generation {
                                            break;
                                        }
                                        let payload = serde_json::json!({
                                            "type": "client_activity",
                                            "activity": {
                                                "clientId": "fk-rex",
                                                "state": state,
                                                "surface": surface,
                                            }
                                        });
                                        if write.send(Message::Text(payload.to_string().into())).await.is_err() {
                                            break;
                                        }
                                    }
                                    Some(WsControl::ResyncCompleted {
                                        generation: ctrl_generation,
                                        connection_id: ctrl_connection_id,
                                        resync_id: ctrl_resync_id,
                                        after_seq: ctrl_after_seq,
                                    }) if ctrl_generation == generation => {
                                        if let Some(request) = resync_in_flight.take() {
                                            if request.matches(
                                                ctrl_connection_id,
                                                ctrl_resync_id,
                                                ctrl_after_seq,
                                            ) {
                                                if resync_dirty {
                                                    resync_dirty = false;
                                                    let after_seq = latest_seq.load(Ordering::SeqCst);
                                                    next_resync_id = next_resync_id.saturating_add(1);
                                                    let request = ResyncRequest {
                                                        connection_id,
                                                        resync_id: next_resync_id,
                                                        after_seq,
                                                    };
                                                    resync_in_flight = Some(request);
                                                    if tx.send(WsNotification::NeedsResync {
                                                        generation,
                                                        connection_id: request.connection_id,
                                                        resync_id: request.resync_id,
                                                        after_seq,
                                                    }).is_err() {
                                                        shutdown = true;
                                                        break;
                                                    }
                                                }
                                            } else {
                                                resync_in_flight = Some(request);
                                            }
                                        }
                                    }
                                    Some(WsControl::ResyncFailed {
                                        generation: ctrl_generation,
                                        connection_id: ctrl_connection_id,
                                        resync_id: ctrl_resync_id,
                                        after_seq: ctrl_after_seq,
                                    }) if ctrl_generation == generation => {
                                        if let Some(request) = resync_in_flight.take() {
                                            if request.matches(
                                                ctrl_connection_id,
                                                ctrl_resync_id,
                                                ctrl_after_seq,
                                            ) {
                                                // Retry from a fresh connection. A dirty
                                                // request is retried by the initial fetch.
                                                break;
                                            }
                                            resync_in_flight = Some(request);
                                        }
                                    }
                                    Some(WsControl::Shutdown) | None => {
                                        let _ = write.send(Message::Close(None)).await;
                                        shutdown = true;
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                            msg = read.next() => {
                                let msg = match msg {
                                    Some(msg) => msg,
                                    None => break,
                                };
                                if client.current_generation() != generation {
                                    shutdown = true;
                                    break;
                                }
                                match msg {
                                    Ok(Message::Text(text)) => {
                                        match serde_json::from_str::<ServerEvent>(&text) {
                                            Ok(ServerEvent::LedgerEntry { entry }) => {
                                                let current = latest_seq.load(Ordering::SeqCst);
                                                let contiguous = current.checked_add(1).is_some_and(|next| {
                                                    entry.seq == next
                                                });
                                                if !contiguous {
                                                    if resync_in_flight.as_mut().is_some() {
                                                        // Coalesce while the current
                                                        // fetch is in flight, but never
                                                        // discard work that arrived after
                                                        // its snapshot request was sent.
                                                        resync_dirty = true;
                                                    } else {
                                                        let after_seq = current;
                                                        next_resync_id = next_resync_id.saturating_add(1);
                                                        let request = ResyncRequest {
                                                            connection_id,
                                                            resync_id: next_resync_id,
                                                            after_seq,
                                                        };
                                                        resync_in_flight = Some(request);
                                                        let _ = tx.send(WsNotification::NeedsResync {
                                                            generation,
                                                            connection_id: request.connection_id,
                                                            resync_id: request.resync_id,
                                                            after_seq,
                                                        });
                                                    }
                                                }
                                                // The reducer is authoritative. Forward
                                                // out-of-order entries so a later
                                                // predecessor can fill the hole, but do
                                                // not advance the shared cursor here.
                                                if tx.send(WsNotification::Event {
                                                    generation,
                                                    event: ServerEvent::LedgerEntry { entry },
                                                }).is_err() {
                                                    shutdown = true;
                                                    break;
                                                }
                                            }
                                            Ok(event) => {
                                                if tx.send(WsNotification::Event { generation, event }).is_err()
                                                {
                                                    shutdown = true;
                                                    break;
                                                }
                                            }
                                            Err(err) => {
                                                tracing::warn!(
                                                    error = %err,
                                                    generation,
                                                    "Malformed WebSocket frame; requesting resync",
                                                );
                                                if resync_in_flight.as_mut().is_some() {
                                                    resync_dirty = true;
                                                } else {
                                                    let after_seq = latest_seq.load(Ordering::SeqCst);
                                                    next_resync_id = next_resync_id.saturating_add(1);
                                                    let request = ResyncRequest {
                                                        connection_id,
                                                        resync_id: next_resync_id,
                                                        after_seq,
                                                    };
                                                    resync_in_flight = Some(request);
                                                    let _ = tx.send(WsNotification::NeedsResync {
                                                        generation,
                                                        connection_id: request.connection_id,
                                                        resync_id: request.resync_id,
                                                        after_seq,
                                                    });
                                                }
                                            }
                                        }
                                    }
                                    Ok(Message::Ping(data)) => {
                                        let _ = write.send(Message::Pong(data)).await;
                                    }
                                    Ok(Message::Close(_)) | Err(_) => break,
                                    Ok(_) => {}
                                }
                            }
                        }
                    }

                    if shutdown {
                        break;
                    }
                    let _ = tx.send(WsNotification::Disconnected {
                        generation,
                        reason: "socket closed".to_string(),
                    });
                }
                Err(err) => {
                    let _ = tx.send(WsNotification::Disconnected {
                        generation,
                        reason: err.to_string(),
                    });
                }
            }

            let delay_ms = (800_u64.saturating_mul(1_u64 << attempt.min(4))).min(15_000);
            attempt = attempt.saturating_add(1);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
                ctrl = ctrl_rx.recv() => {
                    if matches!(ctrl, Some(WsControl::Shutdown) | None) {
                        break;
                    }
                }
            }
        }
    })
}
