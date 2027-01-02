//! Dedicated `Wiki` surface: searchable nested collapsible folder tree, minimal metadata header
//! (`title`, `summary`, optional `involvement` badge, live usage telemetry counts —
//! ZERO raw `sources:` IDs and ZERO raw `.md` paths!), inline editor + commit reason,
//! and live `/api/v1/wiki/cull` review/approval banner.

use std::collections::{BTreeMap, BTreeSet};

use pf_core::{
    AppState, WikiTreeEntry, extract_wiki_metadata, format_wiki_breadcrumb,
    format_wiki_display_name, is_pending_cull_status, strip_duplicate_leading_h1,
    strip_wiki_frontmatter,
};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Paragraph, Wrap};
use unicode_width::UnicodeWidthStr;

use crate::ui::rail::truncate_to_width;
use crate::ui::reader::render_markdown_lines;
use crate::ui::theme::Theme;

#[derive(Debug, Clone)]
pub enum WikiVisibleRow<'a> {
    Folder {
        key: String,
        label: String,
        depth: usize,
        parent_key: Option<String>,
        expanded: bool,
        subfolder_count: usize,
        page_count: usize,
        total_page_count: usize,
    },
    Page {
        entry: &'a WikiTreeEntry,
        label: String,
        depth: usize,
        parent_key: Option<String>,
    },
}

#[derive(Debug, Default)]
struct FolderBuilder<'a> {
    key: String,
    label: String,
    parent_key: Option<String>,
    subfolders: BTreeMap<String, FolderBuilder<'a>>,
    pages: Vec<&'a WikiTreeEntry>,
}

impl<'a> FolderBuilder<'a> {
    fn total_pages(&self) -> usize {
        self.pages.len()
            + self
                .subfolders
                .values()
                .map(FolderBuilder::total_pages)
                .sum::<usize>()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WikiTreeHit {
    pub rect: Rect,
    pub row_index: usize,
    pub is_folder: bool,
}

#[derive(Debug, Default, Clone)]
pub struct WikiUiState {
    pub query: String,
    pub searching: bool,
    pub selected: usize,
    pub scroll: usize,
    pub collapsed_folders: BTreeSet<String>,
    /// Temporary collapse overrides applied only while a search query is active.
    pub search_collapsed_folders: BTreeSet<String>,
    pub cull_expanded: bool,
    pub cull_selected: usize,
    pub editing: bool,
    pub edit_draft: String,
    pub edit_reason_mode: bool,
    pub edit_reason: String,
}

impl WikiUiState {
    pub fn clear_search(&mut self) {
        self.query.clear();
        self.search_collapsed_folders.clear();
        self.selected = 0;
        self.scroll = 0;
    }

    pub fn filtered_entries<'a>(&self, state: &'a AppState) -> Vec<&'a WikiTreeEntry> {
        let q = self.query.trim().to_ascii_lowercase();
        state
            .wiki_tree
            .iter()
            .filter(|e| entry_matches_query(e, &q))
            .collect()
    }

