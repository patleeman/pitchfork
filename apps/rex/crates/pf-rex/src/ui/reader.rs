//! Rich `Page` & `Design` reader with styled Markdown (headings, bullets,
//! code blocks, diffs, inline `::page`/`::design` links), Design screen list +
//! `pf-media` preview canvas, and inline `async: true` review comment drawer.

use pf_core::{
    AppState, ArtifactKind, DesignDetail, PageDetail, extract_inline_links, relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};

use crate::ui::media_overlay::MediaSlot;
use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Default, Clone)]
pub struct ReaderUiState {
    pub scroll: usize,
    pub comments_open: bool,
    pub comment_selected: usize,
    pub comment_input_mode: CommentInputMode,
    pub comment_draft: String,
    pub reply_target_id: Option<String>,
    pub selected_link_idx: usize,
    pub sending_reviews: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum CommentInputMode {
    #[default]
    None,
    NewComment,
    Reply,
}

pub fn render_page_reader(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &ReaderUiState,
    theme: &Theme,
    now_ms: i64,
) {
    let Some(page_id) = state.active_page_id.as_deref() else {
        render_missing(frame, area, "No page selected.", theme);
        return;
    };
    let page: Option<&PageDetail> = state.page_details.get(page_id);
    let summary = state.pages.iter().find(|p| p.id == page_id);
    let title = page
        .map(|p| p.title.as_str())
        .or_else(|| summary.map(|s| s.title.as_str()))
        .unwrap_or("Page");
    let body = page
        .map(|p| p.body.as_str())
        .or_else(|| summary.map(|s| s.body_preview.as_str()))
        .unwrap_or("");
    let links = extract_inline_links(body);

    let draft_count = state
        .draft_review_notes
        .iter()
        .filter(|n| n.artifact_kind == "page" && n.artifact_id == page_id)
        .count();
    let comment_count = page.map(|p| p.comments.len()).unwrap_or(0);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // Header
            Constraint::Min(1),    // Body (+ optional comments drawer)
            Constraint::Length(1), // Action footer
        ])
        .split(area);

    let hdr = format!(
        " Page: {}  ·  {} comments{}",
        title,
        comment_count,
        if draft_count > 0 {
            format!(" · {draft_count} draft")
        } else {
            String::new()
        }
    );
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(&hdr, chunks[0].width as usize),
            Style::default()
                .fg(theme.heading)
                .bg(theme.surface)
                .add_modifier(Modifier::BOLD),
        ))),
        chunks[0],
    );

    let (body_area, comment_area) = split_reader_and_comments(chunks[1], ui.comments_open);

    let mut md_lines = render_markdown_lines(body, body_area.width as usize, theme);
    if !links.is_empty() {
        md_lines.push(Line::from(""));
        md_lines.push(Line::from(Span::styled(
            " Linked Artifacts ([o] open next):",
            Style::default()
                .fg(theme.accent)
                .add_modifier(Modifier::BOLD),
        )));
        for (i, lnk) in links.iter().enumerate() {
            let tag = match lnk.kind {
                ArtifactKind::Page => "Page",
                ArtifactKind::Design => "Design",
            };
            let sel = i == ui.selected_link_idx % links.len();
            md_lines.push(Line::from(Span::styled(
                truncate_to_width(
                    &format!("   {} [{tag}] {}", if sel { "▸" } else { "·" }, lnk.label),
                    body_area.width as usize,
                ),
                Style::default().fg(if sel { theme.heading } else { theme.info }),
            )));
        }
    }

    let visible = body_area.height as usize;
    let start = ui.scroll.min(md_lines.len().saturating_sub(visible));
    let slice = &md_lines[start..md_lines.len().min(start + visible)];
    frame.render_widget(
        Paragraph::new(slice.to_vec())
            .wrap(Wrap { trim: false })
            .style(Style::default().bg(theme.bg)),
        body_area,
    );

    if let Some(ca) = comment_area {
        render_page_comments_panel(frame, ca, page, state, ui, theme, now_ms);
    }

    let footer = if area.width < 64 {
        " [Esc]Back [c]Comments [a]Add [S]Send"
    } else {
        " [Esc] Library · [c] Comments · [a] Add Note · [r] Reply · [x] Resolve · [S] Send Review (async) · [o] Open Link"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(footer, chunks[2].width as usize),
            Style::default().fg(theme.subtle).bg(theme.surface),
        ))),
        chunks[2],
    );
}

