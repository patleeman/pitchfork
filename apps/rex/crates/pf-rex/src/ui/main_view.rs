//! Main column: header with persistent `Chat | Ledger` toggle, inline
//! `ProjectHeaderStrip`, Chat timeline (muted expandable quiet updates, inline
//! approvals, live streaming row), and Main Ledger tree view.

use pf_core::projects::topic_status_label;
use pf_core::state::ConnectionMode;
use pf_core::{
    AppState, LedgerTone, LedgerTreeSection, MainViewMode, OwnershipMode, TimelineItem,
    TimelineItemKind, activity_preview_indices, build_main_ledger_tree_with_summaries,
    filter_main_ledger_tree, format_cadence_short, format_provider_display_name, relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Padding, Paragraph, Wrap};
use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

pub struct MainViewLayout {
    pub header_area: Rect,
    pub header_toggle_rect: Option<Rect>,
    pub strip_area: Option<Rect>,
    pub body_area: Rect,
    pub ledger_scroll_applied: usize,
    pub ledger_max_scroll: usize,
}

pub struct MainViewParams<'a> {
    pub state: &'a AppState,
    pub timeline: &'a [TimelineItem],
    pub theme: &'a Theme,
    pub goal_editing: bool,
    pub goal_draft: &'a str,
    pub ledger_searching: bool,
    pub ledger_manual_scroll: bool,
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
        ledger_manual_scroll,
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
            Constraint::Length(1), // Header strip: title + Chat | Ledger + Attention count
            Constraint::Length(strip_height), // Optional ProjectHeaderStrip
            Constraint::Min(1),    // Chat or Ledger body
        ])
        .split(area);

    let header_toggle_rect = render_header(frame, chunks[0], state, theme, server_badge);

    let strip_area = if let Some(topic) = state.active_topic() {
        render_project_header_strip(
            frame,
            chunks[1],
            topic,
            theme,
            goal_editing,
            goal_draft,
            now_ms,
            state.monologue_enabled,
        );
        Some(chunks[1])
    } else {
        None
    };

    let (ledger_scroll_applied, ledger_max_scroll) = match state.main_view_mode {
        MainViewMode::Chat => {
            render_chat_body(frame, chunks[2], state, timeline, theme, now_ms);
            (state.ledger_scroll, 0)
        }
        MainViewMode::Ledger => render_ledger_body(
            frame,
            chunks[2],
            state,
            ledger_searching,
            ledger_manual_scroll,
            theme,
            now_ms,
        ),
    };

    MainViewLayout {
        header_area: chunks[0],
        header_toggle_rect,
        strip_area,
        body_area: chunks[2],
        ledger_scroll_applied,
        ledger_max_scroll,
    }
}

fn render_header(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    theme: &Theme,
    server_badge: Option<&str>,
) -> Option<Rect> {
    let w = area.width as usize;
    let title = state
        .active_topic()
        .map(|t| t.title.as_str())
        .unwrap_or("Main");
    let chat_active = state.main_view_mode == MainViewMode::Chat;
    let attention_n = state.open_attention_items().len();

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

    let attention_badge = if attention_n > 0 {
        format!("  [Attention:{attention_n}]")
    } else {
        String::new()
    };

    let badge = server_badge
        .map(|name| format!("[{}] ", truncate_to_width(name, 14)))
        .unwrap_or_default();
    let toggle_w = 17usize; // "[ Chat | Ledger ]"
    let right_len = toggle_w + attention_badge.width() + badge.width();
    let title_budget = w.saturating_sub(right_len + 2);
    let shown_title = truncate_to_width(title, title_budget);
    let pad = w.saturating_sub(shown_title.width() + right_len + 1).max(1);
    let toggle_x = area
        .x
        .saturating_add((1 + shown_title.width() + pad + badge.width()) as u16);
    let header_toggle_rect = if (toggle_x as usize) < (area.x as usize + w) {
        let rem_w = (area.x as usize + w).saturating_sub(toggle_x as usize);
        Some(Rect::new(toggle_x, area.y, (toggle_w.min(rem_w)) as u16, 1))
    } else {
        None
    };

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
    if !attention_badge.is_empty() {
        spans.push(Span::styled(
            attention_badge,
            Style::default()
                .fg(theme.warning)
                .add_modifier(Modifier::BOLD),
        ));
    }

    frame.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(theme.surface)),
        area,
    );
    header_toggle_rect
}

