//! Pure helpers for Unified Library, Wiki metadata/frontmatter stripping,
//! inline `::page` / `::design` links, and New Tab URL detection.

use std::collections::HashMap;

use crate::format::{format_wiki_display_name, parse_iso_ms, strip_markdown_excerpt};
use crate::types::{DesignSummary, PageSummary, Topic, WikiNodeResponse, WikiTreeEntry};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LibraryKindFilter {
    #[default]
    All,
    Pages,
    Designs,
}

impl LibraryKindFilter {
    pub fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Pages => "Pages",
            Self::Designs => "Designs",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::All => Self::Pages,
            Self::Pages => Self::Designs,
            Self::Designs => Self::All,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LibraryViewMode {
    #[default]
    List,
    Grid,
}

impl LibraryViewMode {
    pub fn label(self) -> &'static str {
        match self {
            Self::List => "List",
            Self::Grid => "Grid",
        }
    }

    pub fn toggle(self) -> Self {
        match self {
            Self::List => Self::Grid,
            Self::Grid => Self::List,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactKind {
    Page,
    Design,
}

impl ArtifactKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Design => "design",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Page => "Page",
            Self::Design => "Design",
        }
    }
}

#[derive(Debug, Clone)]
pub struct UnifiedLibraryItem {
    pub id: String,
    pub kind: ArtifactKind,
    pub title: String,
    pub excerpt: String,
    pub updated_at: String,
    pub updated_ms: i64,
    pub pinned: bool,
    pub screen_count: usize,
    pub thumbnail_rev: String,
    pub project_ids: Vec<String>,
    pub project_label: String,
    pub open_comment_count: u64,
    pub draft_comment_count: u64,
}

pub fn build_unified_library(
    pages: &[PageSummary],
    designs: &[DesignSummary],
    topics: &[Topic],
    kind_filter: LibraryKindFilter,
    project_filter: Option<&str>,
    query: &str,
) -> Vec<UnifiedLibraryItem> {
    let mut page_projects: HashMap<&str, (Vec<String>, String)> = HashMap::new();
    let mut design_projects: HashMap<&str, (Vec<String>, String)> = HashMap::new();
    for topic in topics {
        for pid in &topic.page_ids {
            let entry = page_projects
                .entry(pid.as_str())
                .or_insert_with(|| (Vec::new(), topic.title.clone()));
            entry.0.push(topic.id.clone());
        }
        for did in &topic.design_ids {
            let entry = design_projects
                .entry(did.as_str())
                .or_insert_with(|| (Vec::new(), topic.title.clone()));
            entry.0.push(topic.id.clone());
        }
    }

    let mut out = Vec::with_capacity(pages.len() + designs.len());

    if matches!(
        kind_filter,
        LibraryKindFilter::All | LibraryKindFilter::Pages
    ) {
        for p in pages {
            let title = if p.title.trim().is_empty() {
                "Untitled page"
            } else {
                p.title.trim()
            };
            let updated_at = if !p.updated_at.is_empty() {
                p.updated_at.clone()
            } else {
                p.created_at.clone()
            };
            let updated_ms = parse_iso_ms(&updated_at).unwrap_or(0);
            let excerpt = strip_markdown_excerpt(&p.body_preview, Some(title), 140);
            let (project_ids, project_label) = page_projects
                .get(p.id.as_str())
                .cloned()
                .unwrap_or_default();
            out.push(UnifiedLibraryItem {
                id: p.id.clone(),
                kind: ArtifactKind::Page,
                title: title.to_string(),
                excerpt,
                updated_at,
                updated_ms,
                pinned: p.pinned,
                screen_count: 0,
                thumbnail_rev: String::new(),
                project_ids,
                project_label,
                open_comment_count: p.open_comment_count,
                draft_comment_count: p.draft_comment_count,
            });
        }
    }

    if matches!(
        kind_filter,
        LibraryKindFilter::All | LibraryKindFilter::Designs
    ) {
        for d in designs {
            let title = if d.title.trim().is_empty() {
                "Untitled design"
            } else {
                d.title.trim()
            };
            let updated_ms = parse_iso_ms(&d.updated_at).unwrap_or(0);
            let screen_count = d.screens.len();
            let first_caption = d
                .screens
                .first()
                .and_then(|s| s.caption.as_deref())
                .unwrap_or("");
            let excerpt = if !first_caption.trim().is_empty() {
                strip_markdown_excerpt(first_caption, Some(title), 140)
            } else if screen_count == 1 {
                "1 screen".to_string()
            } else if screen_count > 1 {
                format!("{screen_count} screens")
            } else {
                "Design board".to_string()
            };
            let thumbnail_rev = d
                .thumbnail_rev
                .clone()
                .filter(|r| !r.is_empty())
                .unwrap_or_else(|| d.rev.clone());
            let (project_ids, project_label) = design_projects
                .get(d.id.as_str())
                .cloned()
                .unwrap_or_default();
            out.push(UnifiedLibraryItem {
                id: d.id.clone(),
                kind: ArtifactKind::Design,
                title: title.to_string(),
                excerpt,
                updated_at: d.updated_at.clone(),
                updated_ms,
                pinned: false,
                screen_count,
                thumbnail_rev,
                project_ids,
                project_label,
                open_comment_count: d.open_comment_count,
                draft_comment_count: d.draft_comment_count,
            });
        }
    }

    let q = query.trim().to_ascii_lowercase();
    out.retain(|item| {
        if let Some(pid) = project_filter
            && !item.project_ids.iter().any(|id| id == pid)
        {
            return false;
        }
        if !q.is_empty() {
            let matches_q = item.title.to_ascii_lowercase().contains(&q)
                || item.excerpt.to_ascii_lowercase().contains(&q)
                || item.project_label.to_ascii_lowercase().contains(&q);
            if !matches_q {
                return false;
            }
        }
        true
    });

    out.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_ms.cmp(&a.updated_ms))
    });
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InlineArtifactLink {
    pub kind: ArtifactKind,
    pub id: String,
    pub label: String,
}