pub fn render_design_reader(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &ReaderUiState,
    theme: &Theme,
    now_ms: i64,
    media_slots: &mut Vec<MediaSlot>,
) {
    let Some(design_id) = state.active_design_id.as_deref() else {
        render_missing(frame, area, "No design selected.", theme);
        return;
    };
    let design: Option<&DesignDetail> = state.design_details.get(design_id);
    let summary = state.designs.iter().find(|d| d.id == design_id);
    let title = design
        .map(|d| d.title.as_str())
        .or_else(|| summary.map(|s| s.title.as_str()))
        .unwrap_or("Design");
    let screens = design
        .map(|d| d.screens.as_slice())
        .or_else(|| summary.map(|s| s.screens.as_slice()))
        .unwrap_or(&[]);
    let screen_idx = state
        .active_design_screen_idx
        .min(screens.len().saturating_sub(1));
    let active_screen = screens.get(screen_idx);
    let thumb_rev = design
        .and_then(|d| d.thumbnail_rev.as_deref())
        .or_else(|| summary.and_then(|s| s.thumbnail_rev.as_deref()))
        .or_else(|| design.map(|d| d.rev.as_str()))
        .unwrap_or("");

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Min(1),
            Constraint::Length(1),
        ])
        .split(area);

    let draft_count = state
        .draft_review_notes
        .iter()
        .filter(|n| n.artifact_kind == "design" && n.artifact_id == design_id)
        .count();
    let comment_count = design.map(|d| d.comments.len()).unwrap_or(0);
    let hdr = format!(
        " Design: {}  ·  {} screens · {} comments{}",
        title,
        screens.len(),
        comment_count,
        if draft_count > 0 {
            format!(" · {draft_count} draft")
        } else {
            String::new()
        }
    );
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(&hdr, chunks[0].width as usize),
            Style::default()
                .fg(theme.heading)
                .bg(theme.surface)
                .add_modifier(Modifier::BOLD),
        ))),
        chunks[0],
    );

    let (main_area, comment_area) = split_reader_and_comments(chunks[1], ui.comments_open);
    let show_screen_list = main_area.width >= 58 && !screens.is_empty();
    let (list_area, canvas_area) = if show_screen_list {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(24), Constraint::Min(12)])
            .split(main_area);
        (Some(cols[0]), cols[1])
    } else {
        (None, main_area)
    };

    if let Some(la) = list_area {
        let block = Block::default()
            .title(" Screens ")
            .borders(Borders::RIGHT)
            .border_style(Style::default().fg(theme.border))
            .style(Style::default().bg(theme.sidebar_bg));
        let inner = block.inner(la);
        frame.render_widget(block, la);
        let lines: Vec<Line> = screens
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let sel = i == screen_idx;
                let bg = if sel {
                    theme.active_bg
                } else {
                    theme.sidebar_bg
                };
                Line::from(Span::styled(
                    truncate_to_width(
                        &format!("{} {}", if sel { "▸" } else { " " }, s.title),
                        inner.width as usize,
                    ),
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
        frame.render_widget(Paragraph::new(lines), inner);
    }

    // Preview canvas + notes
    let notes_h = if canvas_area.height >= 10 { 4 } else { 2 };
    let canvas_split = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(3), Constraint::Length(notes_h)])
        .split(canvas_area);

    let preview_block = Block::default()
        .title(truncate_to_width(
            &format!(
                " {} [z Zoom] ",
                active_screen
                    .map(|s| s.title.as_str())
                    .unwrap_or("Preview Canvas")
            ),
            canvas_split[0].width.saturating_sub(2) as usize,
        ))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let p_inner = preview_block.inner(canvas_split[0]);
    frame.render_widget(preview_block, canvas_split[0]);

    if p_inner.width >= 6 && p_inner.height >= 2 {
        let key = format!("design_thumb:{design_id}:{thumb_rev}");
        media_slots.push(MediaSlot {
            key,
            design_id: Some(design_id.to_string()),
            thumbnail_rev: (!thumb_rev.is_empty()).then(|| thumb_rev.to_string()),
            rect: p_inner,
            seed: screen_idx as u8,
        });
        let vp = active_screen
            .map(|s| format!("{}×{}", s.viewport.width, s.viewport.height))
            .unwrap_or_default();
        frame.render_widget(
            Paragraph::new(vec![
                Line::from(Span::styled(
                    truncate_to_width(&format!("[Design Canvas] {vp}"), p_inner.width as usize),
                    Style::default().fg(theme.info),
                )),
                Line::from(Span::styled(
                    truncate_to_width(
                        active_screen
                            .and_then(|s| s.caption.as_deref())
                            .unwrap_or("Press z or Enter for fullscreen zoom."),
                        p_inner.width as usize,
                    ),
                    Style::default().fg(theme.muted),
                )),
            ]),
            p_inner,
        );
    }

    // Notes block
    let notes_text = design
        .and_then(|d| d.notes.as_deref())
        .or_else(|| active_screen.and_then(|s| s.caption.as_deref()))
        .unwrap_or("No notes attached.");
    frame.render_widget(
        Paragraph::new(vec![
            Line::from(Span::styled(
                " Notes",
                Style::default()
                    .fg(theme.heading)
                    .add_modifier(Modifier::BOLD),
            )),
            Line::from(Span::styled(
                truncate_to_width(&format!(" {notes_text}"), canvas_split[1].width as usize),
                Style::default().fg(theme.muted),
            )),
        ])
        .wrap(Wrap { trim: true }),
        canvas_split[1],
    );

    if let Some(ca) = comment_area {
        render_design_comments_panel(frame, ca, design, state, ui, theme, now_ms);
    }

    let footer = if area.width < 64 {
        " [Esc]Back [z]Zoom [c]Notes [S]Send"
    } else {
        " [Esc] Library · [↑↓] Screen · [z/Enter] Zoom · [c] Comments · [a] Add Note · [r] Reply · [x] Resolve · [S] Send Review"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(footer, chunks[2].width as usize),
            Style::default().fg(theme.subtle).bg(theme.surface),
        ))),
        chunks[2],
    );
}

