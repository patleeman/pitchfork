//! Multi-line composer with split send (`[↑ | ▾]`), queue tray, dynamic `/<skill>`
//! autocomplete popup, and collapsed single model + reasoning picker.

use pf_core::skills::active_slash_query;
use pf_core::{
    AppState, SlashSuggestion, build_slash_suggestions, collapse_model_effort_variants,
    compact_tokens, format_context_window_badge, format_reasoning_effort_label,
    visible_providers_for_picker,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Clone, Default)]
pub struct ComposerState {
    pub draft: String,
    pub send_mode_queue: bool,
    pub split_menu_open: bool,
    pub split_menu_selected: usize,
    pub slash_selected: usize,
    pub slash_dismissed: bool,
    pub model_picker_open: bool,
    pub picker_provider_idx: usize,
    pub picker_group_idx: usize,
    pub picker_reasoning_idx: usize,
}

impl ComposerState {
    pub fn active_slash_suggestions(&self, state: &AppState) -> Vec<SlashSuggestion> {
        if self.slash_dismissed {
            return Vec::new();
        }
        let Some(query) = active_slash_query(&self.draft) else {
            return Vec::new();
        };
        build_slash_suggestions(query, &state.installed_skills)
    }
}

/// Formats the Discuss tether pill while reserving display width for the
/// `" Discussing: "` prefix and `" (Esc to clear)"` suffix (or compact `" (Esc)"`
/// below 36 columns) FIRST, truncating only the attention item title.
pub fn discuss_pill_text(title: &str, width: usize) -> String {
    use unicode_width::UnicodeWidthStr;
    if width == 0 {
        return String::new();
    }
    let prefix = " Discussing: ";
    let suffix = if width >= 36 {
        " (Esc to clear)"
    } else {
        " (Esc)"
    };
    let prefix_w = prefix.width();
    let suffix_w = suffix.width();
    if width <= suffix_w {
        return truncate_to_width(suffix, width);
    }
    if width < prefix_w + suffix_w {
        let p = truncate_to_width(prefix, width.saturating_sub(suffix_w));
        return format!("{p}{suffix}");
    }
    let title_budget = width.saturating_sub(prefix_w + suffix_w);
    if title.is_empty() || title_budget == 0 {
        let p = prefix.trim_end();
        if p.width() + suffix_w <= width {
            return format!("{p}{suffix}");
        }
        return format!("{prefix}{suffix}");
    }
    let shown = truncate_to_width(title, title_budget);
    format!("{prefix}{shown}{suffix}")
}