#[allow(clippy::too_many_arguments)]
fn render_project_header_strip(
    frame: &mut Frame,
    area: Rect,
    topic: &pf_core::Topic,
    theme: &Theme,
    goal_editing: bool,
    goal_draft: &str,
    now_ms: i64,
    monologue_enabled: Option<bool>,
) {
    let status = topic_status_label(&topic.status);
    let status_lower = topic.status.to_ascii_lowercase();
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
        if c.is_empty() { "6h".to_string() } else { c }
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
    if delegated {
        if status_lower == "parked" || status_lower == "queued" {
            row1.push(Span::styled(
                format!(" · Paused while {status_lower}"),
                Style::default().fg(theme.subtle).bg(theme.surface),
            ));
        } else if monologue_enabled == Some(false) {
            row1.push(Span::styled(
                " · Monologue paused (Alt+B enable)",
                Style::default().fg(theme.warning).bg(theme.surface),
            ));
        } else if let Some(iso) = topic.last_reconciled_at.as_deref() {
            let rel = relative_time(iso, now_ms);
            let label = if rel.is_empty() {
                " · Not checked yet".to_string()
            } else {
                format!(" · Checked {rel}")
            };
            row1.push(Span::styled(
                label,
                Style::default().fg(theme.subtle).bg(theme.surface),
            ));
        } else {
            row1.push(Span::styled(
                " · Not checked yet",
                Style::default().fg(theme.subtle).bg(theme.surface),
            ));
        }
    }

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
        render_empty_welcome_card(frame, area, state, theme);
        return;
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
        let label = if turn.owner_id == "main" {
            format!("● {model} (streaming… · Esc/Ctrl+C stop)")
        } else {
            format!("● {model} (streaming…)")
        };
        lines.push(Line::from(Span::styled(
            label,
            Style::default().fg(theme.info).add_modifier(Modifier::BOLD),
        )));
        let display_streaming = pf_core::clean_assistant_streaming_text(&turn.streaming_text);
        for sline in display_streaming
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

fn render_empty_welcome_card(frame: &mut Frame, area: Rect, state: &AppState, theme: &Theme) {
    let w = area.width.saturating_sub(4).clamp(24, 68).min(area.width);
    if w < 16 || area.height < 4 {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "Ready — ask Main below.",
                Style::default().fg(theme.muted),
            )))
            .style(Style::default().bg(theme.bg)),
            area,
        );
        return;
    }

    let inner_w = w.saturating_sub(4); // 2 border cols + Padding::horizontal(1)
    let title = if let Some(topic) = state.active_topic() {
        format!(
            " {} ",
            truncate_to_width(&topic.title, w.saturating_sub(6) as usize)
        )
    } else {
        " Welcome to Pitchfork ".to_string()
    };

    let server_line = match state.mode {
        Some(ConnectionMode::Live) => {
            let url = if state.base_url.is_empty() {
                state.host_label.as_str()
            } else {
                state.base_url.as_str()
            };
            Line::from(vec![
                Span::styled("Server: ", Style::default().fg(theme.subtle)),
                Span::styled(
                    format!("Connected · {url}"),
                    Style::default().fg(theme.success),
                ),
            ])
        }
        Some(ConnectionMode::Demo) => Line::from(vec![
            Span::styled("Server: ", Style::default().fg(theme.subtle)),
            Span::styled("Offline demo mode", Style::default().fg(theme.info)),
        ]),
        Some(ConnectionMode::Connecting) => Line::from(vec![
            Span::styled("Server: ", Style::default().fg(theme.subtle)),
            Span::styled("Connecting to fkd…", Style::default().fg(theme.muted)),
        ]),
        _ => Line::from(vec![
            Span::styled("Server: ", Style::default().fg(theme.subtle)),
            Span::styled(
                format!(
                    "Offline ({})",
                    if state.base_url.is_empty() {
                        "fkd not running"
                    } else {
                        state.base_url.as_str()
                    }
                ),
                Style::default().fg(theme.warning),
            ),
        ]),
    };

    let ready_provider = state.providers.iter().find(|p| {
        p.enabled != Some(false)
            && matches!(
                p.health.status.to_ascii_lowercase().as_str(),
                "" | "available" | "ready" | "ok" | "healthy"
            )
    });

    let harness_line = if matches!(state.mode, Some(ConnectionMode::Offline) | None) {
        Line::from(Span::styled(
            "Run fk daemon start to launch fkd, or fk setup to configure a harness.",
            Style::default().fg(theme.warning),
        ))
    } else if let Some(prov_id) = state.selected_provider.as_deref() {
        let matched = state.providers.iter().find(|p| p.id == prov_id);
        let is_unavailable = matched.is_some_and(|p| {
            matches!(
                p.health.status.to_ascii_lowercase().as_str(),
                "unavailable" | "missing_executable" | "error"
            )
        });
        if is_unavailable && ready_provider.is_none() {
            Line::from(Span::styled(
                "Run fk setup to connect Claude Code, Codex, or another harness.",
                Style::default().fg(theme.warning),
            ))
        } else {
            let label = format_provider_display_name(prov_id);
            let model = state
                .selected_model
                .as_deref()
                .map(|m| format!(" · {m}"))
                .unwrap_or_default();
            Line::from(vec![
                Span::styled("Harness: ", Style::default().fg(theme.subtle)),
                Span::styled(
                    format!("{label}{model}"),
                    Style::default().fg(theme.heading),
                ),
            ])
        }
    } else if let Some(p) = ready_provider {
        Line::from(vec![
            Span::styled("Harness: ", Style::default().fg(theme.subtle)),
            Span::styled(
                format_provider_display_name(&p.id),
                Style::default().fg(theme.heading),
            ),
        ])
    } else {
        Line::from(Span::styled(
            "Run fk setup to connect Claude Code, Codex, or another harness.",
            Style::default().fg(theme.warning),
        ))
    };

    let prompt_line = if state.active_topic().is_some() {
        "No messages in this Project yet. Send a message below to start."
    } else {
        "Ask Main anything below, or type / to browse skills and commands."
    };
    let hints = if inner_w < 64 {
        "Enter send · / skills · Ctrl+M model · ? help"
    } else {
        "Enter send · / skills · Ctrl+M model · Ctrl+A attention · ? help"
    };

    let lines = vec![
        server_line,
        harness_line,
        Line::from(""),
        Line::from(Span::styled(prompt_line, Style::default().fg(theme.text))),
        Line::from(""),
        Line::from(Span::styled(hints, Style::default().fg(theme.subtle))),
    ];
    let wrapped_lines = count_wrapped_lines(&lines, inner_w.max(1) as usize);
    let paragraph = Paragraph::new(lines)
        .wrap(Wrap { trim: false })
        .style(Style::default().bg(theme.surface));
    let h = (wrapped_lines.saturating_add(2) as u16)
        .min(area.height)
        .max(4.min(area.height));

    let x = area.x + area.width.saturating_sub(w) / 2;
    let y = area.y + area.height.saturating_sub(h) / 2;
    let card_area = Rect::new(x, y, w, h);

    let block = Block::default()
        .title(Span::styled(
            title,
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        ))
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(card_area);
    frame.render_widget(block, card_area);
    frame.render_widget(paragraph, inner);
}

