//! Terminal UI for Extension System v2:
//! - Tier-A declarative views (`list_detail`, `table`, `markdown`, `kv`) with
//!   narrow-safe layout (`46x24`, `80x24`, `120x36`),
//! - Action key hints, confirmation modal, and inline form modal (including
//!   `allow_custom` select fields and masked `secret` fields),
//! - Full fail-closed Permission & Capability Review Card (`SHA-256`, risk badges,
//!   escalation warning, hook circuit-breaker status),
//! - Declarative `configSchema` settings editor modal, and
//! - Graceful `fallbackViewId` notice for Tier-B web panels and Tier-C `ui:frontend`.

use std::collections::HashMap;

use pf_core::{
    AppState, ExtensionConfigField, ExtensionConfigFieldKind, ExtensionManifest,
    ExtensionViewActionDef, ExtensionViewPayload, format_extension_review_card,
    sanitize_terminal_text, validate_config_field,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Clone)]
pub struct ExtensionPendingConfirm {
    pub ext_id: String,
    pub view_id: String,
    pub action: ExtensionViewActionDef,
    pub item_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ExtensionActionFormState {
    pub ext_id: String,
    pub view_id: String,
    pub action: ExtensionViewActionDef,
    pub item_id: Option<String>,
    pub field_idx: usize,
    pub values: HashMap<String, String>,
    pub custom_mode: HashMap<String, bool>,
    pub error: Option<String>,
}

impl ExtensionActionFormState {
    pub fn open(
        ext_id: String,
        view_id: String,
        action: ExtensionViewActionDef,
        item_id: Option<String>,
    ) -> Self {
        let mut values = HashMap::new();
        let mut custom_mode = HashMap::new();
        for f in &action.fields {
            if f.kind == "boolean" {
                let b = f
                    .default_value
                    .as_ref()
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                values.insert(f.name.clone(), if b { "true" } else { "false" }.to_string());
            } else if let Some(s) = f.default_value.as_ref().and_then(|v| v.as_str()) {
                values.insert(f.name.clone(), s.to_string());
                if f.kind == "select" && f.allow_custom {
                    let known = f.resolved_choices().iter().any(|c| c.value == s);
                    if !known {
                        custom_mode.insert(f.name.clone(), true);
                    }
                }
            } else if let Some(n) = f.default_value.as_ref().and_then(|v| v.as_f64()) {
                values.insert(f.name.clone(), n.to_string());
            } else if f.kind == "select"
                && let Some(first) = f.resolved_choices().first()
            {
                values.insert(f.name.clone(), first.value.clone());
            }
        }
        Self {
            ext_id,
            view_id,
            action,
            item_id,
            field_idx: 0,
            values,
            custom_mode,
            error: None,
        }
    }

