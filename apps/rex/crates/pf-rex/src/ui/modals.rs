//! Lightweight inline modals (`+ New Project`, narrow rail drawer, help).

use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

use crate::ui::theme::Theme;

pub fn render_new_project_modal(
    frame: &mut Frame,
    full_area: Rect,
    title_draft: &str,
    delegated: bool,
    theme: &Theme,
) {
    let w = full_area.width.clamp(28, 48).min(full_area.width);
    let h = 7.min(full_area.height);
    let x = full_area.x + full_area.width.saturating_sub(w) / 2;
    let y = full_area.y + full_area.height.saturating_sub(h) / 2;
    let rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, rect);
    let block = Block::default()
        .title(" New Project ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    let mode_box = if delegated { "[x]" } else { "[ ]" };
    let lines = vec![
        Line::from(vec![
            Span::styled("Name: ", Style::default().fg(theme.muted)),
            Span::styled(
                format!("{title_draft}▌"),
                Style::default().fg(theme.heading),
            ),
        ]),
        Line::from(""),
        Line::from(Span::styled(
            format!("{mode_box} Delegated (Tab to toggle)"),
            Style::default().fg(if delegated { theme.info } else { theme.text }),
        )),
        Line::from(Span::styled(
            "Enter create · Esc cancel",
            Style::default().fg(theme.subtle),
        )),
    ];
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}

pub fn render_help_modal(frame: &mut Frame, full_area: Rect, theme: &Theme) {
    let w = full_area.width.clamp(32, 58).min(full_area.width);
    let h = 15.min(full_area.height);
    let x = full_area.x + full_area.width.saturating_sub(w) / 2;
    let y = full_area.y + full_area.height.saturating_sub(h) / 2;
    let rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, rect);
    let block = Block::default()
        .title(" Keyboard Shortcuts (Esc close) ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    let rows = [
        ("Enter / Alt+Enter", "Send now / Queue message"),
        ("/", "Dynamic skill autocomplete"),
        ("Ctrl+T", "New Tab (search / create / URL)"),
        ("Alt+T", "Toggle Dark / Light theme"),
        ("Alt+1 / 2 / 3 / 4", "Main / Library / Wiki / Settings"),
        ("Ctrl+M", "Model & reasoning picker"),
        ("Ctrl+A", "Attention & approvals drawer"),
        ("Ctrl+B", "Toggle Projects rail"),
        ("Ctrl+N", "New Project modal"),
        ("Ctrl+S", "Server switcher & saved profiles"),
        ("Alt+L", "Toggle Chat | Ledger"),
        ("z / Enter", "Zoom visual Design / embed"),
        ("Esc / Ctrl+C", "Stop turn (2× Ctrl+C or idle quits)"),
        ("Ctrl+Q", "Quit fk-rex"),
    ];
    let lines: Vec<Line> = rows
        .iter()
        .map(|(k, d)| {
            Line::from(vec![
                Span::styled(
                    format!("{k:<18} "),
                    Style::default()
                        .fg(theme.accent)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(*d, Style::default().fg(theme.text)),
            ])
        })
        .collect();
    frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
}
