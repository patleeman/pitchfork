//! Clean `New Tab` palette/view (`+` / `Ctrl+T`): unified search across
//! Projects, Pages, Designs, and Wiki (plus URL detection), quick create actions,
//! and 6 most recent items.

use pf_core::{
    AppState, ArtifactKind, LibraryKindFilter, build_unified_library, format_wiki_display_name,
    looks_like_url, relative_time,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph};
use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::theme::Theme;

#[derive(Debug, Clone)]
pub enum NewTabAction {
    CreatePage,
    CreateDesign,
    CreateProject,
    OpenUrl(String),
    OpenProject(String),
    OpenPage(String),
    OpenDesign(String),
    OpenWiki(String),
}

#[derive(Debug, Clone)]
pub struct NewTabEntry {
    pub kind_label: &'static str,
    pub title: String,
    pub subtitle: String,
    pub action: NewTabAction,
}

#[derive(Debug, Default, Clone)]
pub struct NewTabUiState {
    pub query: String,
    pub selected: usize,
}

impl NewTabUiState {
    pub fn entries(&self, state: &AppState, now_ms: i64) -> Vec<NewTabEntry> {
        let mut out = Vec::new();
        let q = self.query.trim();
        let ql = q.to_ascii_lowercase();

        if looks_like_url(q) {
            let normalized = if q.starts_with("http://") || q.starts_with("https://") {
                q.to_string()
            } else {
                format!("http://{q}")
            };
            out.push(NewTabEntry {
                kind_label: "URL",
                title: normalized.clone(),
                subtitle: "Open preview or zoom".to_string(),
                action: NewTabAction::OpenUrl(normalized),
            });
        }

        if q.is_empty() {
            out.push(NewTabEntry {
                kind_label: "New",
                title: "New Page".to_string(),
                subtitle: "Blank doc".to_string(),
                action: NewTabAction::CreatePage,
            });
            out.push(NewTabEntry {
                kind_label: "New",
                title: "New Design".to_string(),
                subtitle: "Screen canvas".to_string(),
                action: NewTabAction::CreateDesign,
            });
            out.push(NewTabEntry {
                kind_label: "New",
                title: "New Project".to_string(),
                subtitle: "Curated workstream".to_string(),
                action: NewTabAction::CreateProject,
            });

            // 6 most recent Library items
            let lib = build_unified_library(
                &state.pages,
                &state.designs,
                &state.topics,
                LibraryKindFilter::All,
                None,
                "",
            );
            for item in lib.into_iter().take(6) {
                let rel = relative_time(&item.updated_at, now_ms);
                out.push(NewTabEntry {
                    kind_label: item.kind.label(),
                    title: item.title,
                    subtitle: rel,
                    action: match item.kind {
                        ArtifactKind::Page => NewTabAction::OpenPage(item.id),
                        ArtifactKind::Design => NewTabAction::OpenDesign(item.id),
                    },
                });
            }
            return out;
        }

        // Unified search across Projects, Pages, Designs, Wiki
        for topic in &state.topics {
            if topic.status == "dropped" {
                continue;
            }
            if topic.title.to_ascii_lowercase().contains(&ql)
                || topic.summary.to_ascii_lowercase().contains(&ql)
            {
                out.push(NewTabEntry {
                    kind_label: "Project",
                    title: topic.title.clone(),
                    subtitle: topic.status.clone(),
                    action: NewTabAction::OpenProject(topic.id.clone()),
                });
            }
        }
        let lib = build_unified_library(
            &state.pages,
            &state.designs,
            &state.topics,
            LibraryKindFilter::All,
            None,
            q,
        );
        for item in lib {
            out.push(NewTabEntry {
                kind_label: item.kind.label(),
                title: item.title,
                subtitle: relative_time(&item.updated_at, now_ms),
                action: match item.kind {
                    ArtifactKind::Page => NewTabAction::OpenPage(item.id),
                    ArtifactKind::Design => NewTabAction::OpenDesign(item.id),
                },
            });
        }
        for entry in &state.wiki_tree {
            let label = format_wiki_display_name(
                &entry.path,
                (!entry.title.trim().is_empty()).then_some(entry.title.as_str()),
            );
            if label.to_ascii_lowercase().contains(&ql)
                || entry.summary.to_ascii_lowercase().contains(&ql)
            {
                out.push(NewTabEntry {
                    kind_label: "Wiki",
                    title: label,
                    subtitle: entry.summary.clone(),
                    action: NewTabAction::OpenWiki(entry.path.clone()),
                });
            }
        }

        out
    }
}

pub fn render_new_tab_view(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &NewTabUiState,
    theme: &Theme,
    now_ms: i64,
) {
    let block = Block::default()
        .borders(Borders::NONE)
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let max_w = inner.width.min(62);
    let pad_x = inner.x + inner.width.saturating_sub(max_w) / 2;
    let col = Rect::new(pad_x, inner.y, max_w, inner.height);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1), // Title
            Constraint::Length(3), // Search / URL input box
            Constraint::Length(1), // Hint
            Constraint::Min(1),    // Quick create & recent / search results
        ])
        .split(col);

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            "New Tab",
            Style::default()
                .fg(theme.heading)
                .add_modifier(Modifier::BOLD),
        ))),
        chunks[0],
    );

    let search_block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(theme.accent))
        .style(Style::default().bg(theme.surface));
    let s_inner = search_block.inner(chunks[1]);
    frame.render_widget(search_block, chunks[1]);
    let prompt_text = if ui.query.is_empty() {
        "Search Projects, Pages, Designs, Wiki, or URL…▌".to_string()
    } else {
        format!("{}▌", ui.query)
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(&prompt_text, s_inner.width as usize),
            Style::default().fg(if ui.query.is_empty() {
                theme.subtle
            } else {
                theme.heading
            }),
        ))),
        s_inner,
    );

    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width("Enter open · ↑↓ select · Esc back", col.width as usize),
            Style::default().fg(theme.info),
        ))),
        chunks[2],
    );

    let entries = ui.entries(state, now_ms);
    if entries.is_empty() {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "No matches.",
                Style::default().fg(theme.muted),
            ))),
            chunks[3],
        );
        return;
    }

    let sel = ui.selected.min(entries.len().saturating_sub(1));
    let visible = chunks[3].height as usize;
    let start = if sel >= visible { sel + 1 - visible } else { 0 };
    let w = chunks[3].width as usize;

    let mut lines: Vec<Line> = Vec::with_capacity(visible);
    for (idx, entry) in entries.iter().enumerate().skip(start).take(visible) {
        let is_sel = idx == sel;
        let bg = if is_sel { theme.active_bg } else { theme.bg };
        let marker = if is_sel { "▸ " } else { "  " };
        let left = format!("{marker}[{}] {}", entry.kind_label, entry.title);
        let right = truncate_to_width(&entry.subtitle, w / 3);
        let left_t = truncate_to_width(&left, w.saturating_sub(right.width() + 2));
        let gap = w.saturating_sub(left_t.width() + right.width()).max(1);
        lines.push(Line::from(vec![
            Span::styled(
                left_t,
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
            Span::styled(right, Style::default().fg(theme.subtle).bg(bg)),
        ]));
    }
    frame.render_widget(Paragraph::new(lines), chunks[3]);
}
