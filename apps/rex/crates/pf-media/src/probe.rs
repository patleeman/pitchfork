//! Terminal graphics capability probe for Rex, Kitty, Ghostty, WezTerm, SSH, and `tmux`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphicsMode {
    KittyShm,
    KittyInline,
    UnicodePlaceholder,
    TextOnly,
}

impl GraphicsMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::KittyShm => "Kitty graphics (local)",
            Self::KittyInline => "Kitty graphics (inline)",
            Self::UnicodePlaceholder => "Unicode placeholders (tmux)",
            Self::TextOnly => "Text-only fallback",
        }
    }

    pub fn supports_pixels(self) -> bool {
        !matches!(self, Self::TextOnly)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaCapability {
    pub mode: GraphicsMode,
    pub terminal: String,
    pub in_tmux: bool,
    pub over_ssh: bool,
    pub tmux_passthrough_hint: Option<String>,
}

/// Probes environment variables without blocking or writing escape sequences.
pub fn probe_terminal() -> MediaCapability {
    let term_program = std::env::var("TERM_PROGRAM").unwrap_or_default();
    let term = std::env::var("TERM").unwrap_or_default();
    let in_tmux = std::env::var_os("TMUX").is_some();
    let over_ssh = std::env::var_os("SSH_CONNECTION").is_some()
        || std::env::var_os("SSH_TTY").is_some()
        || std::env::var_os("SSH_CLIENT").is_some();
    let is_rex =
        std::env::var_os("REX_SERVER").is_some() || term_program.eq_ignore_ascii_case("rex");
    let is_kitty = std::env::var_os("KITTY_WINDOW_ID").is_some()
        || term.contains("kitty")
        || term_program.eq_ignore_ascii_case("kitty");
    let is_ghostty = term_program.eq_ignore_ascii_case("ghostty")
        || std::env::var_os("GHOSTTY_RESOURCES_DIR").is_some();
    let is_wezterm = term_program.eq_ignore_ascii_case("wezterm");
    let forced_text = std::env::var("FK_REX_MEDIA")
        .map(|v| v.eq_ignore_ascii_case("off") || v == "0" || v.eq_ignore_ascii_case("text"))
        .unwrap_or(false);

    let terminal = if is_rex {
        "Rex".to_string()
    } else if is_kitty {
        "Kitty".to_string()
    } else if is_ghostty {
        "Ghostty".to_string()
    } else if is_wezterm {
        "WezTerm".to_string()
    } else if !term_program.is_empty() {
        term_program
    } else if !term.is_empty() {
        term
    } else {
        "unknown".to_string()
    };

    if forced_text {
        return MediaCapability {
            mode: GraphicsMode::TextOnly,
            terminal,
            in_tmux,
            over_ssh,
            tmux_passthrough_hint: None,
        };
    }

    let kitty_capable = is_rex || is_kitty || is_ghostty || is_wezterm;

    if in_tmux {
        let hint = Some("set -g allow-passthrough on".to_string());
        let mode = if kitty_capable {
            GraphicsMode::UnicodePlaceholder
        } else {
            GraphicsMode::TextOnly
        };
        return MediaCapability {
            mode,
            terminal,
            in_tmux,
            over_ssh,
            tmux_passthrough_hint: hint,
        };
    }

    let mode = if kitty_capable && over_ssh {
        GraphicsMode::KittyInline
    } else if kitty_capable {
        GraphicsMode::KittyShm
    } else {
        GraphicsMode::TextOnly
    };

    MediaCapability {
        mode,
        terminal,
        in_tmux,
        over_ssh,
        tmux_passthrough_hint: None,
    }
}