    pub fn build_payload(&mut self) -> Result<serde_json::Value, String> {
        let mut map = self.action.payload.clone().unwrap_or_default();
        if let Some(ref item_id) = self.item_id {
            map.insert("itemId".to_string(), serde_json::json!(item_id));
        }
        for f in &self.action.fields {
            let raw = self.values.get(&f.name).cloned().unwrap_or_default();
            if f.kind == "boolean" {
                map.insert(f.name.clone(), serde_json::json!(raw == "true"));
                continue;
            }
            let trimmed = raw.trim();
            if f.required && trimmed.is_empty() {
                let msg = format!("{} is required.", sanitize_terminal_text(&f.label));
                self.error = Some(msg.clone());
                return Err(msg);
            }
            if f.kind == "number" && !trimmed.is_empty() {
                let num = match trimmed.parse::<f64>() {
                    Ok(n) if n.is_finite() => n,
                    _ => {
                        let msg = format!(
                            "{} must be a finite number.",
                            sanitize_terminal_text(&f.label)
                        );
                        self.error = Some(msg.clone());
                        return Err(msg);
                    }
                };
                map.insert(f.name.clone(), serde_json::json!(num));
            } else if f.kind == "select" && !f.allow_custom && !raw.is_empty() {
                let choices = f.resolved_choices();
                if !choices.is_empty() && !choices.iter().any(|c| c.value == raw) {
                    let msg = format!(
                        "Choose a valid option for {}.",
                        sanitize_terminal_text(&f.label)
                    );
                    self.error = Some(msg.clone());
                    return Err(msg);
                }
                map.insert(f.name.clone(), serde_json::json!(raw));
            } else if !raw.is_empty() {
                map.insert(f.name.clone(), serde_json::json!(raw));
            }
        }
        self.error = None;
        Ok(serde_json::Value::Object(map))
    }
}

#[derive(Debug, Clone)]
pub struct ExtensionSettingsModalState {
    pub ext_id: String,
    pub fields: Vec<ExtensionConfigField>,
    pub field_idx: usize,
    pub drafts: HashMap<String, String>,
    pub error: Option<String>,
}

impl ExtensionSettingsModalState {
    pub fn open(
        ext: &ExtensionManifest,
        existing: Option<&serde_json::Map<String, serde_json::Value>>,
    ) -> Self {
        let fields = ext.settings_fields();
        let mut drafts = HashMap::new();
        for f in &fields {
            let val = existing
                .and_then(|m| m.get(&f.key))
                .or(f.default_value.as_ref());
            match f.kind {
                ExtensionConfigFieldKind::Secret => {
                    drafts.insert(f.key.clone(), String::new());
                }
                ExtensionConfigFieldKind::Boolean => {
                    let b = val.and_then(|v| v.as_bool()).unwrap_or(false);
                    drafts.insert(f.key.clone(), if b { "true" } else { "false" }.to_string());
                }
                ExtensionConfigFieldKind::Integer | ExtensionConfigFieldKind::Number => {
                    let text = val
                        .and_then(|v| {
                            v.as_i64()
                                .map(|n| n.to_string())
                                .or_else(|| v.as_f64().map(|n| n.to_string()))
                                .or_else(|| v.as_str().map(ToString::to_string))
                        })
                        .unwrap_or_default();
                    drafts.insert(f.key.clone(), text);
                }
                ExtensionConfigFieldKind::Select => {
                    let text = val
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string)
                        .or_else(|| f.enum_values.first().cloned())
                        .unwrap_or_default();
                    drafts.insert(f.key.clone(), text);
                }
                ExtensionConfigFieldKind::String => {
                    let text = val
                        .and_then(|v| v.as_str())
                        .map(ToString::to_string)
                        .unwrap_or_default();
                    drafts.insert(f.key.clone(), text);
                }
            }
        }
        Self {
            ext_id: ext.id.clone(),
            fields,
            field_idx: 0,
            drafts,
            error: None,
        }
    }

    pub fn build_patch(&mut self) -> Result<serde_json::Value, String> {
        let mut obj = serde_json::Map::new();
        for f in &self.fields {
            let raw = self.drafts.get(&f.key).cloned().unwrap_or_default();
            if f.kind == ExtensionConfigFieldKind::Boolean {
                obj.insert(f.key.clone(), serde_json::json!(raw == "true"));
                continue;
            }
            if f.kind == ExtensionConfigFieldKind::Secret && raw.is_empty() {
                continue;
            }
            if let Some(err) = validate_config_field(f, &raw) {
                self.error = Some(err.clone());
                return Err(err);
            }
            match f.kind {
                ExtensionConfigFieldKind::Integer => {
                    if let Ok(n) = raw.trim().parse::<i64>() {
                        obj.insert(f.key.clone(), serde_json::json!(n));
                    }
                }
                ExtensionConfigFieldKind::Number => {
                    if let Ok(n) = raw.trim().parse::<f64>() {
                        obj.insert(f.key.clone(), serde_json::json!(n));
                    }
                }
                _ => {
                    obj.insert(f.key.clone(), serde_json::json!(raw));
                }
            }
        }
        self.error = None;
        Ok(serde_json::json!({ "extensions": { self.ext_id.clone(): obj } }))
    }
}

#[derive(Debug, Default, Clone)]
pub struct ExtensionUiState {
    pub selected_ext: usize,
    pub selected_item: usize,
    pub scroll: usize,
    pub review_ext_id: Option<String>,
    pub settings_modal: Option<ExtensionSettingsModalState>,
    pub pending_confirm: Option<ExtensionPendingConfirm>,
    pub pending_form: Option<ExtensionActionFormState>,
    pub pending_delete_ext_id: Option<String>,
}