fn split_reader_and_comments(area: Rect, open: bool) -> (Rect, Option<Rect>) {
    if !open {
        return (area, None);
    }
    if area.width >= 72 {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Min(30), Constraint::Length(34)])
            .split(area);
        (cols[0], Some(cols[1]))
    } else {
        let rows = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Percentage(50), Constraint::Percentage(50)])
            .split(area);
        (rows[0], Some(rows[1]))
    }
}

fn render_page_comments_panel(
    frame: &mut Frame,
    area: Rect,
    page: Option<&PageDetail>,
    state: &AppState,
    ui: &ReaderUiState,
    theme: &Theme,
    now_ms: i64,
) {
    let block = Block::default()
        .title(" Comments & Review Tray ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let w = inner.width as usize;
    let input_active = ui.comment_input_mode != CommentInputMode::None;
    let (list_area, input_area) = if input_active && inner.height >= 2 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(1), Constraint::Length(1)])
            .split(inner);
        (split[0], Some(split[1]))
    } else {
        (inner, None)
    };
    let mut lines: Vec<Line> = Vec::new();
    let comments = page.map(|p| p.comments.as_slice()).unwrap_or(&[]);

    let mut sel_line_idx = 0usize;
    if comments.is_empty() {
        lines.push(Line::from(Span::styled(
            "No comments yet. Press [a] to add.",
            Style::default().fg(theme.muted),
        )));
    } else {
        let sel = ui.comment_selected.min(comments.len().saturating_sub(1));
        for (i, c) in comments.iter().enumerate() {
            let is_sel = i == sel;
            if is_sel {
                sel_line_idx = lines.len();
            }
            let state_tag = if c.is_resolved() {
                "[resolved]"
            } else {
                &format!("[{}]", c.effective_state())
            };
            let rel = relative_time(&c.created_at, now_ms);
            lines.push(Line::from(Span::styled(
                truncate_to_width(
                    &format!(
                        "{} {state_tag} {} {rel}",
                        if is_sel { "▸" } else { " " },
                        c.author
                    ),
                    w,
                ),
                Style::default()
                    .fg(if c.is_resolved() {
                        theme.subtle
                    } else if is_sel {
                        theme.accent
                    } else {
                        theme.info
                    })
                    .add_modifier(if is_sel {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            )));
            lines.push(Line::from(Span::styled(
                truncate_to_width(&format!("  {}", c.body), w),
                Style::default().fg(theme.text),
            )));
            for rep in &c.replies {
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&format!("    ↳ {}: {}", rep.author, rep.body), w),
                    Style::default().fg(theme.muted),
                )));
            }
        }
    }

    let draft_count = page
        .map(|p| {
            state
                .draft_review_notes
                .iter()
                .filter(|n| n.artifact_kind == "page" && n.artifact_id == p.id)
                .count()
        })
        .unwrap_or(0);
    if draft_count > 0 {
        lines.push(Line::from(Span::styled(
            truncate_to_width(
                &format!("Draft tray: {draft_count} queued ([S] send async)"),
                w,
            ),
            Style::default()
                .fg(theme.warning)
                .add_modifier(Modifier::BOLD),
        )));
    }

    let vis_h = list_area.height as usize;
    let start = sel_line_idx
        .saturating_sub(vis_h.saturating_sub(2))
        .min(lines.len().saturating_sub(vis_h));
    let slice = &lines[start..lines.len().min(start + vis_h)];
    frame.render_widget(
        Paragraph::new(slice.to_vec()).wrap(Wrap { trim: false }),
        list_area,
    );

    if let Some(ia) = input_area {
        let lbl = if ui.comment_input_mode == CommentInputMode::Reply {
            "Reply: "
        } else {
            "New note: "
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_to_width(&format!("{lbl}{}▌", ui.comment_draft), w),
                Style::default().fg(theme.heading).bg(theme.active_bg),
            ))),
            ia,
        );
    }
}