    pub fn visible_rows<'a>(&self, state: &'a AppState) -> Vec<WikiVisibleRow<'a>> {
        let q = self.query.trim().to_ascii_lowercase();
        let search_active = !q.is_empty();
        let mut root_pages: Vec<&'a WikiTreeEntry> = Vec::new();
        let mut root_folders: BTreeMap<String, FolderBuilder<'a>> = BTreeMap::new();

        for entry in &state.wiki_tree {
            if !entry_matches_query(entry, &q) {
                continue;
            }
            let segments = path_folder_segments(&entry.path);
            if segments.is_empty() {
                root_pages.push(entry);
                continue;
            }

            let mut cur_map = &mut root_folders;
            let mut key_acc = String::new();
            let mut parent_key: Option<String> = None;

            for (idx, seg) in segments.iter().enumerate() {
                if !key_acc.is_empty() {
                    key_acc.push('/');
                }
                key_acc.push_str(&seg.to_ascii_lowercase());
                let this_key = key_acc.clone();
                let this_parent = parent_key.clone();
                let is_last = idx + 1 == segments.len();

                let node = cur_map
                    .entry(this_key.clone())
                    .or_insert_with(|| FolderBuilder {
                        key: this_key.clone(),
                        label: format_wiki_display_name(seg, None),
                        parent_key: this_parent,
                        subfolders: BTreeMap::new(),
                        pages: Vec::new(),
                    });
                if is_last {
                    node.pages.push(entry);
                    break;
                }
                parent_key = Some(this_key);
                cur_map = &mut node.subfolders;
            }
        }

        let mut rows = Vec::new();
        sort_wiki_pages(&mut root_pages);

        // Sort `/root.md` first at the very top of the tree (matching Desktop).
        let (leading_root, other_root): (Vec<_>, Vec<_>) = root_pages
            .into_iter()
            .partition(|e| e.path.trim_start_matches('/') == "root.md");
        for entry in leading_root {
            rows.push(WikiVisibleRow::Page {
                entry,
                label: entry_label(entry),
                depth: 0,
                parent_key: None,
            });
        }

        let mut top_folders: Vec<&FolderBuilder<'a>> = root_folders.values().collect();
        top_folders.sort_by_key(|f| (f.label.to_ascii_lowercase(), f.key.clone()));
        let active_collapsed = if search_active {
            &self.search_collapsed_folders
        } else {
            &self.collapsed_folders
        };
        for folder in top_folders {
            flatten_folder(folder, 0, active_collapsed, &mut rows);
        }

        for entry in other_root {
            rows.push(WikiVisibleRow::Page {
                entry,
                label: entry_label(entry),
                depth: 0,
                parent_key: None,
            });
        }

        rows
    }

    pub fn selected_row<'a>(&self, state: &'a AppState) -> Option<WikiVisibleRow<'a>> {
        let rows = self.visible_rows(state);
        if rows.is_empty() {
            return None;
        }
        Some(rows[self.selected.min(rows.len() - 1)].clone())
    }

    pub fn selected_entry<'a>(&self, state: &'a AppState) -> Option<&'a WikiTreeEntry> {
        match self.selected_row(state) {
            Some(WikiVisibleRow::Page { entry, .. }) => Some(entry),
            _ => None,
        }
    }

    pub fn select_path(&mut self, state: &AppState, path: &str) -> bool {
        let target = path.trim();
        let search_active = !self.query.trim().is_empty();
        if search_active
            && !self
                .filtered_entries(state)
                .iter()
                .any(|e| e.path == target)
        {
            self.query.clear();
            self.search_collapsed_folders.clear();
        }
        for ancestor in ancestor_folder_keys(target) {
            self.collapsed_folders.remove(&ancestor);
            self.search_collapsed_folders.remove(&ancestor);
        }
        let rows = self.visible_rows(state);
        if let Some(idx) = rows.iter().position(|r| match r {
            WikiVisibleRow::Page { entry, .. } => entry.path == target,
            WikiVisibleRow::Folder { .. } => false,
        }) {
            self.selected = idx;
            self.scroll = 0;
            return true;
        }
        false
    }

    pub fn toggle_selected_folder(&mut self, state: &AppState) -> bool {
        let Some(WikiVisibleRow::Folder { key, .. }) = self.selected_row(state) else {
            return false;
        };
        let target_set = if self.query.trim().is_empty() {
            &mut self.collapsed_folders
        } else {
            &mut self.search_collapsed_folders
        };
        if !target_set.remove(&key) {
            target_set.insert(key);
        }
        true
    }

    pub fn collapse_or_parent(&mut self, state: &AppState) -> bool {
        let rows = self.visible_rows(state);
        if rows.is_empty() {
            return false;
        }
        let idx = self.selected.min(rows.len() - 1);
        match &rows[idx] {
            WikiVisibleRow::Folder {
                key,
                parent_key,
                expanded,
                ..
            } => {
                if *expanded {
                    let target_set = if self.query.trim().is_empty() {
                        &mut self.collapsed_folders
                    } else {
                        &mut self.search_collapsed_folders
                    };
                    target_set.insert(key.clone());
                    true
                } else if let Some(pk) = parent_key
                    && let Some(pidx) = rows.iter().position(|r| match r {
                        WikiVisibleRow::Folder { key, .. } => key == pk,
                        WikiVisibleRow::Page { .. } => false,
                    })
                {
                    self.selected = pidx;
                    self.scroll = 0;
                    true
                } else {
                    false
                }
            }
            WikiVisibleRow::Page { parent_key, .. } => {
                if let Some(pk) = parent_key
                    && let Some(pidx) = rows.iter().position(|r| match r {
                        WikiVisibleRow::Folder { key, .. } => key == pk,
                        WikiVisibleRow::Page { .. } => false,
                    })
                {
                    self.selected = pidx;
                    self.scroll = 0;
                    true
                } else {
                    false
                }
            }
        }
    }

    pub fn expand_or_enter_child(&mut self, state: &AppState) -> bool {
        let rows = self.visible_rows(state);
        if rows.is_empty() {
            return false;
        }
        let idx = self.selected.min(rows.len() - 1);
        let WikiVisibleRow::Folder {
            key,
            depth,
            expanded,
            ..
        } = &rows[idx]
        else {
            return false;
        };
        if !*expanded {
            let target_set = if self.query.trim().is_empty() {
                &mut self.collapsed_folders
            } else {
                &mut self.search_collapsed_folders
            };
            target_set.remove(key);
            return true;
        }
        if let Some(next) = rows.get(idx + 1) {
            let next_depth = match next {
                WikiVisibleRow::Folder { depth, .. } | WikiVisibleRow::Page { depth, .. } => *depth,
            };
            if next_depth > *depth {
                self.selected = idx + 1;
                self.scroll = 0;
                return true;
            }
        }
        false
    }
}

