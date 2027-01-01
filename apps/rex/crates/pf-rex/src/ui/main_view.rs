//! Main column: header with persistent `Chat | Ledger` toggle, inline
//! `ProjectHeaderStrip`, Chat timeline (muted expandable quiet updates, inline
//! approvals, live streaming row), and Main Ledger tree view.

use pf_core::projects::topic_status_label;
use pf_core::{
    AppState, LedgerTone, LedgerTreeSection, MainViewMode, OwnershipMode, TimelineItem,
    TimelineItemKind, activity_preview_indices, build_main_ledger_tree_with_summaries,
    filter_main_ledger_tree, format_cadence_short, relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};
use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub struct MainViewLayout {
    pub header_area: Rect,
    pub strip_area: Option<Rect>,
    pub body_area: Rect,
}

pub struct MainViewParams<'a> {
    pub state: &'a AppState,
    pub timeline: &'a [TimelineItem],
    pub theme: &'a Theme,
    pub goal_editing: bool,
    pub goal_draft: &'a str,
    pub ledger_searching: bool,
    pub now_ms: i64,
    /// Subtle active-server name (multiple profiles or remote connection).
    pub server_badge: Option<&'a str>,
}

pub fn render_main_view(
    frame: &mut Frame,
    area: Rect,
    params: &MainViewParams<'_>,
) -> MainViewLayout {
    let MainViewParams {
        state,
        timeline,
        theme,
        goal_editing,
        goal_draft,
        ledger_searching,
        now_ms,
        server_badge,
    } = *params;
    let has_topic = state.active_topic().is_some();
    let strip_height = if has_topic {
        if area.width < 64 { 4 } else { 3 }
    } else {
        0
    };

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // Header strip: title + Chat | Ledger + Inbox count
            Constraint::Length(strip_height), // Optional ProjectHeaderStrip
            Constraint::Min(1),    // Chat or Ledger body
        ])
        .split(area);

    render_header(frame, chunks[0], state, theme, server_badge);

    let strip_area = if let Some(topic) = state.active_topic() {
        render_project_header_strip(frame, chunks[1], topic, theme, goal_editing, goal_draft);
        Some(chunks[1])
    } else {
        None
    };

    match state.main_view_mode {
        MainViewMode::Chat => render_chat_body(frame, chunks[2], state, timeline, theme, now_ms),
        MainViewMode::Ledger => {
            render_ledger_body(frame, chunks[2], state, ledger_searching, theme, now_ms)
        }
    }

    MainViewLayout {
        header_area: chunks[0],
        strip_area,
        body_area: chunks[2],
    }
}

fn render_header(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    theme: &Theme,
    server_badge: Option<&str>,
) {
    let w = area.width as usize;
    let title = state
        .active_topic()
        .map(|t| t.title.as_str())
        .unwrap_or("Main");
    let chat_active = state.main_view_mode == MainViewMode::Chat;
    let pending_n = state.pending_approvals().len();

    let toggle_chat = if chat_active {
        Span::styled(
            " Chat ",
            Style::default()
                .bg(theme.active_bg)
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        )
    } else {
        Span::styled(" Chat ", Style::default().fg(theme.muted))
    };
    let toggle_ledger = if !chat_active {
        Span::styled(
            " Ledger ",
            Style::default()
                .bg(theme.active_bg)
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        )
    } else {
        Span::styled(" Ledger ", Style::default().fg(theme.muted))
    };

    let inbox_badge = if pending_n > 0 {
        format!("  [Inbox:{pending_n}]")
    } else {
        String::new()
    };

    let badge = server_badge
        .map(|name| format!("[{}] ", truncate_to_width(name, 14)))
        .unwrap_or_default();
    let right_len = 17 + inbox_badge.width() + badge.width();
    let title_budget = w.saturating_sub(right_len + 2);
    let shown_title = truncate_to_width(title, title_budget);
    let pad = w.saturating_sub(shown_title.width() + right_len + 1).max(1);

    let mut spans = vec![
        Span::styled(
            format!(" {shown_title}"),
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw(" ".repeat(pad)),
        Span::styled(badge, Style::default().fg(theme.subtle)),
        Span::styled("[", Style::default().fg(theme.border)),
        toggle_chat,
        Span::styled("|", Style::default().fg(theme.border)),
        toggle_ledger,
        Span::styled("]", Style::default().fg(theme.border)),
    ];
    if !inbox_badge.is_empty() {
        spans.push(Span::styled(
            inbox_badge,
            Style::default()
                .fg(theme.warning)
                .add_modifier(Modifier::BOLD),
        ));
    }

    frame.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(theme.surface)),
        area,
    );
}