fn render_design_comments_panel(
    frame: &mut Frame,
    area: Rect,
    design: Option<&DesignDetail>,
    state: &AppState,
    ui: &ReaderUiState,
    theme: &Theme,
    now_ms: i64,
) {
    let block = Block::default()
        .title(" Design Comments ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let w = inner.width as usize;
    let input_active = ui.comment_input_mode != CommentInputMode::None;
    let (list_area, input_area) = if input_active && inner.height >= 2 {
        let split = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(1), Constraint::Length(1)])
            .split(inner);
        (split[0], Some(split[1]))
    } else {
        (inner, None)
    };
    let mut lines: Vec<Line> = Vec::new();
    let comments = design.map(|d| d.comments.as_slice()).unwrap_or(&[]);

    let mut sel_line_idx = 0usize;
    if comments.is_empty() {
        lines.push(Line::from(Span::styled(
            "No comments yet. Press [a] to add.",
            Style::default().fg(theme.muted),
        )));
    } else {
        let sel = ui.comment_selected.min(comments.len().saturating_sub(1));
        for (i, c) in comments.iter().enumerate() {
            let is_sel = i == sel;
            if is_sel {
                sel_line_idx = lines.len();
            }
            let state_tag = if c.is_resolved() {
                "[resolved]"
            } else {
                "[open]"
            };
            let rel = relative_time(&c.created_at, now_ms);
            lines.push(Line::from(Span::styled(
                truncate_to_width(
                    &format!(
                        "{} #{pin} {state_tag} {rel}",
                        if is_sel { "▸" } else { " " },
                        pin = c.pin
                    ),
                    w,
                ),
                Style::default().fg(if c.is_resolved() {
                    theme.subtle
                } else {
                    theme.info
                }),
            )));
            lines.push(Line::from(Span::styled(
                truncate_to_width(&format!("  {}", c.body), w),
                Style::default().fg(theme.text),
            )));
            for rep in &c.replies {
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&format!("    ↳ {}: {}", rep.author, rep.body), w),
                    Style::default().fg(theme.muted),
                )));
            }
        }
    }

    let draft_count = design
        .map(|d| {
            state
                .draft_review_notes
                .iter()
                .filter(|n| n.artifact_kind == "design" && n.artifact_id == d.id)
                .count()
        })
        .unwrap_or(0);
    if draft_count > 0 {
        lines.push(Line::from(Span::styled(
            truncate_to_width(
                &format!("Draft tray: {draft_count} queued ([S] send async)"),
                w,
            ),
            Style::default().fg(theme.warning),
        )));
    }

    let vis_h = list_area.height as usize;
    let start = sel_line_idx
        .saturating_sub(vis_h.saturating_sub(2))
        .min(lines.len().saturating_sub(vis_h));
    let slice = &lines[start..lines.len().min(start + vis_h)];
    frame.render_widget(
        Paragraph::new(slice.to_vec()).wrap(Wrap { trim: false }),
        list_area,
    );

    if let Some(ia) = input_area {
        let lbl = if ui.comment_input_mode == CommentInputMode::Reply {
            "Reply: "
        } else {
            "New note: "
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_to_width(&format!("{lbl}{}▌", ui.comment_draft), w),
                Style::default().fg(theme.heading).bg(theme.active_bg),
            ))),
            ia,
        );
    }
}

