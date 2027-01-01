//! Unified Library view (`All | Pages | Designs` underline tabs, Project filter,
//! live search, `List | Grid` view toggle, `+ New` Page/Design modal, and
//! Design thumbnail media slots for `pf-media`).

use pf_core::{
    AppState, ArtifactKind, LibraryKindFilter, LibraryViewMode, UnifiedLibraryItem,
    build_unified_library, relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, Paragraph, Wrap};
use unicode_width::UnicodeWidthStr;

use crate::ui::media_overlay::MediaSlot;
use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Default, Clone)]
pub struct LibraryUiState {
    pub kind_filter: LibraryKindFilter,
    pub view_mode: LibraryViewMode,
    pub project_filter_idx: usize, // 0 = All Projects, 1.. = topic index
    pub query: String,
    pub searching: bool,
    pub selected: usize,
    pub scroll: usize,
    pub new_modal_open: bool,
    pub new_modal_kind: usize, // 0 = Page, 1 = Design
    pub new_modal_title: String,
}

impl LibraryUiState {
    pub fn active_project_filter<'a>(&self, state: &'a AppState) -> Option<&'a str> {
        if self.project_filter_idx == 0 {
            return None;
        }
        state
            .topics
            .iter()
            .filter(|t| t.status != "dropped")
            .nth(self.project_filter_idx - 1)
            .map(|t| t.id.as_str())
    }

    pub fn active_project_label(&self, state: &AppState) -> String {
        if self.project_filter_idx == 0 {
            return "All Projects".to_string();
        }
        state
            .topics
            .iter()
            .filter(|t| t.status != "dropped")
            .nth(self.project_filter_idx - 1)
            .map(|t| t.title.clone())
            .unwrap_or_else(|| "All Projects".to_string())
    }

    pub fn cycle_project_filter(&mut self, state: &AppState) {
        let count = state
            .topics
            .iter()
            .filter(|t| t.status != "dropped")
            .count()
            + 1;
        self.project_filter_idx = (self.project_filter_idx + 1) % count.max(1);
        self.selected = 0;
        self.scroll = 0;
    }

    pub fn items(&self, state: &AppState) -> Vec<UnifiedLibraryItem> {
        build_unified_library(
            &state.pages,
            &state.designs,
            &state.topics,
            self.kind_filter,
            self.active_project_filter(state),
            &self.query,
        )
    }
}

pub fn render_library_view(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &LibraryUiState,
    theme: &Theme,
    now_ms: i64,
    media_slots: &mut Vec<MediaSlot>,
) {
    let block = Block::default()
        .borders(Borders::NONE)
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 10 || inner.height < 4 {
        return;
    }

    let items = ui.items(state);
    let compact = inner.width < 64;

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // Title + count + + New hint
            Constraint::Length(1), // Underline tabs: All | Pages | Designs + View toggle
            Constraint::Length(1), // Search + Project filter
            Constraint::Min(1),    // List or Grid body
        ])
        .split(inner);

    // Header row
    let count_label = if items.len() == 1 {
        "1 item".to_string()
    } else {
        format!("{} items", items.len())
    };
    let hdr_spans = vec![
        Span::styled(
            " Library ",
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(count_label, Style::default().fg(theme.subtle)),
        Span::styled(
            if compact {
                "  [n]New"
            } else {
                "   [n] New  [v] List|Grid  [/] Search  [p] Project"
            },
            Style::default().fg(theme.muted),
        ),
    ];
    frame.render_widget(Paragraph::new(Line::from(hdr_spans)), chunks[0]);

    // Underline tabs: All | Pages | Designs + view badge
    let mut tab_spans = vec![Span::raw(" ")];
    for tab in [
        LibraryKindFilter::All,
        LibraryKindFilter::Pages,
        LibraryKindFilter::Designs,
    ] {
        let active = ui.kind_filter == tab;
        let label = format!(" {} ", tab.label());
        let style = if active {
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD | Modifier::UNDERLINED)
        } else {
            Style::default().fg(theme.muted)
        };
        tab_spans.push(Span::styled(label, style));
        tab_spans.push(Span::raw(" "));
    }
    let mode_lbl = format!("[{}]", ui.view_mode.label());
    tab_spans.push(Span::styled(
        format!("  {mode_lbl}"),
        Style::default().fg(theme.accent),
    ));
    frame.render_widget(Paragraph::new(Line::from(tab_spans)), chunks[1]);

    // Search + Project filter bar
    let proj_lbl = ui.active_project_label(state);
    let search_txt = if ui.searching {
        format!(" Search: {}▌", ui.query)
    } else if !ui.query.is_empty() {
        format!(" Search: {}", ui.query)
    } else {
        " Search: (press /)".to_string()
    };
    let filter_line = truncate_to_width(
        &format!("{search_txt}  ·  Project: {proj_lbl}"),
        chunks[2].width as usize,
    );
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            filter_line,
            Style::default().fg(if ui.searching {
                theme.heading
            } else {
                theme.subtle
            }),
        ))),
        chunks[2],
    );

    if items.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "  No matching pages or designs.",
                Style::default().fg(theme.muted),
            ))),
            chunks[3],
        );
    } else {
        match ui.view_mode {
            LibraryViewMode::List => {
                render_list(
                    frame,
                    chunks[3],
                    &items,
                    ui.selected,
                    ui.scroll,
                    theme,
                    now_ms,
                );
            }
            LibraryViewMode::Grid => {
                render_grid(
                    frame,
                    chunks[3],
                    &items,
                    ui.selected,
                    theme,
                    now_ms,
                    media_slots,
                );
            }
        }
    }

    if ui.new_modal_open {
        render_new_artifact_modal(frame, area, ui, theme);
    }
}