fn render_project_header_strip(
    frame: &mut Frame,
    area: Rect,
    topic: &pf_core::Topic,
    theme: &Theme,
    goal_editing: bool,
    goal_draft: &str,
) {
    let status = topic_status_label(&topic.status);
    let delegated = topic.ownership_mode == Some(OwnershipMode::Delegated);
    let mode_label = if delegated {
        "Delegated: ON"
    } else {
        "Delegated: OFF"
    };
    let prio_label = match topic.priority.unwrap_or(0) {
        p if p >= 2 => "High",
        p if p <= -1 => "Low",
        _ => "Normal",
    };
    let cadence = if delegated {
        let c = format_cadence_short(topic.check_interval_minutes);
        if c.is_empty() { "12h".to_string() } else { c }
    } else {
        String::new()
    };

    let mut row1 = vec![
        Span::styled(
            format!(" [{status}] "),
            Style::default().fg(theme.text).bg(theme.surface),
        ),
        Span::styled(
            format!(" [{mode_label}] "),
            Style::default()
                .fg(if delegated { theme.info } else { theme.muted })
                .bg(theme.surface),
        ),
    ];
    if delegated {
        row1.push(Span::styled(
            format!(" Cadence:{cadence} "),
            Style::default().fg(theme.muted).bg(theme.surface),
        ));
    }
    row1.push(Span::styled(
        format!(" Prio:{prio_label}"),
        Style::default().fg(theme.muted).bg(theme.surface),
    ));

    let goal_text = if goal_editing {
        format!("{goal_draft}_")
    } else {
        topic
            .standing_bar
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("(no standing goal — press Alt+G to edit)")
            .to_string()
    };
    let row2 = Line::from(vec![
        Span::styled(
            " Goal: ",
            Style::default().fg(theme.subtle).bg(theme.surface),
        ),
        Span::styled(
            truncate_to_width(&goal_text, area.width.saturating_sub(8) as usize),
            Style::default()
                .fg(if goal_editing {
                    theme.heading
                } else {
                    theme.text
                })
                .bg(theme.surface),
        ),
    ]);

    let block = Block::default()
        .borders(Borders::BOTTOM)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    frame.render_widget(
        Paragraph::new(vec![Line::from(row1), row2]).wrap(Wrap { trim: false }),
        inner,
    );
}

