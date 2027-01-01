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
    Connected { reconnect: bool, generation: u64 },
    Disconnected { generation: u64, reason: String },
    Event { generation: u64, event: ServerEvent },
    NeedsResync { generation: u64, after_seq: u64 },
}

#[derive(Debug)]
pub enum WsControl {
    ClientActivity { state: String, surface: String },
    Shutdown,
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
                    let is_reconnect = attempt > 0;
                    attempt = 0;
                    let _ = tx.send(WsNotification::Connected {
                        reconnect: is_reconnect,
                        generation,
                    });
                    // Always resync on connect (closes the snapshot->socket gap) and reconnect.
                    let _ = tx.send(WsNotification::NeedsResync {
                        generation,
                        after_seq: latest_seq.load(Ordering::SeqCst),
                    });

                    let (mut write, mut read) = stream.split();
                    let mut shutdown = false;

                    loop {
                        tokio::select! {
                            ctrl = ctrl_rx.recv() => {
                                match ctrl {
                                    Some(WsControl::ClientActivity { state, surface }) => {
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
                                    Some(WsControl::Shutdown) | None => {
                                        let _ = write.send(Message::Close(None)).await;
                                        shutdown = true;
                                        break;
                                    }
                                }
                            }
                            msg = read.next() => {
                                match msg {
                                    Some(Ok(Message::Text(text))) => {
                                        if client.current_generation() != generation {
                                            shutdown = true;
                                            break;
                                        }
                                        if let Ok(event) = serde_json::from_str::<ServerEvent>(&text) {
                                            if let ServerEvent::LedgerEntry { ref entry } = event {
                                                latest_seq.fetch_max(entry.seq, Ordering::SeqCst);
                                            }
                                            if tx.send(WsNotification::Event { generation, event }).is_err() {
                                                shutdown = true;
                                                break;
                                            }
                                        }
                                    }
                                    Some(Ok(Message::Ping(data))) => {
                                        let _ = write.send(Message::Pong(data)).await;
                                    }
                                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                        break;
                                    }
                                    Some(Ok(_)) => {}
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