fn render_list(
    frame: &mut Frame,
    area: Rect,
    items: &[UnifiedLibraryItem],
    selected: usize,
    scroll: usize,
    theme: &Theme,
    now_ms: i64,
) {
    let w = area.width as usize;
    let visible_rows = (area.height as usize / 2).max(1);
    let sel = selected.min(items.len().saturating_sub(1));
    let start = if sel >= scroll.saturating_add(visible_rows) {
        sel.saturating_add(1).saturating_sub(visible_rows)
    } else if sel < scroll {
        sel
    } else {
        scroll.min(items.len().saturating_sub(visible_rows))
    };

    let mut lines: Vec<Line> = Vec::with_capacity(visible_rows * 2);
    for (idx, item) in items.iter().enumerate().skip(start).take(visible_rows) {
        let is_sel = idx == sel;
        let bg = if is_sel { theme.active_bg } else { theme.bg };
        let badge = match item.kind {
            ArtifactKind::Page => "Page",
            ArtifactKind::Design => "Design",
        };
        let pin = if item.pinned { "★ " } else { "" };
        let rel = relative_time(&item.updated_at, now_ms);
        let proj = if !item.project_label.is_empty() && w >= 72 {
            format!(" · {}", item.project_label)
        } else {
            String::new()
        };
        let right = format!("{badge}{proj}  {rel}");
        let left_avail = w.saturating_sub(right.width() + 5);
        let title_line = format!(
            "{} {pin}{}",
            if is_sel { "▸" } else { " " },
            truncate_to_width(&item.title, left_avail)
        );
        let gap = w
            .saturating_sub(title_line.width() + right.width() + 1)
            .max(1);
        lines.push(Line::from(vec![
            Span::styled(
                title_line,
                Style::default()
                    .fg(if is_sel { theme.heading } else { theme.text })
                    .bg(bg)
                    .add_modifier(if is_sel {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            ),
            Span::styled(" ".repeat(gap), Style::default().bg(bg)),
            Span::styled(
                truncate_to_width(&right, w.saturating_sub(1)),
                Style::default().fg(theme.subtle).bg(bg),
            ),
        ]));

        let excerpt = if !item.excerpt.is_empty() {
            item.excerpt.as_str()
        } else if item.kind == ArtifactKind::Page {
            "Empty page"
        } else {
            "Design board"
        };
        lines.push(Line::from(Span::styled(
            truncate_to_width(&format!("   {excerpt}"), w),
            Style::default().fg(theme.muted).bg(bg),
        )));
    }

    frame.render_widget(Paragraph::new(lines), area);
}

fn render_grid(
    frame: &mut Frame,
    area: Rect,
    items: &[UnifiedLibraryItem],
    selected: usize,
    theme: &Theme,
    now_ms: i64,
    media_slots: &mut Vec<MediaSlot>,
) {
    let cols = if area.width >= 96 {
        3usize
    } else if area.width >= 56 {
        2usize
    } else {
        1usize
    };
    let card_h: u16 = if area.height >= 16 { 8 } else { 5 };
    let card_w = (area.width / cols as u16).max(16);
    let rows_fit = (area.height / card_h).max(1) as usize;
    let sel = selected.min(items.len().saturating_sub(1));
    let page_row = (sel / cols).saturating_sub(rows_fit.saturating_sub(1));
    let start_idx = page_row * cols;

    for (slot_idx, item) in items
        .iter()
        .enumerate()
        .skip(start_idx)
        .take(cols * rows_fit)
    {
        let local = slot_idx - start_idx;
        let gx = local % cols;
        let gy = local / cols;
        let rx = area.x.saturating_add((gx as u16).saturating_mul(card_w));
        let ry = area.y.saturating_add((gy as u16).saturating_mul(card_h));
        let rw = card_w.min(area.x.saturating_add(area.width).saturating_sub(rx));
        let rh = card_h.min(area.y.saturating_add(area.height).saturating_sub(ry));
        if rw < 6 || rh < 4 {
            continue;
        }
        let rect = Rect::new(rx, ry, rw, rh);
        let is_sel = slot_idx == sel;
        let block = Block::default()
            .borders(Borders::ALL)
            .border_style(Style::default().fg(if is_sel { theme.accent } else { theme.border }))
            .style(Style::default().bg(if is_sel {
                theme.active_bg
            } else {
                theme.surface
            }));
        let inner = block.inner(rect);
        frame.render_widget(block, rect);

        let thumb_h = inner.height.saturating_sub(2);
        if item.kind == ArtifactKind::Design && thumb_h >= 2 && inner.width >= 6 {
            let thumb_rect = Rect::new(inner.x, inner.y, inner.width, thumb_h);
            media_slots.push(MediaSlot {
                key: format!("design_thumb:{}:{}", item.id, item.thumbnail_rev),
                design_id: Some(item.id.clone()),
                thumbnail_rev: (!item.thumbnail_rev.is_empty()).then(|| item.thumbnail_rev.clone()),
                rect: thumb_rect,
                seed: (slot_idx as u8).wrapping_add(1),
            });
            // Crisp fallback caption inside reserved area when graphics are unsupported/loading
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    truncate_to_width(" [Design Preview]", thumb_rect.width as usize),
                    Style::default().fg(theme.info),
                ))),
                thumb_rect,
            );
        } else if thumb_h >= 1 {
            let excerpt_rect = Rect::new(inner.x, inner.y, inner.width, thumb_h);
            let txt = if item.excerpt.is_empty() {
                "Page"
            } else {
                item.excerpt.as_str()
            };
            frame.render_widget(
                Paragraph::new(truncate_to_width(
                    txt,
                    (inner.width as usize).saturating_mul(thumb_h as usize),
                ))
                .wrap(Wrap { trim: true })
                .style(Style::default().fg(theme.muted)),
                excerpt_rect,
            );
        }

        if inner.height >= 2 {
            let meta_y = inner.y.saturating_add(inner.height.saturating_sub(2));
            let title_rect = Rect::new(inner.x, meta_y, inner.width, 1);
            let sub_rect = Rect::new(inner.x, meta_y.saturating_add(1), inner.width, 1);
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    truncate_to_width(&item.title, inner.width as usize),
                    Style::default()
                        .fg(theme.heading)
                        .add_modifier(Modifier::BOLD),
                ))),
                title_rect,
            );
            let rel = relative_time(&item.updated_at, now_ms);
            frame.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    truncate_to_width(
                        &format!("{} · {rel}", item.kind.label()),
                        inner.width as usize,
                    ),
                    Style::default().fg(theme.subtle),
                ))),
                sub_rect,
            );
        }
    }
}