impl ExtensionUiState {
    pub fn clamp_selection(&mut self, state: &AppState) {
        if state.extensions.is_empty() {
            self.selected_ext = 0;
        } else {
            self.selected_ext = self.selected_ext.min(state.extensions.len() - 1);
        }
        if let Some(payload) = &state.extension_view_payload {
            if payload.items.is_empty() {
                self.selected_item = 0;
            } else {
                self.selected_item = self.selected_item.min(payload.items.len() - 1);
            }
        } else {
            self.selected_item = 0;
        }
    }

    pub fn active_extension<'a>(&self, state: &'a AppState) -> Option<&'a ExtensionManifest> {
        state.extensions.get(self.selected_ext)
    }

    pub fn has_modal(&self) -> bool {
        self.review_ext_id.is_some()
            || self.settings_modal.is_some()
            || self.pending_confirm.is_some()
            || self.pending_form.is_some()
            || self.pending_delete_ext_id.is_some()
    }
}

pub fn render_extension_view(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &ExtensionUiState,
    theme: &Theme,
) {
    let (ext_id, view_id) = state
        .active_extension_view
        .clone()
        .unwrap_or_else(|| ("extension".to_string(), "view".to_string()));
    let owner = state.extensions.iter().find(|e| e.id == ext_id);
    let title = state
        .extension_view_payload
        .as_ref()
        .map(|p| sanitize_terminal_text(&p.title))
        .unwrap_or_else(|| {
            format!(
                "{}/{}",
                sanitize_terminal_text(&ext_id),
                sanitize_terminal_text(&view_id)
            )
        });

    let block = Block::default()
        .title(format!(" {title} "))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 12 || inner.height < 4 {
        return;
    }

    let mut header_lines: Vec<Line> = Vec::new();
    if let Some(ext) = owner {
        if ext.has_tripped_hook_breaker() {
            let count = ext
                .hook_health
                .as_ref()
                .map(|h| h.consecutive_failures)
                .unwrap_or(0);
            header_lines.push(Line::from(Span::styled(
                truncate_to_width(
                    &format!("! Hook breaker tripped ({count} errors) · [R] reload"),
                    inner.width as usize,
                ),
                Style::default()
                    .fg(theme.warning)
                    .add_modifier(Modifier::BOLD),
            )));
        }
        if ext.is_tier_c_frontend() {
            header_lines.push(Line::from(Span::styled(
                truncate_to_width(
                    "Desktop-only UI (ui:frontend) · showing Tier-A fallback",
                    inner.width as usize,
                ),
                Style::default().fg(theme.warning),
            )));
        } else if ext.has_tier_b_panel() {
            header_lines.push(Line::from(Span::styled(
                truncate_to_width(
                    "Sandboxed web panel · showing Tier-A fallback in terminal",
                    inner.width as usize,
                ),
                Style::default().fg(theme.muted),
            )));
        }
    }

    if let Some(payload) = &state.extension_view_payload
        && let Some(summary) = &payload.summary
        && !summary.is_empty()
    {
        header_lines.push(Line::from(Span::styled(
            truncate_to_width(&sanitize_terminal_text(summary), inner.width as usize),
            Style::default().fg(theme.muted),
        )));
    }

    if let Some(payload) = &state.extension_view_payload
        && !payload.global_actions.is_empty()
    {
        let hints = format_action_hints(&payload.global_actions);
        header_lines.push(Line::from(Span::styled(
            truncate_to_width(&hints, inner.width as usize),
            Style::default().fg(theme.accent),
        )));
    }

    let footer_h = 1u16;
    let header_h = (header_lines.len() as u16).min(inner.height.saturating_sub(2));
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(header_h),
            Constraint::Min(1),
            Constraint::Length(footer_h),
        ])
        .split(inner);

    if header_h > 0 {
        frame.render_widget(Paragraph::new(header_lines), chunks[0]);
    }

    if let Some(err) = &state.extension_view_error {
        let p = Paragraph::new(sanitize_terminal_text(err))
            .style(Style::default().fg(theme.danger))
            .wrap(Wrap { trim: true });
        frame.render_widget(p, chunks[1]);
    } else if let Some(payload) = &state.extension_view_payload {
        match payload.kind.as_str() {
            "kv" => render_kv_body(frame, chunks[1], payload, ui.scroll, theme),
            "table" => render_table_body(frame, chunks[1], payload, ui.scroll, theme),
            "markdown" => render_markdown_body(frame, chunks[1], payload, ui.scroll, theme),
            _ => render_list_detail_body(frame, chunks[1], payload, ui.selected_item, theme),
        }
    } else {
        let p = Paragraph::new("Loading extension view…").style(Style::default().fg(theme.muted));
        frame.render_widget(p, chunks[1]);
    }

    let footer = truncate_to_width(
        "[j/k] Select  [Enter] Action  [r] Refresh  [Esc] Back",
        inner.width as usize,
    );
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            footer,
            Style::default().fg(theme.subtle),
        ))),
        chunks[2],
    );
}

