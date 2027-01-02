//! Async HTTP + WebSocket client for `fkd`.

pub mod discovery;
pub mod error;
pub mod http;
pub mod ws;

pub use discovery::{
    DaemonConfig, DaemonDiscoveryRecord, DiscoveryEnv, discover_daemon,
    discover_daemon_with_data_dir, discover_daemon_with_server, discover_daemon_with_server_in,
    find_fk_binary, is_default_local_launch, is_loopback_url, load_server_store,
};
pub use error::ClientError;
pub use http::FkdClient;
pub use ws::{WsControl, WsNotification, spawn_ws_loop};