fn render_new_artifact_modal(
    frame: &mut Frame,
    full_area: Rect,
    ui: &LibraryUiState,
    theme: &Theme,
) {
    let w = full_area.width.clamp(26, 48).min(full_area.width);
    let h = 7.min(full_area.height);
    let x = full_area.x + full_area.width.saturating_sub(w) / 2;
    let y = full_area.y + full_area.height.saturating_sub(h) / 2;
    let rect = Rect::new(x, y, w, h);

    frame.render_widget(Clear, rect);
    let block = Block::default()
        .title(" + New Page / Design ")
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let inner = block.inner(rect);
    frame.render_widget(block, rect);

    let kind_page = if ui.new_modal_kind == 0 {
        "[x] Page"
    } else {
        "[ ] Page"
    };
    let kind_design = if ui.new_modal_kind == 1 {
        "[x] Design"
    } else {
        "[ ] Design"
    };
    let lines = vec![
        Line::from(Span::styled(
            format!("{kind_page}   {kind_design}  (Tab)"),
            Style::default().fg(theme.info),
        )),
        Line::from(""),
        Line::from(vec![
            Span::styled("Title: ", Style::default().fg(theme.muted)),
            Span::styled(
                format!("{}▌", ui.new_modal_title),
                Style::default().fg(theme.heading),
            ),
        ]),
        Line::from(""),
        Line::from(Span::styled(
            "Enter create · Esc cancel",
            Style::default().fg(theme.subtle),
        )),
    ];
    frame.render_widget(Paragraph::new(lines), inner);
}