/// Lightweight styled Markdown renderer covering headings, bullets, fenced code
/// blocks, diffs (`+` / `-`), and inline `::page`/`::design` chips.
pub fn render_markdown_lines(raw: &str, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let mut out = Vec::new();
    let mut in_fence = false;
    let mut fence_lang = String::new();
    let w = width.max(8);

    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(after_fence) = trimmed.strip_prefix("```") {
            if in_fence {
                in_fence = false;
                fence_lang.clear();
                out.push(Line::from(Span::styled(
                    "  └────",
                    Style::default().fg(theme.border),
                )));
            } else {
                in_fence = true;
                fence_lang = after_fence.trim().to_ascii_lowercase();
                let lbl = if fence_lang.is_empty() {
                    "  ┌─ code".to_string()
                } else {
                    format!("  ┌─ {fence_lang}")
                };
                out.push(Line::from(Span::styled(
                    lbl,
                    Style::default().fg(theme.subtle),
                )));
            }
            continue;
        }
        if in_fence {
            let fg = if fence_lang == "diff" {
                if line.starts_with('+') {
                    theme.success
                } else if line.starts_with('-') {
                    theme.danger
                } else if line.starts_with("@@") {
                    theme.info
                } else {
                    theme.muted
                }
            } else {
                theme.info
            };
            out.push(Line::from(Span::styled(
                truncate_to_width(&format!("  │ {line}"), w),
                Style::default().fg(fg).bg(theme.surface),
            )));
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("# ") {
            let display = replace_inline_artifact_directives(h);
            out.push(Line::from(Span::styled(
                truncate_to_width(&display, w),
                Style::default()
                    .fg(theme.heading)
                    .add_modifier(Modifier::BOLD),
            )));
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("## ") {
            let display = replace_inline_artifact_directives(h);
            out.push(Line::from(Span::styled(
                truncate_to_width(&display, w),
                Style::default()
                    .fg(theme.accent)
                    .add_modifier(Modifier::BOLD),
            )));
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("### ") {
            let display = replace_inline_artifact_directives(h);
            out.push(Line::from(Span::styled(
                truncate_to_width(&display, w),
                Style::default().fg(theme.text).add_modifier(Modifier::BOLD),
            )));
            continue;
        }
        if let Some(bullet) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            let display = replace_inline_artifact_directives(bullet);
            out.push(Line::from(Span::styled(
                truncate_to_width(&format!("  • {display}"), w),
                Style::default().fg(theme.text),
            )));
            continue;
        }
        if let Some(q) = trimmed.strip_prefix("> ") {
            let display = replace_inline_artifact_directives(q);
            out.push(Line::from(Span::styled(
                truncate_to_width(&format!("  │ {display}"), w),
                Style::default().fg(theme.muted),
            )));
            continue;
        }
        let display_line = replace_inline_artifact_directives(line);
        out.push(Line::from(Span::styled(
            truncate_to_width(&display_line, w),
            Style::default().fg(theme.text),
        )));
    }
    out
}

/// Finds the byte offset of the matching closing `}` for a directive body starting right
/// after `{`, skipping quoted attribute strings (including escaped quotes `\"` / `\'`).
fn find_balanced_directive_close(after_brace: &str) -> Option<usize> {
    let mut depth: usize = 1;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (byte_idx, ch) in after_brace.char_indices() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch == '{' {
            depth += 1;
        } else if ch == '}' {
            depth -= 1;
            if depth == 0 {
                return Some(byte_idx);
            }
        }
    }
    None
}

