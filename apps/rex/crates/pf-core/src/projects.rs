//! Project (Topic) partitioning, sorting, delegation checks, and row blurbs
//! matching `apps/desktop/src/components/EaLeftRail.tsx`.

use std::collections::HashMap;

use crate::format::parse_iso_ms;
use crate::types::{DelegationState, OwnershipMode, ThreadRecord, Topic};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProjectSortMode {
    #[default]
    Priority,
    Recent,
}

impl ProjectSortMode {
    pub fn toggle(self) -> Self {
        match self {
            Self::Priority => Self::Recent,
            Self::Recent => Self::Priority,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Priority => "Priority",
            Self::Recent => "Recent",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectBlurbTone {
    Default,
    Warning,
    Muted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectBlurb {
    pub text: String,
    pub tone: ProjectBlurbTone,
}

#[derive(Debug, Clone, Default)]
pub struct PartitionedProjects<'a> {
    pub active: Vec<&'a Topic>,
    pub parked: Vec<&'a Topic>,
    pub older: Vec<&'a Topic>,
}

/// True when a Project has autonomous delegated ownership and is neither parked nor closed.
pub fn is_delegated_project(topic: &Topic) -> bool {
    let status = topic.status.to_ascii_lowercase();
    if matches!(status.as_str(), "done" | "dropped" | "parked" | "archived") {
        return false;
    }
    topic.ownership_mode == Some(OwnershipMode::Delegated)
}

/// Most recent activity ISO timestamp across a Project and its linked threads.
pub fn latest_project_activity_iso<'a>(
    topic: &'a Topic,
    threads: &'a HashMap<String, ThreadRecord>,
) -> Option<&'a str> {
    let mut best_iso: Option<&'a str> = None;
    let mut best_ms = i64::MIN;
    let mut consider = |iso: Option<&'a str>| {
        if let Some(s) = iso
            && let Some(ms) = parse_iso_ms(s)
            && ms > best_ms
        {
            best_ms = ms;
            best_iso = Some(s);
        }
    };
    consider(topic.last_touched_at.as_deref());
    consider(topic.updated_at.as_deref());
    for tid in &topic.thread_ids {
        if let Some(thr) = threads.get(tid) {
            consider(Some(thr.updated_at.as_str()));
            consider(thr.sealed_at.as_deref());
            consider(Some(thr.created_at.as_str()));
        }
    }
    best_iso
}

/// Format cadence interval (minutes) as a short plain-English label.
pub fn format_cadence_short(minutes: Option<i32>) -> String {
    let Some(m) = minutes else {
        return String::new();
    };
    if m <= 0 {
        return String::new();
    }
    if m % 1440 == 0 {
        format!("{}d", m / 1440)
    } else if m % 60 == 0 {
        format!("{}h", m / 60)
    } else {
        format!("{m}m")
    }
}

/// Concise second-line status blurb for a Project row in the left rail.
pub fn project_row_blurb(topic: &Topic, threads: &HashMap<String, ThreadRecord>) -> ProjectBlurb {
    project_row_blurb_with_monologue(topic, threads, None)
}

