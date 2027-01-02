//! Wire types matching `fkd` and Desktop (`8ee0120`) contracts.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum OwnershipMode {
    #[default]
    Pairing,
    Delegated,
}

impl OwnershipMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pairing => "pairing",
            Self::Delegated => "delegated",
        }
    }

    pub fn is_delegated(self) -> bool {
        matches!(self, Self::Delegated)
    }

    pub fn toggle(self) -> Self {
        match self {
            Self::Pairing => Self::Delegated,
            Self::Delegated => Self::Pairing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationState {
    Moving,
    WaitingOnYou,
    Healthy,
    Stalled,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThreadStatus {
    Active,
    WaitingApproval,
    WaitingHuman,
    WaitingChildren,
    Suspended,
    ReadyToLand,
    Landed,
    Discarded,
    Interrupted,
    Failed,
    #[serde(other)]
    Unknown,
}

impl ThreadStatus {
    /// Parses both kebab-case and snake_case wire variants defensively.
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Active
                | Self::WaitingApproval
                | Self::WaitingHuman
                | Self::WaitingChildren
                | Self::ReadyToLand
        )
    }

    /// Returns true when transitioning to this status should trigger a `wiki-cull` refresh.
    pub fn is_cull_refresh_status(self) -> bool {
        matches!(
            self,
            Self::ReadyToLand | Self::Landed | Self::Failed | Self::Interrupted | Self::Discarded
        )
    }
}

/// Custom deserializer tolerant of `snake_case` thread status values sent by `fkd`.
pub fn deserialize_thread_status<'de, D>(deserializer: D) -> Result<ThreadStatus, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    Ok(match raw.as_str() {
        "active" => ThreadStatus::Active,
        "waiting_approval" | "waiting-approval" => ThreadStatus::WaitingApproval,
        "waiting_human" | "waiting-human" => ThreadStatus::WaitingHuman,
        "waiting_children" | "waiting-children" => ThreadStatus::WaitingChildren,
        "suspended" => ThreadStatus::Suspended,
        "ready_to_land" | "ready-to-land" => ThreadStatus::ReadyToLand,
        "landed" => ThreadStatus::Landed,
        "discarded" => ThreadStatus::Discarded,
        "interrupted" => ThreadStatus::Interrupted,
        "failed" => ThreadStatus::Failed,
        _ => ThreadStatus::Unknown,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EntryRef {
    pub target: String,
    pub relation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompactToolCall {
    pub name: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LedgerPayload {
    Message {
        role: String,
        text: String,
        #[serde(default, rename = "quotedText")]
        quoted_text: Option<String>,
        #[serde(default, rename = "replyToEntryId")]
        reply_to_entry_id: Option<String>,
        #[serde(default, rename = "concurrentFork")]
        concurrent_fork: Option<bool>,
        #[serde(default)]
        provider: Option<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default, rename = "attachmentBlobs")]
        attachment_blobs: Vec<String>,
        #[serde(default, rename = "toolCalls")]
        tool_calls: Vec<CompactToolCall>,
        #[serde(default)]
        visibility: Option<String>,
        #[serde(default)]
        quiet: Option<bool>,
        #[serde(default, rename = "topicId")]
        topic_id: Option<String>,
        #[serde(default, rename = "traceRef")]
        trace_ref: Option<String>,
    },
    ThreadFork {
        #[serde(default)]
        origin: Option<String>,
        #[serde(rename = "threadId")]
        thread_id: String,
        title: String,
        goal: String,
        role: String,
        provider: String,
        #[serde(default)]
        model: Option<String>,
        host: String,
        #[serde(default)]
        cwd: Option<String>,
    },
    ThreadLand {
        #[serde(rename = "threadId")]
        thread_id: String,
        summary: String,
        #[serde(default, rename = "landedBy")]
        landed_by: String,
    },
    ThreadDiscard {
        #[serde(rename = "threadId")]
        thread_id: String,
        reason: String,
        #[serde(default, rename = "discardedBy")]
        discarded_by: String,
    },
    ThreadAttach {
        #[serde(rename = "externalUri")]
        external_uri: String,
        title: String,
        summary: String,
        provider: String,
    },
    SegmentSealed {
        #[serde(rename = "segmentId")]
        segment_id: String,
        provider: String,
        #[serde(default)]
        model: Option<String>,
        reason: String,
    },
    Approval {
        #[serde(rename = "approvalId")]
        approval_id: String,
        #[serde(rename = "threadId")]
        thread_id: String,
        source: String,
        status: String,
        #[serde(default)]
        decision: Option<String>,
        summary: String,
    },
    WikiCommit {
        #[serde(rename = "gitCommit")]
        git_commit: String,
        #[serde(default)]
        paths: Vec<String>,
        #[serde(default, rename = "sourceEntries")]
        source_entries: Vec<String>,
        #[serde(default, rename = "proposalId")]
        proposal_id: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerEntry {
    pub seq: u64,
    pub id: String,
    #[serde(default)]
    pub actor: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub refs: Vec<EntryRef>,
    #[serde(flatten)]
    pub payload: LedgerPayload,
}

impl LedgerEntry {
    pub fn thread_id(&self) -> Option<&str> {
        match &self.payload {
            LedgerPayload::ThreadFork { thread_id, .. }
            | LedgerPayload::ThreadLand { thread_id, .. }
            | LedgerPayload::ThreadDiscard { thread_id, .. }
            | LedgerPayload::Approval { thread_id, .. } => Some(thread_id.as_str()),
            _ => None,
        }
    }

    pub fn is_quiet_message(&self) -> bool {
        matches!(
            &self.payload,
            LedgerPayload::Message {
                visibility,
                quiet,
                ..
            } if visibility.as_deref() == Some("quiet") || *quiet == Some(true)
        )
    }
}

pub fn is_monologue_origin(origin: Option<&str>) -> bool {
    matches!(origin, Some("monologue" | "monologue_job"))
}

pub fn collect_reviewer_thread_ids(
    threads: &HashMap<String, ThreadRecord>,
    ledger: &[LedgerEntry],
) -> std::collections::HashSet<String> {
    let mut ids = std::collections::HashSet::new();
    for thr in threads.values() {
        if thr.role == "reviewer" {
            ids.insert(thr.id.clone());
        }
    }
    for entry in ledger {
        if let LedgerPayload::ThreadFork {
            thread_id, role, ..
        } = &entry.payload
            && role == "reviewer"
        {
            ids.insert(thread_id.clone());
        }
    }
    ids
}

pub fn is_reviewer_entry(
    entry: &LedgerEntry,
    reviewer_thread_ids: &std::collections::HashSet<String>,
) -> bool {
    match &entry.payload {
        LedgerPayload::ThreadFork {
            thread_id, role, ..
        } => role == "reviewer" || reviewer_thread_ids.contains(thread_id.as_str()),
        LedgerPayload::ThreadLand { thread_id, .. }
        | LedgerPayload::ThreadDiscard { thread_id, .. } => {
            reviewer_thread_ids.contains(thread_id.as_str())
        }
        _ => false,
    }
}

pub fn is_monologue_wiki_path(wiki_path: &str) -> bool {
    let trimmed = wiki_path.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return false;
    }
    let normalized = if trimmed.starts_with('/') {
        trimmed
    } else {
        format!("/{trimmed}")
    };
    normalized == "/monologue" || normalized.starts_with("/monologue/")
}

pub fn is_monologue_title_fallback(title: Option<&str>) -> bool {
    let Some(raw) = title.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    let mut parts = lower.split_whitespace();
    parts.next() == Some("internal") && parts.next() == Some("monologue") && parts.next().is_none()
}

pub fn is_monologue_thread(thread: &ThreadRecord) -> bool {
    let origin = thread.origin.as_deref().map(str::trim).unwrap_or("");
    if !origin.is_empty() {
        return is_monologue_origin(Some(origin));
    }
    is_monologue_title_fallback(Some(thread.title.as_str()))
}

pub fn is_monologue_fork(
    entry_origin: Option<&str>,
    entry_title: &str,
    thread: Option<&ThreadRecord>,
) -> bool {
    let e_origin = entry_origin.map(str::trim).unwrap_or("");
    if !e_origin.is_empty() {
        return is_monologue_origin(Some(e_origin));
    }
    if let Some(thr) = thread {
        let t_origin = thr.origin.as_deref().map(str::trim).unwrap_or("");
        if !t_origin.is_empty() {
            return is_monologue_origin(Some(t_origin));
        }
    }
    let fallback_title = if !entry_title.trim().is_empty() {
        entry_title
    } else {
        thread.map(|t| t.title.as_str()).unwrap_or("")
    };
    is_monologue_title_fallback(Some(fallback_title))
}

pub fn collect_monologue_thread_ids(
    threads: &HashMap<String, ThreadRecord>,
    ledger: &[LedgerEntry],
) -> std::collections::HashSet<String> {
    let mut fork_origin_by_thread: HashMap<&str, &str> = HashMap::new();
    for entry in ledger {
        if let LedgerPayload::ThreadFork {
            origin, thread_id, ..
        } = &entry.payload
        {
            let e_origin = origin.as_deref().map(str::trim).unwrap_or("");
            if !e_origin.is_empty() {
                fork_origin_by_thread
                    .entry(thread_id.as_str())
                    .or_insert(e_origin);
            }
        }
    }
    let mut ids = std::collections::HashSet::new();
    for thr in threads.values() {
        let t_origin = thr.origin.as_deref().map(str::trim).unwrap_or("");
        let effective_origin = if !t_origin.is_empty() {
            t_origin
        } else {
            fork_origin_by_thread
                .get(thr.id.as_str())
                .copied()
                .unwrap_or("")
        };
        let is_mono = if !effective_origin.is_empty() {
            is_monologue_origin(Some(effective_origin))
        } else {
            is_monologue_title_fallback(Some(thr.title.as_str()))
        };
        if is_mono {
            ids.insert(thr.id.clone());
        }
    }
    for entry in ledger {
        if let LedgerPayload::ThreadFork {
            origin,
            thread_id,
            title,
            ..
        } = &entry.payload
            && is_monologue_fork(origin.as_deref(), title, threads.get(thread_id.as_str()))
        {
            ids.insert(thread_id.clone());
        }
    }
    ids
}

pub fn is_monologue_wiki_commit(
    entry: &LedgerEntry,
    monologue_thread_ids: &std::collections::HashSet<String>,
    strict: bool,
) -> bool {
    let LedgerPayload::WikiCommit {
        paths,
        source_entries,
        ..
    } = &entry.payload
    else {
        return false;
    };
    if !paths.is_empty() && paths.iter().all(|p| is_monologue_wiki_path(p)) {
        return true;
    }
    if strict {
        return false;
    }
    if paths.iter().any(|p| is_monologue_wiki_path(p)) {
        return true;
    }
    if source_entries
        .iter()
        .any(|s| s.trim() == "extension:monologue")
    {
        return true;
    }
    monologue_thread_ids.contains(entry.actor.as_str())
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LedgerTag {
    pub ledger_seq: u64,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub routing: String,
    #[serde(default)]
    pub confidence: f64,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub undone: Option<bool>,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRecord {
    pub id: String,
    #[serde(default)]
    pub parent_id: String,
    #[serde(default)]
    pub root_ancestor_id: String,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub fork_ref: String,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub role: String,
    #[serde(deserialize_with = "deserialize_thread_status")]
    pub status: ThreadStatus,
    #[serde(default)]
    pub interactive: Option<bool>,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub wiki_commit: String,
    #[serde(default)]
    pub wiki_paths: Vec<String>,
    #[serde(default)]
    pub land_summary: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub sealed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Topic {
    pub id: String,
    pub title: String,
    #[serde(default = "default_active")]
    pub status: String,
    #[serde(default)]
    pub priority: Option<i32>,
    #[serde(default)]
    pub ownership_mode: Option<OwnershipMode>,
    #[serde(default)]
    pub delegation_state: Option<DelegationState>,
    #[serde(default)]
    pub standing_bar: Option<String>,
    #[serde(default)]
    pub check_interval_minutes: Option<i32>,
    #[serde(default)]
    pub last_reconciled_at: Option<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub next_action: Option<String>,
    #[serde(default)]
    pub ledger_seq: Option<u64>,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    #[serde(default)]
    pub page_ids: Vec<String>,
    #[serde(default)]
    pub design_ids: Vec<String>,
    #[serde(default)]
    pub message_count: Option<u64>,
    #[serde(default)]
    pub unread_quiet_count: Option<u64>,
    #[serde(default)]
    pub last_quiet_read_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub last_touched_at: Option<String>,
}

fn default_active() -> String {
    "active".to_string()
}

/// Patch payload for `PATCH /api/v1/topics/:id`.
///
/// Using `Option<Option<String>>` for `standing_bar`, `next_action`, and
/// `check_interval_minutes` lets callers explicitly serialize `null` to clear a field.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ownership_mode: Option<OwnershipMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_state: Option<DelegationState>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_double_option"
    )]
    pub standing_bar: Option<Option<String>>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_double_option"
    )]
    pub check_interval_minutes: Option<Option<i32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_double_option"
    )]
    pub next_action: Option<Option<String>>,
}

