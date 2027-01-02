//! Full `Settings` surface: collapsed default provider/model/reasoning picker
//! (zero duplicate effort rows), Dark/Light theme toggle, daemon connection/host
//! info, graphics diagnostics (`tmux allow-passthrough` & `tg` detection), and
//! keyboard shortcuts reference.

use pf_core::servers::ServerStore;
use pf_core::{
    AppState, collapse_model_effort_variants, format_context_window_badge,
    format_reasoning_effort_label, visible_providers_for_picker,
};
use pf_media::MediaCapability;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub struct SettingsViewParams<'a> {
    pub state: &'a AppState,
    pub cap: &'a MediaCapability,
    pub store: &'a ServerStore,
    pub tg_available: bool,
    pub scroll: usize,
    pub selected_ext: usize,
    pub theme: &'a Theme,
}

pub fn render_settings_view(frame: &mut Frame, area: Rect, params: SettingsViewParams<'_>) {
    let SettingsViewParams {
        state,
        cap,
        store,
        tg_available,
        scroll,
        selected_ext,
        theme,
    } = params;
    let block = Block::default()
        .title(" Settings & Diagnostics ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let w = inner.width as usize;
    let mut lines: Vec<Line> = Vec::new();

    // Default Model & Reasoning (collapsed effort view)
    lines.push(Line::from(Span::styled(
        " Default Model & Reasoning",
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    let cur_provider = state.selected_provider.as_deref().unwrap_or("default");
    let cur_model = state.selected_model.as_deref().unwrap_or("default");
    let cur_effort = state
        .selected_reasoning
        .as_deref()
        .map(format_reasoning_effort_label)
        .unwrap_or_else(|| "Default".to_string());
    let prov_models = state
        .models_by_provider
        .get(cur_provider)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let collapsed = collapse_model_effort_variants(prov_models, Some(cur_provider));
    let active_group = collapsed
        .iter()
        .find(|g| {
            g.default_model.id == cur_model
                || g.variants_by_level.values().any(|m| m.id == cur_model)
        })
        .or_else(|| collapsed.first());
    let model_label = active_group
        .map(|g| {
            let ctx = format_context_window_badge(g.context_window)
                .map(|b| format!(" · {b}"))
                .unwrap_or_default();
            format!("{}{ctx}", g.base_label)
        })
        .unwrap_or_else(|| cur_model.to_string());

    lines.push(Line::from(vec![
        Span::styled("   Provider:  ", Style::default().fg(theme.muted)),
        Span::styled(cur_provider.to_string(), Style::default().fg(theme.text)),
    ]));
    lines.push(Line::from(vec![
        Span::styled("   Model:     ", Style::default().fg(theme.muted)),
        Span::styled(
            truncate_to_width(&model_label, w.saturating_sub(14)),
            Style::default().fg(theme.heading),
        ),
    ]));
    lines.push(Line::from(vec![
        Span::styled("   Reasoning: ", Style::default().fg(theme.muted)),
        Span::styled(cur_effort.to_string(), Style::default().fg(theme.accent)),
        Span::styled(
            "  ([m] or Ctrl+M picker)",
            Style::default().fg(theme.subtle),
        ),
    ]));
    lines.push(Line::from(""));

    // Theme
    lines.push(Line::from(Span::styled(
        " Appearance",
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    lines.push(Line::from(vec![
        Span::styled("   Theme:     ", Style::default().fg(theme.muted)),
        Span::styled(
            format!("{:?}", theme.kind),
            Style::default().fg(theme.heading),
        ),
        Span::styled("  ([t] or Alt+T toggle)", Style::default().fg(theme.subtle)),
    ]));
    lines.push(Line::from(""));

    // Saved Servers (shared servers.json)
    lines.push(Line::from(Span::styled(
        format!(" Servers ({})", store.servers.len()),
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    if store.servers.is_empty() {
        lines.push(Line::from(Span::styled(
            "   No saved profiles (legacy single-daemon mode).",
            Style::default().fg(theme.muted),
        )));
    }
    for p in &store.servers {
        let active = store.active.as_deref().is_some_and(|id| id == p.id);
        let marker = if active { "●" } else { "○" };
        let color = if active { theme.success } else { theme.subtle };
        let active_tag = if active { "  active" } else { "" };
        let name = truncate_to_width(&p.display_name(), w.saturating_sub(16).max(4));
        let url_budget = w.saturating_sub(5 + name.chars().count() + active_tag.len() + 2);
        let url_part = if url_budget >= 8 {
            format!("  {}", truncate_to_width(&p.normalized_url(), url_budget))
        } else {
            String::new()
        };
        lines.push(Line::from(vec![
            Span::styled(format!("   {marker} "), Style::default().fg(color)),
            Span::styled(name, Style::default().fg(theme.text)),
            Span::styled(url_part, Style::default().fg(theme.subtle)),
            Span::styled(active_tag, Style::default().fg(theme.success)),
        ]));
    }
    lines.push(Line::from(Span::styled(
        "   Ctrl+S or /servers to switch, add, or remove",
        Style::default().fg(theme.info),
    )));
    lines.push(Line::from(""));

    // Daemon & Graphics Diagnostics
    lines.push(Line::from(Span::styled(
        " Daemon & Graphics",
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    lines.push(Line::from(Span::styled(
        truncate_to_width(
            &format!("   Host:      {} ({})", state.host_label, state.base_url),
            w,
        ),
        Style::default().fg(theme.text),
    )));
    lines.push(Line::from(Span::styled(
        truncate_to_width(
            &format!("   Terminal:  {} · {}", cap.terminal, cap.mode.label()),
            w,
        ),
        Style::default().fg(theme.info),
    )));
    let tg_status = if tg_available {
        "detected"
    } else {
        "not on PATH (built-in zoom fallback)"
    };
    lines.push(Line::from(Span::styled(
        truncate_to_width(&format!("   tg binary: {tg_status}"), w),
        Style::default().fg(theme.muted),
    )));
    if let Some(hint) = cap.tmux_passthrough_hint.as_deref() {
        lines.push(Line::from(Span::styled(
            truncate_to_width(&format!("   tmux hint: {hint}"), w),
            Style::default().fg(theme.warning),
        )));
    }
    lines.push(Line::from(""));

    // Providers Health (collapsed count summary)
    let visible_provs = visible_providers_for_picker(&state.providers);
    lines.push(Line::from(Span::styled(
        format!(" Providers ({})", visible_provs.len()),
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    for p in visible_provs {
        let model_count = state
            .models_by_provider
            .get(&p.id)
            .map(|ms| collapse_model_effort_variants(ms, Some(&p.id)).len())
            .unwrap_or(0);
        let status_color = if p.health.status == "ready" {
            theme.success
        } else {
            theme.warning
        };
        lines.push(Line::from(vec![
            Span::styled("   ● ", Style::default().fg(status_color)),
            Span::styled(
                truncate_to_width(
                    &format!("{} — {} ({} models)", p.id, p.health.status, model_count),
                    w.saturating_sub(5),
                ),
                Style::default().fg(theme.text),
            ),
        ]));
    }
    lines.push(Line::from(""));

    // Extensions v2 section
    lines.push(Line::from(Span::styled(
        format!(" Extensions ({})", state.extensions.len()),
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    if state.extensions.is_empty() {
        lines.push(Line::from(Span::styled(
            "   No extensions reported. Press [R] to reload.",
            Style::default().fg(theme.muted),
        )));
    } else {
        for (idx, ext) in state.extensions.iter().enumerate() {
            let is_sel = idx == selected_ext;
            let marker = if is_sel { "▸ " } else { "  " };
            let status_color = if ext.has_tripped_hook_breaker() || ext.needs_approval() {
                theme.warning
            } else if ext.load_error.is_some() {
                theme.danger
            } else if !ext.is_enabled() {
                theme.subtle
            } else {
                theme.success
            };
            let name = pf_core::sanitize_terminal_text(&ext.name);
            let ver = pf_core::sanitize_terminal_text(&ext.version);
            let badge = format!("[{} · {}]", ext.tier_label(), ext.status_label());
            let left_budget = w.saturating_sub(badge.len() + 3);
            let left = truncate_to_width(&format!(" {marker}{name} {ver}"), left_budget);
            let base_style = if is_sel {
                Style::default()
                    .bg(theme.active_bg)
                    .fg(theme.heading)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(theme.text)
            };
            let badge_style = if is_sel {
                Style::default()
                    .bg(theme.active_bg)
                    .fg(status_color)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(status_color)
            };
            lines.push(Line::from(vec![
                Span::styled(format!("{left}  "), base_style),
                Span::styled(badge, badge_style),
            ]));
            if is_sel && let Some(err) = ext.load_error.as_deref() {
                lines.push(Line::from(Span::styled(
                    truncate_to_width(
                        &format!("     ! {}", pf_core::sanitize_terminal_text(err)),
                        w,
                    ),
                    Style::default().fg(theme.warning),
                )));
            }
        }
        lines.push(Line::from(Span::styled(
            truncate_to_width(
                "   [j/k] Ext  [e] Toggle  [a] Review  [c] Config  [o] Open  [R] Reload  [x] Remove",
                w,
            ),
            Style::default().fg(theme.subtle),
        )));
    }
    lines.push(Line::from(""));

    // Keyboard shortcuts reference
    lines.push(Line::from(Span::styled(
        " Shortcuts",
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )));
    let shortcuts = [
        ("Ctrl+T", "Open New Tab"),
        ("Ctrl+S", "Server switcher & saved profiles"),
        ("Alt+T", "Toggle Dark / Light theme"),
        ("Ctrl+M", "Model & reasoning picker"),
        ("Ctrl+A", "Inbox & approvals drawer"),
        ("Alt+L", "Toggle Chat | Ledger"),
        ("Alt+1/2/3/4", "Main / Library / Wiki / Settings"),
        ("z / Enter", "Fullscreen zoom on visual media"),
    ];
    for (k, desc) in shortcuts {
        lines.push(Line::from(vec![
            Span::styled(format!("   {k:<12}"), Style::default().fg(theme.accent)),
            Span::styled(
                truncate_to_width(desc, w.saturating_sub(15)),
                Style::default().fg(theme.muted),
            ),
        ]));
    }

    let visible = inner.height as usize;
    let start = scroll.min(lines.len().saturating_sub(visible));
    let slice = &lines[start..lines.len().min(start + visible)];
    frame.render_widget(
        Paragraph::new(slice.to_vec()).wrap(Wrap { trim: false }),
        inner,
    );
}