pub fn render_composer(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    composer: &ComposerState,
    theme: &Theme,
    discuss_attached: Option<&str>,
) {
    let queue_items = state.visible_main_queue();
    let has_discuss = discuss_attached.is_some();
    let min_queue_h = if has_discuss { 5 } else { 4 };
    let has_queue = !queue_items.is_empty() && area.height >= min_queue_h;
    let block = Block::default()
        .borders(Borders::TOP)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.height == 0 || inner.width == 0 {
        return;
    }

    let mut constraints = Vec::with_capacity(4);
    if has_queue {
        constraints.push(Constraint::Length(1)); // Queue tray summary
    }
    if has_discuss {
        constraints.push(Constraint::Length(1)); // Discuss tether pill
    }
    constraints.push(Constraint::Min(1)); // Multi-line input
    constraints.push(Constraint::Length(1)); // Footer: model pill + ctx + split send
    let parts = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(inner);

    let mut next_idx = 0usize;
    if has_queue {
        use unicode_width::UnicodeWidthStr;
        let first_text = queue_items.first().map(|q| q.text.as_str()).unwrap_or("");
        let prefix = format!(" Queued ({}): ", queue_items.len());
        let suffix = "  [Alt+X send · Alt+K drop] ";
        let fixed_w = prefix.width() + suffix.width();
        let avail_text = (inner.width as usize).saturating_sub(fixed_w);
        let label = format!(
            "{prefix}{}{suffix}",
            truncate_to_width(first_text, avail_text)
        );
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                label,
                Style::default().fg(theme.muted),
            ))),
            parts[next_idx],
        );
        next_idx += 1;
    }

    if let Some(id) = discuss_attached {
        let title = state
            .open_attention_items()
            .into_iter()
            .find(|i| i.id == id)
            .map(|i| i.title)
            .unwrap_or_default();
        let pill_area = parts[next_idx];
        let pill_text = discuss_pill_text(&title, pill_area.width as usize);
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                pill_text,
                Style::default().fg(theme.warning),
            ))),
            pill_area,
        );
        next_idx += 1;
    }

    let input_area = parts[next_idx];
    let footer_area = parts[next_idx + 1];
    // Multi-line draft input (shows trailing visible lines including blank trailing line after Ctrl+J)
    let input_text = if composer.draft.is_empty() {
        vec![Line::from(Span::styled(
            " Ask Main or type / for skills…",
            Style::default().fg(theme.subtle),
        ))]
    } else {
        let mut draft_lines: Vec<&str> = composer.draft.split('\n').collect();
        if draft_lines.is_empty() {
            draft_lines.push("");
        }
        let max_lines = input_area.height.max(1) as usize;
        let skip = draft_lines.len().saturating_sub(max_lines);
        let total = draft_lines.len();
        draft_lines
            .into_iter()
            .enumerate()
            .skip(skip)
            .map(|(i, l)| {
                let mut spans = vec![
                    Span::styled(" ", Style::default()),
                    Span::styled(l.to_string(), Style::default().fg(theme.heading)),
                ];
                if i + 1 == total {
                    spans.push(Span::styled("▌", Style::default().fg(theme.accent)));
                }
                Line::from(spans)
            })
            .collect()
    };
    frame.render_widget(Paragraph::new(input_text), input_area);

    // Model pill + context window + split send `[↑ | ▾]`
    let provider_id = state.selected_provider.as_deref().unwrap_or("default");
    let model_id = state.selected_model.as_deref().unwrap_or("default");
    let reasoning = state
        .selected_reasoning
        .as_deref()
        .map(format_reasoning_effort_label)
        .unwrap_or_default();
    let model_pill = if reasoning.is_empty() {
        format!(" {provider_id}:{model_id} ")
    } else {
        format!(" {provider_id}:{model_id} · {reasoning} ")
    };

    let ctx_badge = state
        .context_usage
        .get("main")
        .map(|cu| {
            let used = compact_tokens(cu.context_tokens);
            let max = cu
                .max_tokens
                .map(|m| format!("/{m}", m = compact_tokens(m)))
                .unwrap_or_default();
            format!(" {used}{max} ")
        })
        .unwrap_or_default();

    let send_label = if composer.send_mode_queue {
        " [Q|▾] "
    } else {
        " [↑|▾] "
    };

    use unicode_width::UnicodeWidthStr;
    let fw = footer_area.width as usize;
    let right_w = ctx_badge.width() + send_label.width();
    let left_w = fw.saturating_sub(right_w + 1);
    let left_pill = truncate_to_width(&model_pill, left_w);
    let gap = fw.saturating_sub(left_pill.width() + right_w).max(1);

    let footer = Line::from(vec![
        Span::styled(
            left_pill,
            Style::default().fg(theme.text).bg(theme.active_bg),
        ),
        Span::raw(" ".repeat(gap)),
        Span::styled(ctx_badge, Style::default().fg(theme.subtle)),
        Span::styled(
            send_label,
            Style::default()
                .fg(theme.on_accent)
                .bg(theme.accent)
                .add_modifier(Modifier::BOLD),
        ),
    ]);
    frame.render_widget(Paragraph::new(footer), footer_area);

    // Slash skill autocomplete popup above composer
    let suggestions = composer.active_slash_suggestions(state);
    if !suggestions.is_empty() && area.y >= 4 {
        let popup_h = (suggestions.len().min(7) + 2) as u16;
        let popup_w = area.width.clamp(24, 58).min(area.width);
        let popup_y = area.y.saturating_sub(popup_h);
        let popup_rect = Rect::new(area.x, popup_y, popup_w, popup_h.min(area.y));
        frame.render_widget(Clear, popup_rect);
        let block = Block::default()
            .title(" Skills & Commands ")
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme.accent))
            .style(Style::default().bg(theme.surface));
        let p_inner = block.inner(popup_rect);
        frame.render_widget(block, popup_rect);

        let lines: Vec<Line> = suggestions
            .iter()
            .take(p_inner.height as usize)
            .enumerate()
            .map(|(i, s)| {
                let sel = i
                    == composer
                        .slash_selected
                        .min(suggestions.len().saturating_sub(1));
                let bg = if sel { theme.active_bg } else { theme.surface };
                let text = format!("{}  {}", s.command, s.summary);
                Line::from(Span::styled(
                    truncate_to_width(&text, p_inner.width as usize),
                    Style::default()
                        .fg(if sel { theme.heading } else { theme.text })
                        .bg(bg)
                        .add_modifier(if sel {
                            Modifier::BOLD
                        } else {
                            Modifier::empty()
                        }),
                ))
            })
            .collect();
        frame.render_widget(Paragraph::new(lines), p_inner);
    }

    // Split-send menu popup
    if composer.split_menu_open && area.y >= 4 {
        let menu_w = 26.min(area.width);
        let menu_h = 4.min(area.y);
        let menu_x = area.x.saturating_add(area.width.saturating_sub(menu_w));
        let menu_y = area.y.saturating_sub(menu_h);
        let rect = Rect::new(menu_x, menu_y, menu_w, menu_h);
        frame.render_widget(Clear, rect);
        let block = Block::default()
            .title(" Send Mode ")
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme.border))
            .style(Style::default().bg(theme.surface));
        let mi = block.inner(rect);
        frame.render_widget(block, rect);
        let m1 = if composer.split_menu_selected == 0 {
            "▸ Send now (1)"
        } else {
            "  Send now (1)"
        };
        let m2 = if composer.split_menu_selected == 1 {
            "▸ Queue after turn (2)"
        } else {
            "  Queue after turn (2)"
        };
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(Span::styled(m1, Style::default().fg(theme.text))),
                Line::from(Span::styled(m2, Style::default().fg(theme.text))),
            ]),
            mi,
        );
    }
}