fn format_action_hints(actions: &[ExtensionViewActionDef]) -> String {
    actions
        .iter()
        .map(|a| {
            let label = sanitize_terminal_text(&a.label);
            match a.key.as_deref().filter(|k| !k.is_empty()) {
                Some(k) => format!("[{}] {label}", sanitize_terminal_text(k)),
                None => label,
            }
        })
        .collect::<Vec<_>>()
        .join("  ")
}

fn render_kv_body(
    frame: &mut Frame,
    area: Rect,
    payload: &ExtensionViewPayload,
    scroll: usize,
    theme: &Theme,
) {
    let w = area.width as usize;
    let lines: Vec<Line> = if payload.entries.is_empty() {
        vec![Line::from(Span::styled(
            "No entries reported.",
            Style::default().fg(theme.muted),
        ))]
    } else {
        let key_w = payload
            .entries
            .iter()
            .map(|e| sanitize_terminal_text(&e.key).len())
            .max()
            .unwrap_or(8)
            .clamp(6, (w / 2).max(6));
        payload
            .entries
            .iter()
            .skip(scroll)
            .map(|e| {
                let k = truncate_to_width(&sanitize_terminal_text(&e.key), key_w);
                let v = truncate_to_width(
                    &sanitize_terminal_text(&e.value),
                    w.saturating_sub(key_w + 3),
                );
                Line::from(vec![
                    Span::styled(format!("{k:<key_w$}  "), Style::default().fg(theme.muted)),
                    Span::styled(v, Style::default().fg(theme.heading)),
                ])
            })
            .collect()
    };
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_table_body(
    frame: &mut Frame,
    area: Rect,
    payload: &ExtensionViewPayload,
    scroll: usize,
    theme: &Theme,
) {
    let cols = payload.columns.len().max(1);
    let col_w = (area.width as usize / cols).max(6);
    let mut lines: Vec<Line> = Vec::new();
    let header_spans: Vec<Span> = payload
        .columns
        .iter()
        .map(|c| {
            let txt = truncate_to_width(&sanitize_terminal_text(c), col_w.saturating_sub(1));
            Span::styled(
                format!("{txt:<col_w$}"),
                Style::default()
                    .fg(theme.heading)
                    .add_modifier(Modifier::BOLD),
            )
        })
        .collect();
    lines.push(Line::from(header_spans));
    lines.push(Line::from(Span::styled(
        "─".repeat(area.width as usize),
        Style::default().fg(theme.border),
    )));
    for row in payload.rows.iter().skip(scroll) {
        let spans: Vec<Span> = (0..payload.columns.len())
            .map(|idx| {
                let raw = row.get(idx).map(String::as_str).unwrap_or("");
                let txt = truncate_to_width(&sanitize_terminal_text(raw), col_w.saturating_sub(1));
                Span::styled(format!("{txt:<col_w$}"), Style::default().fg(theme.text))
            })
            .collect();
        lines.push(Line::from(spans));
    }
    frame.render_widget(Paragraph::new(lines), area);
}

fn render_markdown_body(
    frame: &mut Frame,
    area: Rect,
    payload: &ExtensionViewPayload,
    scroll: usize,
    theme: &Theme,
) {
    let text = sanitize_terminal_text(payload.markdown.as_deref().unwrap_or(""));
    let p = Paragraph::new(text)
        .style(Style::default().fg(theme.text))
        .wrap(Wrap { trim: false })
        .scroll((scroll as u16, 0));
    frame.render_widget(p, area);
}

fn render_list_detail_body(
    frame: &mut Frame,
    area: Rect,
    payload: &ExtensionViewPayload,
    selected: usize,
    theme: &Theme,
) {
    if payload.items.is_empty() {
        let msg = sanitize_terminal_text(
            payload
                .empty_message
                .as_deref()
                .unwrap_or("Nothing to display yet."),
        );
        frame.render_widget(
            Paragraph::new(msg).style(Style::default().fg(theme.muted)),
            area,
        );
        return;
    }

    let split_side_by_side = area.width >= 72;
    let panes = if split_side_by_side {
        Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(44), Constraint::Percentage(56)])
            .split(area)
    } else {
        Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(3), Constraint::Min(4)])
            .split(area)
    };

    let list_lines: Vec<Line> = payload
        .items
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let is_sel = i == selected;
            let prefix = if is_sel { "▸ " } else { "  " };
            let badge = item
                .badge
                .as_deref()
                .map(|b| format!(" [{}]", sanitize_terminal_text(b)))
                .unwrap_or_default();
            let text = truncate_to_width(
                &format!("{prefix}{}{badge}", sanitize_terminal_text(&item.label)),
                panes[0].width as usize,
            );
            let style = if is_sel {
                Style::default()
                    .fg(theme.accent)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(theme.text)
            };
            Line::from(Span::styled(text, style))
        })
        .collect();
    frame.render_widget(Paragraph::new(list_lines), panes[0]);

    if let Some(item) = payload.items.get(selected) {
        let mut detail_lines = Vec::new();
        detail_lines.push(Line::from(Span::styled(
            sanitize_terminal_text(&item.label),
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        )));
        if let Some(desc) = &item.description {
            detail_lines.push(Line::from(Span::styled(
                sanitize_terminal_text(desc),
                Style::default().fg(theme.muted),
            )));
        }
        if let Some(md) = &item.detail_markdown {
            detail_lines.push(Line::from(""));
            detail_lines.push(Line::from(Span::styled(
                sanitize_terminal_text(md),
                Style::default().fg(theme.text),
            )));
        }
        if !item.actions.is_empty() {
            detail_lines.push(Line::from(""));
            detail_lines.push(Line::from(Span::styled(
                format_action_hints(&item.actions),
                Style::default().fg(theme.accent),
            )));
        }
        let detail_block = if split_side_by_side {
            Block::default()
                .borders(Borders::LEFT)
                .border_style(Style::default().fg(theme.border))
        } else {
            Block::default()
                .borders(Borders::TOP)
                .border_style(Style::default().fg(theme.border))
        };
        frame.render_widget(
            Paragraph::new(detail_lines)
                .block(detail_block)
                .wrap(Wrap { trim: true }),
            panes[1],
        );
    }
}