fn render_chat_body(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    timeline: &[TimelineItem],
    theme: &Theme,
    now_ms: i64,
) {
    let w = area.width.saturating_sub(2) as usize;
    let mut lines: Vec<Line> = Vec::new();

    if timeline.is_empty() && state.active_turns.is_empty() {
        lines.push(Line::from(Span::styled(
            "No activity yet in this view.",
            Style::default().fg(theme.muted),
        )));
    }

    for (idx, item) in timeline.iter().enumerate() {
        let selected = state.chat_selected == Some(idx);
        let row_bg = if selected { theme.active_bg } else { theme.bg };
        match item.kind {
            TimelineItemKind::Day => {
                lines.push(Line::from(Span::styled(
                    format!(
                        "── {} {}",
                        item.title,
                        "─".repeat(w.saturating_sub(item.title.width() + 4))
                    ),
                    Style::default().fg(theme.subtle),
                )));
            }
            TimelineItemKind::Unread => {
                lines.push(Line::from(Span::styled(
                    format!("── {} ({}) ──", item.title, item.unread_count),
                    Style::default().fg(theme.info).add_modifier(Modifier::BOLD),
                )));
            }
            TimelineItemKind::ActivityGroup => {
                let manual = state.activity_drawer_overrides.get(&item.key).copied();
                let expanded = manual == Some(true);
                let marker = if expanded { "▾" } else { "▸" };
                let dot_color = match item.outcome.as_deref() {
                    Some("active") => theme.success,
                    Some("failed") => theme.warning,
                    Some("ready") => theme.warning,
                    _ => theme.subtle,
                };
                let time_suffix = if item.time_label.is_empty() {
                    String::new()
                } else {
                    format!("  {}", item.time_label)
                };
                lines.push(Line::from(vec![
                    Span::styled(
                        format!("{marker} "),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    ),
                    Span::styled("● ", Style::default().fg(dot_color).bg(row_bg)),
                    Span::styled(
                        truncate_to_width(
                            &format!("{}{}{time_suffix}", item.title, item.text),
                            w.saturating_sub(4),
                        ),
                        Style::default().fg(theme.muted).bg(row_bg),
                    ),
                ]));

                let show_indices: Vec<usize> = match manual {
                    Some(true) => (0..item.activity_entries.len()).collect(),
                    Some(false) => Vec::new(),
                    None => activity_preview_indices(item, now_ms),
                };
                for eidx in show_indices {
                    let sub = &item.activity_entries[eidx];
                    let (sub_dot, sub_label, sub_title) = if sub.is_monologue {
                        let mono_label = if sub.is_active {
                            "Running".to_string()
                        } else if sub.monologue_runs > 1 {
                            format!("{} background runs", sub.monologue_runs)
                        } else {
                            "Background check".to_string()
                        };
                        (
                            if sub.is_active {
                                theme.success
                            } else {
                                theme.subtle
                            },
                            "Monologue",
                            mono_label,
                        )
                    } else {
                        match sub.kind {
                            TimelineItemKind::Wiki => (theme.info, "Wiki", sub.text.clone()),
                            TimelineItemKind::Land => (theme.success, "Landed", sub.title.clone()),
                            TimelineItemKind::Discard => {
                                (theme.subtle, "Discarded", sub.title.clone())
                            }
                            TimelineItemKind::Worker => match sub.outcome.as_deref() {
                                Some("landed") => (theme.success, "Landed", sub.title.clone()),
                                Some("discarded") => (theme.subtle, "Discarded", sub.title.clone()),
                                Some("failed") => (theme.warning, "Failed", sub.title.clone()),
                                _ if sub.is_active => (theme.success, "Running", sub.title.clone()),
                                _ => (theme.warning, "Ready", sub.title.clone()),
                            },
                            _ => (theme.subtle, "Update", sub.title.clone()),
                        }
                    };
                    let row_text = if sub.time_label.is_empty() {
                        format!("{sub_label:<9} {sub_title}")
                    } else {
                        format!("{sub_label:<9} {sub_title}  {}", sub.time_label)
                    };
                    lines.push(Line::from(vec![
                        Span::styled("    ● ", Style::default().fg(sub_dot).bg(row_bg)),
                        Span::styled(
                            truncate_to_width(&row_text, w.saturating_sub(6)),
                            Style::default().fg(theme.subtle).bg(row_bg),
                        ),
                    ]));
                }
            }
            TimelineItemKind::QuietUpdate => {
                let expanded = state.expanded_quiet_keys.contains(&item.key);
                let marker = if expanded { "▾" } else { "▸" };
                let proj = item
                    .topic_title
                    .as_deref()
                    .map(|t| format!(" · {t}"))
                    .unwrap_or_default();
                let header = format!("{marker} {}{proj}  {}", item.title, item.time_label);
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&header, w),
                    Style::default().fg(theme.muted).bg(row_bg),
                )));
                if expanded {
                    for body_line in item.text.lines().take(6) {
                        lines.push(Line::from(Span::styled(
                            format!("   {}", truncate_to_width(body_line, w.saturating_sub(4))),
                            Style::default().fg(theme.subtle).bg(row_bg),
                        )));
                    }
                }
            }
            TimelineItemKind::User => {
                lines.push(Line::from(vec![
                    Span::styled(
                        "You ",
                        Style::default()
                            .fg(theme.accent)
                            .bg(row_bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        item.time_label.clone(),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    ),
                ]));
                for text_line in item.text.lines() {
                    lines.push(Line::from(Span::styled(
                        format!("  {text_line}"),
                        Style::default().fg(theme.text).bg(row_bg),
                    )));
                }
            }
            TimelineItemKind::Assistant => {
                let who = item.model.as_deref().unwrap_or("Assistant");
                lines.push(Line::from(vec![
                    Span::styled(
                        format!("{who} "),
                        Style::default()
                            .fg(theme.heading)
                            .bg(row_bg)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        item.time_label.clone(),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    ),
                ]));
                for text_line in item.text.lines() {
                    lines.push(Line::from(Span::styled(
                        format!("  {text_line}"),
                        Style::default().fg(theme.text).bg(row_bg),
                    )));
                }
                for tc in item.tool_calls.iter().take(3) {
                    let ok = if tc.ok { "✓" } else { "✗" };
                    let label = tc.label.as_deref().unwrap_or(&tc.name);
                    let sum = tc.summary.as_deref().unwrap_or("");
                    lines.push(Line::from(Span::styled(
                        format!("  {ok} {label} {sum}"),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    )));
                }
            }
            TimelineItemKind::Worker | TimelineItemKind::Branch => {
                let is_branch = item.kind == TimelineItemKind::Branch;
                let (dot_color, label) = if is_branch {
                    (theme.info, "Branch")
                } else {
                    match item.outcome.as_deref() {
                        Some("landed") => (theme.success, "Landed"),
                        Some("discarded") => (theme.subtle, "Discarded"),
                        Some("failed") => (theme.warning, "Failed"),
                        _ => (theme.info, "Worker"),
                    }
                };
                lines.push(Line::from(vec![
                    Span::styled("  ● ", Style::default().fg(dot_color).bg(row_bg)),
                    Span::styled(
                        truncate_to_width(
                            &format!("{label:<9} {}  {}", item.title, item.time_label),
                            w.saturating_sub(4),
                        ),
                        Style::default()
                            .fg(if is_branch { theme.info } else { theme.muted })
                            .bg(row_bg),
                    ),
                ]));
            }
            TimelineItemKind::Approval => {
                let status = item.approval_status.as_deref().unwrap_or("requested");
                if status == "requested" || status == "pending" {
                    lines.push(Line::from(vec![
                        Span::styled(
                            "⚠ Approval: ",
                            Style::default()
                                .fg(theme.warning)
                                .bg(row_bg)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            truncate_to_width(&item.title, w.saturating_sub(28)),
                            Style::default().fg(theme.heading).bg(row_bg),
                        ),
                        Span::styled("  [Ctrl+A]", Style::default().fg(theme.warning).bg(row_bg)),
                    ]));
                } else {
                    let dec = item.approval_decision.as_deref().unwrap_or(status);
                    lines.push(Line::from(Span::styled(
                        truncate_to_width(&format!("  Approval {dec}: {}", item.title), w),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    )));
                }
            }
            TimelineItemKind::Wiki => {
                lines.push(Line::from(vec![
                    Span::styled("  ● ", Style::default().fg(theme.info).bg(row_bg)),
                    Span::styled(
                        truncate_to_width(
                            &format!("{:<9} {}  {}", "Wiki", item.text, item.time_label),
                            w.saturating_sub(4),
                        ),
                        Style::default().fg(theme.subtle).bg(row_bg),
                    ),
                ]));
            }
            TimelineItemKind::Land
            | TimelineItemKind::Discard
            | TimelineItemKind::Session
            | TimelineItemKind::Chapter
            | TimelineItemKind::Unknown => {
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&format!("  {} {}", item.title, item.text), w),
                    Style::default().fg(theme.subtle).bg(row_bg),
                )));
            }
        }
    }

    // Live streaming row (main + any active turn)
    for turn in state.active_turns.values() {
        let model = turn.model.as_deref().unwrap_or(&turn.provider);
        lines.push(Line::from(Span::styled(
            format!("● {model} (streaming…)"),
            Style::default().fg(theme.info).add_modifier(Modifier::BOLD),
        )));
        for sline in turn
            .streaming_text
            .lines()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            lines.push(Line::from(Span::styled(
                format!("  {sline}"),
                Style::default().fg(theme.text),
            )));
        }
        for tc in turn
            .tools
            .iter()
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            lines.push(Line::from(Span::styled(
                format!("  ⋯ {} [{}]", tc.tool, tc.status),
                Style::default().fg(theme.subtle),
            )));
        }
    }

    // Scroll from bottom using wrapped visual line heights so newest lines never clip on 46x24.
    let visible = area.height as usize;
    let wrap_w = area.width.max(1) as usize;
    let visual_heights: Vec<usize> = lines
        .iter()
        .map(|l| {
            let lw = l.width();
            if lw == 0 { 1 } else { lw.div_ceil(wrap_w) }
        })
        .collect();
    let total_vis: usize = visual_heights.iter().sum();
    let skip_from_bottom = state.chat_scroll.min(total_vis.saturating_sub(visible));

    let mut end_idx = lines.len();
    let mut dropped = 0usize;
    while end_idx > 0 && dropped + visual_heights[end_idx - 1] <= skip_from_bottom {
        end_idx -= 1;
        dropped += visual_heights[end_idx];
    }
    let mut start_idx = end_idx;
    let mut used = 0usize;
    while start_idx > 0 && used + visual_heights[start_idx - 1] <= visible {
        start_idx -= 1;
        used += visual_heights[start_idx];
    }
    // Always show at least the last line in range if a single line wraps taller than viewport.
    if start_idx == end_idx && end_idx > 0 {
        start_idx = end_idx - 1;
    }

    let paragraph = Paragraph::new(lines[start_idx..end_idx].to_vec())
        .wrap(Wrap { trim: false })
        .style(Style::default().bg(theme.bg));
    frame.render_widget(paragraph, area);
}