fn entry_label(entry: &WikiTreeEntry) -> String {
    format_wiki_display_name(
        &entry.path,
        (!entry.title.trim().is_empty()).then_some(entry.title.as_str()),
    )
}

fn path_folder_segments(path: &str) -> Vec<&str> {
    let clean = path.trim_start_matches('/');
    let mut parts: Vec<&str> = clean.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() <= 1 {
        return Vec::new();
    }
    parts.pop();
    parts
}

fn ancestor_folder_keys(path: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut acc = String::new();
    for seg in path_folder_segments(path) {
        if !acc.is_empty() {
            acc.push('/');
        }
        acc.push_str(&seg.to_ascii_lowercase());
        out.push(acc.clone());
    }
    out
}

fn entry_matches_query(entry: &WikiTreeEntry, q: &str) -> bool {
    if q.is_empty() {
        return true;
    }
    let display = entry_label(entry);
    if display.to_ascii_lowercase().contains(q) || entry.summary.to_ascii_lowercase().contains(q) {
        return true;
    }
    path_folder_segments(&entry.path).into_iter().any(|seg| {
        format_wiki_display_name(seg, None)
            .to_ascii_lowercase()
            .contains(q)
    })
}

fn sort_wiki_pages(pages: &mut Vec<&WikiTreeEntry>) {
    pages.sort_by_key(|e| {
        let norm = e.path.trim_start_matches('/');
        let rank = if norm == "root.md" {
            0u8
        } else if norm.ends_with("/index.md") || norm == "index.md" {
            1u8
        } else {
            2u8
        };
        (
            rank,
            entry_label(e).to_ascii_lowercase(),
            norm.to_ascii_lowercase(),
        )
    });
}

fn flatten_folder<'a>(
    folder: &FolderBuilder<'a>,
    depth: usize,
    collapsed: &BTreeSet<String>,
    out: &mut Vec<WikiVisibleRow<'a>>,
) {
    let expanded = !collapsed.contains(&folder.key);
    let total_page_count = folder.total_pages();
    out.push(WikiVisibleRow::Folder {
        key: folder.key.clone(),
        label: folder.label.clone(),
        depth,
        parent_key: folder.parent_key.clone(),
        expanded,
        subfolder_count: folder.subfolders.len(),
        page_count: folder.pages.len(),
        total_page_count,
    });
    if !expanded {
        return;
    }

    let mut subs: Vec<&FolderBuilder<'a>> = folder.subfolders.values().collect();
    subs.sort_by_key(|f| (f.label.to_ascii_lowercase(), f.key.clone()));
    for sub in subs {
        flatten_folder(sub, depth + 1, collapsed, out);
    }

    let mut pages = folder.pages.clone();
    sort_wiki_pages(&mut pages);
    for entry in pages {
        out.push(WikiVisibleRow::Page {
            entry,
            label: entry_label(entry),
            depth: depth + 1,
            parent_key: Some(folder.key.clone()),
        });
    }
}

