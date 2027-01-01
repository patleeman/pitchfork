//! Keyboard-driven Server Switcher modal (`Ctrl+S` / `/servers`): view saved
//! profiles with an active indicator, switch with Enter, add a server (name,
//! URL, optional masked token), or remove one. Renders at 46 columns and up.

use pf_core::servers::{ServerStore, auth_source_label, is_loopback_url};
use pf_core::state::AppState;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ServerFormMode {
    #[default]
    List,
    Add,
    ConfirmRemove,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ServerFormField {
    #[default]
    Name,
    Url,
    Token,
}

#[derive(Debug, Clone, Default)]
pub struct ServerSwitcherUiState {
    pub open: bool,
    pub selected: usize,
    pub mode: ServerFormMode,
    pub field: ServerFormField,
    pub name: String,
    pub url: String,
    /// Masked in the modal; only the profile is ever persisted.
    pub token: String,
    /// Profile id/name targeted by `ConfirmRemove`.
    pub target: Option<String>,
    /// Inline hint or error line (never a toast for form validation).
    pub status: Option<String>,
}

impl ServerSwitcherUiState {
    pub fn open_on_active(&mut self, store: &ServerStore) {
        self.open = true;
        self.mode = ServerFormMode::List;
        self.target = None;
        self.status = None;
        self.selected = store
            .active_index()
            .unwrap_or(0)
            .min(store.servers.len().saturating_sub(1));
        self.field = ServerFormField::Name;
    }

    pub fn close(&mut self) {
        self.open = false;
        self.mode = ServerFormMode::List;
        self.target = None;
        self.status = None;
        self.name.clear();
        self.url.clear();
        self.token.clear();
        self.field = ServerFormField::Name;
    }

    pub fn begin_add(&mut self) {
        self.mode = ServerFormMode::Add;
        self.field = ServerFormField::Name;
        self.name.clear();
        self.url.clear();
        self.token.clear();
        self.status = None;
    }

    pub fn begin_remove(&mut self, target: String) {
        self.mode = ServerFormMode::ConfirmRemove;
        self.target = Some(target);
        self.status = None;
    }

    fn active_field_text(&mut self) -> &mut String {
        match self.field {
            ServerFormField::Name => &mut self.name,
            ServerFormField::Url => &mut self.url,
            ServerFormField::Token => &mut self.token,
        }
    }

    pub fn field_backspace(&mut self) {
        self.active_field_text().pop();
    }

    pub fn field_push(&mut self, c: char) {
        self.active_field_text().push(c);
    }

    pub fn field_next(&mut self) {
        self.field = match self.field {
            ServerFormField::Name => ServerFormField::Url,
            ServerFormField::Url => ServerFormField::Token,
            ServerFormField::Token => ServerFormField::Name,
        };
    }

    pub fn field_prev(&mut self) {
        self.field = match self.field {
            ServerFormField::Name => ServerFormField::Token,
            ServerFormField::Url => ServerFormField::Name,
            ServerFormField::Token => ServerFormField::Url,
        };
    }
}

/// Subtle header/status badge for the active server (multiple profiles or a
/// remote connection). Returns `None` for the single local default daemon.
pub fn active_server_badge(state: &AppState, store: &ServerStore) -> Option<String> {
    let multiple = store.servers.len() > 1;
    let remote = !is_loopback_url(&state.base_url);
    if !multiple && !remote {
        return None;
    }
    let name = store
        .active_profile()
        .map(|p| p.display_name())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| state.host_label.clone());
    Some(name)
}