/// Public top-level modal renderer so `[m]` in Settings and `Ctrl+M` on every surface
/// open visibly instead of trapping keyboard focus when the composer is hidden.
pub fn render_model_picker_popup(
    frame: &mut Frame,
    anchor_area: Rect,
    state: &AppState,
    composer: &ComposerState,
    theme: &Theme,
    centered: bool,
) {
    let providers = visible_providers_for_picker(&state.providers);
    let popup_w = anchor_area.width.clamp(30, 64).min(anchor_area.width);
    let max_h = if centered {
        anchor_area.height
    } else {
        anchor_area.y.max(6)
    };
    let popup_h = 10.min(max_h);
    let (popup_x, popup_y) = if centered {
        (
            anchor_area.x + anchor_area.width.saturating_sub(popup_w) / 2,
            anchor_area.y + anchor_area.height.saturating_sub(popup_h) / 2,
        )
    } else {
        (anchor_area.x, anchor_area.y.saturating_sub(popup_h))
    };
    let rect = Rect::new(popup_x, popup_y, popup_w, popup_h);
    frame.render_widget(Clear, rect);

    let block = Block::default()
        .title(" Model & Reasoning (Ctrl+M) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    if providers.is_empty() {
        frame.render_widget(Paragraph::new("No providers available."), inner);
        return;
    }

    let p_idx = composer
        .picker_provider_idx
        .min(providers.len().saturating_sub(1));
    let provider = providers[p_idx];
    let models = state
        .models_by_provider
        .get(&provider.id)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let groups = collapse_model_effort_variants(models, Some(&provider.id));

    let mut lines = Vec::new();
    let p_tabs: Vec<Span> = providers
        .iter()
        .enumerate()
        .map(|(i, p)| {
            if i == p_idx {
                Span::styled(
                    format!(" {} ", p.id),
                    Style::default()
                        .bg(theme.active_bg)
                        .fg(theme.heading)
                        .add_modifier(Modifier::BOLD),
                )
            } else {
                Span::styled(format!(" {} ", p.id), Style::default().fg(theme.muted))
            }
        })
        .collect();
    lines.push(Line::from(p_tabs));

    if groups.is_empty() {
        lines.push(Line::from(Span::styled(
            " No models loaded.",
            Style::default().fg(theme.subtle),
        )));
    } else {
        let g_idx = composer
            .picker_group_idx
            .min(groups.len().saturating_sub(1));
        for (i, group) in groups.iter().enumerate() {
            let sel = i == g_idx;
            let bg = if sel { theme.active_bg } else { theme.surface };
            let ctx = format_context_window_badge(group.context_window)
                .map(|c| format!("  [{c}]"))
                .unwrap_or_default();
            let line = format!("{} {}{ctx}", if sel { "▸" } else { " " }, group.base_label);
            lines.push(Line::from(Span::styled(
                truncate_to_width(&line, inner.width as usize),
                Style::default()
                    .fg(if sel { theme.heading } else { theme.text })
                    .bg(bg),
            )));
        }

        let selected_group = &groups[g_idx];
        if !selected_group.reasoning_levels.is_empty() {
            let r_idx = composer
                .picker_reasoning_idx
                .min(selected_group.reasoning_levels.len().saturating_sub(1));
            let mut spans = vec![Span::styled(
                " Reasoning: ",
                Style::default().fg(theme.subtle),
            )];
            for (i, lvl) in selected_group.reasoning_levels.iter().enumerate() {
                let lbl = format_reasoning_effort_label(lvl);
                if i == r_idx {
                    spans.push(Span::styled(
                        format!("[{lbl}] "),
                        Style::default()
                            .fg(theme.accent)
                            .add_modifier(Modifier::BOLD),
                    ));
                } else {
                    spans.push(Span::styled(
                        format!("{lbl} "),
                        Style::default().fg(theme.muted),
                    ));
                }
            }
            lines.push(Line::from(spans));
        }
    }

    frame.render_widget(Paragraph::new(lines), inner);
}