pub fn render_wiki_view(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    ui: &WikiUiState,
    theme: &Theme,
) -> Vec<WikiTreeHit> {
    let block = Block::default()
        .borders(Borders::NONE)
        .style(Style::default().bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    if inner.width < 10 || inner.height < 4 {
        return Vec::new();
    }

    let pending_batches: Vec<_> = state
        .wiki_cull_batches
        .iter()
        .filter(|b| is_pending_cull_status(&b.status))
        .collect();
    let pending_proposals: Vec<_> = state
        .proposals
        .iter()
        .filter(|p| {
            matches!(
                p.status.to_ascii_lowercase().as_str(),
                "" | "pending" | "pending_review" | "open"
            )
        })
        .collect();
    let total_cull_proposals: usize = pending_batches.iter().map(|b| b.proposals.len()).sum();
    let banner_h = if !pending_batches.is_empty() {
        if ui.cull_expanded {
            let extra_headers = if pending_batches.len() > 1 {
                pending_batches.len()
            } else {
                0
            };
            (2 + extra_headers + total_cull_proposals)
                .min(inner.height as usize / 2)
                .max(2) as u16
        } else {
            2
        }
    } else {
        0
    };
    let proposals_h = if !pending_proposals.is_empty() {
        let cap = (inner.height.saturating_sub(banner_h) / 3).max(2);
        (1 + pending_proposals.len() as u16).min(cap).max(2)
    } else {
        0
    };

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(banner_h),
            Constraint::Length(proposals_h),
            Constraint::Min(1),
            Constraint::Length(1),
        ])
        .split(inner);

    if !pending_batches.is_empty() {
        let bw = chunks[0].width as usize;
        let sel_batch_idx = ui.cull_selected.min(pending_batches.len() - 1);
        let header_text = if pending_batches.len() == 1 {
            let batch = pending_batches[0];
            if bw < 64 {
                format!(
                    " Cull: [p]{} [A/X] {} ({})",
                    if ui.cull_expanded { "-" } else { "+" },
                    batch.summary,
                    batch.proposals.len()
                )
            } else {
                format!(
                    " Wiki Cull Audit: {} ({} candidates) — [p] {}  [A] Approve  [X] Reject  [u] Run Audit",
                    batch.summary,
                    batch.proposals.len(),
                    if ui.cull_expanded { "Hide" } else { "Expand" }
                )
            }
        } else {
            let active = pending_batches[sel_batch_idx];
            if bw < 64 {
                format!(
                    " Cull {}/{} [/] batch: {}",
                    sel_batch_idx + 1,
                    pending_batches.len(),
                    active.summary
                )
            } else {
                format!(
                    " Wiki Cull ({}/{}, {total_cull_proposals} candidates) [/] batch · [p] {} · [A] Approve · [X] Reject · [u] Audit: {}",
                    sel_batch_idx + 1,
                    pending_batches.len(),
                    if ui.cull_expanded { "Hide" } else { "Expand" },
                    active.summary
                )
            }
        };
        let mut blines = vec![Line::from(Span::styled(
            truncate_to_width(&header_text, bw),
            Style::default()
                .fg(theme.warning)
                .bg(theme.surface)
                .add_modifier(Modifier::BOLD),
        ))];
        if ui.cull_expanded {
            let mut body_lines: Vec<Line> = Vec::new();
            let mut sel_start = 0usize;
            for (bidx, batch) in pending_batches.iter().enumerate() {
                let is_sel = bidx == sel_batch_idx;
                if is_sel {
                    sel_start = body_lines.len();
                }
                if pending_batches.len() > 1 {
                    let marker = if is_sel { "▸" } else { " " };
                    let noun = if batch.proposals.len() == 1 {
                        "candidate"
                    } else {
                        "candidates"
                    };
                    body_lines.push(Line::from(Span::styled(
                        truncate_to_width(
                            &format!(
                                " {marker} Batch {}/{}: {} ({} {noun})",
                                bidx + 1,
                                pending_batches.len(),
                                batch.summary,
                                batch.proposals.len()
                            ),
                            bw,
                        ),
                        Style::default()
                            .fg(if is_sel { theme.warning } else { theme.heading })
                            .bg(if is_sel {
                                theme.active_bg
                            } else {
                                theme.surface
                            })
                            .add_modifier(Modifier::BOLD),
                    )));
                }
                for prop in &batch.proposals {
                    let label = format_wiki_display_name(&prop.path, None);
                    let action_lower = prop.action.to_ascii_lowercase();
                    let action_color = match action_lower.as_str() {
                        "delete" => theme.danger,
                        "promote" => theme.info,
                        _ => theme.warning,
                    };
                    let target_suffix = prop
                        .target_path
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|t| format!(" → {}", format_wiki_display_name(t, None)))
                        .unwrap_or_default();
                    let prefix = format!("   • [{}] ", prop.action);
                    let prefix_w = UnicodeWidthStr::width(prefix.as_str());
                    let body = format!("{label}{target_suffix} — {}", prop.reason);
                    let body_w = bw.saturating_sub(prefix_w);
                    let bg = if is_sel && pending_batches.len() > 1 {
                        theme.active_bg
                    } else {
                        theme.surface
                    };
                    body_lines.push(Line::from(vec![
                        Span::styled(
                            prefix,
                            Style::default()
                                .fg(action_color)
                                .bg(bg)
                                .add_modifier(Modifier::BOLD),
                        ),
                        Span::styled(
                            truncate_to_width(&body, body_w),
                            Style::default().fg(theme.text).bg(bg),
                        ),
                    ]));
                }
            }
            let body_cap = chunks[0].height.saturating_sub(1) as usize;
            let start = if body_lines.len() <= body_cap {
                0
            } else {
                sel_start.min(body_lines.len().saturating_sub(body_cap))
            };
            let end = (start + body_cap).min(body_lines.len());
            blines.extend(body_lines.into_iter().skip(start).take(end - start));
        }
        frame.render_widget(Paragraph::new(blines), chunks[0]);
    }

    if !pending_proposals.is_empty() {
        let pw = chunks[1].width as usize;
        let mut plines = vec![Line::from(Span::styled(
            truncate_to_width(
                &format!(" Wiki Proposals ({} pending)", pending_proposals.len()),
                pw,
            ),
            Style::default()
                .fg(theme.info)
                .bg(theme.surface)
                .add_modifier(Modifier::BOLD),
        ))];
        let max_rows = chunks[1].height.saturating_sub(1) as usize;
        for prop in pending_proposals.iter().take(max_rows) {
            let label = format_wiki_display_name(&prop.path, None);
            let act = if prop.action.trim().is_empty() {
                "upsert"
            } else {
                prop.action.as_str()
            };
            let prefix = format!("   • [{act}] ");
            let body = if prop.reason.trim().is_empty() {
                label
            } else {
                format!("{label} — {}", prop.reason)
            };
            plines.push(Line::from(vec![
                Span::styled(
                    prefix.clone(),
                    Style::default()
                        .fg(theme.info)
                        .bg(theme.surface)
                        .add_modifier(Modifier::BOLD),
                ),
                Span::styled(
                    truncate_to_width(
                        &body,
                        pw.saturating_sub(UnicodeWidthStr::width(prefix.as_str())),
                    ),
                    Style::default().fg(theme.text).bg(theme.surface),
                ),
            ]));
        }
        frame.render_widget(Paragraph::new(plines), chunks[1]);
    }

    let main_chunk = chunks[2];
    let footer_chunk = chunks[3];
    let search_bar_h = u16::from(main_chunk.width < 72 && (ui.searching || !ui.query.is_empty()));
    let body_split = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(search_bar_h), Constraint::Min(1)])
        .split(main_chunk);
    if search_bar_h > 0 {
        let search_txt = if ui.searching {
            format!(" Find: {}▌", ui.query)
        } else {
            format!(" Find: {}", ui.query)
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_to_width(&search_txt, body_split[0].width as usize),
                Style::default().fg(theme.heading).bg(theme.surface),
            ))),
            body_split[0],
        );
    }

    let show_tree_side = body_split[1].width >= 72;
    let tree_w = if body_split[1].width >= 100 { 30 } else { 28 };
    let (tree_area, reader_area) = if show_tree_side {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Length(tree_w), Constraint::Min(20)])
            .split(body_split[1]);
        (Some(cols[0]), cols[1])
    } else {
        (None, body_split[1])
    };

    let rows = ui.visible_rows(state);
    let sel_row = if rows.is_empty() {
        None
    } else {
        Some(&rows[ui.selected.min(rows.len() - 1)])
    };

    let wiki_hits = if let Some(ta) = tree_area {
        render_wiki_tree(frame, ta, &rows, ui, theme)
    } else {
        Vec::new()
    };

    render_wiki_reader(frame, reader_area, state, sel_row, ui, theme);

    let multi_cull = pending_batches.len() > 1;
    let footer = if area.width < 64 {
        if multi_cull {
            " [/]Batch [p]Cull [A/X]Dec [e]Edit"
        } else {
            " [↑↓]Row [←→]Fold [/]Find [e]Edit"
        }
    } else if multi_cull {
        if area.width < 92 {
            " [↑↓]Nav [←→]Fold [/]Batch [p]Cull [A/X]Dec [e]Edit [u]Audit"
        } else {
            " [↑↓] Navigate · [←→] Fold · [/] Batch · [p] Cull · [A/X] Decide · [e] Edit · [u] Audit"
        }
    } else {
        " [↑↓] Navigate · [Enter/Space/←→] Fold · [/] Search · [e] Edit · [p] Cull · [A/X] Decide · [u] Audit"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(footer, footer_chunk.width as usize),
            Style::default().fg(theme.subtle).bg(theme.surface),
        ))),
        footer_chunk,
    );
    wiki_hits
}