/// Extracts inline `::page{id="..."}`, `::design{id="..."}`, `::page[Label](id)`,
/// and `::design[Label](id)` links from Markdown text.
pub fn extract_inline_links(markdown: &str) -> Vec<InlineArtifactLink> {
    let mut out = Vec::new();
    for line in markdown.lines() {
        for (marker, kind) in [
            ("::page", ArtifactKind::Page),
            ("::design", ArtifactKind::Design),
        ] {
            let mut rest = line;
            while let Some(pos) = rest.find(marker) {
                let after = &rest[pos + marker.len()..];
                if let Some(after_brace) = after.strip_prefix('{')
                    && let Some(end_brace) = after_brace.find('}')
                {
                    let attrs = &after_brace[..end_brace];
                    if let Some(id) = extract_attr(attrs, "id") {
                        let label = extract_attr(attrs, "title")
                            .or_else(|| extract_attr(attrs, "label"))
                            .unwrap_or_else(|| id.clone());
                        if !out
                            .iter()
                            .any(|l: &InlineArtifactLink| l.kind == kind && l.id == id)
                        {
                            out.push(InlineArtifactLink { kind, id, label });
                        }
                    }
                    rest = &after_brace[end_brace + 1..];
                    continue;
                }
                if let Some(after_bracket) = after.strip_prefix('[')
                    && let Some(end_bracket) = after_bracket.find("](")
                    && let Some(end_paren) = after_bracket[end_bracket + 2..].find(')')
                {
                    let label = after_bracket[..end_bracket].trim().to_string();
                    let id = after_bracket[end_bracket + 2..end_bracket + 2 + end_paren]
                        .trim()
                        .to_string();
                    if !id.is_empty()
                        && !out
                            .iter()
                            .any(|l: &InlineArtifactLink| l.kind == kind && l.id == id)
                    {
                        out.push(InlineArtifactLink {
                            kind,
                            id: id.clone(),
                            label: if label.is_empty() { id } else { label },
                        });
                    }
                    rest = &after_bracket[end_bracket + 2 + end_paren + 1..];
                    continue;
                }
                rest = after;
            }
        }
    }
    out
}

