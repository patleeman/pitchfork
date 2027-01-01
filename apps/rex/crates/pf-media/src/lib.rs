//! Terminal graphics capability probing, bounded LRU placement cache,
//! pure-Rust PNG/JPEG decode + resize, fullscreen zoom helpers, and
//! `tgk-protocol` Kitty graphics / Unicode placeholder encoding.

#![forbid(unsafe_code)]

pub mod backend;
pub mod cache;
pub mod decode;
pub mod probe;
pub mod zoom;

pub use backend::{CellPlacement, MediaBackend, MediaError, ProtocolMediaBackend, TextOnlyBackend};
pub use cache::{CachedPlacement, DEFAULT_MEDIA_BUDGET_BYTES, MediaCache, MediaCacheStats};
pub use decode::{
    DEFAULT_CELL_HEIGHT_PX, DEFAULT_CELL_WIDTH_PX, DecodedImage, decode_and_fit, fit_cells,
    generate_demo_thumbnail_png,
};
pub use probe::{GraphicsMode, MediaCapability, probe_terminal};
pub use zoom::{ZoomTarget, detect_tg_binary};