fn render_wiki_tree(
    frame: &mut Frame,
    area: Rect,
    rows: &[WikiVisibleRow<'_>],
    ui: &WikiUiState,
    theme: &Theme,
) -> Vec<WikiTreeHit> {
    let block = Block::default()
        .title(" Wiki Tree ")
        .borders(Borders::RIGHT)
        .border_style(Style::default().fg(theme.border))
        .style(Style::default().bg(theme.sidebar_bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(1)])
        .split(inner);

    let search_txt = if ui.searching {
        format!("Find: {}▌", ui.query)
    } else if !ui.query.is_empty() {
        format!("Find: {}", ui.query)
    } else {
        "Find: (press /)".to_string()
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            truncate_to_width(&search_txt, chunks[0].width as usize),
            Style::default().fg(if ui.searching {
                theme.heading
            } else {
                theme.subtle
            }),
        ))),
        chunks[0],
    );

    let mut lines = Vec::new();
    let w = chunks[1].width as usize;
    let sel = ui.selected.min(rows.len().saturating_sub(1));
    let mut sel_line_idx = 0usize;

    for (idx, row) in rows.iter().enumerate() {
        let is_sel = idx == sel;
        if is_sel {
            sel_line_idx = lines.len();
        }
        let bg = if is_sel {
            theme.active_bg
        } else {
            theme.sidebar_bg
        };

        match row {
            WikiVisibleRow::Folder {
                label,
                depth,
                expanded,
                ..
            } => {
                let indent = "  ".repeat((*depth).min(6));
                let caret = if *expanded { "▾" } else { "▸" };
                let text = format!(" {indent}{caret} {label}");
                let fg = if is_sel { theme.heading } else { theme.subtle };
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&text, w),
                    Style::default().fg(fg).bg(bg).add_modifier(Modifier::BOLD),
                )));
            }
            WikiVisibleRow::Page { label, depth, .. } => {
                let indent = "  ".repeat((*depth).min(6));
                let marker = if is_sel { "▸" } else { " " };
                let text = format!(" {indent}{marker} {label}");
                let fg = if is_sel { theme.heading } else { theme.text };
                lines.push(Line::from(Span::styled(
                    truncate_to_width(&text, w),
                    Style::default().fg(fg).bg(bg).add_modifier(if is_sel {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
                )));
            }
        }
    }

    if rows.is_empty() {
        lines.push(Line::from(Span::styled(
            " No matching nodes.",
            Style::default().fg(theme.muted),
        )));
    }
    let vis_h = chunks[1].height as usize;
    let start = sel_line_idx
        .saturating_sub(vis_h / 2)
        .min(lines.len().saturating_sub(vis_h));
    let end = lines.len().min(start + vis_h);
    let slice = &lines[start..end];
    frame.render_widget(Paragraph::new(slice.to_vec()), chunks[1]);

    if rows.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::with_capacity(end.saturating_sub(start));
    for (offset, row_index) in (start..end).enumerate() {
        if let Some(row) = rows.get(row_index) {
            hits.push(WikiTreeHit {
                rect: Rect::new(chunks[1].x, chunks[1].y + offset as u16, chunks[1].width, 1),
                row_index,
                is_folder: matches!(row, WikiVisibleRow::Folder { .. }),
            });
        }
    }
    hits
}

