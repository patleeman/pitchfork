//! Above-composer Attention Dock (1 line) + attention drawer rendering.
use pf_core::{AppState, AttentionItem, AttentionKind};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph};
use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub fn kind_label(k: AttentionKind) -> &'static str {
    match k {
        AttentionKind::Decision => "decision",
        AttentionKind::Notice => "notice",
        AttentionKind::Approval => "approval",
        AttentionKind::Secret => "secret",
    }
}

pub fn item_action_label(item: &AttentionItem) -> Option<&str> {
    let label = item.action.as_ref()?.get("label")?.as_str()?.trim();
    if label.is_empty() { None } else { Some(label) }
}

pub fn item_action_kind(item: &AttentionItem) -> Option<&str> {
    item.action.as_ref()?.get("kind")?.as_str()
}

/// Returns true if the item carries a backend-executable `action` compatible with its kind.
/// Mirrors `packages/runtime/src/engine.ts` (`open_url`/`custom_draft` cannot complete
/// approvals, secrets, or blocking decisions).
pub fn can_trigger_action(item: &AttentionItem) -> bool {
    if item.action.is_none() {
        return false;
    }
    if let Some(kind) = item_action_kind(item)
        && matches!(kind, "open_url" | "custom_draft")
        && (matches!(item.kind, AttentionKind::Approval | AttentionKind::Secret)
            || (item.kind == AttentionKind::Decision && item.blocking))
    {
        return false;
    }
    true
}

/// Kind-appropriate single-line shortcut hints rendered in the drawer footer.
pub fn drawer_hints(item: &AttentionItem, is_pending: bool, in_secret_entry: bool) -> String {
    if in_secret_entry {
        return "Type secret · Enter submit · Esc cancel".to_string();
    }
    if is_pending {
        return "sending… · Esc close".to_string();
    }
    let mut parts: Vec<String> = match item.kind {
        AttentionKind::Approval => vec![
            "a allow".into(),
            "S session".into(),
            "n deny".into(),
            "d discuss".into(),
        ],
        AttentionKind::Decision => {
            if item.options.as_ref().is_some_and(|o| !o.is_empty()) {
                vec!["1-4 choose".into(), "x dismiss".into(), "d discuss".into()]
            } else {
                vec!["x dismiss".into(), "d discuss".into()]
            }
        }
        AttentionKind::Secret => vec![
            "s enter secret".into(),
            "x cancel".into(),
            "d discuss".into(),
        ],
        AttentionKind::Notice => {
            let mut v = Vec::new();
            if can_trigger_action(item) {
                let label = item_action_label(item).unwrap_or("run");
                v.push(format!("Enter {label}"));
            }
            if !item.blocking {
                v.push("x dismiss".into());
            }
            v.push("d discuss".into());
            return v.join(" · ");
        }
    };
    if can_trigger_action(item) {
        let label = item_action_label(item).unwrap_or("run");
        parts.insert(0, format!("Enter {label}"));
    }
    parts.join(" · ")
}

