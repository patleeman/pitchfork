//! Main Ledger tree builder matching `apps/desktop/src/components/MainLedgerView.tsx`.
//!
//! Decouples `build_main_ledger_tree_base` from `filter_main_ledger_tree` so typing
//! a search query never rebuilds the tree or re-parses timestamps.
//! Adds deterministic plain-English sanitization, sibling reviewer-thread attachment
//! with cycle guards, 5-minute `WikiCommit` burst coalescing, and optional server
//! `LedgerSummary` overrides.

use std::collections::{HashMap, HashSet};

use time::{OffsetDateTime, Time};

use crate::format::{
    human_wiki_label, now_unix_ms, parse_iso_ms, relative_time, sanitize_ledger_text,
};
use crate::types::{LedgerEntry, LedgerPayload, LedgerSummary, ThreadRecord, ThreadStatus, Topic};

const WIKI_BURST_WINDOW_MS: i64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LedgerFilter {
    #[default]
    All,
    Active,
    Decisions,
}

impl LedgerFilter {
    pub fn label(self) -> &'static str {
        match self {
            Self::All => "All Projects",
            Self::Active => "Active",
            Self::Decisions => "Decisions",
        }
    }

    pub fn next(self) -> Self {
        match self {
            Self::All => Self::Active,
            Self::Active => Self::Decisions,
            Self::Decisions => Self::All,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedgerTreeSection {
    Active,
    Today,
    Yesterday,
}

impl LedgerTreeSection {
    pub fn label(self) -> &'static str {
        match self {
            Self::Active => "Active Now",
            Self::Today => "Earlier Today",
            Self::Yesterday => "Yesterday",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedgerTreeKind {
    Thread,
    Approval,
    Quiet,
    Wiki,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LedgerTone {
    Success,
    Warning,
    Info,
    Muted,
}

#[derive(Debug, Clone)]
pub struct LedgerTreeChild {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub role: String,
    pub is_reviewer: bool,
    pub is_monologue: bool,
    pub tone: LedgerTone,
    pub timestamp_label: String,
    pub thread_id: String,
}

#[derive(Debug, Clone)]
pub struct LedgerTreeItem {
    pub id: String,
    pub section: LedgerTreeSection,
    pub title: String,
    pub summary: String,
    pub detail: Option<String>,
    pub recap: Option<String>,
    pub tone: LedgerTone,
    pub is_monologue: bool,
    pub is_reviewer: bool,
    pub project_label: Option<String>,
    pub timestamp: String,
    pub timestamp_ms: i64,
    pub kind: LedgerTreeKind,
    pub ledger_seq: Option<u64>,
    pub thread_id: Option<String>,
    pub approval_id: Option<String>,
    pub haystack: String,
    pub children: Vec<LedgerTreeChild>,
    pub review_rounds: Vec<LedgerTreeChild>,
    pub page_ids: Vec<String>,
    pub design_ids: Vec<String>,
    pub burst_count: usize,
}

fn day_bucket(ms: i64, start_today_ms: i64) -> LedgerTreeSection {
    if ms >= start_today_ms {
        LedgerTreeSection::Today
    } else {
        LedgerTreeSection::Yesterday
    }
}

fn start_of_today_ms(now_ms: i64) -> i64 {
    let dt = OffsetDateTime::from_unix_timestamp_nanos((now_ms as i128) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    let start = dt.replace_time(Time::MIDNIGHT);
    (start.unix_timestamp_nanos() / 1_000_000) as i64
}

fn thread_tone(status: ThreadStatus) -> LedgerTone {
    if status.is_active() {
        LedgerTone::Success
    } else if status == ThreadStatus::Failed {
        LedgerTone::Warning
    } else if status == ThreadStatus::Landed {
        LedgerTone::Info
    } else {
        LedgerTone::Muted
    }
}

fn lookup_summary<'a>(
    summaries: &'a HashMap<String, LedgerSummary>,
    key: &str,
) -> Option<&'a LedgerSummary> {
    summaries.get(key)
}

fn is_ancestor_of(
    threads: &HashMap<String, ThreadRecord>,
    possible_ancestor: &str,
    node_id: &str,
) -> bool {
    let mut visited: HashSet<&str> = HashSet::new();
    let mut cur = node_id;
    while let Some(rec) = threads.get(cur) {
        if !visited.insert(cur) {
            return true; // cycle detected
        }
        let parent = rec.parent_id.as_str();
        if parent == possible_ancestor {
            return true;
        }
        if parent == "main" || parent.is_empty() {
            return false;
        }
        cur = parent;
    }
    false
}

fn build_child_node(c: &ThreadRecord, now: i64, is_monologue: bool) -> LedgerTreeChild {
    let ts = if !c.updated_at.is_empty() {
        c.updated_at.as_str()
    } else {
        c.created_at.as_str()
    };
    let raw_sum = c
        .land_summary
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&c.goal);
    LedgerTreeChild {
        id: c.id.clone(),
        title: sanitize_ledger_text(&c.title),
        summary: sanitize_ledger_text(raw_sum),
        role: c.role.clone(),
        is_reviewer: c.role == "reviewer",
        is_monologue,
        tone: thread_tone(c.status),
        timestamp_label: relative_time(ts, now),
        thread_id: c.id.clone(),
    }
}

pub fn build_main_ledger_tree_base(
    threads: &HashMap<String, ThreadRecord>,
    ledger: &[LedgerEntry],
    topics: &[Topic],
    topic_filters: &[String],
    now_ms: Option<i64>,
) -> Vec<LedgerTreeItem> {
    let empty = HashMap::new();
    build_main_ledger_tree_with_summaries(threads, ledger, topics, topic_filters, &empty, now_ms)
}

pub fn build_main_ledger_tree_with_summaries(
    threads: &HashMap<String, ThreadRecord>,
    ledger: &[LedgerEntry],
    topics: &[Topic],
    topic_filters: &[String],
    ledger_summaries: &HashMap<String, LedgerSummary>,
    now_ms: Option<i64>,
) -> Vec<LedgerTreeItem> {
    let now = now_ms.unwrap_or_else(now_unix_ms);
    let today_start = start_of_today_ms(now);
    let monologue_ids = crate::types::collect_monologue_thread_ids(threads, ledger);

    let filter_set: HashSet<&str> = topic_filters.iter().map(|s| s.as_str()).collect();
    let has_filter = !filter_set.is_empty();

    let mut topic_by_id: HashMap<&str, &Topic> = HashMap::with_capacity(topics.len());
    let mut topic_by_thread: HashMap<&str, &Topic> = HashMap::new();
    for topic in topics {
        topic_by_id.insert(topic.id.as_str(), topic);
        for tid in &topic.thread_ids {
            topic_by_thread.insert(tid.as_str(), topic);
        }
    }

    // Collapse approval lifecycle pairs so resolved approvals never stay in "Active Now".
    let mut resolved_approval_ids: HashSet<&str> = HashSet::new();
    for entry in ledger {
        if let LedgerPayload::Approval {
            approval_id,
            status,
            ..
        } = &entry.payload
            && status != "requested"
        {
            resolved_approval_ids.insert(approval_id.as_str());
        }
    }

    let mut children_by_parent: HashMap<&str, Vec<&ThreadRecord>> = HashMap::new();
    for thr in threads.values() {
        if thr.parent_id != "main" {
            children_by_parent
                .entry(thr.parent_id.as_str())
                .or_default()
                .push(thr);
        }
    }

    // Track sibling reviewer threads attached to a main worker so they don't also render as noise.
    let mut attached_reviewers: HashSet<&str> = HashSet::new();
    let mut reviewers_by_worker: HashMap<&str, Vec<&ThreadRecord>> = HashMap::new();

    for thr in threads.values() {
        if thr.role != "reviewer" || thr.parent_id != "main" {
            continue;
        }
        // Attach reviewer thread to a non-reviewer sibling worker in the same topic,
        // rejecting self-references, nested reviewer hosts, and ancestor cycles across all threads.
        if let Some(topic) = topic_by_thread.get(thr.id.as_str()).copied()
            && let Some(worker_id) = topic.thread_ids.iter().find(|tid| {
                let tid_s = tid.as_str();
                if tid_s == thr.id.as_str() {
                    return false;
                }
                let Some(cand) = threads.get(tid_s) else {
                    return false;
                };
                cand.parent_id == "main"
                    && cand.role != "reviewer"
                    && !is_ancestor_of(threads, thr.id.as_str(), tid_s)
                    && !is_ancestor_of(threads, tid_s, thr.id.as_str())
            })
        {
            attached_reviewers.insert(thr.id.as_str());
            reviewers_by_worker
                .entry(worker_id.as_str())
                .or_default()
                .push(thr);
        }
    }

    let mut items: Vec<LedgerTreeItem> = Vec::with_capacity(threads.len() + 64);

    for thr in threads.values() {
        if thr.parent_id != "main" || attached_reviewers.contains(thr.id.as_str()) {
            continue;
        }
        let topic = topic_by_thread.get(thr.id.as_str()).copied();
        if has_filter && topic.is_none_or(|t| !filter_set.contains(t.id.as_str())) {
            continue;
        }
        let is_active = thr.status.is_active() && thr.sealed_at.is_none();
        let timestamp = if !thr.updated_at.is_empty() {
            thr.updated_at.as_str()
        } else {
            thr.created_at.as_str()
        };
        let timestamp_ms = parse_iso_ms(timestamp).unwrap_or(0);

        // Collect descendant workers + reviewers with cycle guard
        let mut children: Vec<LedgerTreeChild> = Vec::new();
        let mut review_rounds: Vec<LedgerTreeChild> = Vec::new();
        let mut visited: HashSet<&str> = HashSet::new();
        visited.insert(thr.id.as_str());

        if let Some(list) = children_by_parent.get(thr.id.as_str()) {
            for &c in list {
                if !visited.insert(c.id.as_str()) {
                    continue;
                }
                let node = build_child_node(c, now, monologue_ids.contains(c.id.as_str()));
                if node.is_reviewer {
                    review_rounds.push(node);
                } else {
                    children.push(node);
                }
            }
        }
        if let Some(revs) = reviewers_by_worker.get(thr.id.as_str()) {
            for &rev in revs {
                if !visited.insert(rev.id.as_str()) {
                    continue;
                }
                review_rounds.push(build_child_node(
                    rev,
                    now,
                    monologue_ids.contains(rev.id.as_str()),
                ));
            }
        }

        let item_id = format!("thr:{}", thr.id);
        let srv_sum = lookup_summary(ledger_summaries, &item_id);

        let raw_title = srv_sum
            .and_then(LedgerSummary::effective_headline)
            .unwrap_or(&thr.title);
        let title = sanitize_ledger_text(raw_title);

        let raw_summary = srv_sum
            .map(|s| s.summary.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| thr.land_summary.as_deref().filter(|s| !s.trim().is_empty()))
            .unwrap_or(&thr.goal);
        let summary = sanitize_ledger_text(raw_summary);

        let detail = srv_sum
            .and_then(LedgerSummary::effective_recap)
            .map(sanitize_ledger_text)
            .or_else(|| {
                thr.land_summary
                    .as_ref()
                    .and_then(|_| (!thr.goal.is_empty()).then(|| sanitize_ledger_text(&thr.goal)))
            });
        let recap = srv_sum
            .and_then(LedgerSummary::effective_recap)
            .map(sanitize_ledger_text)
            .or_else(|| (!summary.is_empty()).then(|| summary.clone()));

        let is_monologue = monologue_ids.contains(thr.id.as_str());
        let is_reviewer = thr.role == "reviewer";
        let project_label = topic.map(|t| t.title.clone());
        let mut haystack = format!(
            "{} {} {}{}{}",
            title,
            summary,
            project_label.as_deref().unwrap_or(""),
            if is_monologue { " monologue" } else { "" },
            if is_reviewer { " review" } else { "" }
        )
        .to_ascii_lowercase();
        for ch in children.iter().chain(review_rounds.iter()) {
            haystack.push(' ');
            haystack.push_str(&ch.title.to_ascii_lowercase());
            if ch.is_monologue {
                haystack.push_str(" monologue");
            }
            if ch.is_reviewer {
                haystack.push_str(" review");
            }
        }

        items.push(LedgerTreeItem {
            id: item_id,
            section: if is_active {
                LedgerTreeSection::Active
            } else {
                day_bucket(timestamp_ms, today_start)
            },
            title,
            summary,
            detail,
            recap,
            tone: thread_tone(thr.status),
            is_monologue,
            is_reviewer,
            project_label,
            timestamp: timestamp.to_string(),
            timestamp_ms,
            kind: LedgerTreeKind::Thread,
            ledger_seq: None,
            thread_id: Some(thr.id.clone()),
            approval_id: None,
            haystack,
            children,
            review_rounds,
            page_ids: topic
                .map(|t| t.page_ids.iter().take(2).cloned().collect())
                .unwrap_or_default(),
            design_ids: topic
                .map(|t| t.design_ids.iter().take(2).cloned().collect())
                .unwrap_or_default(),
            burst_count: 1,
        });
    }

    // Collect wiki commits separately (split normal vs Monologue) so bursts within 5 minutes coalesce cleanly.
    let mut wiki_commits: Vec<(i64, u64, String, Vec<String>)> = Vec::new();
    let mut mono_wiki_commits: Vec<(i64, u64, String, Vec<String>)> = Vec::new();

    for entry in ledger {
        match &entry.payload {
            LedgerPayload::Approval {
                approval_id,
                thread_id,
                status,
                summary,
                ..
            } => {
                if status != "requested" || resolved_approval_ids.contains(approval_id.as_str()) {
                    continue;
                }
                let topic = topic_by_thread.get(thread_id.as_str()).copied();
                if has_filter && topic.is_none_or(|t| !filter_set.contains(t.id.as_str())) {
                    continue;
                }
                let timestamp_ms = parse_iso_ms(&entry.created_at).unwrap_or(0);
                let raw_title = if summary.trim().is_empty() {
                    "Approval needed"
                } else {
                    summary.as_str()
                };
                let title = sanitize_ledger_text(raw_title);
                let project_label = topic.map(|t| t.title.clone());
                let haystack = format!(
                    "{} waiting for your decision {}",
                    title,
                    project_label.as_deref().unwrap_or("")
                )
                .to_ascii_lowercase();
                items.push(LedgerTreeItem {
                    id: format!("appr:{approval_id}"),
                    section: LedgerTreeSection::Active,
                    title,
                    summary: "Waiting for your decision".to_string(),
                    detail: None,
                    recap: Some("Needs your explicit decision".to_string()),
                    tone: LedgerTone::Warning,
                    is_monologue: false,
                    is_reviewer: false,
                    project_label,
                    timestamp: entry.created_at.clone(),
                    timestamp_ms,
                    kind: LedgerTreeKind::Approval,
                    ledger_seq: Some(entry.seq),
                    thread_id: None,
                    approval_id: Some(approval_id.clone()),
                    haystack,
                    children: Vec::new(),
                    review_rounds: Vec::new(),
                    page_ids: Vec::new(),
                    design_ids: Vec::new(),
                    burst_count: 1,
                });
            }
            LedgerPayload::Message {
                text,
                visibility,
                quiet,
                topic_id,
                ..
            } if visibility.as_deref() == Some("quiet") || *quiet == Some(true) => {
                let topic = topic_id
                    .as_deref()
                    .and_then(|id| topic_by_id.get(id).copied());
                if has_filter && topic.is_none_or(|t| !filter_set.contains(t.id.as_str())) {
                    continue;
                }
                let timestamp_ms = parse_iso_ms(&entry.created_at).unwrap_or(0);
                let item_id = format!("quiet:{}", entry.id);
                let srv_sum = lookup_summary(ledger_summaries, &item_id);
                let lines: Vec<&str> = text
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .collect();
                let first = lines.first().copied().unwrap_or("Quiet update");
                let (default_title, default_summary, default_detail) =
                    if let Some((h, rest)) = first.split_once(" — ") {
                        let det = if lines.len() > 1 {
                            Some(sanitize_ledger_text(&lines[1..].join("\n")))
                        } else {
                            None
                        };
                        (sanitize_ledger_text(h), sanitize_ledger_text(rest), det)
                    } else {
                        let sum = if lines.len() > 1 {
                            sanitize_ledger_text(&lines[1..].join(" "))
                        } else {
                            String::new()
                        };
                        (sanitize_ledger_text(first), sum, None)
                    };
                let title = srv_sum
                    .and_then(LedgerSummary::effective_headline)
                    .map(sanitize_ledger_text)
                    .unwrap_or(default_title);
                let summary = srv_sum
                    .map(|s| s.summary.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(sanitize_ledger_text)
                    .unwrap_or(default_summary);
                let detail = srv_sum
                    .and_then(LedgerSummary::effective_recap)
                    .map(sanitize_ledger_text)
                    .or(default_detail);
                let project_label = topic.map(|t| t.title.clone());
                let haystack = format!(
                    "{} {} {} {}",
                    title,
                    summary,
                    detail.as_deref().unwrap_or(""),
                    project_label.as_deref().unwrap_or("")
                )
                .to_ascii_lowercase();
                items.push(LedgerTreeItem {
                    id: item_id,
                    section: day_bucket(timestamp_ms, today_start),
                    title,
                    recap: (!summary.is_empty()).then(|| summary.clone()),
                    summary,
                    detail,
                    tone: LedgerTone::Info,
                    is_monologue: false,
                    is_reviewer: false,
                    project_label,
                    timestamp: entry.created_at.clone(),
                    timestamp_ms,
                    kind: LedgerTreeKind::Quiet,
                    ledger_seq: Some(entry.seq),
                    thread_id: None,
                    approval_id: None,
                    haystack,
                    children: Vec::new(),
                    review_rounds: Vec::new(),
                    page_ids: topic
                        .map(|t| t.page_ids.iter().take(1).cloned().collect())
                        .unwrap_or_default(),
                    design_ids: topic
                        .map(|t| t.design_ids.iter().take(1).cloned().collect())
                        .unwrap_or_default(),
                    burst_count: 1,
                });
            }
            LedgerPayload::WikiCommit { paths, .. } => {
                // Skip untagged wiki commits when filtering to a single Project.
                if has_filter {
                    continue;
                }
                let timestamp_ms = parse_iso_ms(&entry.created_at).unwrap_or(0);
                let bucket = if crate::types::is_monologue_wiki_commit(entry, &monologue_ids, false)
                {
                    &mut mono_wiki_commits
                } else {
                    &mut wiki_commits
                };
                bucket.push((
                    timestamp_ms,
                    entry.seq,
                    entry.created_at.clone(),
                    paths.clone(),
                ));
            }
            _ => {}
        }
    }

    // Coalesce wiki commit bursts within 5 minutes (separately for normal and Monologue commits).
    let coalesce_wiki_group = |items: &mut Vec<LedgerTreeItem>,
                               mut commits: Vec<(i64, u64, String, Vec<String>)>,
                               is_monologue: bool| {
        if commits.is_empty() {
            return;
        }
        commits.sort_by_key(|(ts, seq, _, _)| (*ts, *seq));
        let mut group_start_ms = commits[0].0;
        let mut group_last_ms = commits[0].0;
        let mut group_last_seq = commits[0].1;
        let mut group_last_ts = commits[0].2.clone();
        let mut group_labels: Vec<String> = Vec::new();
        let mut group_count = 0usize;

        let flush = |items: &mut Vec<LedgerTreeItem>,
                     last_ms: i64,
                     last_seq: u64,
                     last_ts: String,
                     labels: Vec<String>,
                     count: usize| {
            let summary = if labels.len() > 3 {
                format!("{} +{} more", labels[..3].join(", "), labels.len() - 3)
            } else {
                labels.join(", ")
            };
            let title = if count > 1 {
                format!("Wiki updates ({count})")
            } else {
                "Wiki update".to_string()
            };
            let detail = if count > 1 {
                Some(format!("Coalesced {count} commits: {}", labels.join(", ")))
            } else {
                None
            };
            let haystack = format!(
                "{title} {summary} {}{}",
                labels.join(" "),
                if is_monologue { " monologue" } else { "" }
            )
            .to_ascii_lowercase();
            items.push(LedgerTreeItem {
                id: format!(
                    "wiki:{}:seq:{last_seq}",
                    if is_monologue { "mono" } else { "std" }
                ),
                section: day_bucket(last_ms, today_start),
                title,
                recap: detail.clone().or_else(|| Some(summary.clone())),
                summary,
                detail,
                tone: LedgerTone::Muted,
                is_monologue,
                is_reviewer: false,
                project_label: None,
                timestamp: last_ts,
                timestamp_ms: last_ms,
                kind: LedgerTreeKind::Wiki,
                ledger_seq: Some(last_seq),
                thread_id: None,
                approval_id: None,
                haystack,
                children: Vec::new(),
                review_rounds: Vec::new(),
                page_ids: Vec::new(),
                design_ids: Vec::new(),
                burst_count: count,
            });
        };

        for (ts_ms, seq, ts_iso, paths) in commits {
            if group_count > 0 && (ts_ms - group_start_ms) > WIKI_BURST_WINDOW_MS {
                flush(
                    items,
                    group_last_ms,
                    group_last_seq,
                    group_last_ts,
                    std::mem::take(&mut group_labels),
                    group_count,
                );
                group_start_ms = ts_ms;
                group_count = 0;
            }
            group_last_ms = ts_ms;
            group_last_seq = seq;
            group_last_ts = ts_iso;
            group_count += 1;
            for p in paths {
                let lbl = human_wiki_label(&p);
                if !lbl.is_empty() && !group_labels.contains(&lbl) {
                    group_labels.push(lbl);
                }
            }
        }
        if group_count > 0 {
            flush(
                items,
                group_last_ms,
                group_last_seq,
                group_last_ts,
                group_labels,
                group_count,
            );
        }
    };

    coalesce_wiki_group(&mut items, wiki_commits, false);
    coalesce_wiki_group(&mut items, mono_wiki_commits, true);

    items.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
    items
}

pub fn filter_main_ledger_tree<'a>(
    items: &'a [LedgerTreeItem],
    filter: LedgerFilter,
    query: &str,
) -> Vec<&'a LedgerTreeItem> {
    let q = query.trim().to_ascii_lowercase();
    items
        .iter()
        .filter(|item| {
            if filter == LedgerFilter::Active && item.section != LedgerTreeSection::Active {
                return false;
            }
            if filter == LedgerFilter::Decisions && item.kind != LedgerTreeKind::Approval {
                return false;
            }
            if !q.is_empty() && !item.haystack.contains(&q) {
                return false;
            }
            true
        })
        .collect()
}

pub fn build_main_ledger_tree(
    threads: &HashMap<String, ThreadRecord>,
    ledger: &[LedgerEntry],
    topics: &[Topic],
    topic_filters: &[String],
    filter: LedgerFilter,
    query: &str,
) -> Vec<LedgerTreeItem> {
    let base = build_main_ledger_tree_base(threads, ledger, topics, topic_filters, None);
    let q = query.trim().to_ascii_lowercase();
    base.into_iter()
        .filter(|item| {
            if filter == LedgerFilter::Active && item.section != LedgerTreeSection::Active {
                return false;
            }
            if filter == LedgerFilter::Decisions && item.kind != LedgerTreeKind::Approval {
                return false;
            }
            if !q.is_empty() && !item.haystack.contains(&q) {
                return false;
            }
            true
        })
        .collect()
}
