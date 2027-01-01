//! Fullscreen visual zoom overlay (`z` / Enter on Design screens, screenshots,
//! or `html-embed` previews) with graceful Kitty-graphics or framed text fallback.

use pf_media::ZoomTarget;
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};

use crate::ui::media_overlay::MediaSlot;
use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub fn render_zoom_overlay(
    frame: &mut Frame,
    area: Rect,
    target: &ZoomTarget,
    tg_available: bool,
    theme: &Theme,
    media_slots: &mut Vec<MediaSlot>,
) {
    frame.render_widget(Clear, area);
    let block = Block::default()
        .title(truncate_to_width(
            &format!(" Zoom: {} — {} ", target.title(), target.subtitle()),
            area.width.saturating_sub(2) as usize,
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 8 || inner.height < 3 {
        return;
    }

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(1), Constraint::Length(1)])
        .split(inner);

    match target {
        ZoomTarget::DesignScreen {
            title,
            screen_title,
            subtitle,
            html_preview,
            design_id,
            thumbnail_rev,
            ..
        } => {
            if chunks[0].width >= 8 && chunks[0].height >= 4 {
                media_slots.push(MediaSlot {
                    key: format!(
                        "zoom:{}:{}:{}",
                        design_id.as_deref().unwrap_or(title.as_str()),
                        screen_title,
                        thumbnail_rev.as_deref().unwrap_or("")
                    ),
                    design_id: design_id.clone(),
                    thumbnail_rev: thumbnail_rev.clone(),
                    rect: chunks[0],
                    seed: 2,
                });
            }
            let mut lines = vec![
                Line::from(Span::styled(
                    truncate_to_width(screen_title, chunks[0].width as usize),
                    Style::default()
                        .fg(theme.heading)
                        .add_modifier(Modifier::BOLD),
                )),
                Line::from(Span::styled(
                    truncate_to_width(subtitle, chunks[0].width as usize),
                    Style::default().fg(theme.muted),
                )),
            ];
            if let Some(html) = html_preview.as_deref() {
                lines.push(Line::from(""));
                for line in html
                    .lines()
                    .take(chunks[0].height.saturating_sub(4) as usize)
                {
                    lines.push(Line::from(Span::styled(
                        truncate_to_width(line, chunks[0].width as usize),
                        Style::default().fg(theme.subtle),
                    )));
                }
            }
            frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), chunks[0]);
        }
        ZoomTarget::Image {
            title, subtitle, ..
        } => {
            media_slots.push(MediaSlot {
                key: format!("zoom_img:{title}"),
                design_id: None,
                thumbnail_rev: None,
                rect: chunks[0],
                seed: 0,
            });
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    truncate_to_width(
                        &format!("[Fullscreen Image] {title} · {subtitle}"),
                        chunks[0].width as usize,
                    ),
                    Style::default().fg(theme.info),
                ))),
                chunks[0],
            );
        }
        ZoomTarget::HtmlEmbed { title, html } => {
            let mut lines = vec![Line::from(Span::styled(
                truncate_to_width(&format!("HTML Preview: {title}"), chunks[0].width as usize),
                Style::default()
                    .fg(theme.heading)
                    .add_modifier(Modifier::BOLD),
            ))];
            lines.push(Line::from(""));
            for line in html
                .lines()
                .take(chunks[0].height.saturating_sub(3) as usize)
            {
                lines.push(Line::from(Span::styled(
                    truncate_to_width(line, chunks[0].width as usize),
                    Style::default().fg(theme.text),
                )));
            }
            frame.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), chunks[0]);
        }
    }

    let hint = if tg_available {
        " Esc / q close · o open in tg "
    } else {
        " Esc / q close (built-in zoom view) "
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(hint, chunks[1].width as usize),
            Style::default().fg(theme.subtle).bg(theme.surface),
        ))),
        chunks[1],
    );
}