/// Splits the 1-line dock into `(prefix, middle, gap, hint)` while reserving display width
/// for the prefix (`● N Attention`), optical 1-space outer padding (when `width >= 40`),
/// and right-hand shortcut hint FIRST, truncating ONLY the middle item title to fit.
///
/// Thresholds account for the 28-column rail on `>= 80`-col terminals and 1-space outer padding:
/// - `46×24` terminal -> dock width `46` (inner `44`) -> `[Ctrl+A]`
/// - `80×24` terminal -> dock width `52` (inner `50`) -> `[Ctrl+A open]`
/// - `140×40` terminal -> dock width `112` (inner `110`) -> `[Ctrl+A open · d discuss]`
pub fn dock_parts(state: &AppState, width: usize) -> Option<(String, String, String, String)> {
    let items = state.open_attention_items();
    if items.is_empty() || width == 0 {
        return None;
    }
    let top = &items[0];
    let n = items.len();
    let urgent = if top.urgent { "!" } else { "" };
    let pad_str = if width >= 40 { " " } else { "" };
    let inner_w = width.saturating_sub(pad_str.width() * 2);
    let prefix = format!("{pad_str}● {n} Attention{urgent}");
    let raw_hint = if inner_w >= 61 {
        "[Ctrl+A open · d discuss]"
    } else if inner_w >= 50 {
        "[Ctrl+A open]"
    } else {
        "[Ctrl+A]"
    };
    let hint = format!("{raw_hint}{pad_str}");

    let prefix_w = prefix.width();
    let hint_w = hint.width();

    // If even the hint alone cannot fit, truncate the hint as last resort.
    if width <= hint_w {
        return Some((
            String::new(),
            String::new(),
            String::new(),
            truncate_to_width(&hint, width),
        ));
    }

    // Need at least 1 space between prefix and hint when title is omitted.
    if width < prefix_w + 1 + hint_w {
        let max_prefix = width.saturating_sub(hint_w + 1);
        let p = truncate_to_width(&prefix, max_prefix);
        let gap_w = width.saturating_sub(p.width() + hint_w);
        return Some((p, String::new(), " ".repeat(gap_w), hint));
    }

    let raw_middle = format!("{}: {}", kind_label(top.kind), top.title);
    let sep = " · ";
    let sep_w = sep.width();
    let min_tail_gap = 2usize;

    let remaining_for_middle = width
        .saturating_sub(prefix_w)
        .saturating_sub(hint_w)
        .saturating_sub(sep_w)
        .saturating_sub(min_tail_gap);

    let (mid_out, gap_w) = if remaining_for_middle >= 4 {
        let truncated = truncate_to_width(&raw_middle, remaining_for_middle);
        let mid_full = format!("{sep}{truncated}");
        let used = prefix_w + mid_full.width() + hint_w;
        (mid_full, width.saturating_sub(used))
    } else {
        (String::new(), width.saturating_sub(prefix_w + hint_w))
    };

    Some((prefix, mid_out, " ".repeat(gap_w), hint))
}

/// Pure dock line, width-exact with prefix + right-hand hint reserved first.
pub fn dock_line(state: &AppState, width: usize) -> String {
    match dock_parts(state, width) {
        Some((prefix, middle, gap, hint)) => format!("{prefix}{middle}{gap}{hint}"),
        None => String::new(),
    }
}