/// Counts visual rows produced by word-wrapping `lines` inside `max_width` columns
/// without relying on `ratatui`'s unstable `rendered-line-info` feature.
fn count_wrapped_lines(lines: &[Line<'_>], max_width: usize) -> usize {
    if max_width == 0 {
        return lines.len();
    }
    let mut total = 0usize;
    for line in lines {
        let mut text = String::new();
        for span in &line.spans {
            text.push_str(span.content.as_ref());
        }
        if text.is_empty() {
            total += 1;
            continue;
        }
        let mut row_w = 0usize;
        let mut rows = 1usize;
        for chunk in text.split_inclusive(' ') {
            let trimmed_w = chunk.trim_end_matches(' ').width();
            let chunk_w = chunk.width();
            if row_w == 0 {
                if chunk_w <= max_width {
                    row_w = chunk_w;
                } else {
                    rows += trimmed_w.saturating_sub(1) / max_width;
                    row_w = (chunk_w % max_width).max(usize::from(chunk_w > 0));
                }
            } else if row_w + trimmed_w <= max_width {
                row_w += chunk_w;
                if row_w > max_width {
                    row_w = max_width;
                }
            } else {
                rows += 1;
                if chunk_w <= max_width {
                    row_w = chunk_w;
                } else {
                    rows += trimmed_w.saturating_sub(1) / max_width;
                    row_w = (chunk_w % max_width).max(usize::from(chunk_w > 0));
                }
            }
        }
        total += rows;
    }
    total
}

fn render_ledger_body(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ledger_searching: bool,
    ledger_manual_scroll: bool,
    theme: &Theme,
    now_ms: i64,
) -> (usize, usize) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(1)])
        .split(area);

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
    let mut selected_range: Option<(usize, usize)> = None;
    let clamped_selected = if filtered.is_empty() {
        0
    } else {
        state.ledger_selected.min(filtered.len() - 1)
    };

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
        let selected = idx == clamped_selected;
        let item_start = lines.len();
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
        if selected {
            selected_range = Some((item_start, lines.len().saturating_sub(1)));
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
    let scroll = compute_ledger_scroll(
        state.ledger_scroll,
        max_scroll,
        visible,
        selected_range,
        ledger_manual_scroll,
    );
    let end = (scroll + visible).min(lines.len());

    let pos_hint = if lines.len() > visible && visible > 0 {
        format!(" [{}-{}/{}]", scroll + 1, end, lines.len())
    } else {
        String::new()
    };
    let search_hint = if ledger_searching {
        format!("  Search: {}▌", state.ledger_query)
    } else if !state.ledger_query.is_empty() {
        format!("  Search: {}", state.ledger_query)
    } else {
        "  (Alt+F filter · Alt+S search)".to_string()
    };
    let filter_label = format!(" Filter: [{}] ", state.ledger_filter.label());
    let right_budget = chunks[0]
        .width
        .saturating_sub((filter_label.width() + pos_hint.width()) as u16)
        as usize;
    let filter_bar = Line::from(vec![
        Span::styled(filter_label, Style::default().fg(theme.accent)),
        Span::styled(
            truncate_to_width(&search_hint, right_budget),
            Style::default().fg(if ledger_searching {
                theme.heading
            } else {
                theme.subtle
            }),
        ),
        Span::styled(pos_hint, Style::default().fg(theme.subtle)),
    ]);
    frame.render_widget(Paragraph::new(filter_bar), chunks[0]);
    frame.render_widget(
        Paragraph::new(lines[scroll..end].to_vec()).style(Style::default().bg(theme.bg)),
        chunks[1],
    );
    (scroll, max_scroll)
}

