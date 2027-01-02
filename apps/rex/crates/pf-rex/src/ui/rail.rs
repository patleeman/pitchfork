//! Sparse left navigation rail matching `apps/desktop/src/components/EaLeftRail.tsx`.
//!
//! Zero numeric sidebar badges: Projects show a delegated glyph (`↻`) and an unread
//! quiet dot (`●`) when `unread_quiet_count > 0`.

use pf_core::state::{ConnectionMode, WsState};
use pf_core::{
    AppState, MainSurface, ProjectBlurbTone, Topic, effective_topic_filters, is_delegated_project,
    latest_project_activity_iso, partition_and_sort_projects, project_row_blurb_with_monologue,
    relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, List, ListItem, Paragraph};
use unicode_width::UnicodeWidthStr;

use crate::ui::theme::Theme;

#[derive(Debug, Clone)]
pub enum RailHitAction {
    MainAll,
    Library,
    Wiki,
    Settings,
    ToggleSort,
    NewProject,
    FocusProject(String),
    ToggleOlder,
}

#[derive(Debug, Clone)]
pub struct RailHitZone {
    pub y: u16,
    pub action: RailHitAction,
}

pub fn render_rail(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    theme: &Theme,
    now_ms: i64,
) -> Vec<RailHitZone> {
    let mut hits = Vec::new();
    let block = Block::default()
        .borders(Borders::RIGHT)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.sidebar_bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 6 || inner.height < 6 {
        return hits;
    }

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(4), // Main, Library, Wiki + divider
            Constraint::Length(1), // Projects header + sort + '+'
            Constraint::Min(1),    // Scrollable projects list
            Constraint::Length(2), // Footer: Settings + host dot
        ])
        .split(inner);

    let active_filters = effective_topic_filters(state);
    let active_project = (active_filters.len() == 1).then(|| active_filters[0].as_str());
    let w = inner.width as usize;

    // Primary nav
    let mut nav_lines = Vec::new();
    let nav_items = [
        (
            "Main",
            MainSurface::Main,
            active_project.is_none() && state.main_surface == MainSurface::Main,
            RailHitAction::MainAll,
        ),
        (
            "Library",
            MainSurface::Library,
            state.main_surface == MainSurface::Library,
            RailHitAction::Library,
        ),
        (
            "Wiki",
            MainSurface::Wiki,
            state.main_surface == MainSurface::Wiki,
            RailHitAction::Wiki,
        ),
    ];
    for (idx, (label, _surface, selected, action)) in nav_items.into_iter().enumerate() {
        let style = if selected {
            Style::default()
                .bg(theme.active_bg)
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(theme.text)
        };
        let marker = if selected { "▸ " } else { "  " };
        nav_lines.push(Line::from(Span::styled(
            pad_to_width(&format!("{marker}{label}"), w),
            style,
        )));
        hits.push(RailHitZone {
            y: chunks[0].y + idx as u16,
            action,
        });
    }
    nav_lines.push(Line::from(Span::styled(
        "─".repeat(w),
        Style::default().fg(theme.border),
    )));
    frame.render_widget(Paragraph::new(nav_lines), chunks[0]);

    // Projects header
    let sort_tag = state.project_sort.label();
    let header_text = format!(" PROJECTS  [{sort_tag}] [+]");
    let hdr_line = Line::from(Span::styled(
        truncate_to_width(&header_text, w),
        Style::default()
            .fg(theme.subtle)
            .add_modifier(Modifier::BOLD),
    ));
    frame.render_widget(Paragraph::new(hdr_line), chunks[1]);
    hits.push(RailHitZone {
        y: chunks[1].y,
        action: RailHitAction::ToggleSort,
    });

    // Partition & sort projects
    let partitioned =
        partition_and_sort_projects(&state.topics, &state.threads, state.project_sort);
    let mut items: Vec<ListItem> = Vec::new();
    let mut cursor_y = chunks[2].y;
    let max_y = chunks[2].y.saturating_add(chunks[2].height);

    let mut row_ctx = ProjectRowCtx {
        state,
        theme,
        active_project,
        w,
        now_ms,
        max_y,
        cursor_y: &mut cursor_y,
        items: &mut items,
        hits: &mut hits,
    };

    for t in &partitioned.active {
        push_project_row(&mut row_ctx, t, false);
    }
    for t in &partitioned.parked {
        push_project_row(&mut row_ctx, t, true);
    }

    if !partitioned.older.is_empty() && *row_ctx.cursor_y < max_y {
        let arrow = if state.older_projects_open {
            "▾"
        } else {
            "▸"
        };
        let label = format!(" {arrow} Older Projects");
        row_ctx.items.push(ListItem::new(Line::from(Span::styled(
            pad_to_width(&label, w),
            Style::default().fg(theme.subtle),
        ))));
        row_ctx.hits.push(RailHitZone {
            y: *row_ctx.cursor_y,
            action: RailHitAction::ToggleOlder,
        });
        *row_ctx.cursor_y += 1;
        if state.older_projects_open {
            for t in &partitioned.older {
                push_project_row(&mut row_ctx, t, true);
            }
        }
    }

    frame.render_widget(List::new(items), chunks[2]);

    // Footer: Settings + live host status dot
    let settings_sel = state.main_surface == MainSurface::Settings;
    let settings_style = if settings_sel {
        Style::default()
            .bg(theme.active_bg)
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default().fg(theme.muted)
    };
    let dot_color = match (state.mode, state.ws_state) {
        (Some(ConnectionMode::Demo), _) => theme.info,
        (_, Some(WsState::Open)) => theme.success,
        (_, Some(WsState::Connecting)) => theme.warning,
        _ => theme.danger,
    };
    let host_label = if state.host_label.is_empty() {
        "local"
    } else {
        state.host_label.as_str()
    };
    let footer_lines = vec![
        Line::from(Span::styled(pad_to_width("  Settings", w), settings_style)),
        Line::from(vec![
            Span::styled("  ● ", Style::default().fg(dot_color)),
            Span::styled(
                truncate_to_width(host_label, w.saturating_sub(4)),
                Style::default().fg(theme.subtle),
            ),
        ]),
    ];
    hits.push(RailHitZone {
        y: chunks[3].y,
        action: RailHitAction::Settings,
    });
    frame.render_widget(Paragraph::new(footer_lines), chunks[3]);

    hits
}