#[cfg(test)]
mod tests {
    use super::*;
    use unicode_width::UnicodeWidthStr;

    #[test]
    fn discuss_pill_preserves_clear_suffix_across_widths() {
        let long_title = "Approve production deployment of payments gateway cluster ".repeat(3);
        for w in [112usize, 80, 52, 46, 36] {
            let pill = discuss_pill_text(&long_title, w);
            assert!(
                pill.starts_with(" Discussing: "),
                "width {w}: missing prefix: {pill:?}"
            );
            assert!(
                pill.ends_with(" (Esc to clear)"),
                "width {w}: clipped suffix: {pill:?}"
            );
            assert!(
                pill.width() <= w,
                "width {w}: pill width {} exceeded: {pill:?}",
                pill.width()
            );
        }
        // Ultra-narrow (< 36 cols) switches to compact `(Esc)` and stays within width.
        for w in [35usize, 28, 22] {
            let pill = discuss_pill_text(&long_title, w);
            assert!(
                pill.ends_with(" (Esc)"),
                "width {w}: clipped compact suffix: {pill:?}"
            );
            assert!(
                pill.width() <= w,
                "width {w}: pill width {} exceeded: {pill:?}",
                pill.width()
            );
        }
        assert_eq!(discuss_pill_text("", 52), " Discussing: (Esc to clear)");
    }
}