pub fn render_dock(frame: &mut Frame, area: Rect, state: &AppState, theme: &Theme) {
    if area.height == 0 || area.width == 0 {
        return;
    }
    let Some((prefix, middle, gap, hint)) = dock_parts(state, area.width as usize) else {
        return;
    };
    let bar_bg = theme.surface;
    let line = Line::from(vec![
        Span::styled(
            prefix,
            Style::default()
                .fg(theme.warning)
                .bg(bar_bg)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(middle, Style::default().fg(theme.text).bg(bar_bg)),
        Span::styled(gap, Style::default().bg(bar_bg)),
        Span::styled(hint, Style::default().fg(theme.muted).bg(bar_bg)),
    ]);
    frame.render_widget(
        Paragraph::new(line).style(Style::default().bg(bar_bg)),
        area,
    );
}

pub fn render_attention_drawer(
    frame: &mut Frame,
    full_area: Rect,
    bottom_y: Option<u16>,
    state: &AppState,
    selected: usize,
    secret_buffer: Option<&str>,
    theme: &Theme,
) {
    let w = full_area.width.clamp(30, 68).min(full_area.width);
    let max_h = if full_area.height <= 26 { 14 } else { 18 };
    let (h, rect_y) = match bottom_y {
        Some(by) if by.saturating_sub(full_area.y) >= 8 => {
            let avail = by.saturating_sub(full_area.y);
            let h = avail.clamp(8, max_h).min(avail);
            (h, by.saturating_sub(h))
        }
        _ => {
            let h = full_area.height.clamp(8, max_h).min(full_area.height);
            (h, full_area.y + full_area.height.saturating_sub(h) / 2)
        }
    };
    let rect = Rect::new(
        full_area.x + full_area.width.saturating_sub(w) / 2,
        rect_y,
        w,
        h,
    );
    frame.render_widget(Clear, rect);
    let block = Block::default()
        .title(" Attention (Esc close) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.warning))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let items = state.open_attention_items();
    let has_error = state.attention_error.is_some();
    let has_hints = !items.is_empty() && inner.height >= 2;

    let mut constraints = vec![Constraint::Min(1)];
    if has_error {
        constraints.push(Constraint::Length(1));
    }
    if has_hints {
        constraints.push(Constraint::Length(1));
    }
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(inner);
    let body_area = chunks[0];
    let error_area = if has_error { Some(chunks[1]) } else { None };
    let hint_area = if has_hints {
        Some(chunks[if has_error { 2 } else { 1 }])
    } else {
        None
    };

    if items.is_empty() {
        frame.render_widget(
            Paragraph::new(" Attention is clear.").style(Style::default().fg(theme.muted)),
            body_area,
        );
    } else {
        let sel = selected.min(items.len().saturating_sub(1));
        let mut lines = Vec::new();
        for (i, it) in items.iter().enumerate() {
            let prefix = if i == sel { "▸ " } else { "  " };
            let pending = state.attention_pending.contains(&it.id);
            let badge = if pending { " [sending…]" } else { "" };
            let badge_w = badge.width();
            let avail_title = (body_area.width as usize).saturating_sub(badge_w);
            let title_text = truncate_to_width(
                &format!("{prefix}{}: {}", kind_label(it.kind), it.title),
                avail_title,
            );
            let mut spans = vec![Span::styled(
                title_text,
                Style::default()
                    .fg(if i == sel { theme.heading } else { theme.text })
                    .add_modifier(if i == sel {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            )];
            if pending {
                spans.push(Span::styled(
                    badge,
                    Style::default()
                        .fg(theme.warning)
                        .add_modifier(Modifier::BOLD),
                ));
            }
            lines.push(Line::from(spans));
            if i == sel {
                if !it.body.is_empty() {
                    lines.push(Line::from(Span::styled(
                        truncate_to_width(&format!("   {}", it.body), body_area.width as usize),
                        Style::default().fg(theme.muted),
                    )));
                }
                if let Some(opts) = &it.options {
                    for (n, o) in opts.iter().enumerate().take(4) {
                        lines.push(Line::from(Span::styled(
                            truncate_to_width(
                                &format!("   {}: {}", n + 1, o.label),
                                body_area.width as usize,
                            ),
                            Style::default().fg(theme.text),
                        )));
                    }
                }
                if can_trigger_action(it) {
                    let label = item_action_label(it).unwrap_or("Run action");
                    lines.push(Line::from(Span::styled(
                        truncate_to_width(&format!("   Enter: {label}"), body_area.width as usize),
                        Style::default().fg(theme.accent),
                    )));
                }
                if it.kind == AttentionKind::Secret {
                    let masked: String = secret_buffer
                        .map(|b| "*".repeat(b.chars().count()))
                        .unwrap_or_default();
                    lines.push(Line::from(Span::styled(
                        truncate_to_width(
                            &format!("   Secret (masked): {masked}"),
                            body_area.width as usize,
                        ),
                        Style::default().fg(theme.muted),
                    )));
                }
            }
        }
        frame.render_widget(Paragraph::new(lines), body_area);

        if let Some(ha) = hint_area {
            let sel_item = &items[sel];
            let pending = state.attention_pending.contains(&sel_item.id);
            let hints = drawer_hints(sel_item, pending, secret_buffer.is_some());
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    truncate_to_width(&format!(" {hints}"), ha.width as usize),
                    Style::default().fg(theme.muted),
                ))),
                ha,
            );
        }
    }

    if let (Some(ea), Some(err)) = (error_area, state.attention_error.as_deref()) {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_to_width(&format!(" Error: {err}"), ea.width as usize),
                Style::default()
                    .fg(theme.danger)
                    .add_modifier(Modifier::BOLD),
            ))),
            ea,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pf_core::AttentionItem;
    fn mk(id: &str, kind: AttentionKind, title: &str) -> AttentionItem {
        AttentionItem {
            id: id.into(),
            kind,
            title: title.into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        }
    }
    #[test]
    fn dock_line_shows_count_top_and_hints_truncated() {
        let mut s = AppState::new();
        s.set_attention_snapshot(vec![
            mk("a", AttentionKind::Approval, "Approve deploy"),
            mk("n", AttentionKind::Notice, "FYI"),
        ]);
        let l = dock_line(&s, 80);
        assert!(l.contains("● 2 Attention"), "{l}");
        assert!(l.contains("approval: Approve deploy"), "{l}");
        assert!(l.contains("[Ctrl+A open · d discuss]"), "{l}");
        assert!(l.width() <= 80, "width {} > 80: {l}", l.width());

        let s2 = AppState::new();
        assert!(dock_line(&s2, 80).is_empty());
    }
    #[test]
    fn dock_line_preserves_right_hint_with_very_long_title() {
        let mut s = AppState::new();
        s.set_attention_snapshot(vec![mk(
            "a",
            AttentionKind::Approval,
            &"Extremely long approval title ".repeat(6),
        )]);
        let l46 = dock_line(&s, 46);
        assert!(l46.starts_with(" ● 1 Attention"), "{l46:?}");
        assert!(l46.ends_with("[Ctrl+A] "), "{l46:?}");
        assert_eq!(l46.width(), 46, "width {} != 46: {l46:?}", l46.width());

        let l52 = dock_line(&s, 52);
        assert!(l52.starts_with(" ● 1 Attention"), "{l52:?}");
        assert!(l52.ends_with("[Ctrl+A open] "), "{l52:?}");
        assert_eq!(l52.width(), 52, "width {} != 52: {l52:?}", l52.width());

        let l80 = dock_line(&s, 80);
        assert!(l80.starts_with(" ● 1 Attention"), "{l80:?}");
        assert!(l80.ends_with("[Ctrl+A open · d discuss] "), "{l80:?}");
        assert_eq!(l80.width(), 80, "width {} != 80: {l80:?}", l80.width());

        let l36 = dock_line(&s, 36);
        assert!(l36.starts_with("● 1 Attention"), "{l36:?}");
        assert!(l36.ends_with("[Ctrl+A]"), "{l36:?}");
        assert!(l36.width() <= 36, "width {} > 36: {l36:?}", l36.width());
    }
    #[test]
    fn drawer_masks_secret_and_shows_pending_and_error() {
        use ratatui::Terminal;
        use ratatui::backend::TestBackend;
        let mut s = AppState::new();
        s.set_attention_snapshot(vec![mk("sec", AttentionKind::Secret, "API key")]);
        s.mark_attention_pending("sec");
        s.attention_error = Some("HTTP 502 bad gateway".into());
        let mut term = Terminal::new(TestBackend::new(80, 24)).expect("term");
        term.draw(|f| {
            render_attention_drawer(
                f,
                f.area(),
                None,
                &s,
                0,
                Some("hunter2secret"),
                &Theme::dark(),
            );
        })
        .expect("draw");
        let buf = format!("{:?}", term.backend().buffer());
        assert!(!buf.contains("hunter2secret"), "raw secret leaked");
        assert!(buf.contains("************"), "{buf}");
        assert!(buf.contains("[sending…]"), "{buf}");
        assert!(buf.contains("Error: HTTP 502 bad gateway"), "{buf}");
    }
    #[test]
    fn drawer_hints_match_item_kind_and_action() {
        let approval = mk("a", AttentionKind::Approval, "Deploy");
        assert_eq!(
            drawer_hints(&approval, false, false),
            "a allow · S session · n deny · d discuss"
        );
        let mut decision = mk("d", AttentionKind::Decision, "Track");
        decision.options = Some(vec![pf_core::AttentionOption {
            id: "s".into(),
            label: "Stable".into(),
            ..Default::default()
        }]);
        assert_eq!(
            drawer_hints(&decision, false, false),
            "1-4 choose · x dismiss · d discuss"
        );
        let secret = mk("s", AttentionKind::Secret, "API key");
        assert_eq!(
            drawer_hints(&secret, false, false),
            "s enter secret · x cancel · d discuss"
        );
        let mut notice = mk("n", AttentionKind::Notice, "Retry");
        notice.action = Some(serde_json::json!({
            "label": "Retry",
            "kind": "retry_thread",
            "target": "thr_1"
        }));
        assert_eq!(
            drawer_hints(&notice, false, false),
            "Enter Retry · x dismiss · d discuss"
        );
        assert_eq!(drawer_hints(&notice, true, false), "sending… · Esc close");
    }
    #[test]
    fn narrow_render_no_panic() {
        use ratatui::Terminal;
        use ratatui::backend::TestBackend;
        let mut s = AppState::new();
        s.set_attention_snapshot(vec![mk("a", AttentionKind::Approval, &"Long ".repeat(30))]);
        let mut term = Terminal::new(TestBackend::new(80, 24)).expect("term");
        term.draw(|f| {
            let a = f.area();
            render_dock(f, Rect::new(a.x, a.y, a.width, 1), &s, &Theme::dark());
        })
        .expect("draw");
    }
}