pub fn render_extension_review_modal(
    frame: &mut Frame,
    area: Rect,
    ext: &ExtensionManifest,
    theme: &Theme,
) {
    let modal = centered_rect(area, 82, 80);
    frame.render_widget(Clear, modal);
    let block = Block::default()
        .title(" Extension Permission Review ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.warning))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(modal);
    frame.render_widget(block, modal);

    let mut lines: Vec<Line> = format_extension_review_card(ext)
        .into_iter()
        .map(|l| {
            let style = if l.contains("HIGH RISK")
                || l.starts_with("Warning:")
                || l.starts_with("Escalation")
                || l.starts_with("Hook breaker")
            {
                Style::default()
                    .fg(theme.warning)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(theme.text)
            };
            Line::from(Span::styled(l, style))
        })
        .collect();
    lines.push(Line::from(""));
    let hint = if ext.needs_approval() {
        "[a] Approve & Trust Hash   [Esc] Deny / Keep Paused"
    } else {
        "[Esc] Close"
    };
    lines.push(Line::from(Span::styled(
        hint,
        Style::default().fg(theme.accent),
    )));
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

pub fn render_extension_settings_modal(
    frame: &mut Frame,
    area: Rect,
    modal_state: &ExtensionSettingsModalState,
    theme: &Theme,
) {
    let modal = centered_rect(area, 78, 76);
    frame.render_widget(Clear, modal);
    let block = Block::default()
        .title(format!(
            " Settings: {} ",
            sanitize_terminal_text(&modal_state.ext_id)
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(modal);
    frame.render_widget(block, modal);

    let mut lines = Vec::new();
    for (idx, field) in modal_state.fields.iter().enumerate() {
        let is_sel = idx == modal_state.field_idx;
        let raw = modal_state
            .drafts
            .get(&field.key)
            .map(String::as_str)
            .unwrap_or("");
        let display = if field.kind == ExtensionConfigFieldKind::Secret {
            if raw.is_empty() {
                "(unchanged)".to_string()
            } else {
                "*".repeat(raw.len().min(12))
            }
        } else {
            sanitize_terminal_text(raw)
        };
        let marker = if is_sel { "▸ " } else { "  " };
        let req = if field.required { " *" } else { "" };
        lines.push(Line::from(vec![
            Span::styled(
                format!("{marker}{}{req}: ", sanitize_terminal_text(&field.title)),
                if is_sel {
                    Style::default()
                        .fg(theme.accent)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(theme.muted)
                },
            ),
            Span::styled(display, Style::default().fg(theme.heading)),
        ]));
    }
    if let Some(err) = &modal_state.error {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            sanitize_terminal_text(err),
            Style::default().fg(theme.danger),
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "[Tab] Next  [Space] Toggle/Cycle  [Ctrl+S] Save  [Esc] Cancel",
        Style::default().fg(theme.subtle),
    )));
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: true }), inner);
}