/// Replaces raw `::page{id="..." title="..."}` / `::design{...}` / `::visual{...}` /
/// `::page[Label](id)` directives with crisp `[Page: Title]` / `[Design: Title]` /
/// `[Visual: Title]` chips so raw IDs never render.
fn replace_inline_artifact_directives(line: &str) -> String {
    let mut current = line.to_string();
    for (marker, kind_label) in [
        ("::page", "Page"),
        ("::design", "Design"),
        ("::visual", "Visual"),
    ] {
        let mut search_from = 0usize;
        while let Some(rel_pos) = current[search_from..].find(marker) {
            let pos = search_from + rel_pos;
            let after = &current[pos + marker.len()..];
            if let Some(after_brace) = after.strip_prefix('{')
                && let Some(end_brace) = find_balanced_directive_close(after_brace)
            {
                let attrs = &after_brace[..end_brace];
                let title = extract_directive_attr(attrs, "title")
                    .or_else(|| extract_directive_attr(attrs, "label"))
                    .unwrap_or_else(|| kind_label.to_string());
                let chip = format!("[{kind_label}: {title}]");
                let total_end = pos + marker.len() + 1 + end_brace + 1;
                current.replace_range(pos..total_end, &chip);
                search_from = pos + chip.len();
                continue;
            }
            if let Some(after_bracket) = after.strip_prefix('[')
                && let Some(end_bracket) = after_bracket.find("](")
                && let Some(end_paren) = after_bracket[end_bracket + 2..].find(')')
            {
                let label = after_bracket[..end_bracket].trim();
                let title = if label.is_empty() { kind_label } else { label };
                let chip = format!("[{kind_label}: {title}]");
                let total_end = pos + marker.len() + 1 + end_bracket + 2 + end_paren + 1;
                current.replace_range(pos..total_end, &chip);
                search_from = pos + chip.len();
                continue;
            }
            break;
        }
    }
    current
}

fn extract_directive_attr(attrs: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let pos = attrs.find(&needle)?;
    let rest = &attrs[pos + needle.len()..];
    let mut out = String::new();
    let mut escaped = false;
    let mut closed = false;
    for ch in rest.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            closed = true;
            break;
        } else {
            out.push(ch);
        }
    }
    if !closed {
        return None;
    }
    let val = out.trim();
    (!val.is_empty()).then(|| val.to_string())
}

fn render_missing(frame: &mut Frame, area: Rect, msg: &str, theme: &Theme) {
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            format!("  {msg}"),
            Style::default().fg(theme.muted),
        )))
        .style(Style::default().bg(theme.bg)),
        area,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_visual_directives_with_quoted_braces_and_escaped_quotes() {
        let line = r#"Check ::visual{blob="sha256:00" title="Header {v2} \"final\"" caption="Trimmed"} now"#;
        assert_eq!(
            replace_inline_artifact_directives(line),
            r#"Check [Visual: Header {v2} "final"] now"#
        );
    }

    #[test]
    fn renders_visual_directives_inside_headings_bullets_and_blockquotes() {
        let body = [
            "# Review ::visual{blob=\"sha256:00\" title=\"Hero {dark}\"}",
            "- Item ::visual{blob=\"sha256:11\" title=\"Card\"}",
            "> Quote ::visual{blob=\"sha256:22\" title=\"Badge\"}",
        ]
        .join("\n");
        let lines = render_markdown_lines(&body, 120, &Theme::dark());
        let rendered: Vec<String> = lines
            .iter()
            .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect();
        assert!(rendered.iter().any(|l| l.contains("[Visual: Hero {dark}]")));
        assert!(rendered.iter().any(|l| l.contains("[Visual: Card]")));
        assert!(rendered.iter().any(|l| l.contains("[Visual: Badge]")));
        assert!(rendered.iter().all(|l| !l.contains("::visual{")));
    }
}
