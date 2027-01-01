//! Sacred Inbox drawer (`Ctrl+A`): blocking decisions and pending approvals only.

use pf_core::AppState;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub fn render_inbox_drawer(
    frame: &mut Frame,
    full_area: Rect,
    state: &AppState,
    selected_idx: usize,
    theme: &Theme,
) {
    let w = full_area.width.clamp(30, 68).min(full_area.width);
    let h = full_area.height.clamp(8, 18).min(full_area.height);
    let x = full_area.x + full_area.width.saturating_sub(w) / 2;
    let y = full_area.y + full_area.height.saturating_sub(h) / 2;
    let rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, rect);
    let block = Block::default()
        .title(" Inbox — Blocking Approvals (a approve · d deny · Esc close) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.warning))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    let pending = state.pending_approvals();
    if pending.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " Inbox is clear. No pending approvals.",
                Style::default().fg(theme.muted),
            ))),
            inner,
        );
        return;
    }

    let sel = selected_idx.min(pending.len().saturating_sub(1));
    let mut lines = Vec::new();
    for (idx, apr) in pending.iter().enumerate() {
        let is_sel = idx == sel;
        let bg = if is_sel {
            theme.active_bg
        } else {
            theme.surface
        };
        lines.push(Line::from(Span::styled(
            truncate_to_width(
                &format!("{} {}", if is_sel { "▸" } else { " " }, apr.summary_title()),
                inner.width as usize,
            ),
            Style::default()
                .fg(if is_sel { theme.heading } else { theme.text })
                .bg(bg)
                .add_modifier(if is_sel {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        )));
        if is_sel && let Some(detail) = apr.detail_text() {
            lines.push(Line::from(Span::styled(
                truncate_to_width(&format!("   {detail}"), inner.width as usize),
                Style::default().fg(theme.muted).bg(bg),
            )));
        }
    }

    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}