fn render_ledger_body(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ledger_searching: bool,
    theme: &Theme,
    now_ms: i64,
) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(1)])
        .split(area);

    let search_hint = if ledger_searching {
        format!("  Search: {}▌", state.ledger_query)
    } else if !state.ledger_query.is_empty() {
        format!("  Search: {}", state.ledger_query)
    } else {
        "  (Alt+F filter · Alt+S search)".to_string()
    };
    let filter_bar = Line::from(vec![
        Span::styled(
            format!(" Filter: [{}] ", state.ledger_filter.label()),
            Style::default().fg(theme.accent),
        ),
        Span::styled(
            truncate_to_width(&search_hint, chunks[0].width.saturating_sub(24) as usize),
            Style::default().fg(if ledger_searching {
                theme.heading
            } else {
                theme.subtle
            }),
        ),
    ]);
    frame.render_widget(Paragraph::new(filter_bar), chunks[0]);

    let topic_filters = pf_core::effective_topic_filters(state);
    let base = build_main_ledger_tree_with_summaries(
        &state.threads,
        &state.ledger,
        &state.topics,
        topic_filters,
        &state.ledger_summaries,
        Some(now_ms),
    );
    let filtered = filter_main_ledger_tree(&base, state.ledger_filter, &state.ledger_query);

    let w = chunks[1].width.saturating_sub(2) as usize;
    let mut lines: Vec<Line> = Vec::new();
    let mut last_section: Option<LedgerTreeSection> = None;

    for (idx, item) in filtered.iter().enumerate() {
        if last_section != Some(item.section) {
            last_section = Some(item.section);
            lines.push(Line::from(Span::styled(
                format!(" {} ", item.section.label()),
                Style::default()
                    .fg(theme.subtle)
                    .add_modifier(Modifier::BOLD),
            )));
        }
        let selected = idx == state.ledger_selected;
        let bg = if selected { theme.active_bg } else { theme.bg };
        let dot_color = match item.tone {
            LedgerTone::Success => theme.success,
            LedgerTone::Warning => theme.warning,
            LedgerTone::Info => theme.info,
            LedgerTone::Muted => theme.subtle,
        };
        let open = state.expanded_ledger_ids.contains(&item.id);
        let arrow = if open { "▾" } else { "▸" };
        let rel = relative_time(&item.timestamp, now_ms);
        let mono_tag = if item.is_monologue {
            " [Monologue]"
        } else {
            ""
        };
        let rev_badge = if item.is_reviewer { " [Review]" } else { "" };
        let rev_tag = if !item.review_rounds.is_empty() {
            format!(" · {} review", item.review_rounds.len())
        } else {
            String::new()
        };
        let link_chips = if !item.page_ids.is_empty() || !item.design_ids.is_empty() {
            let mut tags = Vec::new();
            if !item.page_ids.is_empty() {
                tags.push(format!("{}p", item.page_ids.len()));
            }
            if !item.design_ids.is_empty() {
                tags.push(format!("{}d", item.design_ids.len()));
            }
            format!(" [{}]", tags.join("/"))
        } else {
            String::new()
        };
        let prefix = format!("{arrow} ● ");
        let badges = format!("{mono_tag}{rev_badge}");
        let trailing = format!("{rev_tag}{link_chips}  {rel}");
        let fixed_w = prefix.width() + badges.width();
        let avail = w.saturating_sub(fixed_w);
        let (title_shown, summary_shown, trailing_shown) = if avail <= trailing.width() + 4 {
            (
                truncate_to_width(&item.title, avail),
                String::new(),
                String::new(),
            )
        } else {
            let content_budget = avail.saturating_sub(trailing.width());
            let title_budget = item.title.width().min(content_budget);
            let rem = content_budget.saturating_sub(title_budget);
            let summary_shown = if rem > 2 && !item.summary.is_empty() {
                format!("  {}", truncate_to_width(&item.summary, rem - 2))
            } else {
                String::new()
            };
            (
                truncate_to_width(&item.title, title_budget),
                summary_shown,
                trailing,
            )
        };
        let text = format!("{prefix}{title_shown}{badges}{summary_shown}{trailing_shown}");
        lines.push(Line::from(Span::styled(
            text,
            Style::default()
                .fg(if selected { theme.heading } else { dot_color })
                .bg(bg),
        )));
        if open {
            if let Some(recap) = item.recap.as_deref()
                && !recap.is_empty()
                && recap != item.summary
            {
                lines.push(Line::from(Span::styled(
                    format!(
                        "    Recap: {}",
                        truncate_to_width(recap, w.saturating_sub(11))
                    ),
                    Style::default().fg(theme.text).bg(bg),
                )));
            }
            if let Some(detail) = item.detail.as_deref() {
                lines.push(Line::from(Span::styled(
                    format!("    {}", truncate_to_width(detail, w.saturating_sub(4))),
                    Style::default().fg(theme.muted).bg(bg),
                )));
            }
            for child in &item.children {
                let child_mono = if child.is_monologue {
                    " [Monologue]"
                } else {
                    ""
                };
                lines.push(Line::from(Span::styled(
                    format!(
                        "    ├─ {}{child_mono} · {}",
                        truncate_to_width(&child.title, 28),
                        truncate_to_width(&child.summary, w.saturating_sub(36))
                    ),
                    Style::default().fg(theme.subtle).bg(bg),
                )));
            }
            for rev in &item.review_rounds {
                lines.push(Line::from(Span::styled(
                    format!(
                        "    └─ [Review] {} · {}",
                        truncate_to_width(&rev.title, 24),
                        truncate_to_width(&rev.summary, w.saturating_sub(40))
                    ),
                    Style::default().fg(theme.info).bg(bg),
                )));
            }
            if !item.page_ids.is_empty() || !item.design_ids.is_empty() {
                let mut chip_labels = Vec::new();
                for pid in &item.page_ids {
                    if let Some(p) = state.pages.iter().find(|p| &p.id == pid) {
                        chip_labels.push(format!("Page: {}", p.title));
                    }
                }
                for did in &item.design_ids {
                    if let Some(d) = state.designs.iter().find(|d| &d.id == did) {
                        chip_labels.push(format!("Design: {}", d.title));
                    }
                }
                if !chip_labels.is_empty() {
                    lines.push(Line::from(Span::styled(
                        format!(
                            "    Linked: {}",
                            truncate_to_width(&chip_labels.join(" · "), w.saturating_sub(12))
                        ),
                        Style::default().fg(theme.accent).bg(bg),
                    )));
                }
            }
        }
    }

    if lines.is_empty() {
        lines.push(Line::from(Span::styled(
            " No matching ledger entries.",
            Style::default().fg(theme.muted),
        )));
    }

    let visible = chunks[1].height as usize;
    let max_scroll = lines.len().saturating_sub(visible);
    let scroll = state.ledger_scroll.min(max_scroll);
    let end = (scroll + visible).min(lines.len());
    frame.render_widget(
        Paragraph::new(lines[scroll..end].to_vec()).style(Style::default().bg(theme.bg)),
        chunks[1],
    );
}