/// Computes the clamped vertical scroll offset for the Ledger view.
/// When not manually scrolled, keeps the selected item's header (and tail when it fits)
/// inside `[scroll, scroll + visible)`.
pub fn compute_ledger_scroll(
    current_scroll: usize,
    max_scroll: usize,
    visible: usize,
    selected_range: Option<(usize, usize)>,
    manual_scroll: bool,
) -> usize {
    let mut scroll = current_scroll.min(max_scroll);
    if !manual_scroll
        && visible > 0
        && let Some((sel_start, sel_end)) = selected_range
    {
        if sel_end >= scroll.saturating_add(visible) {
            scroll = sel_end.saturating_sub(visible.saturating_sub(1));
        }
        if sel_start < scroll {
            scroll = sel_start;
        }
    }
    scroll.min(max_scroll)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_ledger_scroll_handles_usize_max_without_overflow() {
        assert_eq!(
            compute_ledger_scroll(0, 100, 10, Some((usize::MAX - 2, usize::MAX)), false),
            100
        );
        assert_eq!(
            compute_ledger_scroll(
                usize::MAX,
                usize::MAX,
                10,
                Some((usize::MAX, usize::MAX)),
                false
            ),
            usize::MAX - 9
        );
        assert_eq!(compute_ledger_scroll(0, 50, 10, Some((15, 15)), false), 6);
    }
}