fn render_wiki_reader(
    frame: &mut Frame,
    area: Rect,
    state: &AppState,
    sel_row: Option<&WikiVisibleRow<'_>>,
    ui: &WikiUiState,
    theme: &Theme,
) {
    let Some(sel_row) = sel_row else {
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                "  No wiki nodes loaded yet.",
                Style::default().fg(theme.muted),
            ))),
            area,
        );
        return;
    };

    let w = area.width as usize;

    let entry = match sel_row {
        WikiVisibleRow::Folder {
            key,
            label,
            expanded,
            subfolder_count,
            page_count,
            total_page_count,
            ..
        } => {
            let breadcrumb = key
                .split('/')
                .filter(|s| !s.is_empty())
                .map(|s| format_wiki_display_name(s, None))
                .collect::<Vec<_>>()
                .join(" / ");
            let state_label = if *expanded { "Expanded" } else { "Collapsed" };
            let summary = format!(
                "{subfolder_count} {} · {page_count} direct {} · {total_page_count} total",
                if *subfolder_count == 1 {
                    "subfolder"
                } else {
                    "subfolders"
                },
                if *page_count == 1 { "page" } else { "pages" }
            );
            let lines = vec![
                Line::from(Span::styled(
                    truncate_to_width(&format!(" {breadcrumb}"), w),
                    Style::default().fg(theme.subtle),
                )),
                Line::from(vec![
                    Span::styled(
                        truncate_to_width(&format!(" {label}"), w.saturating_sub(14)),
                        Style::default()
                            .fg(theme.heading)
                            .add_modifier(Modifier::BOLD),
                    ),
                    Span::styled(
                        format!("  [{state_label}]"),
                        Style::default().fg(theme.accent),
                    ),
                ]),
                Line::from(Span::styled(
                    truncate_to_width(&format!(" {summary}"), w),
                    Style::default().fg(theme.muted),
                )),
                Line::from(""),
                Line::from(Span::styled(
                    truncate_to_width(
                        " Press Enter/Space to toggle · Right to open · Left for parent.",
                        w,
                    ),
                    Style::default().fg(theme.subtle),
                )),
            ];
            frame.render_widget(
                Paragraph::new(lines)
                    .wrap(Wrap { trim: false })
                    .style(Style::default().bg(theme.bg)),
                area,
            );
            return;
        }
        WikiVisibleRow::Page { entry, .. } => *entry,
    };

    let node = state.wiki_nodes.get(&entry.path);
    let meta = extract_wiki_metadata(node, Some(entry));
    let breadcrumb = format_wiki_breadcrumb(
        &entry.path,
        (!meta.title.is_empty()).then_some(meta.title.as_str()),
    );
    let usage = state.wiki_usage.get(&entry.path).or(entry.usage.as_ref());

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(4), Constraint::Min(1)])
        .split(area);

    // Minimal clean metadata header: NEVER raw `sources:` IDs or raw `.md` paths!
    let mut header_lines = vec![Line::from(Span::styled(
        truncate_to_width(&format!(" {breadcrumb}"), w),
        Style::default().fg(theme.subtle),
    ))];
    let mut title_spans = vec![Span::styled(
        truncate_to_width(&format!(" {}", meta.title), w.saturating_sub(18)),
        Style::default()
            .fg(theme.heading)
            .add_modifier(Modifier::BOLD),
    )];
    if let Some(inv) = meta.involvement.as_deref() {
        title_spans.push(Span::styled(
            format!("  [{inv}]"),
            Style::default().fg(theme.accent),
        ));
    }
    header_lines.push(Line::from(title_spans));
    header_lines.push(Line::from(Span::styled(
        truncate_to_width(&format!(" {}", meta.summary), w),
        Style::default().fg(theme.muted),
    )));
    let usage_line = match usage {
        Some(u) => format!(
            " {} reads · {} mounts · {} hints",
            u.reads, u.mounts, u.hints
        ),
        None => " 0 reads · 0 mounts · 0 hints".to_string(),
    };
    header_lines.push(Line::from(Span::styled(
        truncate_to_width(&usage_line, w),
        Style::default().fg(theme.info),
    )));
    frame.render_widget(Paragraph::new(header_lines), chunks[0]);

    if ui.editing {
        let edit_chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Min(2), Constraint::Length(2)])
            .split(chunks[1]);
        let edit_block = Block::default()
            .title(" Editing Node (Esc cancel) ")
            .borders(Borders::ALL)
            .border_style(Style::default().fg(theme.accent))
            .style(Style::default().bg(theme.surface));
        let inner = edit_block.inner(edit_chunks[0]);
        frame.render_widget(edit_block, edit_chunks[0]);
        let draft_lines: Vec<Line> = ui
            .edit_draft
            .split('\n')
            .map(|l| Line::from(Span::styled(l.to_string(), Style::default().fg(theme.text))))
            .collect();
        let mut with_cursor = draft_lines;
        if let Some(last) = with_cursor.last_mut() {
            last.spans
                .push(Span::styled("▌", Style::default().fg(theme.accent)));
        }
        let vis_h = inner.height as usize;
        let start = with_cursor.len().saturating_sub(vis_h);
        frame.render_widget(
            Paragraph::new(with_cursor[start..].to_vec()).wrap(Wrap { trim: false }),
            inner,
        );
        let reason_line = if ui.edit_reason_mode {
            format!(" Commit reason: {}▌  (Enter save)", ui.edit_reason)
        } else {
            " Press Tab for commit reason · Ctrl+S save".to_string()
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(
                truncate_to_width(&reason_line, w),
                Style::default().fg(theme.warning).bg(theme.surface),
            ))),
            edit_chunks[1],
        );
        return;
    }

    let raw_body = node
        .map(|n| {
            n.body
                .as_deref()
                .filter(|b| !b.is_empty())
                .unwrap_or(&n.raw)
        })
        .unwrap_or("");
    let no_fm = strip_wiki_frontmatter(raw_body);
    let clean_md = strip_duplicate_leading_h1(no_fm, &meta.title);

    let md_lines = if clean_md.trim().is_empty() {
        vec![Line::from(Span::styled(
            "  Loading wiki content…",
            Style::default().fg(theme.muted),
        ))]
    } else {
        render_markdown_lines(clean_md, w, theme)
    };
    let visible = chunks[1].height as usize;
    let start = ui.scroll.min(md_lines.len().saturating_sub(visible));
    let slice = &md_lines[start..md_lines.len().min(start + visible)];
    frame.render_widget(
        Paragraph::new(slice.to_vec())
            .wrap(Wrap { trim: false })
            .style(Style::default().bg(theme.bg)),
        chunks[1],
    );
}