fn serialize_double_option<S, T>(
    value: &Option<Option<T>>,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
    T: Serialize,
{
    match value {
        Some(Some(inner)) => serializer.serialize_some(inner),
        Some(None) | None => serializer.serialize_none(),
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTopicRequest {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub standing_bar: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_interval_minutes: Option<i32>,
    pub ownership_mode: OwnershipMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRecord {
    pub id: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub request: serde_json::Value,
    #[serde(default)]
    pub decision: Option<serde_json::Value>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub resolved_at: Option<String>,
}

impl ApprovalRecord {
    pub fn summary_title(&self) -> String {
        for key in ["title", "question", "tool", "command"] {
            if let Some(s) = self.request.get(key).and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
        "Approval requested".to_string()
    }

    pub fn detail_text(&self) -> Option<String> {
        for key in ["detail", "command", "description"] {
            if let Some(s) = self.request.get(key).and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        None
    }

    pub fn is_pending(&self) -> bool {
        self.status == "pending" || self.status == "requested"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiProposalRecord {
    pub id: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub diff_text: String,
    #[serde(default)]
    pub content_text: Option<String>,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSkill {
    pub slug: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    #[serde(default)]
    pub steer_mode: Option<String>,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    #[serde(default)]
    pub permission_modes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealth {
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub authenticated: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub id: String,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub login_command: Option<String>,
    #[serde(default)]
    pub capabilities: ProviderCapabilities,
    #[serde(default)]
    pub health: ProviderHealth,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    #[serde(default)]
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTriageDecision {
    pub action: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub confidence: Option<f64>,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub topic_title: Option<String>,
    #[serde(default)]
    pub forked_thread_id: Option<String>,
    #[serde(default)]
    pub decided_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub reasoning_level: Option<String>,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub reply_to_entry_id: Option<String>,
    #[serde(default)]
    pub quoted_text: Option<String>,
    #[serde(default)]
    pub held: Option<bool>,
    #[serde(default)]
    pub group_id: Option<String>,
    #[serde(default)]
    pub topic_id: Option<String>,
    #[serde(default)]
    pub triage_decision: Option<QueuedTriageDecision>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SegmentRecord {
    pub id: String,
    #[serde(default)]
    pub owner_id: String,
    #[serde(default)]
    pub ordinal: u32,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsage {
    pub owner_id: String,
    #[serde(default)]
    pub context_tokens: u64,
    #[serde(default)]
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    #[serde(default)]
    pub latest_seq: u64,
    #[serde(default)]
    pub wiki_commit: String,
    #[serde(default)]
    pub active_threads: u64,
    #[serde(default)]
    pub active_turns: u64,
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default)]
    pub started_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    #[serde(default)]
    pub latest_seq: u64,
    #[serde(default)]
    pub wiki_commit: String,
    #[serde(default)]
    pub default_provider: String,
    #[serde(default)]
    pub active_main_segment: Option<SegmentRecord>,
    #[serde(default)]
    pub active_threads: Vec<ThreadRecord>,
    #[serde(default)]
    pub context_usage: Vec<ContextUsage>,
    #[serde(default)]
    pub pending_approvals_count: u64,
    #[serde(default)]
    pub pending_wiki_proposals_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LedgerResponse {
    #[serde(default)]
    pub entries: Vec<LedgerEntry>,
    #[serde(default)]
    pub latest_seq: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotResponse {
    pub status: StatusSnapshot,
    #[serde(default)]
    pub ledger: LedgerResponse,
    #[serde(default)]
    pub threads: Vec<ThreadRecord>,
    #[serde(default)]
    pub approvals: Vec<ApprovalRecord>,
    #[serde(default)]
    pub proposals: Vec<WikiProposalRecord>,
    #[serde(default)]
    pub queued_messages: HashMap<String, Vec<QueuedMessage>>,
    #[serde(default)]
    pub ledger_tags: HashMap<u64, LedgerTag>,
    #[serde(default)]
    pub ledger_summaries: HashMap<String, LedgerSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalInboxItem {
    pub id: String,
    #[serde(default)]
    pub source_kind: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub owner_id: String,
    #[serde(default)]
    pub priority: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InboxSummary {
    #[serde(default)]
    pub blocking: u64,
    #[serde(default)]
    pub decision: u64,
    #[serde(default)]
    pub review: u64,
    #[serde(default)]
    pub fyi: u64,
    #[serde(default)]
    pub total: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InboxSnapshot {
    #[serde(default)]
    pub approvals: Vec<ApprovalRecord>,
    #[serde(default)]
    pub proposals: Vec<WikiProposalRecord>,
    #[serde(default)]
    pub canonical_items: Vec<CanonicalInboxItem>,
    #[serde(default)]
    pub summary: InboxSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiUsageStats {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub reads: u64,
    #[serde(default)]
    pub mounts: u64,
    #[serde(default)]
    pub hints: u64,
    #[serde(default)]
    pub total_hits: u64,
    #[serde(default)]
    pub last_used_at: Option<String>,
    #[serde(default)]
    pub last_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiTreeEntry {
    pub path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub involvement: Option<String>,
    #[serde(default)]
    pub usage: Option<WikiUsageStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiTreeResponse {
    #[serde(default)]
    pub wiki_commit: String,
    #[serde(default)]
    pub entries: Vec<WikiTreeEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiNodeResponse {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub raw: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub frontmatter: HashMap<String, serde_json::Value>,
    #[serde(default)]
    pub wiki_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiUsageResponse {
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub rows: Vec<WikiUsageStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiCullProposal {
    pub path: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub target_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiCullBatch {
    pub id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub proposals: Vec<WikiCullProposal>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentReply {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PageComment {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub page_id: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub quote: Option<String>,
    #[serde(default)]
    pub section_heading: Option<String>,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub replies: Vec<CommentReply>,
    #[serde(default)]
    pub created_at: String,
}

impl PageComment {
    pub fn effective_state(&self) -> &str {
        self.state
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(if self.status.is_empty() {
                "open"
            } else {
                self.status.as_str()
            })
    }

    pub fn is_resolved(&self) -> bool {
        self.status == "resolved" || self.state.as_deref() == Some("resolved")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PageSummary {
    pub id: String,
    #[serde(default)]
    pub rel_path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub body_preview: String,
    #[serde(default)]
    pub open_comment_count: u64,
    #[serde(default)]
    pub draft_comment_count: u64,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PageDetail {
    pub id: String,
    #[serde(default)]
    pub rev: String,
    #[serde(default)]
    pub rel_path: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub comments: Vec<PageComment>,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignViewport {
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub preset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignScreen {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub viewport: DesignViewport,
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub html_rev: Option<String>,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignRound {
    #[serde(default)]
    pub round: u32,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignComment {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub design_id: String,
    #[serde(default)]
    pub screen_id: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub pin: u32,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub replies: Vec<CommentReply>,
    #[serde(default)]
    pub created_at: String,
}

impl DesignComment {
    pub fn is_resolved(&self) -> bool {
        self.state == "resolved"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignSummary {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub rev: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub thumbnail_rev: Option<String>,
    #[serde(default)]
    pub thumbnail_screen_id: Option<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub rounds: Vec<DesignRound>,
    #[serde(default)]
    pub screens: Vec<DesignScreen>,
    #[serde(default)]
    pub open_comment_count: u64,
    #[serde(default)]
    pub draft_comment_count: u64,
    #[serde(default)]
    pub thread_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DesignDetail {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub rev: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub thumbnail_rev: Option<String>,
    #[serde(default)]
    pub thumbnail_screen_id: Option<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub rounds: Vec<DesignRound>,
    #[serde(default)]
    pub screens: Vec<DesignScreen>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub comments: Vec<DesignComment>,
    #[serde(default)]
    pub open_comment_count: u64,
    #[serde(default)]
    pub draft_comment_count: u64,
    #[serde(default)]
    pub thread_id: Option<String>,
}

/// Server-supplied calm summary matching `@pitchfork/core`'s `LedgerItemSummary`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSummary {
    #[serde(default, alias = "id")]
    pub key: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub source_hash: String,
    #[serde(default, alias = "title")]
    pub headline: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, alias = "detail")]
    pub recap: Option<String>,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub updated_at: String,
}

impl LedgerSummary {
    pub fn effective_headline(&self) -> Option<&str> {
        (!self.headline.trim().is_empty()).then_some(self.headline.trim())
    }

    pub fn effective_recap(&self) -> Option<&str> {
        self.recap
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftReviewNote {
    pub id: String,
    pub artifact_kind: String,
    pub artifact_id: String,
    #[serde(default)]
    pub screen_id: Option<String>,
    #[serde(default)]
    pub comment_id: Option<String>,
    pub body: String,
    #[serde(default)]
    pub section_heading: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryResponse {
    #[serde(default)]
    pub pages: Vec<PageSummary>,
    #[serde(default)]
    pub designs: Vec<DesignSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopicHubResponse {
    pub topic: Topic,
    #[serde(default)]
    pub pages: Vec<PageSummary>,
    #[serde(default)]
    pub designs: Vec<DesignSummary>,
    #[serde(default)]
    pub threads: Vec<ThreadRecord>,
    #[serde(default)]
    pub messages: Vec<LedgerEntry>,
    #[serde(default)]
    pub wiki_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItemInput {
    pub artifact_kind: String,
    pub artifact_id: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub comment_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendReviewRequest {
    pub items: Vec<ReviewItemInput>,
    pub target_thread_id: String,
    #[serde(rename = "async")]
    pub is_async: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendReviewResponse {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub review_batch_id: Option<String>,
    #[serde(default)]
    pub target_thread_id: Option<String>,
    #[serde(default)]
    pub sent_count: u64,
    #[serde(default)]
    pub sent_comment_ids: Vec<String>,
    #[serde(default)]
    pub fallback_to_main: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    TurnStarted {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        #[serde(default, rename = "replyToEntryId")]
        reply_to_entry_id: Option<String>,
        #[serde(default, rename = "concurrentFork")]
        concurrent_fork: Option<bool>,
        #[serde(default)]
        provider: String,
        #[serde(default)]
        model: Option<String>,
        #[serde(default, rename = "startedAt")]
        started_at: String,
    },
    TurnFinished {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        #[serde(default)]
        status: String,
        #[serde(default)]
        error: Option<String>,
    },
    LedgerEntry {
        entry: Box<LedgerEntry>,
    },
    OutputReset {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
    },
    TextDelta {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        text: String,
    },
    ThinkingDelta {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        text: String,
    },
    ToolCall {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        #[serde(rename = "callId")]
        call_id: String,
        tool: String,
        #[serde(default)]
        input: serde_json::Value,
    },
    ToolResult {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default, rename = "turnId")]
        turn_id: Option<String>,
        #[serde(rename = "callId")]
        call_id: String,
        tool: String,
        #[serde(default)]
        ok: bool,
        #[serde(default)]
        summary: String,
        #[serde(default)]
        output: Option<String>,
    },
    ContextWindow {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(rename = "usedTokens")]
        used_tokens: u64,
        #[serde(default, rename = "maxTokens")]
        max_tokens: Option<u64>,
    },
    Usage {
        #[serde(rename = "ownerId")]
        owner_id: String,
    },
    ThreadUpdated {
        thread: Box<ThreadRecord>,
    },
    ApprovalCreated {
        approval: Box<ApprovalRecord>,
    },
    ApprovalResolved {
        approval: Box<ApprovalRecord>,
    },
    WikiProposalCreated {
        proposal: Box<WikiProposalRecord>,
    },
    WikiProposalResolved {
        proposal: Box<WikiProposalRecord>,
    },
    AttentionCreated {
        item: Box<crate::attention::AttentionItem>,
        #[serde(default)]
        counts: serde_json::Value,
    },
    AttentionUpdated {
        item: Box<crate::attention::AttentionItem>,
        #[serde(default)]
        counts: serde_json::Value,
    },
    AttentionResolved {
        item: Box<crate::attention::AttentionItem>,
        #[serde(default)]
        counts: serde_json::Value,
    },
    InboxUpdated,
    PagesUpdated,
    DesignsUpdated,
    LedgerTagged {
        tag: LedgerTag,
    },
    LedgerSummaryUpdated {
        summary: LedgerSummary,
    },
    StatusBoardUpdated,
    QueueUpdated {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default)]
        items: Vec<QueuedMessage>,
    },
    ExtensionUpdated {
        #[serde(rename = "extensionId")]
        extension_id: String,
        #[serde(default, rename = "viewId")]
        view_id: Option<String>,
    },
    RecoveryHint {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(default)]
        hint: String,
        #[serde(default)]
        message: String,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_attention_id: Option<String>,
    #[serde(rename = "async")]
    pub is_async: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageResponse {
    #[serde(default)]
    pub accepted: Option<bool>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub queued: Option<bool>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub entry: Option<LedgerEntry>,
    #[serde(default)]
    pub user_entry: Option<LedgerEntry>,
    #[serde(default)]
    pub item: Option<QueuedMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SkillsResponse {
    #[serde(default)]
    pub skills: Vec<InstalledSkill>,
    #[serde(default)]
    pub skill_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProvidersResponse {
    #[serde(default)]
    pub providers: Vec<ProviderStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelsResponse {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub models: Vec<ModelInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopicsResponse {
    #[serde(default)]
    pub topics: Vec<Topic>,
    #[serde(default)]
    pub monologue_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopicEnvelope {
    pub topic: Topic,
    #[serde(default)]
    pub monologue_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TopicMergeResponse {
    pub target: Topic,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ThreadsResponse {
    #[serde(default)]
    pub threads: Vec<ThreadRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalsResponse {
    #[serde(default)]
    pub approvals: Vec<ApprovalRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueueResponse {
    #[serde(default)]
    pub items: Vec<QueuedMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WikiCullResponse {
    #[serde(default)]
    pub batches: Vec<WikiCullBatch>,
}