pub fn render_server_switcher(
    frame: &mut Frame,
    full_area: Rect,
    ui: &ServerSwitcherUiState,
    store: &ServerStore,
    theme: &Theme,
) {
    let status_extra: u16 = if ui.status.is_some() { 2 } else { 0 };
    let list_height: u16 = match ui.mode {
        ServerFormMode::List => (4 + 2 * store.servers.len().max(1)) as u16 + status_extra,
        ServerFormMode::Add => 8 + status_extra,
        ServerFormMode::ConfirmRemove => 7 + status_extra,
    };
    let w = full_area.width.clamp(38, 64).min(full_area.width);
    let h = list_height.min(full_area.height);
    let x = full_area.x + full_area.width.saturating_sub(w) / 2;
    let y = full_area.y + full_area.height.saturating_sub(h) / 2;
    let rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, rect);
    let title = match ui.mode {
        ServerFormMode::List => " Servers ",
        ServerFormMode::Add => " Add Server ",
        ServerFormMode::ConfirmRemove => " Remove Server ",
    };
    let block = Block::default()
        .title(format!("{title}(Ctrl+S close)"))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);
    if inner.width < 36 || inner.height < 4 {
        return;
    }
    let content = Rect::new(
        inner.x + 1,
        inner.y,
        inner.width.saturating_sub(2),
        inner.height,
    );
    let w = content.width as usize;

    let mut lines: Vec<Line> = Vec::new();
    match ui.mode {
        ServerFormMode::List => {
            if store.servers.is_empty() {
                lines.push(Line::from(Span::styled(
                    " No saved servers yet.",
                    Style::default().fg(theme.muted),
                )));
            }
            for (idx, profile) in store.servers.iter().enumerate() {
                let selected = idx == ui.selected;
                let bg = if selected {
                    theme.active_bg
                } else {
                    theme.surface
                };
                let marker = if selected { "▸ " } else { "  " };
                let active = store
                    .active
                    .as_deref()
                    .is_some_and(|id| id == profile.id.as_str());
                let dot = if active { "●" } else { "○" };
                let dot_color = if active { theme.success } else { theme.subtle };
                let active_tag = if active { " active" } else { "" };
                let prefix_len = 4; // "{marker}{dot} "
                let name_budget = w.saturating_sub(prefix_len + active_tag.len() + 2).max(4);
                let name = truncate_to_width(&profile.display_name(), name_budget);
                let used = prefix_len + name.width() + active_tag.len();
                let auth_budget = w.saturating_sub(used + 2);
                let auth = if auth_budget >= 6 {
                    format!(
                        "  {}",
                        truncate_to_width(&auth_source_label(profile), auth_budget)
                    )
                } else {
                    String::new()
                };
                let row_used = used + auth.width();
                let row_pad = " ".repeat(w.saturating_sub(row_used));
                lines.push(Line::from(vec![
                    Span::styled(
                        format!("{marker}{dot} "),
                        Style::default().fg(dot_color).bg(bg),
                    ),
                    Span::styled(
                        name,
                        Style::default()
                            .fg(if selected { theme.heading } else { theme.text })
                            .bg(bg)
                            .add_modifier(if selected {
                                Modifier::BOLD
                            } else {
                                Modifier::empty()
                            }),
                    ),
                    Span::styled(active_tag, Style::default().fg(theme.success).bg(bg)),
                    Span::styled(auth, Style::default().fg(theme.subtle).bg(bg)),
                    Span::styled(row_pad, Style::default().bg(bg)),
                ]));
                let url_text = truncate_to_width(&profile.normalized_url(), w.saturating_sub(4));
                let url_pad = " ".repeat(w.saturating_sub(4 + url_text.width()));
                lines.push(Line::from(vec![
                    Span::styled("    ", Style::default().bg(bg)),
                    Span::styled(url_text, Style::default().fg(theme.muted).bg(bg)),
                    Span::styled(url_pad, Style::default().bg(bg)),
                ]));
            }
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                truncate_to_width("j/k move · Enter switch · a add · d remove", w),
                Style::default().fg(theme.info),
            )));
        }
        ServerFormMode::Add => {
            for (field, label, value) in [
                (ServerFormField::Name, "Name:  ", &ui.name),
                (ServerFormField::Url, "URL:   ", &ui.url),
                (ServerFormField::Token, "Token: ", &ui.token),
            ] {
                let active = ui.field == field;
                let mut text = value.clone();
                if field == ServerFormField::Token {
                    text = "•".repeat(text.chars().count());
                }
                if active {
                    text.push('▌');
                }
                if text.trim().is_empty() && !active {
                    text = if field == ServerFormField::Token {
                        "optional".to_string()
                    } else {
                        "required".to_string()
                    };
                }
                lines.push(Line::from(vec![
                    Span::styled(label, Style::default().fg(theme.muted)),
                    Span::styled(
                        truncate_to_width(&text, w.saturating_sub(label.chars().count())),
                        Style::default().fg(if active { theme.heading } else { theme.text }),
                    ),
                ]));
            }
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                "Tab field · Enter save · Esc back",
                Style::default().fg(theme.info),
            )));
        }
        ServerFormMode::ConfirmRemove => {
            lines.push(Line::from(Span::styled(
                format!(
                    "Remove saved server `{}`?",
                    ui.target.as_deref().unwrap_or("")
                ),
                Style::default().fg(theme.heading),
            )));
            lines.push(Line::from(Span::styled(
                "Its URL and token reference are deleted from",
                Style::default().fg(theme.muted),
            )));
            lines.push(Line::from(Span::styled(
                "the shared servers.json file.",
                Style::default().fg(theme.muted),
            )));
            lines.push(Line::from(""));
            lines.push(Line::from(Span::styled(
                "[y] remove · [n/Esc] cancel",
                Style::default().fg(theme.info),
            )));
        }
    }

    if let Some(status) = ui.status.as_deref() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            truncate_to_width(status, w),
            Style::default().fg(theme.warning),
        )));
    }

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), content);
}