pub fn render_extension_action_form_modal(
    frame: &mut Frame,
    area: Rect,
    form: &ExtensionActionFormState,
    theme: &Theme,
) {
    let modal = centered_rect(area, 78, 76);
    frame.render_widget(Clear, modal);
    let block = Block::default()
        .title(format!(" {} ", sanitize_terminal_text(&form.action.label)))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(modal);
    frame.render_widget(block, modal);

    let mut lines = Vec::new();
    for (idx, field) in form.action.fields.iter().enumerate() {
        let is_sel = idx == form.field_idx;
        let raw = form
            .values
            .get(&field.name)
            .map(String::as_str)
            .unwrap_or("");
        let is_custom = form.custom_mode.get(&field.name).copied().unwrap_or(false);
        let display = if field.kind == "secret" {
            "*".repeat(raw.len().min(12))
        } else if field.kind == "select" && field.allow_custom && is_custom {
            format!("{} (custom)", sanitize_terminal_text(raw))
        } else {
            sanitize_terminal_text(raw)
        };
        let marker = if is_sel { "▸ " } else { "  " };
        let req = if field.required { " *" } else { "" };
        lines.push(Line::from(vec![
            Span::styled(
                format!("{marker}{}{req}: ", sanitize_terminal_text(&field.label)),
                if is_sel {
                    Style::default()
                        .fg(theme.accent)
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(theme.muted)
                },
            ),
            Span::styled(display, Style::default().fg(theme.heading)),
        ]));
    }
    if let Some(err) = &form.error {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(
            sanitize_terminal_text(err),
            Style::default().fg(theme.danger),
        )));
    }
    lines.push(Line::from(""));
    lines.push(Line::from(Span::styled(
        "[Tab] Next  [Ctrl+K] Custom  [Enter] Submit  [Esc] Cancel",
        Style::default().fg(theme.subtle),
    )));
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: true }), inner);
}

pub fn render_extension_confirm_modal(
    frame: &mut Frame,
    area: Rect,
    title: &str,
    body: &str,
    theme: &Theme,
) {
    let modal = centered_rect(area, 70, 36);
    frame.render_widget(Clear, modal);
    let block = Block::default()
        .title(format!(" {} ", sanitize_terminal_text(title)))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.warning))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(modal);
    frame.render_widget(block, modal);
    let lines = vec![
        Line::from(Span::styled(
            sanitize_terminal_text(body),
            Style::default().fg(theme.text),
        )),
        Line::from(""),
        Line::from(Span::styled(
            "[y/Enter] Confirm   [n/Esc] Cancel",
            Style::default().fg(theme.warning),
        )),
    ];
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: true }), inner);
}

fn centered_rect(area: Rect, percent_x: u16, percent_y: u16) -> Rect {
    let v = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Percentage((100 - percent_y) / 2),
            Constraint::Percentage(percent_y),
            Constraint::Percentage((100 - percent_y) / 2),
        ])
        .split(area);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - percent_x) / 2),
            Constraint::Percentage(percent_x),
            Constraint::Percentage((100 - percent_x) / 2),
        ])
        .split(v[1])[1]
}
