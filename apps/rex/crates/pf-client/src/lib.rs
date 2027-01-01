//! Async HTTP + WebSocket client for `fkd`.

pub mod discovery;
pub mod error;
pub mod http;
pub mod ws;

pub use discovery::{
    DaemonConfig, DaemonDiscoveryRecord, discover_daemon, discover_daemon_with_data_dir,
};
pub use error::ClientError;
pub use http::FkdClient;
pub use ws::{WsControl, WsNotification, spawn_ws_loop};
