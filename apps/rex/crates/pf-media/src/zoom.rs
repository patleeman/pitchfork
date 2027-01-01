//! Fullscreen visual zoom helpers and optional `tg` binary detection.

use std::path::PathBuf;

/// Finds `tg` on `PATH` (or via `TG_BIN`) without executing it.
pub fn detect_tg_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("TG_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join("tg");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[derive(Debug, Clone)]
pub enum ZoomTarget {
    DesignScreen {
        title: String,
        screen_title: String,
        subtitle: String,
        design_id: Option<String>,
        thumbnail_rev: Option<String>,
        image_bytes: Option<Vec<u8>>,
        html_preview: Option<String>,
    },
    Image {
        title: String,
        subtitle: String,
        image_bytes: Vec<u8>,
    },
    HtmlEmbed {
        title: String,
        html: String,
    },
}

impl ZoomTarget {
    pub fn title(&self) -> &str {
        match self {
            Self::DesignScreen { title, .. }
            | Self::Image { title, .. }
            | Self::HtmlEmbed { title, .. } => title,
        }
    }

    pub fn subtitle(&self) -> &str {
        match self {
            Self::DesignScreen { screen_title, .. } => screen_title,
            Self::Image { subtitle, .. } => subtitle,
            Self::HtmlEmbed { .. } => "HTML Preview",
        }
    }

    pub fn image_bytes(&self) -> Option<&[u8]> {
        match self {
            Self::DesignScreen { image_bytes, .. } => image_bytes.as_deref(),
            Self::Image { image_bytes, .. } => Some(image_bytes.as_slice()),
            Self::HtmlEmbed { .. } => None,
        }
    }

    pub fn html_content(&self) -> Option<&str> {
        match self {
            Self::DesignScreen { html_preview, .. } => html_preview.as_deref(),
            Self::Image { .. } => None,
            Self::HtmlEmbed { html, .. } => Some(html.as_str()),
        }
    }
}
