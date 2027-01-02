//! Pure client state store and event reducer.

use std::collections::{HashMap, HashSet};

use crate::attention::{AttentionItem, sort_open_attention};
use crate::extensions::{ExtensionManifest, ExtensionViewPayload};
use crate::format::ClockCache;
use crate::ledger_tree::LedgerFilter;
use crate::projects::ProjectSortMode;
use crate::types::{
    ApprovalRecord, ContextUsage, DesignDetail, DesignSummary, DraftReviewNote, InstalledSkill,
    LedgerEntry, LedgerSummary, LedgerTag, ModelInfo, PageDetail, PageSummary, ProviderStatus,
    QueuedMessage, ServerEvent, ThreadRecord, Topic, WikiCullBatch, WikiNodeResponse,
    WikiProposalRecord, WikiTreeEntry, WikiUsageStats,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MainSurface {
    #[default]
    Main,
    Library,
    PageReader,
    DesignReader,
    Wiki,
    NewTab,
    Settings,
    ExtensionView,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MainViewMode {
    #[default]
    Chat,
    Ledger,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionMode {
    Demo,
    Connecting,
    Live,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WsState {
    Closed,
    Connecting,
    Open,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToastLevel {
    Info,
    Error,
}

#[derive(Debug, Clone)]
pub struct Toast {
    pub message: String,
    pub level: ToastLevel,
}

#[derive(Debug, Clone)]
pub struct ActiveTurnTool {
    pub call_id: String,
    pub tool: String,
    pub status: String,
    pub summary: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActiveTurn {
    pub owner_id: String,
    pub turn_id: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub streaming_text: String,
    pub thinking_text: String,
    pub tools: Vec<ActiveTurnTool>,
}

#[derive(Debug, Default)]
pub struct AppState {
    pub mode: Option<ConnectionMode>,
    pub ws_state: Option<WsState>,
    pub host_label: String,
    pub base_url: String,
    pub latest_seq: u64,
    pub wiki_commit: String,
    pub generation: u64,

    // Navigation & preserved per-view scroll state
    pub main_surface: MainSurface,
    pub main_view_mode: MainViewMode,
    pub topic_filter: Option<String>,
    pub topic_filters: Vec<String>,
    pub project_sort: ProjectSortMode,
    pub older_projects_open: bool,
    pub chat_scroll: usize,
    pub chat_selected: Option<usize>,
    pub ledger_scroll: usize,
    pub ledger_selected: usize,
    pub ledger_filter: LedgerFilter,
    pub ledger_query: String,
    pub expanded_ledger_ids: HashSet<String>,
    pub expanded_quiet_keys: HashSet<String>,
    /// Tri-state manual overrides for ActivityGroup drawers:
    /// absent = auto (brief live preview while running/<8s grace),
    /// Some(true) = manually expanded, Some(false) = manually collapsed.
    pub activity_drawer_overrides: HashMap<String, bool>,
    pub last_seen_seq: Option<u64>,

    // Server data
    pub ledger: Vec<LedgerEntry>,
    pub ledger_tags: HashMap<u64, LedgerTag>,
    pub threads: HashMap<String, ThreadRecord>,
    pub topics: Vec<Topic>,
    pub monologue_enabled: Option<bool>,
    pub approvals: Vec<ApprovalRecord>,
    pub attention: Vec<AttentionItem>,
    pub attention_pending: std::collections::HashSet<String>,
    pub attention_error: Option<String>,
    pub proposals: Vec<WikiProposalRecord>,
    pub providers: Vec<ProviderStatus>,
    pub models_by_provider: HashMap<String, Vec<ModelInfo>>,
    pub installed_skills: Vec<InstalledSkill>,
    pub extensions: Vec<ExtensionManifest>,
    pub extensions_dirty: bool,
    pub extension_view_dirty: Option<String>,
    pub active_extension_view: Option<(String, String)>,
    pub extension_view_payload: Option<ExtensionViewPayload>,
    pub extension_view_error: Option<String>,
    pub extension_settings_values: HashMap<String, serde_json::Map<String, serde_json::Value>>,
    pub queue: HashMap<String, Vec<QueuedMessage>>,
    pub active_turns: HashMap<String, ActiveTurn>,
    pub context_usage: HashMap<String, ContextUsage>,

    // Selected model & reasoning
    pub selected_provider: Option<String>,
    pub selected_model: Option<String>,
    pub selected_reasoning: Option<String>,

    // Library, Reader, Wiki & Review caches
    pub pages: Vec<PageSummary>,
    pub designs: Vec<DesignSummary>,
    pub page_details: HashMap<String, PageDetail>,
    pub design_details: HashMap<String, DesignDetail>,
    pub active_page_id: Option<String>,
    pub active_design_id: Option<String>,
    pub active_design_screen_idx: usize,
    pub draft_review_notes: Vec<DraftReviewNote>,
    pub wiki_tree: Vec<WikiTreeEntry>,
    pub wiki_nodes: HashMap<String, WikiNodeResponse>,
    pub wiki_usage: HashMap<String, WikiUsageStats>,
    pub wiki_cull_batches: Vec<WikiCullBatch>,
    pub ledger_summaries: HashMap<String, LedgerSummary>,

    // Live refresh flags driven by WS events
    pub designs_dirty: bool,
    pub pages_dirty: bool,
    pub wiki_cull_dirty: bool,
    pub wiki_tree_dirty: bool,
    pub thumbnail_bump: u64,

    // Transient UI feedback
    pub toast: Option<Toast>,
    pub dirty_timeline: bool,
    pub clock: ClockCache,
}

pub fn effective_topic_filters(state: &AppState) -> &[String] {
    if !state.topic_filters.is_empty() {
        &state.topic_filters
    } else {
        state.topic_filter.as_slice()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            mode: Some(ConnectionMode::Offline),
            ws_state: Some(WsState::Closed),
            host_label: "local".to_string(),
            dirty_timeline: true,
            ..Self::default()
        }
    }

    pub fn next_generation(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    pub fn active_topic(&self) -> Option<&Topic> {
        let filters = effective_topic_filters(self);
        if filters.len() == 1 {
            self.topics.iter().find(|t| t.id == filters[0])
        } else {
            None
        }
    }

    pub fn focus_project(&mut self, topic_id: Option<String>) -> Option<u64> {
        self.main_surface = MainSurface::Main;
        match topic_id {
            None => {
                self.topic_filter = None;
                self.topic_filters.clear();
                self.dirty_timeline = true;
                None
            }
            Some(id) => {
                self.topic_filter = Some(id.clone());
                self.topic_filters = vec![id.clone()];
                self.dirty_timeline = true;
                self.optimistic_mark_quiet_read(&id)
            }
        }
    }

    /// Optimistically zeroes unread quiet count and returns the previous count for rollback.
    pub fn optimistic_mark_quiet_read(&mut self, topic_id: &str) -> Option<u64> {
        let topic = self.topics.iter_mut().find(|t| t.id == topic_id)?;
        let prev = topic.unread_quiet_count.unwrap_or(0);
        if prev == 0 {
            return None;
        }
        topic.unread_quiet_count = Some(0);
        Some(prev)
    }

    /// Restores the unread quiet count when `POST /api/v1/topics/:id/quiet-read` fails.
    pub fn rollback_quiet_read(&mut self, topic_id: &str, prev_count: u64, err_msg: &str) {
        if let Some(topic) = self.topics.iter_mut().find(|t| t.id == topic_id) {
            topic.unread_quiet_count = Some(prev_count);
        }
        self.notify(
            format!("Could not mark quiet updates read: {err_msg}"),
            ToastLevel::Error,
        );
    }

    pub fn notify(&mut self, message: impl Into<String>, level: ToastLevel) {
        self.toast = Some(Toast {
            message: message.into(),
            level,
        });
    }

    pub fn open_attention_items(&self) -> Vec<AttentionItem> {
        sort_open_attention(self.attention.clone())
    }
    pub fn set_attention_snapshot(&mut self, items: Vec<AttentionItem>) {
        self.attention = items;
    }
    pub fn apply_attention_item(&mut self, item: AttentionItem, resolved: bool) {
        if resolved || !item.is_open() {
            self.attention.retain(|i| i.id != item.id);
            self.attention_pending.remove(&item.id);
            self.attention_error = None;
            return;
        }
        if let Some(existing) = self.attention.iter_mut().find(|i| i.id == item.id) {
            *existing = item;
        } else {
            self.attention.push(item);
        }
    }
    pub fn mark_attention_pending(&mut self, id: &str) {
        self.attention_pending.insert(id.to_string());
    }
    pub fn clear_attention_pending(&mut self, id: &str) {
        self.attention_pending.remove(id);
    }
    pub fn pending_approvals(&self) -> Vec<&ApprovalRecord> {
        self.approvals.iter().filter(|a| a.is_pending()).collect()
    }

    pub fn upsert_ledger_entries(&mut self, incoming: Vec<LedgerEntry>) {
        if incoming.is_empty() {
            return;
        }
        let mut by_seq: HashMap<u64, LedgerEntry> =
            HashMap::with_capacity(self.ledger.len() + incoming.len());
        for entry in self.ledger.drain(..) {
            by_seq.insert(entry.seq, entry);
        }
        for entry in incoming {
            by_seq.insert(entry.seq, entry);
        }

        // A sequence is applied only when every preceding slot is present.
        // Later entries stay buffered until a gap-fill/resync arrives. This is
        // deliberately based on the contiguous cursor, not on the maximum seq.
        let mut cursor = self.latest_seq;
        while cursor < u64::MAX {
            let next = match cursor.checked_add(1) {
                Some(next) => next,
                None => break,
            };
            if !by_seq.contains_key(&next) {
                break;
            }
            cursor = next;
        }
        self.latest_seq = cursor;

        let mut merged: Vec<LedgerEntry> = by_seq.into_values().collect();
        merged.sort_by_key(|e| e.seq);
        self.ledger = merged;
        self.dirty_timeline = true;
    }

    pub fn upsert_topic(&mut self, topic: Topic) {
        if let Some(existing) = self.topics.iter_mut().find(|t| t.id == topic.id) {
            *existing = topic;
        } else {
            self.topics.insert(0, topic);
        }
        self.dirty_timeline = true;
    }

    pub fn apply_server_event(&mut self, event: ServerEvent) {
        match event {
            ServerEvent::TurnStarted {
                owner_id,
                turn_id,
                provider,
                model,
                ..
            } => {
                self.active_turns.insert(
                    owner_id.clone(),
                    ActiveTurn {
                        owner_id,
                        turn_id,
                        provider,
                        model,
                        streaming_text: String::new(),
                        thinking_text: String::new(),
                        tools: Vec::new(),
                    },
                );
            }
            ServerEvent::OutputReset { owner_id, .. } => {
                if let Some(turn) = self.active_turns.get_mut(&owner_id) {
                    turn.streaming_text.clear();
                    turn.thinking_text.clear();
                }
            }
            ServerEvent::TextDelta { owner_id, text, .. } => {
                let turn = self
                    .active_turns
                    .entry(owner_id.clone())
                    .or_insert_with(|| ActiveTurn {
                        owner_id,
                        turn_id: None,
                        provider: String::new(),
                        model: None,
                        streaming_text: String::new(),
                        thinking_text: String::new(),
                        tools: Vec::new(),
                    });
                turn.streaming_text.push_str(&text);
            }
            ServerEvent::ThinkingDelta { owner_id, text, .. } => {
                let turn = self
                    .active_turns
                    .entry(owner_id.clone())
                    .or_insert_with(|| ActiveTurn {
                        owner_id,
                        turn_id: None,
                        provider: String::new(),
                        model: None,
                        streaming_text: String::new(),
                        thinking_text: String::new(),
                        tools: Vec::new(),
                    });
                turn.thinking_text.push_str(&text);
            }
            ServerEvent::ToolCall {
                owner_id,
                call_id,
                tool,
                ..
            } => {
                if let Some(turn) = self.active_turns.get_mut(&owner_id) {
                    turn.tools.push(ActiveTurnTool {
                        call_id,
                        tool,
                        status: "pending".to_string(),
                        summary: None,
                    });
                }
            }
            ServerEvent::ToolResult {
                owner_id,
                call_id,
                ok,
                summary,
                ..
            } => {
                if let Some(turn) = self.active_turns.get_mut(&owner_id)
                    && let Some(t) = turn.tools.iter_mut().find(|t| t.call_id == call_id)
                {
                    t.status = if ok { "success" } else { "error" }.to_string();
                    t.summary = Some(summary);
                }
            }
            ServerEvent::TurnFinished {
                owner_id,
                status,
                error,
                ..
            } => {
                self.active_turns.remove(&owner_id);
                if status == "failed"
                    && let Some(msg) = error
                {
                    self.notify(format!("Turn failed: {msg}"), ToastLevel::Error);
                }
            }
            ServerEvent::LedgerEntry { entry } => {
                self.upsert_ledger_entries(vec![*entry]);
            }
            ServerEvent::ContextWindow {
                owner_id,
                used_tokens,
                max_tokens,
            } => {
                self.context_usage.insert(
                    owner_id.clone(),
                    ContextUsage {
                        owner_id,
                        context_tokens: used_tokens,
                        max_tokens,
                    },
                );
            }
            ServerEvent::ThreadUpdated { thread } => {
                if thread.status.is_cull_refresh_status() {
                    self.wiki_cull_dirty = true;
                }
                self.threads.insert(thread.id.clone(), *thread);
                self.dirty_timeline = true;
            }
            ServerEvent::ApprovalCreated { approval }
            | ServerEvent::ApprovalResolved { approval } => {
                if let Some(existing) = self.approvals.iter_mut().find(|a| a.id == approval.id) {
                    *existing = *approval;
                } else {
                    self.approvals.push(*approval);
                }
                self.dirty_timeline = true;
            }
            ServerEvent::WikiProposalCreated { proposal }
            | ServerEvent::WikiProposalResolved { proposal } => {
                if let Some(existing) = self.proposals.iter_mut().find(|p| p.id == proposal.id) {
                    *existing = *proposal;
                } else {
                    self.proposals.push(*proposal);
                }
            }
            ServerEvent::LedgerTagged { tag } => {
                self.ledger_tags.insert(tag.ledger_seq, tag);
                self.dirty_timeline = true;
            }
            ServerEvent::LedgerSummaryUpdated { summary } => {
                if !summary.key.is_empty() {
                    self.ledger_summaries.insert(summary.key.clone(), summary);
                }
            }
            ServerEvent::QueueUpdated { owner_id, items } => {
                self.queue.insert(owner_id, items);
            }
            ServerEvent::RecoveryHint { message, .. } if !message.is_empty() => {
                self.notify(message, ToastLevel::Info);
            }
            ServerEvent::PagesUpdated => {
                self.pages_dirty = true;
            }
            ServerEvent::DesignsUpdated => {
                self.designs_dirty = true;
                self.thumbnail_bump = self.thumbnail_bump.wrapping_add(1);
            }
            ServerEvent::ExtensionUpdated { extension_id, .. } => {
                self.extensions_dirty = true;
                if extension_id == "wiki-cull" {
                    self.wiki_cull_dirty = true;
                } else if extension_id == "pages" {
                    self.pages_dirty = true;
                } else if extension_id == "designs" {
                    self.designs_dirty = true;
                    self.thumbnail_bump = self.thumbnail_bump.wrapping_add(1);
                }
                if extension_id == "*"
                    || self
                        .active_extension_view
                        .as_ref()
                        .is_some_and(|(active_ext, _)| active_ext == &extension_id)
                {
                    self.extension_view_dirty = Some(extension_id);
                }
            }
            ServerEvent::AttentionCreated { item, .. } => {
                self.apply_attention_item(*item, false);
            }
            ServerEvent::AttentionUpdated { item, .. } => {
                self.apply_attention_item(*item, false);
            }
            ServerEvent::AttentionResolved { item, .. } => {
                self.apply_attention_item(*item, true);
            }
            ServerEvent::Usage { .. }
            | ServerEvent::InboxUpdated
            | ServerEvent::StatusBoardUpdated
            | ServerEvent::RecoveryHint { .. }
            | ServerEvent::Unknown => {}
        }
    }

    pub fn main_queue(&self) -> &[QueuedMessage] {
        self.queue.get("main").map(Vec::as_slice).unwrap_or(&[])
    }

    pub fn visible_main_queue(&self) -> Vec<&QueuedMessage> {
        let items = self.main_queue();
        let filters = effective_topic_filters(self);
        if filters.is_empty() {
            return items.iter().collect();
        }
        let filter_set: std::collections::HashSet<&str> =
            filters.iter().map(|s| s.as_str()).collect();
        items
            .iter()
            .filter(|item| {
                let tid = item
                    .topic_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        item.triage_decision
                            .as_ref()
                            .and_then(|d| d.topic_id.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    });
                tid.is_some_and(|id| filter_set.contains(id))
            })
            .collect()
    }
}