/// Concise second-line status blurb aware of whether Background Monologue is enabled.
pub fn project_row_blurb_with_monologue(
    topic: &Topic,
    threads: &HashMap<String, ThreadRecord>,
    monologue_enabled: Option<bool>,
) -> ProjectBlurb {
    let status = topic.status.to_ascii_lowercase();
    if status == "parked" {
        let text = non_empty(&topic.summary).unwrap_or("Put aside").to_string();
        return ProjectBlurb {
            text,
            tone: ProjectBlurbTone::Muted,
        };
    }
    if matches!(status.as_str(), "done" | "dropped" | "archived") {
        let fallback = if status == "done" { "Done" } else { "Archived" };
        let text = non_empty(&topic.summary).unwrap_or(fallback).to_string();
        return ProjectBlurb {
            text,
            tone: ProjectBlurbTone::Muted,
        };
    }

    let running_count = topic
        .thread_ids
        .iter()
        .filter_map(|tid| threads.get(tid))
        .filter(|thr| {
            thr.interactive != Some(true)
                && thr.role != "reviewer"
                && thr.sealed_at.is_none()
                && thr.status.is_active()
        })
        .count();

    match topic.delegation_state {
        Some(DelegationState::WaitingOnYou) => {
            let text = topic
                .next_action
                .as_deref()
                .and_then(non_empty)
                .unwrap_or("Waiting on you")
                .to_string();
            return ProjectBlurb {
                text,
                tone: ProjectBlurbTone::Warning,
            };
        }
        Some(DelegationState::Stalled) => {
            let text = topic
                .next_action
                .as_deref()
                .and_then(non_empty)
                .unwrap_or("Stalled")
                .to_string();
            return ProjectBlurb {
                text,
                tone: ProjectBlurbTone::Warning,
            };
        }
        _ => {}
    }

    if topic.ownership_mode == Some(OwnershipMode::Delegated) {
        if monologue_enabled == Some(false) {
            return ProjectBlurb {
                text: "Monologue paused".to_string(),
                tone: ProjectBlurbTone::Warning,
            };
        }
        if let Some(next) = topic.next_action.as_deref().and_then(non_empty) {
            return ProjectBlurb {
                text: next.to_string(),
                tone: ProjectBlurbTone::Default,
            };
        }
        let cadence = format_cadence_short(topic.check_interval_minutes);
        if !cadence.is_empty() {
            return ProjectBlurb {
                text: format!("Running, next update in {cadence}"),
                tone: ProjectBlurbTone::Default,
            };
        }
        return ProjectBlurb {
            text: non_empty(&topic.summary).unwrap_or("Delegated").to_string(),
            tone: ProjectBlurbTone::Default,
        };
    }

    if running_count > 0 && topic.next_action.as_deref().and_then(non_empty).is_none() {
        let noun = if running_count == 1 {
            "worker"
        } else {
            "workers"
        };
        return ProjectBlurb {
            text: format!("{running_count} {noun} running"),
            tone: ProjectBlurbTone::Default,
        };
    }

    let text = topic
        .next_action
        .as_deref()
        .and_then(non_empty)
        .or_else(|| non_empty(&topic.summary))
        .unwrap_or("Active")
        .to_string();
    ProjectBlurb {
        text,
        tone: ProjectBlurbTone::Default,
    }
}

/// Sorts Projects into active, parked (at bottom of Projects), and older (done/dropped/archived).
pub fn partition_and_sort_projects<'a>(
    topics: &'a [Topic],
    threads: &HashMap<String, ThreadRecord>,
    sort_mode: ProjectSortMode,
) -> PartitionedProjects<'a> {
    let mut out = PartitionedProjects::default();
    for topic in topics {
        match topic.status.to_ascii_lowercase().as_str() {
            "done" | "dropped" | "archived" => out.older.push(topic),
            "parked" => out.parked.push(topic),
            _ => out.active.push(topic),
        }
    }

    let sort_slice = |slice: &mut Vec<&'a Topic>| {
        // Precompute activity timestamps once to avoid repeated ISO parsing inside sort comparator.
        let mut keyed: Vec<(i32, u8, i64, &'a str, &'a Topic)> = slice
            .drain(..)
            .map(|t| {
                let prio = t.priority.unwrap_or(0);
                let waiting = u8::from(t.delegation_state == Some(DelegationState::WaitingOnYou));
                let ts = latest_project_activity_iso(t, threads)
                    .and_then(parse_iso_ms)
                    .unwrap_or(0);
                (prio, waiting, ts, t.title.as_str(), t)
            })
            .collect();
        keyed.sort_by(|a, b| {
            if sort_mode == ProjectSortMode::Priority {
                b.0.cmp(&a.0)
                    .then_with(|| b.1.cmp(&a.1))
                    .then_with(|| b.2.cmp(&a.2))
                    .then_with(|| a.3.cmp(b.3))
            } else {
                b.2.cmp(&a.2).then_with(|| a.3.cmp(b.3))
            }
        });
        slice.extend(keyed.into_iter().map(|entry| entry.4));
    };

    sort_slice(&mut out.active);
    sort_slice(&mut out.parked);
    sort_slice(&mut out.older);
    out
}

pub fn topic_status_label(status: &str) -> &'static str {
    match status.to_ascii_lowercase().as_str() {
        "active" => "Active",
        "queued" => "Queued",
        "parked" => "Parked",
        "done" => "Done",
        "dropped" | "archived" => "Archived",
        _ => "Active",
    }
}

fn non_empty(s: &str) -> Option<&str> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}