struct ProjectRowCtx<'a, 'b> {
    state: &'a AppState,
    theme: &'a Theme,
    active_project: Option<&'a str>,
    w: usize,
    now_ms: i64,
    max_y: u16,
    cursor_y: &'b mut u16,
    items: &'b mut Vec<ListItem<'a>>,
    hits: &'b mut Vec<RailHitZone>,
}

fn push_project_row(ctx: &mut ProjectRowCtx<'_, '_>, topic: &Topic, muted: bool) {
    if *ctx.cursor_y >= ctx.max_y {
        return;
    }
    let selected = ctx.state.main_surface == MainSurface::Main
        && ctx.active_project == Some(topic.id.as_str());
    let delegated = is_delegated_project(topic);
    let has_unread = topic.unread_quiet_count.unwrap_or(0) > 0;
    let rel = latest_project_activity_iso(topic, &ctx.state.threads)
        .map(|iso| relative_time(iso, ctx.now_ms))
        .unwrap_or_default();
    let blurb =
        project_row_blurb_with_monologue(topic, &ctx.state.threads, ctx.state.monologue_enabled);

    let glyph = if delegated { "↻ " } else { "  " };
    let dot = if has_unread { "● " } else { "" };
    let right_width = dot.width() + rel.width() + usize::from(!rel.is_empty());
    let avail_title = ctx.w.saturating_sub(glyph.width() + right_width + 1);
    let title_str = truncate_to_width(&topic.title, avail_title);
    let title_used = glyph.width() + title_str.width();
    let gap = ctx.w.saturating_sub(title_used + right_width).max(1);

    let row_bg = if selected {
        ctx.theme.active_bg
    } else {
        ctx.theme.sidebar_bg
    };
    let title_fg = if selected {
        ctx.theme.heading
    } else if muted {
        ctx.theme.muted
    } else {
        ctx.theme.text
    };

    let mut spans = vec![
        Span::styled(glyph, Style::default().fg(ctx.theme.subtle).bg(row_bg)),
        Span::styled(
            title_str,
            Style::default()
                .fg(title_fg)
                .bg(row_bg)
                .add_modifier(if selected {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ),
        Span::styled(" ".repeat(gap), Style::default().bg(row_bg)),
    ];
    if has_unread {
        spans.push(Span::styled(
            "● ",
            Style::default().fg(ctx.theme.info).bg(row_bg),
        ));
    }
    if !rel.is_empty() {
        spans.push(Span::styled(
            rel,
            Style::default().fg(ctx.theme.subtle).bg(row_bg),
        ));
    }
    let line1 = Line::from(spans);

    let blurb_fg = match blurb.tone {
        ProjectBlurbTone::Warning => ctx.theme.warning,
        ProjectBlurbTone::Muted => ctx.theme.subtle,
        ProjectBlurbTone::Default => {
            if selected {
                ctx.theme.text
            } else {
                ctx.theme.subtle
            }
        }
    };
    let line2 = Line::from(Span::styled(
        pad_to_width(
            &format!(
                "  {}",
                truncate_to_width(&blurb.text, ctx.w.saturating_sub(2))
            ),
            ctx.w,
        ),
        Style::default().fg(blurb_fg).bg(row_bg),
    ));

    let lines = if *ctx.cursor_y + 1 < ctx.max_y {
        ctx.hits.push(RailHitZone {
            y: *ctx.cursor_y,
            action: RailHitAction::FocusProject(topic.id.clone()),
        });
        ctx.hits.push(RailHitZone {
            y: *ctx.cursor_y + 1,
            action: RailHitAction::FocusProject(topic.id.clone()),
        });
        *ctx.cursor_y += 2;
        vec![line1, line2]
    } else {
        ctx.hits.push(RailHitZone {
            y: *ctx.cursor_y,
            action: RailHitAction::FocusProject(topic.id.clone()),
        });
        *ctx.cursor_y += 1;
        vec![line1]
    };
    ctx.items.push(ListItem::new(lines));
}

pub fn truncate_to_width(s: &str, max_width: usize) -> String {
    if max_width == 0 {
        return String::new();
    }
    if s.width() <= max_width {
        return s.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for ch in s.chars() {
        let ch_w = unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0);
        if used + ch_w + 1 > max_width {
            out.push('…');
            break;
        }
        out.push(ch);
        used += ch_w;
    }
    out
}

pub fn pad_to_width(s: &str, width: usize) -> String {
    let truncated = truncate_to_width(s, width);
    let cur = truncated.width();
    if cur >= width {
        truncated
    } else {
        format!("{truncated}{}", " ".repeat(width - cur))
    }
}