fn extract_attr(attrs: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    if let Some(pos) = attrs.find(&needle) {
        let rest = &attrs[pos + needle.len()..];
        let end = rest.find('"')?;
        let val = rest[..end].trim();
        if !val.is_empty() {
            return Some(val.to_string());
        }
    }
    None
}

/// Returns true when user input in New Tab looks like a URL or localhost address.
pub fn looks_like_url(input: &str) -> bool {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return true;
    }
    if lower.starts_with("localhost:") || lower == "localhost" || lower.starts_with("localhost/") {
        return true;
    }
    let host_part = trimmed.split('/').next().unwrap_or(trimmed);
    let host_part = host_part.split(':').next().unwrap_or(host_part);
    host_part.contains('.')
        && !host_part.starts_with('.')
        && !host_part.ends_with('.')
        && host_part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
}

/// Minimal clean metadata displayed in the Wiki header (never raw `sources:` IDs or `.md` paths).
#[derive(Debug, Clone, Default)]
pub struct WikiMeta {
    pub title: String,
    pub summary: String,
    pub involvement: Option<String>,
}

/// Strips YAML frontmatter from raw wiki Markdown so `sources:` IDs never render.
pub fn strip_wiki_frontmatter(raw: &str) -> &str {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed.strip_prefix("---\n")
        && let Some(end) = rest.find("\n---")
    {
        return rest[end + 4..].trim_start_matches(['\r', '\n']);
    }
    if let Some(rest) = trimmed.strip_prefix("---\r\n")
        && let Some(end) = rest.find("\r\n---")
    {
        return rest[end + 5..].trim_start_matches(['\r', '\n']);
    }
    trimmed
}

/// Strips a duplicate leading `# H1` when it matches the metadata header title.
pub fn strip_duplicate_leading_h1<'a>(markdown: &'a str, title: &str) -> &'a str {
    let clean_title = title.trim().to_ascii_lowercase();
    if clean_title.is_empty() {
        return markdown;
    }
    let trimmed = markdown.trim_start();
    let Some(after_hash) = trimmed.strip_prefix("# ") else {
        return markdown;
    };
    let Some(nl) = after_hash.find('\n') else {
        return markdown;
    };
    let heading = after_hash[..nl].trim().to_ascii_lowercase();
    if heading == clean_title
        || heading.starts_with(&format!("{clean_title} ("))
        || clean_title.starts_with(&heading)
    {
        return after_hash[nl + 1..].trim_start_matches(['\r', '\n']);
    }
    markdown
}

pub fn extract_wiki_metadata(
    node: Option<&WikiNodeResponse>,
    entry: Option<&WikiTreeEntry>,
) -> WikiMeta {
    let path = node
        .map(|n| n.path.as_str())
        .filter(|p| !p.is_empty())
        .or_else(|| entry.map(|e| e.path.as_str()))
        .unwrap_or("/root.md");
    let fm_str = |key: &str| -> Option<String> {
        node.and_then(|n| n.frontmatter.get(key))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    };
    let title = node
        .and_then(|n| n.title.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| fm_str("title"))
        .or_else(|| {
            entry
                .map(|e| e.title.trim())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| format_wiki_display_name(path, None));
    let summary = node
        .and_then(|n| n.summary.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| fm_str("summary"))
        .or_else(|| {
            entry
                .map(|e| e.summary.trim())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_default();
    let involvement = fm_str("involvement")
        .or_else(|| entry.and_then(|e| e.involvement.clone()))
        .filter(|s| !s.trim().is_empty());

    WikiMeta {
        title,
        summary,
        involvement,
    }
}

/// Returns true when a wiki-cull batch status needs human review.
pub fn is_pending_cull_status(status: &str) -> bool {
    status == "pending_review"
}
