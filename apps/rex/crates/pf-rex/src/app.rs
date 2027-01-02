//! Interactive app controller: event handling, 60 Hz streaming delta batching,
//! daemon hydration, optimistic updates with rollback, per-resource sequence guards,
//! live WS refreshes, off-UI-thread `tgk-protocol` Kitty graphics decoding/flushing,
//! safe `tg` zoom handoff, and strict text-input/hotkey separation.

use std::io::stdout;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crossterm::event::{
    DisableMouseCapture, EnableMouseCapture, Event, EventStream, KeyCode, KeyEvent, KeyModifiers,
    MouseEventKind,
};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use futures_util::StreamExt;
use pf_client::{FkdClient, WsControl, WsNotification, spawn_ws_loop};
use pf_core::demo::load_demo_state;
use pf_core::format::{now_iso_utc, now_unix_ms};
use pf_core::servers::{self, ServerProfile, ServerStore};
use pf_core::state::{ConnectionMode, WsState};
use pf_core::{
    AppState, ArtifactKind, CommentReply, CreateTopicRequest, DesignComment, DesignDetail,
    DraftReviewNote, LedgerEntry, LibraryKindFilter, MainSurface, MainTimelineInput, MainViewMode,
    OwnershipMode, PageComment, PageDetail, ReviewItemInput, SendMessageRequest, SendReviewRequest,
    TimelineItem, ToastLevel, TopicPatch, WikiCullBatch, WikiNodeResponse, WikiTreeEntry,
    WikiUsageStats, build_main_ledger_tree_with_summaries, build_main_timeline,
    collapse_model_effort_variants, effective_topic_filters, extract_inline_links,
    filter_main_ledger_tree, is_pending_cull_status, visible_providers_for_picker,
};
use pf_media::{
    CachedPlacement, DEFAULT_CELL_HEIGHT_PX, DEFAULT_CELL_WIDTH_PX, MediaBackend, MediaCapability,
    ProtocolMediaBackend, ZoomTarget, decode_and_fit, detect_tg_binary,
    generate_demo_thumbnail_png,
};
use ratatui::Terminal;
use ratatui::backend::Backend;
use tokio::sync::mpsc;

use crate::render::{FrameLayout, RenderView, render_app};
use crate::ui::composer::ComposerState;
use crate::ui::extensions::{
    ExtensionActionFormState, ExtensionSettingsModalState, ExtensionUiState,
};
use crate::ui::library::LibraryUiState;
use crate::ui::media_overlay::MediaOverlayManager;
use crate::ui::new_tab::{NewTabAction, NewTabUiState};
use crate::ui::rail::RailHitAction;
use crate::ui::reader::{CommentInputMode, ReaderUiState};
use crate::ui::server_switcher::{ServerFormMode, ServerSwitcherUiState, active_server_badge};
use crate::ui::theme::Theme;
use crate::ui::wiki::WikiUiState;

fn is_plain_char(key: KeyEvent) -> Option<char> {
    if key.modifiers.contains(KeyModifiers::CONTROL) || key.modifiers.contains(KeyModifiers::ALT) {
        return None;
    }
    match key.code {
        KeyCode::Char(c) => Some(c),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TopicPatchField {
    OwnershipMode,
    StandingBar,
    CheckIntervalMinutes,
}

pub enum AsyncAction {
    QuietReadFailed {
        generation: u64,
        topic_id: String,
        prev_count: u64,
        error: String,
    },
    TopicUpserted {
        generation: u64,
        topic: Box<pf_core::Topic>,
    },
    TopicPatched {
        generation: u64,
        topic_id: String,
        field: TopicPatchField,
        seq: u64,
        mono_seq: u64,
        topic: Box<pf_core::Topic>,
        monologue_enabled: Option<bool>,
    },
    TopicPatchFailed {
        generation: u64,
        topic_id: String,
        field: TopicPatchField,
        seq: u64,
        prev_ownership_mode: Option<OwnershipMode>,
        prev_standing_bar: Option<Option<String>>,
        prev_check_interval_minutes: Option<Option<i32>>,
        error: String,
    },
    MonologueEnabledUpdated {
        generation: u64,
        mono_seq: u64,
        enabled: Option<bool>,
    },
    Toast {
        generation: u64,
        message: String,
        level: ToastLevel,
    },
    ResyncLedger {
        generation: u64,
        connection_id: u64,
        resync_id: u64,
        after_seq: u64,
        resync_ctrl_tx: mpsc::UnboundedSender<WsControl>,
        entries: Vec<LedgerEntry>,
    },
    ApprovalResolved {
        generation: u64,
        id: String,
        status: String,
    },
    ApprovalFailed {
        generation: u64,
        id: String,
        prev_status: String,
        error: String,
    },
    QueueItemRemoved {
        generation: u64,
        id: String,
    },
    AttentionLoaded {
        generation: u64,
        items: Vec<pf_core::AttentionItem>,
    },
    AttentionResolved {
        generation: u64,
        item: Box<pf_core::AttentionItem>,
    },
    AttentionFailed {
        generation: u64,
        id: String,
        error: String,
    },
    LibraryLoaded {
        generation: u64,
        seq: u64,
        pages: Vec<pf_core::PageSummary>,
        designs: Vec<pf_core::DesignSummary>,
    },
    PageDetailLoaded {
        generation: u64,
        seq: u64,
        page: Box<PageDetail>,
    },
    PageCreated {
        generation: u64,
        page: Box<PageDetail>,
    },
    PageCommentAdded {
        generation: u64,
        page_id: String,
        local_id: String,
        server_comment: Box<PageComment>,
    },
    PageCommentAddFailed {
        generation: u64,
        page_id: String,
        local_id: String,
        error: String,
    },
    PageCommentReplyFailed {
        generation: u64,
        page_id: String,
        comment_id: String,
        reply_id: String,
        error: String,
    },
    PageCommentResolveFailed {
        generation: u64,
        page_id: String,
        comment_id: String,
        prev_status: String,
        prev_state: Option<String>,
        error: String,
    },
    DesignDetailLoaded {
        generation: u64,
        seq: u64,
        design: Box<DesignDetail>,
    },
    DesignCreated {
        generation: u64,
        design: Box<DesignDetail>,
    },
    DesignCommentAdded {
        generation: u64,
        design_id: String,
        local_id: String,
        server_comment: Box<DesignComment>,
    },
    DesignCommentAddFailed {
        generation: u64,
        design_id: String,
        local_id: String,
        error: String,
    },
    DesignCommentReplyFailed {
        generation: u64,
        design_id: String,
        comment_id: String,
        reply_id: String,
        error: String,
    },
    DesignCommentResolveFailed {
        generation: u64,
        design_id: String,
        comment_id: String,
        prev_state: String,
        error: String,
    },
    ReviewSent {
        generation: u64,
        sent_count: u64,
    },
    ReviewSendFailed {
        generation: u64,
        restore_notes: Vec<DraftReviewNote>,
        error: String,
    },
    MainResetSucceeded {
        generation: u64,
    },
    WikiNodeLoaded {
        generation: u64,
        seq: u64,
        node: Box<WikiNodeResponse>,
    },
    WikiNodeSaved {
        generation: u64,
        node: Box<WikiNodeResponse>,
    },
    WikiUsageLoaded {
        generation: u64,
        rows: Vec<WikiUsageStats>,
    },
    WikiCullLoaded {
        generation: u64,
        seq: u64,
        batches: Vec<WikiCullBatch>,
    },
    WikiCullActionFailed {
        generation: u64,
        batch_id: String,
        prev_status: String,
        error: String,
    },
    WikiTreeLoaded {
        generation: u64,
        seq: u64,
        entries: Vec<WikiTreeEntry>,
    },
    PlacementEncoded {
        generation: u64,
        key: String,
        cache_key: String,
        raw_bytes: Vec<u8>,
        placement: CachedPlacement,
    },
    MediaLoadFailed {
        generation: u64,
        key: String,
    },
    ExtensionsLoaded {
        generation: u64,
        seq: u64,
        extensions: Vec<pf_core::ExtensionManifest>,
    },
    ExtensionViewLoaded {
        generation: u64,
        seq: u64,
        ext_id: String,
        view_id: String,
        payload: Box<pf_core::ExtensionViewPayload>,
    },
    ExtensionViewFailed {
        generation: u64,
        seq: u64,
        ext_id: String,
        view_id: String,
        error: String,
    },
    ExtensionActionDone {
        generation: u64,
        op_key: String,
        seq: u64,
        result: pf_core::ExtensionActionResult,
    },
    ExtensionCommandDone {
        generation: u64,
        op_key: String,
        seq: u64,
        result: pf_core::ExtensionCommandResult,
    },
    ExtensionMutationDone {
        generation: u64,
        op_key: String,
        seq: u64,
        message: String,
        reload: bool,
    },
    ExtensionMutationFailed {
        generation: u64,
        op_key: String,
        seq: u64,
        error: String,
    },
}

pub struct App {
    pub state: AppState,
    pub timeline: Vec<TimelineItem>,
    pub composer: ComposerState,
    pub library_ui: LibraryUiState,
    pub reader_ui: ReaderUiState,
    pub wiki_ui: WikiUiState,
    pub new_tab_ui: NewTabUiState,
    pub ext_ui: ExtensionUiState,
    pub zoom_target: Option<ZoomTarget>,
    pub tg_available: bool,
    pub media_overlay: MediaOverlayManager,
    pub theme: Theme,
    pub media_cap: MediaCapability,
    /// Desktop inline left rail (`width >= 80`).
    pub rail_open: bool,
    /// Narrow modal rail drawer (`width < 80`, closed by default on startup!).
    pub narrow_drawer_open: bool,
    pub attention_open: bool,
    pub attention_selected: usize,
    pub discuss_attached: Option<String>,
    pub secret_entry: Option<(String, String)>,
    pub new_project_open: bool,
    pub new_project_title: String,
    pub new_project_delegated: bool,
    pub goal_editing: bool,
    pub goal_draft: String,
    pub ledger_searching: bool,
    pub ledger_manual_scroll: bool,
    pub settings_scroll: usize,
    pub help_open: bool,
    pub should_quit: bool,
    last_ctrl_c_at: Option<std::time::Instant>,
    local_reply_seq: u64,
    pub pending_tg_launch: Option<ZoomTarget>,
    pub last_layout: Option<FrameLayout>,
    pub client: Option<FkdClient>,
    pub latest_seq_atomic: Arc<AtomicU64>,
    pub action_tx: mpsc::UnboundedSender<AsyncAction>,
    action_rx: mpsc::UnboundedReceiver<AsyncAction>,

    // Per-resource monotonic sequence guards against out-of-order responses
    active_resync: Option<(u64, u64, u64)>,
    library_req_seq: u64,
    page_req_seq: u64,
    design_req_seq: u64,
    wiki_node_req_seq: u64,
    wiki_tree_req_seq: u64,
    cull_req_seq: u64,
    extensions_req_seq: u64,
    extension_view_req_seq: u64,
    next_extension_op_seq: u64,
    extension_op_seq: std::collections::HashMap<String, u64>,
    next_topic_mutation_seq: u64,
    topic_field_seq: std::collections::HashMap<(String, TopicPatchField), u64>,
    monologue_enabled_seq: u64,
    applied_monologue_enabled_seq: u64,

    /// Shared `~/.config/pitchfork/servers.json` profiles (empty = legacy mode).
    pub server_store: ServerStore,
    /// Exact profiles path (`PITCHFORK_SERVERS_FILE` / XDG / HOME); `None` means
    /// saves fail closed instead of writing to an unpredictable location.
    pub servers_path: Option<std::path::PathBuf>,
    pub servers_error: Option<String>,
    pub server_switcher: ServerSwitcherUiState,
    /// Monotonic per-server connection token. Every async action, WebSocket
    /// frame, and hydration step carries it, so Server A's in-flight responses
    /// are strictly ignored after switching to Server B.
    pub connection_generation: u64,
    pub ws_restart_requested: bool,
    /// Queued Kitty delete escape bytes emitted when switching servers.
    pending_media_delete: Vec<u8>,
}

/// Loads the shared `servers.json` profile store, falling back to an empty
/// store (legacy single-daemon mode) when the file does not exist. Corrupt
/// files surface as an error string instead of silently wiping profiles.
fn load_server_store() -> (ServerStore, Option<String>) {
    match servers::load() {
        Ok(store) => (store, None),
        Err(err) => (ServerStore::default(), Some(err.to_string())),
    }
}

impl App {
    pub fn new_demo(media_cap: MediaCapability) -> Self {
        let (action_tx, action_rx) = mpsc::unbounded_channel();
        let state = load_demo_state();
        let latest = state.latest_seq;
        let media_overlay = MediaOverlayManager::new(media_cap.clone());
        let mut app = Self {
            state,
            timeline: Vec::new(),
            composer: ComposerState::default(),
            library_ui: LibraryUiState::default(),
            reader_ui: ReaderUiState::default(),
            wiki_ui: WikiUiState::default(),
            new_tab_ui: NewTabUiState::default(),
            ext_ui: ExtensionUiState::default(),
            zoom_target: None,
            tg_available: detect_tg_binary().is_some(),
            media_overlay,
            theme: Theme::dark(),
            media_cap,
            rail_open: true,
            narrow_drawer_open: false,
            attention_open: false,
            attention_selected: 0,
            discuss_attached: None,
            secret_entry: None,
            new_project_open: false,
            new_project_title: String::new(),
            new_project_delegated: false,
            goal_editing: false,
            goal_draft: String::new(),
            ledger_searching: false,
            ledger_manual_scroll: false,
            settings_scroll: 0,
            help_open: false,
            should_quit: false,
            last_ctrl_c_at: None,
            local_reply_seq: 0,
            pending_tg_launch: None,
            last_layout: None,
            client: None,
            latest_seq_atomic: Arc::new(AtomicU64::new(latest)),
            action_tx,
            action_rx,
            active_resync: None,
            library_req_seq: 0,
            page_req_seq: 0,
            design_req_seq: 0,
            wiki_node_req_seq: 0,
            wiki_tree_req_seq: 0,
            cull_req_seq: 0,
            extensions_req_seq: 0,
            extension_view_req_seq: 0,
            next_extension_op_seq: 0,
            extension_op_seq: std::collections::HashMap::new(),
            next_topic_mutation_seq: 0,
            topic_field_seq: std::collections::HashMap::new(),
            monologue_enabled_seq: 0,
            applied_monologue_enabled_seq: 0,
            // Demo mode is offline and isolated: never read or write the user's
            // real `~/.config/pitchfork/servers.json` unless a caller opts in.
            server_store: ServerStore::default(),
            servers_path: None,
            servers_error: None,
            server_switcher: ServerSwitcherUiState::default(),
            connection_generation: 1,
            ws_restart_requested: false,
            pending_media_delete: Vec::new(),
        };
        app.refresh_timeline();
        app
    }

    pub async fn new_live(client: FkdClient, media_cap: MediaCapability) -> Self {
        let (server_store, servers_error) = load_server_store();
        Self::new_live_inner(
            client,
            media_cap,
            servers::servers_file(),
            server_store,
            servers_error,
        )
        .await
    }

    /// Creates a live `App` bound strictly to `servers_path` (never reading or
    /// writing the process default `~/.config/pitchfork/servers.json`). Passing
    /// `None` disables `servers.json` loading and persistence.
    pub async fn new_live_with_servers_path(
        client: FkdClient,
        media_cap: MediaCapability,
        servers_path: Option<std::path::PathBuf>,
    ) -> Self {
        let (server_store, servers_error) = match servers_path.as_deref() {
            Some(path) => match servers::load_from(path) {
                Ok(store) => (store, None),
                Err(err) => (ServerStore::default(), Some(err.to_string())),
            },
            None => (ServerStore::default(), None),
        };
        Self::new_live_inner(client, media_cap, servers_path, server_store, servers_error).await
    }

    async fn new_live_inner(
        client: FkdClient,
        media_cap: MediaCapability,
        servers_path: Option<std::path::PathBuf>,
        server_store: ServerStore,
        servers_error: Option<String>,
    ) -> Self {
        let (action_tx, action_rx) = mpsc::unbounded_channel();
        let mut state = AppState::new();
        state.mode = Some(ConnectionMode::Connecting);
        state.host_label = client.host_label();
        state.base_url = client.base_url().to_string();
        let mut app = Self {
            state,
            timeline: Vec::new(),
            composer: ComposerState::default(),
            library_ui: LibraryUiState::default(),
            reader_ui: ReaderUiState::default(),
            wiki_ui: WikiUiState::default(),
            new_tab_ui: NewTabUiState::default(),
            ext_ui: ExtensionUiState::default(),
            zoom_target: None,
            tg_available: detect_tg_binary().is_some(),
            media_overlay: MediaOverlayManager::new(media_cap.clone()),
            theme: Theme::dark(),
            media_cap,
            rail_open: true,
            narrow_drawer_open: false,
            attention_open: false,
            attention_selected: 0,
            discuss_attached: None,
            secret_entry: None,
            new_project_open: false,
            new_project_title: String::new(),
            new_project_delegated: false,
            goal_editing: false,
            goal_draft: String::new(),
            ledger_searching: false,
            ledger_manual_scroll: false,
            settings_scroll: 0,
            help_open: false,
            should_quit: false,
            last_ctrl_c_at: None,
            local_reply_seq: 0,
            pending_tg_launch: None,
            last_layout: None,
            client: Some(client.clone()),
            latest_seq_atomic: Arc::new(AtomicU64::new(0)),
            action_tx,
            action_rx,
            active_resync: None,
            library_req_seq: 0,
            page_req_seq: 0,
            design_req_seq: 0,
            wiki_node_req_seq: 0,
            wiki_tree_req_seq: 0,
            cull_req_seq: 0,
            extensions_req_seq: 0,
            extension_view_req_seq: 0,
            next_extension_op_seq: 0,
            extension_op_seq: std::collections::HashMap::new(),
            next_topic_mutation_seq: 0,
            topic_field_seq: std::collections::HashMap::new(),
            monologue_enabled_seq: 0,
            applied_monologue_enabled_seq: 0,
            server_store,
            servers_path,
            servers_error,
            server_switcher: ServerSwitcherUiState::default(),
            connection_generation: 1,
            ws_restart_requested: false,
            pending_media_delete: Vec::new(),
        };
        client.set_generation(1);
        app.hydrate_from_client(&client).await;
        app.refresh_timeline();
        app
    }

    /// Current server connection token. Kept in lockstep with the active
    /// `FkdClient` generation and every async action so Server A's late
    /// responses are strictly ignored after switching to Server B.
    pub fn active_generation(&self) -> u64 {
        self.connection_generation
    }

    /// Advances the monotonic server generation (used by live server switches).
    pub fn advance_connection_generation(&mut self) -> u64 {
        self.connection_generation = self.connection_generation.saturating_add(1);
        self.state.generation = self.connection_generation;
        self.connection_generation
    }

    fn is_current_connection(&self, client: &FkdClient, generation: u64) -> bool {
        client.current_generation() == generation && self.connection_generation == generation
    }

    /// Hydrates all server-scoped state for `client`, aborting as soon as a
    /// newer server switch supersedes this generation.
    async fn hydrate_from_client(&mut self, client: &FkdClient) {
        let generation = client.current_generation();
        self.state.mode = Some(ConnectionMode::Connecting);
        self.state.ws_state = Some(WsState::Closed);
        self.state.host_label = client.host_label();
        self.state.base_url = client.base_url().to_string();

        match client.snapshot().await {
            Ok(snap) => {
                if !self.is_current_connection(client, generation) {
                    return;
                }
                self.state.mode = Some(ConnectionMode::Live);
                self.state.latest_seq = snap.status.latest_seq;
                self.latest_seq_atomic
                    .fetch_max(self.state.latest_seq, Ordering::SeqCst);
                self.state.wiki_commit = snap.status.wiki_commit;
                self.state.upsert_ledger_entries(snap.ledger.entries);
                for t in snap.threads {
                    self.state.threads.insert(t.id.clone(), t);
                }
                self.state.approvals = snap.approvals;
                self.state.proposals = snap.proposals;
                self.state.queue = snap.queued_messages;
                self.state.ledger_tags = snap.ledger_tags;
                self.state.ledger_summaries = snap.ledger_summaries;
                for cu in snap.status.context_usage {
                    self.state.context_usage.insert(cu.owner_id.clone(), cu);
                }
                if let Some(seg) = snap.status.active_main_segment {
                    self.state.selected_provider = Some(seg.provider);
                    self.state.selected_model = seg.model;
                }
            }
            Err(_) => {
                if !self.is_current_connection(client, generation) {
                    return;
                }
                self.state.mode = Some(ConnectionMode::Offline);
                self.state.notify(
                    format!(
                        "Could not reach fkd at {}; run `fk daemon start` (or use --demo)",
                        client.base_url()
                    ),
                    ToastLevel::Error,
                );
            }
        }
        if !self.is_current_connection(client, generation) {
            return;
        }

        if let Ok(snap) = client.list_attention().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.set_attention_snapshot(snap.items);
        }
        let hydrate_mono_seq = self.bump_monologue_enabled_seq();
        if let Ok(topics) = client.topics(true).await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.topics = topics.topics;
            self.apply_monologue_enabled_if_latest(hydrate_mono_seq, topics.monologue_enabled);
        }
        if let Ok(skills) = client.skills().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.installed_skills = skills.skills;
        }
        if let Ok(provs) = client.providers().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.providers = provs.providers;
            for p in self.state.providers.clone() {
                if let Ok(m) = client.provider_models(&p.id).await {
                    if !self.is_current_connection(client, generation) {
                        return;
                    }
                    self.state.models_by_provider.insert(p.id.clone(), m.models);
                }
            }
        }
        if let Ok(lib) = client.library().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.pages = lib.pages;
            self.state.designs = lib.designs;
        }
        if let Ok(wt) = client.wiki_tree(None).await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.wiki_tree = wt.entries;
        }
        if let Ok(rows) = client.wiki_usage_rows(false).await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            for r in rows {
                self.state.wiki_usage.insert(r.path.clone(), r);
            }
        }
        if let Ok(cull) = client.wiki_cull().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.wiki_cull_batches = cull.batches;
        }
        if let Ok(exts) = client.extensions().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            self.state.extensions = exts.extensions;
            self.ext_ui.clamp_selection(&self.state);
        }
        if let Ok(settings) = client.settings().await {
            if !self.is_current_connection(client, generation) {
                return;
            }
            if let Some(exts_obj) = settings
                .get("settings")
                .and_then(|s| s.get("extensions"))
                .or_else(|| settings.get("extensions"))
                .and_then(|v| v.as_object())
            {
                for (k, v) in exts_obj {
                    if let Some(m) = v.as_object() {
                        self.state
                            .extension_settings_values
                            .insert(k.clone(), m.clone());
                    }
                }
            }
        }
        if let Some(first_wiki) = self.state.wiki_tree.first().map(|e| e.path.clone())
            && let Ok(node) = client.wiki_node(&first_wiki).await
            && self.is_current_connection(client, generation)
        {
            self.state.wiki_nodes.insert(first_wiki, node);
        }
        self.state.dirty_timeline = true;
    }

    /// Re-hydrates the currently selected server (used by the `run` loop after a
    /// live switch; also lets tests await the switch deterministically).
    pub async fn hydrate_current_server(&mut self) {
        if let Some(client) = self.client.clone() {
            self.hydrate_from_client(&client).await;
            self.refresh_timeline();
            self.state.dirty_timeline = true;
        }
    }

    /// Highlights a profile in the switcher/header without writing the file
    /// (used for `--server <name>` one-off startup selection).
    pub fn mark_active_server_for_display(&mut self, key: &str) {
        if let Some(id) = self.server_store.find(key).map(|p| p.id.clone()) {
            self.server_store.active = Some(id);
        }
    }

    /// Switches the live connection to `profile`: bumps the connection
    /// generation, swaps the client (URL + that profile's own token), clears
    /// every server-scoped buffer/cursor, and requests a fresh WS + snapshot.
    pub fn begin_server_switch(&mut self, profile: ServerProfile) {
        let token = match self.server_store.resolved_token(&profile) {
            Ok(token) => token,
            Err(err) => {
                let msg = format!("Cannot read token for {}: {err}", profile.display_name());
                self.server_switcher.status = Some(msg.clone());
                self.state.notify(msg, ToastLevel::Error);
                return;
            }
        };
        let Ok(client) = FkdClient::new(profile.normalized_url(), token) else {
            let msg = "Server URL must be an http(s) address".to_string();
            self.server_switcher.status = Some(msg.clone());
            self.state.notify(msg, ToastLevel::Error);
            return;
        };
        self.apply_server_switch(profile, client, true, None);
    }

    fn apply_server_switch(
        &mut self,
        profile: ServerProfile,
        client: FkdClient,
        persist: bool,
        toast_prefix: Option<&str>,
    ) {
        let generation = self.advance_connection_generation();
        client.set_generation(generation);
        self.client = Some(client.clone());
        self.server_store.set_active(&profile.id);
        let persist_err = if persist {
            self.persist_server_store().err()
        } else {
            None
        };
        self.reset_server_scoped_state();
        self.state.host_label = client.host_label();
        self.state.base_url = client.base_url().to_string();
        self.server_switcher.close();
        self.ws_restart_requested = true;
        let base_msg = match persist_err {
            Some(err) => format!("Switched to {} (not saved: {err})", profile.display_name()),
            None => format!(
                "Switched to {} ({})",
                profile.display_name(),
                client.base_url()
            ),
        };
        let message = match toast_prefix {
            Some(prefix) => format!("{prefix}; {base_msg}"),
            None => base_msg,
        };
        self.state.notify(message, ToastLevel::Info);
    }

    /// Clears everything scoped to the outgoing server: ledger, threads,
    /// topics, attention/secret buffers, queue, pages, designs, wiki, caches,
    /// active cursors, panes, and media placements. Theme and saved profiles
    /// are app-level and survive the switch.
    fn reset_server_scoped_state(&mut self) {
        let deleted = self.media_overlay.clear_all_bytes();
        if !deleted.is_empty() {
            self.pending_media_delete.extend_from_slice(&deleted);
        }
        self.media_overlay.inflight.clear();
        self.state = AppState::new();
        self.state.generation = self.connection_generation;
        self.state.mode = Some(ConnectionMode::Connecting);
        self.timeline.clear();
        self.composer = ComposerState::default();
        self.library_ui = LibraryUiState::default();
        self.reader_ui = ReaderUiState::default();
        self.wiki_ui = WikiUiState::default();
        self.new_tab_ui = NewTabUiState::default();
        self.ext_ui = ExtensionUiState::default();
        self.zoom_target = None;
        self.pending_tg_launch = None;
        self.discuss_attached = None;
        self.secret_entry = None;
        self.attention_open = false;
        self.attention_selected = 0;
        self.new_project_open = false;
        self.new_project_title.clear();
        self.new_project_delegated = false;
        self.goal_editing = false;
        self.goal_draft.clear();
        self.ledger_searching = false;
        self.ledger_manual_scroll = false;
        self.settings_scroll = 0;
        self.help_open = false;
        self.narrow_drawer_open = false;
        self.last_ctrl_c_at = None;
        self.active_resync = None;
        self.library_req_seq = 0;
        self.page_req_seq = 0;
        self.design_req_seq = 0;
        self.wiki_node_req_seq = 0;
        self.wiki_tree_req_seq = 0;
        self.cull_req_seq = 0;
        self.extensions_req_seq = 0;
        self.extension_view_req_seq = 0;
        self.next_extension_op_seq = 0;
        self.extension_op_seq.clear();
        self.topic_field_seq.clear();
        self.monologue_enabled_seq = 0;
        self.applied_monologue_enabled_seq = 0;
        self.latest_seq_atomic.store(0, Ordering::SeqCst);
        self.refresh_timeline();
        self.state.dirty_timeline = true;
    }

    pub fn set_active_resync(&mut self, generation: u64, connection_id: u64, resync_id: u64) {
        self.active_resync = Some((generation, connection_id, resync_id));
    }

    pub fn refresh_timeline(&mut self) {
        let filters = effective_topic_filters(&self.state).to_vec();
        let now_ms = now_unix_ms();
        self.timeline = build_main_timeline(
            MainTimelineInput {
                ledger: &self.state.ledger,
                threads: &self.state.threads,
                topics: &self.state.topics,
                topic_filters: &filters,
                ledger_tags: &self.state.ledger_tags,
                last_seen_seq: self.state.last_seen_seq,
                now_ms: Some(now_ms),
            },
            &mut self.state.clock,
        );
        self.state.dirty_timeline = false;
    }

    pub fn draw<B: Backend>(&mut self, terminal: &mut Terminal<B>) -> std::io::Result<()> {
        if self.state.dirty_timeline {
            self.refresh_timeline();
        }
        let now_ms = now_unix_ms();
        let server_badge = active_server_badge(&self.state, &self.server_store);
        let mut captured = None;
        terminal.draw(|frame| {
            let view = RenderView {
                state: &self.state,
                timeline: &self.timeline,
                composer: &self.composer,
                library_ui: &self.library_ui,
                reader_ui: &self.reader_ui,
                wiki_ui: &self.wiki_ui,
                new_tab_ui: &self.new_tab_ui,
                ext_ui: &self.ext_ui,
                zoom_target: self.zoom_target.as_ref(),
                tg_available: self.tg_available,
                theme: &self.theme,
                media_cap: &self.media_cap,
                rail_open: self.rail_open,
                narrow_drawer_open: self.narrow_drawer_open,
                attention_open: self.attention_open,
                attention_selected: self.attention_selected,
                secret_entry: self.secret_entry.clone(),
                discuss_attached: self.discuss_attached.clone(),
                new_project_open: self.new_project_open,
                new_project_title: &self.new_project_title,
                new_project_delegated: self.new_project_delegated,
                goal_editing: self.goal_editing,
                goal_draft: &self.goal_draft,
                ledger_searching: self.ledger_searching,
                ledger_manual_scroll: self.ledger_manual_scroll,
                settings_scroll: self.settings_scroll,
                help_open: self.help_open,
                now_ms,
                server_badge: server_badge.as_deref(),
                server_store: &self.server_store,
                server_switcher: &self.server_switcher,
            };
            captured = Some(render_app(frame, &view));
        })?;
        if let Some(ref layout) = captured
            && let Some(ref ml) = layout.main_layout
            && self.state.main_surface == MainSurface::Main
            && self.state.main_view_mode == MainViewMode::Ledger
        {
            self.state.ledger_scroll = ml.ledger_scroll_applied;
        }
        self.last_layout = captured;
        Ok(())
    }

    /// Fetches missing thumbnail bytes and runs ALL PNG/JPEG decoding & Kitty encoding
    /// off the UI thread (`tokio::task::spawn_blocking`).
    fn schedule_media_loads(&mut self) {
        if !self.media_cap.mode.supports_pixels() {
            return;
        }
        let slots = self
            .last_layout
            .as_ref()
            .map(|l| l.media_slots.clone())
            .unwrap_or_default();
        let generation = self.active_generation();
        let zoom_image_bytes = self
            .zoom_target
            .as_ref()
            .and_then(ZoomTarget::image_bytes)
            .map(ToOwned::to_owned);

        for slot in slots {
            if slot.rect.width < 2 || slot.rect.height < 1 {
                continue;
            }
            if self
                .media_overlay
                .has_cached_placement(&slot.key, slot.rect)
            {
                continue;
            }
            let cache_key = format!("{}@{}x{}", slot.key, slot.rect.width, slot.rect.height);
            if self.media_overlay.inflight.contains(&cache_key) {
                continue;
            }
            self.media_overlay.inflight.insert(cache_key.clone());

            let tx = self.action_tx.clone();
            let key = slot.key.clone();
            let cols = slot.rect.width;
            let rows = slot.rect.height;
            let seed = slot.seed;
            let image_id = self.media_overlay.cache.allocate_id();
            let cap = self.media_cap.clone();
            let existing_raw = self.media_overlay.get_raw_bytes(&slot.key).or_else(|| {
                if slot.key.starts_with("zoom") {
                    zoom_image_bytes.clone()
                } else {
                    None
                }
            });
            let client_opt = self.client.clone();
            let design_id_opt = slot.design_id.clone();
            let rev_opt = slot.thumbnail_rev.clone();

            tokio::spawn(async move {
                let raw_bytes = if let Some(b) = existing_raw {
                    b
                } else if let (Some(client), Some(design_id)) = (client_opt, design_id_opt) {
                    let fetched = client
                        .design_thumbnail(&design_id, rev_opt.as_deref())
                        .await
                        .ok()
                        .filter(|b| !b.is_empty());
                    match fetched {
                        Some(b) => b,
                        None => tokio::task::spawn_blocking(move || {
                            generate_demo_thumbnail_png(240, 140, seed)
                        })
                        .await
                        .unwrap_or_default(),
                    }
                } else {
                    tokio::task::spawn_blocking(move || generate_demo_thumbnail_png(240, 140, seed))
                        .await
                        .unwrap_or_default()
                };

                if raw_bytes.is_empty() {
                    let _ = tx.send(AsyncAction::MediaLoadFailed {
                        generation,
                        key: cache_key,
                    });
                    return;
                }

                let raw_for_decode = raw_bytes.clone();
                let encoded = tokio::task::spawn_blocking(move || {
                    let decoded = decode_and_fit(
                        &raw_for_decode,
                        cols,
                        rows,
                        DEFAULT_CELL_WIDTH_PX,
                        DEFAULT_CELL_HEIGHT_PX,
                    )
                    .ok()?;
                    let backend = ProtocolMediaBackend::new(cap);
                    let transmit_bytes = backend
                        .encode_rgba_placement(
                            image_id,
                            decoded.width,
                            decoded.height,
                            cols,
                            rows,
                            &decoded.rgba,
                        )
                        .ok()?;
                    Some(CachedPlacement {
                        image_id,
                        width_px: decoded.width,
                        height_px: decoded.height,
                        cols,
                        rows,
                        transmit_bytes,
                    })
                })
                .await
                .ok()
                .flatten();

                match encoded {
                    Some(placement) => {
                        let _ = tx.send(AsyncAction::PlacementEncoded {
                            generation,
                            key,
                            cache_key,
                            raw_bytes,
                            placement,
                        });
                    }
                    None => {
                        let _ = tx.send(AsyncAction::MediaLoadFailed {
                            generation,
                            key: cache_key,
                        });
                    }
                }
            });
        }
    }

    fn process_dirty_ws_refreshes(&mut self) {
        let Some(client) = self.client.clone() else {
            self.state.designs_dirty = false;
            self.state.pages_dirty = false;
            self.state.wiki_cull_dirty = false;
            return;
        };
        let generation = client.current_generation();
        let tx = self.action_tx.clone();

        if self.state.pages_dirty || self.state.designs_dirty {
            let need_design_id = self
                .state
                .designs_dirty
                .then(|| self.state.active_design_id.clone())
                .flatten();
            let need_page_id = self
                .state
                .pages_dirty
                .then(|| self.state.active_page_id.clone())
                .flatten();
            if self.state.designs_dirty {
                let ids: Vec<String> = self.state.designs.iter().map(|d| d.id.clone()).collect();
                for id in ids {
                    // Invalidations are queued into `media_overlay.pending_deletes` and flushed on next draw.
                    let _ = self.media_overlay.invalidate_design(&id);
                }
            }
            self.state.pages_dirty = false;
            self.state.designs_dirty = false;

            self.library_req_seq = self.library_req_seq.wrapping_add(1);
            let lib_seq = self.library_req_seq;
            let page_seq = if need_page_id.is_some() {
                self.page_req_seq = self.page_req_seq.wrapping_add(1);
                self.page_req_seq
            } else {
                0
            };
            let design_seq = if need_design_id.is_some() {
                self.design_req_seq = self.design_req_seq.wrapping_add(1);
                self.design_req_seq
            } else {
                0
            };

            let c = client.clone();
            let tx2 = tx.clone();
            tokio::spawn(async move {
                if let Ok(lib) = c.library().await {
                    let _ = tx2.send(AsyncAction::LibraryLoaded {
                        generation,
                        seq: lib_seq,
                        pages: lib.pages,
                        designs: lib.designs,
                    });
                }
                if let Some(pid) = need_page_id
                    && let Ok(page) = c.page_read(&pid).await
                {
                    let _ = tx2.send(AsyncAction::PageDetailLoaded {
                        generation,
                        seq: page_seq,
                        page: Box::new(page),
                    });
                }
                if let Some(did) = need_design_id
                    && let Ok(design) = c.design_read(&did).await
                {
                    let _ = tx2.send(AsyncAction::DesignDetailLoaded {
                        generation,
                        seq: design_seq,
                        design: Box::new(design),
                    });
                }
            });
        }

        if self.state.wiki_cull_dirty {
            self.state.wiki_cull_dirty = false;
            self.cull_req_seq = self.cull_req_seq.wrapping_add(1);
            let cull_seq = self.cull_req_seq;
            let tx_cull = tx.clone();
            let client_cull = client.clone();
            tokio::spawn(async move {
                if let Ok(cull) = client_cull.wiki_cull().await {
                    let _ = tx_cull.send(AsyncAction::WikiCullLoaded {
                        generation,
                        seq: cull_seq,
                        batches: cull.batches,
                    });
                }
            });
        }

        if self.state.extensions_dirty {
            self.state.extensions_dirty = false;
            self.spawn_load_extensions();
        }

        if self.state.extension_view_dirty.take().is_some()
            && let Some((ext_id, view_id)) = self.state.active_extension_view.clone()
        {
            self.spawn_load_extension_view(ext_id, view_id);
        }
    }

    /// Cleanly suspends ratatui raw mode/alt-screen, runs `tg` directly with no shell
    /// interpolation (writing a unique 0600 temp PNG with a panic-safe RAII drop guard),
    /// and restores the TTY cleanly even on error or panic.
    fn run_tg_external(&mut self, target: ZoomTarget) -> std::io::Result<()> {
        struct TempFileGuard(Option<std::path::PathBuf>);
        impl Drop for TempFileGuard {
            fn drop(&mut self) {
                if let Some(p) = self.0.take() {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
        struct TtySuspendGuard;
        impl Drop for TtySuspendGuard {
            fn drop(&mut self) {
                let _ = enable_raw_mode();
                let _ = execute!(stdout(), EnterAlternateScreen, EnableMouseCapture);
            }
        }

        let mut _temp_guard = TempFileGuard(None);
        let arg = if let Some(bytes) = target.image_bytes() {
            let (file, path) = create_unique_temp_png(bytes)?;
            drop(file);
            _temp_guard.0 = Some(path.clone());
            path.to_string_lossy().into_owned()
        } else if let ZoomTarget::HtmlEmbed { title, .. } = &target
            && (title.starts_with("http://") || title.starts_with("https://"))
        {
            title.clone()
        } else {
            self.state
                .notify("No image or URL available for tg", ToastLevel::Info);
            return Ok(());
        };

        let _ = execute!(stdout(), DisableMouseCapture, LeaveAlternateScreen);
        let _ = disable_raw_mode();
        let status = {
            let _tty_guard = TtySuspendGuard;
            Command::new("tg").arg(&arg).status()
        };

        if let Err(err) = status {
            self.state
                .notify(format!("Could not launch tg: {err}"), ToastLevel::Error);
        }
        Ok(())
    }

    pub async fn run<B: Backend>(&mut self, terminal: &mut Terminal<B>) -> std::io::Result<()> {
        let (ws_tx, mut ws_rx) = mpsc::unbounded_channel();
        let (mut ws_ctrl_tx, ws_ctrl_rx) = mpsc::unbounded_channel();
        let mut ws_handle = self.client.as_ref().map(|c| {
            spawn_ws_loop(
                c.clone(),
                c.current_generation(),
                Arc::clone(&self.latest_seq_atomic),
                ws_tx,
                ws_ctrl_rx,
            )
        });

        let mut events = EventStream::new();
        let mut frame_tick = tokio::time::interval(Duration::from_millis(16)); // 60 Hz cap
        let mut dirty_render = true;

        while !self.should_quit {
            self.process_dirty_ws_refreshes();

            // Live server switch: tear down Server A's socket and cursors, flush
            // any cleared Kitty placements, reconnect to Server B, and re-hydrate.
            if self.ws_restart_requested {
                self.ws_restart_requested = false;
                let mut deleted = std::mem::take(&mut self.pending_media_delete);
                deleted.extend_from_slice(&self.media_overlay.clear_all_bytes());
                if !deleted.is_empty() {
                    let mut out = stdout();
                    let _ = std::io::Write::write_all(&mut out, &deleted);
                    let _ = std::io::Write::flush(&mut out);
                }
                let _ = ws_ctrl_tx.send(WsControl::Shutdown);
                drop(ws_rx);
                if let Some(handle) = ws_handle.take() {
                    handle.abort();
                }
                let (new_ws_tx, new_ws_rx) = mpsc::unbounded_channel();
                let (new_ctrl_tx, new_ctrl_rx) = mpsc::unbounded_channel();
                ws_ctrl_tx = new_ctrl_tx;
                if let Some(c) = self.client.clone() {
                    let generation = c.current_generation();
                    ws_handle = Some(spawn_ws_loop(
                        c,
                        generation,
                        Arc::clone(&self.latest_seq_atomic),
                        new_ws_tx,
                        new_ctrl_rx,
                    ));
                }
                ws_rx = new_ws_rx;
                self.hydrate_current_server().await;
                dirty_render = true;
            }

            if let Some(target) = self.pending_tg_launch.take() {
                let del = self.media_overlay.clear_all_bytes();
                if !del.is_empty() {
                    let mut out = stdout();
                    let _ = std::io::Write::write_all(&mut out, &del);
                    let _ = std::io::Write::flush(&mut out);
                }
                let _ = self.run_tg_external(target);
                terminal.clear()?;
                dirty_render = true;
            }

            if dirty_render {
                self.draw(terminal)?;
                self.schedule_media_loads();
                if let Some(layout) = self.last_layout.as_ref() {
                    let mut out = stdout();
                    let _ = self
                        .media_overlay
                        .flush_to_writer(&layout.media_slots, &mut out);
                }
                dirty_render = false;
            }

            tokio::select! {
                _ = frame_tick.tick() => {
                    if self.state.dirty_timeline {
                        dirty_render = true;
                    }
                }
                maybe_ev = events.next() => {
                    match maybe_ev {
                        Some(Ok(ev)) => {
                            self.handle_term_event(ev);
                            dirty_render = true;
                        }
                        Some(Err(_)) | None => break,
                    }
                }
                Some(note) = ws_rx.recv() => {
                    let active_gen = self.active_generation();
                    match note {
                        WsNotification::Connected { generation, .. } if generation == active_gen => {
                            self.active_resync = None;
                            self.state.ws_state = Some(WsState::Open);
                            self.refresh_attention();
                            dirty_render = true;
                        }
                        WsNotification::Disconnected { generation, .. } if generation == active_gen => {
                            self.active_resync = None;
                            self.state.ws_state = Some(WsState::Closed);
                            dirty_render = true;
                        }
                        WsNotification::Event { generation, event } if generation == active_gen => {
                            self.state.apply_server_event(event);
                            self.latest_seq_atomic.fetch_max(self.state.latest_seq, Ordering::SeqCst);
                            dirty_render = true;
                        }
                        WsNotification::NeedsResync {
                            generation,
                            connection_id,
                            resync_id,
                            after_seq,
                        } if generation == active_gen => {
                            self.refresh_attention();
                            if let Some(client) = self.client.clone() {
                                self.set_active_resync(generation, connection_id, resync_id);
                                let tx = self.action_tx.clone();
                                let resync_ctrl_tx = ws_ctrl_tx.clone();
                                tokio::spawn(async move {
                                    let result = client.ledger_since(after_seq, 200).await;
                                    if client.current_generation() != generation {
                                        return;
                                    }
                                    if let Ok(entries) = result {
                                        let _ = tx.send(AsyncAction::ResyncLedger {
                                            generation,
                                            connection_id,
                                            resync_id,
                                            after_seq,
                                            resync_ctrl_tx,
                                            entries,
                                        });
                                    } else {
                                        tracing::warn!(
                                            generation,
                                            after_seq,
                                            "Ledger resync failed; reconnecting",
                                        );
                                        let _ = resync_ctrl_tx.send(WsControl::ResyncFailed {
                                            generation,
                                            connection_id,
                                            resync_id,
                                            after_seq,
                                        });
                                    }
                                });
                            }
                        }
                        _ => {}
                    }
                }
                Some(action) = self.action_rx.recv() => {
                    self.apply_async_action(action);
                    dirty_render = true;
                }
            }
        }

        // Explicitly delete all resident Kitty graphics IDs before leaving alt-screen.
        let del = self.media_overlay.clear_all_bytes();
        if !del.is_empty() {
            let mut out = stdout();
            let _ = std::io::Write::write_all(&mut out, &del);
            let _ = std::io::Write::flush(&mut out);
        }

        let _ = ws_ctrl_tx.send(WsControl::Shutdown);
        if let Some(handle) = ws_handle {
            handle.abort();
        }
        Ok(())
    }

    /// Receives the next queued async action (used after a live switch to flush
    /// any late Server A response and prove the generation guard drops it).
    pub async fn next_action(&mut self) -> Option<AsyncAction> {
        self.action_rx.recv().await
    }

    pub fn apply_async_action(&mut self, action: AsyncAction) {
        let active_gen = self.active_generation();
        match action {
            AsyncAction::QuietReadFailed {
                generation,
                topic_id,
                prev_count,
                error,
            } if generation == active_gen => {
                self.state
                    .rollback_quiet_read(&topic_id, prev_count, &error);
            }
            AsyncAction::TopicUpserted { generation, topic } if generation == active_gen => {
                self.state.upsert_topic(*topic);
            }
            AsyncAction::TopicPatched {
                generation,
                topic_id,
                field,
                seq,
                mono_seq,
                topic,
                monologue_enabled,
            } if generation == active_gen => {
                if self.is_latest_topic_field_seq(&topic_id, field, seq) {
                    self.apply_monologue_enabled_if_latest(mono_seq, monologue_enabled);
                    if let Some(existing) = self.state.topics.iter_mut().find(|t| t.id == topic_id)
                    {
                        match field {
                            TopicPatchField::OwnershipMode => {
                                existing.ownership_mode = topic.ownership_mode;
                            }
                            TopicPatchField::StandingBar => {
                                existing.standing_bar = topic.standing_bar;
                            }
                            TopicPatchField::CheckIntervalMinutes => {
                                existing.check_interval_minutes = topic.check_interval_minutes;
                            }
                        }
                        if topic.last_reconciled_at.is_some() {
                            existing.last_reconciled_at = topic.last_reconciled_at;
                        }
                        existing.updated_at = topic.updated_at;
                    } else {
                        self.state.upsert_topic(*topic);
                    }
                }
            }
            AsyncAction::TopicPatchFailed {
                generation,
                topic_id,
                field,
                seq,
                prev_ownership_mode,
                prev_standing_bar,
                prev_check_interval_minutes,
                error,
            } if generation == active_gen => {
                if self.is_latest_topic_field_seq(&topic_id, field, seq) {
                    if let Some(t) = self.state.topics.iter_mut().find(|t| t.id == topic_id) {
                        match field {
                            TopicPatchField::OwnershipMode => {
                                if let Some(mode) = prev_ownership_mode {
                                    t.ownership_mode = Some(mode);
                                }
                            }
                            TopicPatchField::StandingBar => {
                                if let Some(bar) = prev_standing_bar {
                                    t.standing_bar = bar;
                                }
                            }
                            TopicPatchField::CheckIntervalMinutes => {
                                if let Some(interval) = prev_check_interval_minutes {
                                    t.check_interval_minutes = interval;
                                }
                            }
                        }
                    }
                    self.state.notify(error, ToastLevel::Error);
                }
            }
            AsyncAction::MonologueEnabledUpdated {
                generation,
                mono_seq,
                enabled,
            } if generation == active_gen => {
                self.apply_monologue_enabled_if_latest(mono_seq, enabled);
            }
            AsyncAction::Toast {
                generation,
                message,
                level,
            } if generation == active_gen => {
                self.state.notify(message, level);
            }
            AsyncAction::ResyncLedger {
                generation,
                connection_id,
                resync_id,
                after_seq,
                resync_ctrl_tx,
                entries,
            } if generation == active_gen
                && self.active_resync == Some((generation, connection_id, resync_id)) =>
            {
                self.active_resync = None;
                self.state.upsert_ledger_entries(entries);
                self.latest_seq_atomic
                    .fetch_max(self.state.latest_seq, Ordering::SeqCst);
                let _ = resync_ctrl_tx.send(WsControl::ResyncCompleted {
                    generation,
                    connection_id,
                    resync_id,
                    after_seq,
                });
            }
            AsyncAction::AttentionLoaded { generation, items } if generation == active_gen => {
                self.state.set_attention_snapshot(items);
            }
            AsyncAction::AttentionResolved { generation, item } if generation == active_gen => {
                self.state.apply_attention_item(*item, true);
            }
            AsyncAction::AttentionFailed {
                generation,
                id,
                error,
            } if generation == active_gen => {
                self.state.clear_attention_pending(&id);
                self.state.attention_error = Some(error.clone());
                self.state.notify(
                    format!("Attention action failed: {error}"),
                    ToastLevel::Error,
                );
            }
            AsyncAction::ApprovalResolved {
                generation,
                id,
                status,
            } if generation == active_gen => {
                if let Some(apr) = self.state.approvals.iter_mut().find(|a| a.id == id) {
                    apr.status = status;
                }
                self.state.dirty_timeline = true;
            }
            AsyncAction::ApprovalFailed {
                generation,
                id,
                prev_status,
                error,
            } if generation == active_gen => {
                if let Some(apr) = self.state.approvals.iter_mut().find(|a| a.id == id) {
                    apr.status = prev_status;
                }
                self.state.dirty_timeline = true;
                self.state.notify(
                    format!("Approval action failed: {error}"),
                    ToastLevel::Error,
                );
            }
            AsyncAction::QueueItemRemoved { generation, id } if generation == active_gen => {
                if let Some(list) = self.state.queue.get_mut("main") {
                    list.retain(|q| q.id != id);
                }
            }
            AsyncAction::LibraryLoaded {
                generation,
                seq,
                pages,
                designs,
            } if generation == active_gen && seq >= self.library_req_seq => {
                self.state.pages = pages;
                self.state.designs = designs;
            }
            AsyncAction::PageDetailLoaded {
                generation,
                seq,
                page,
            } if generation == active_gen && seq >= self.page_req_seq => {
                self.state.page_details.insert(page.id.clone(), *page);
            }
            AsyncAction::PageCreated { generation, page } if generation == active_gen => {
                let id = page.id.clone();
                self.state.pages.insert(
                    0,
                    pf_core::PageSummary {
                        id: page.id.clone(),
                        rel_path: page.rel_path.clone(),
                        title: page.title.clone(),
                        kind: page.kind.clone(),
                        status: page.status.clone(),
                        pinned: page.pinned,
                        created_at: page.created_at.clone(),
                        updated_at: page.updated_at.clone(),
                        body_preview: page.body.clone(),
                        open_comment_count: 0,
                        draft_comment_count: 0,
                        thread_id: page.thread_id.clone(),
                    },
                );
                self.state.page_details.insert(id.clone(), *page);
                self.open_page(&id);
            }
            AsyncAction::PageCommentAdded {
                generation,
                page_id,
                local_id,
                server_comment,
            } if generation == active_gen => {
                let real_id = server_comment.id.clone();
                if let Some(note) = self
                    .state
                    .draft_review_notes
                    .iter_mut()
                    .find(|n| n.id == local_id)
                {
                    note.comment_id = Some(real_id.clone());
                }
                if let Some(page) = self.state.page_details.get_mut(&page_id) {
                    if let Some(c) = page.comments.iter_mut().find(|c| c.id == local_id) {
                        *c = *server_comment;
                    } else {
                        page.comments.push(*server_comment);
                    }
                }
            }
            AsyncAction::PageCommentAddFailed {
                generation,
                page_id,
                local_id,
                error,
            } if generation == active_gen => {
                self.state.draft_review_notes.retain(|n| n.id != local_id);
                if let Some(page) = self.state.page_details.get_mut(&page_id) {
                    page.comments.retain(|c| c.id != local_id);
                }
                self.state
                    .notify(format!("Add comment failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::PageCommentReplyFailed {
                generation,
                page_id,
                comment_id,
                reply_id,
                error,
            } if generation == active_gen => {
                if let Some(page) = self.state.page_details.get_mut(&page_id)
                    && let Some(c) = page.comments.iter_mut().find(|c| c.id == comment_id)
                {
                    c.replies.retain(|r| r.id != reply_id);
                }
                self.state
                    .notify(format!("Reply failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::PageCommentResolveFailed {
                generation,
                page_id,
                comment_id,
                prev_status,
                prev_state,
                error,
            } if generation == active_gen => {
                if let Some(page) = self.state.page_details.get_mut(&page_id)
                    && let Some(c) = page.comments.iter_mut().find(|c| c.id == comment_id)
                {
                    c.status = prev_status;
                    c.state = prev_state;
                }
                self.state
                    .notify(format!("Resolve failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::DesignDetailLoaded {
                generation,
                seq,
                design,
            } if generation == active_gen && seq >= self.design_req_seq => {
                self.state.design_details.insert(design.id.clone(), *design);
            }
            AsyncAction::DesignCreated { generation, design } if generation == active_gen => {
                let id = design.id.clone();
                self.state.designs.insert(
                    0,
                    pf_core::DesignSummary {
                        id: design.id.clone(),
                        title: design.title.clone(),
                        status: design.status.clone(),
                        rev: design.rev.clone(),
                        thumbnail_url: design.thumbnail_url.clone(),
                        thumbnail_rev: design.thumbnail_rev.clone(),
                        thumbnail_screen_id: design.thumbnail_screen_id.clone(),
                        updated_at: design.updated_at.clone(),
                        rounds: design.rounds.clone(),
                        screens: design.screens.clone(),
                        open_comment_count: 0,
                        draft_comment_count: 0,
                        thread_id: design.thread_id.clone(),
                    },
                );
                self.state.design_details.insert(id.clone(), *design);
                self.open_design(&id);
            }
            AsyncAction::DesignCommentAdded {
                generation,
                design_id,
                local_id,
                server_comment,
            } if generation == active_gen => {
                let real_id = server_comment.id.clone();
                if let Some(note) = self
                    .state
                    .draft_review_notes
                    .iter_mut()
                    .find(|n| n.id == local_id)
                {
                    note.comment_id = Some(real_id);
                }
                if let Some(d) = self.state.design_details.get_mut(&design_id) {
                    if let Some(c) = d.comments.iter_mut().find(|c| c.id == local_id) {
                        *c = *server_comment;
                    } else {
                        d.comments.push(*server_comment);
                    }
                }
            }
            AsyncAction::DesignCommentAddFailed {
                generation,
                design_id,
                local_id,
                error,
            } if generation == active_gen => {
                self.state.draft_review_notes.retain(|n| n.id != local_id);
                if let Some(d) = self.state.design_details.get_mut(&design_id) {
                    d.comments.retain(|c| c.id != local_id);
                }
                self.state
                    .notify(format!("Add comment failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::DesignCommentReplyFailed {
                generation,
                design_id,
                comment_id,
                reply_id,
                error,
            } if generation == active_gen => {
                if let Some(d) = self.state.design_details.get_mut(&design_id)
                    && let Some(c) = d.comments.iter_mut().find(|c| c.id == comment_id)
                {
                    c.replies.retain(|r| r.id != reply_id);
                }
                self.state
                    .notify(format!("Reply failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::DesignCommentResolveFailed {
                generation,
                design_id,
                comment_id,
                prev_state,
                error,
            } if generation == active_gen => {
                if let Some(d) = self.state.design_details.get_mut(&design_id)
                    && let Some(c) = d.comments.iter_mut().find(|c| c.id == comment_id)
                {
                    c.state = prev_state;
                }
                self.state
                    .notify(format!("Resolve failed: {error}"), ToastLevel::Error);
            }
            AsyncAction::ReviewSent {
                generation,
                sent_count,
            } if generation == active_gen => {
                self.reader_ui.sending_reviews = false;
                self.state.notify(
                    format!("Sent {sent_count} review note(s) asynchronously"),
                    ToastLevel::Info,
                );
            }
            AsyncAction::ReviewSendFailed {
                generation,
                restore_notes,
                error,
            } if generation == active_gen => {
                self.reader_ui.sending_reviews = false;
                self.state.draft_review_notes.extend(restore_notes);
                self.state.notify(
                    format!("Review send failed (restored drafts): {error}"),
                    ToastLevel::Error,
                );
            }
            AsyncAction::MainResetSucceeded { generation } if generation == active_gen => {
                self.state.active_turns.remove("main");
                self.state.chat_scroll = 0;
                self.state
                    .notify("Started a new Main segment", ToastLevel::Info);
            }
            AsyncAction::WikiNodeLoaded {
                generation,
                seq,
                node,
            } if generation == active_gen && seq >= self.wiki_node_req_seq => {
                self.state.wiki_nodes.insert(node.path.clone(), *node);
            }
            AsyncAction::WikiNodeSaved { generation, node } if generation == active_gen => {
                self.state.wiki_nodes.insert(node.path.clone(), *node);
                self.state.notify("Wiki node saved", ToastLevel::Info);
            }
            AsyncAction::WikiUsageLoaded { generation, rows } if generation == active_gen => {
                self.state.wiki_usage.clear();
                for r in rows {
                    self.state.wiki_usage.insert(r.path.clone(), r);
                }
            }
            AsyncAction::WikiCullLoaded {
                generation,
                seq,
                batches,
            } if generation == active_gen && seq >= self.cull_req_seq => {
                self.state.wiki_cull_batches = batches;
            }
            AsyncAction::ExtensionsLoaded {
                generation,
                seq,
                extensions,
            } if generation == active_gen && seq >= self.extensions_req_seq => {
                self.state.extensions = extensions;
                self.ext_ui.clamp_selection(&self.state);
            }
            AsyncAction::ExtensionViewLoaded {
                generation,
                seq,
                ext_id,
                view_id,
                payload,
            } if generation == active_gen
                && seq >= self.extension_view_req_seq
                && self.state.active_extension_view.as_ref().is_some_and(
                    |(active_ext, active_view)| {
                        active_ext.as_str() == ext_id.as_str()
                            && active_view.as_str() == view_id.as_str()
                    },
                ) =>
            {
                self.state.extension_view_payload = Some(*payload);
                self.state.extension_view_error = None;
                self.ext_ui.clamp_selection(&self.state);
            }
            AsyncAction::ExtensionViewFailed {
                generation,
                seq,
                ext_id,
                view_id,
                error,
            } if generation == active_gen
                && seq >= self.extension_view_req_seq
                && self.state.active_extension_view.as_ref().is_some_and(
                    |(active_ext, active_view)| {
                        active_ext.as_str() == ext_id.as_str()
                            && active_view.as_str() == view_id.as_str()
                    },
                ) =>
            {
                self.state.extension_view_error = Some(error);
            }
            AsyncAction::ExtensionActionDone {
                generation,
                op_key,
                seq,
                result,
            } if generation == active_gen
                && seq >= self.extension_op_seq.get(&op_key).copied().unwrap_or(0) =>
            {
                if let Some(msg) = result.message {
                    self.state.notify(
                        pf_core::sanitize_terminal_text(&msg),
                        if result.ok {
                            ToastLevel::Info
                        } else {
                            ToastLevel::Error
                        },
                    );
                } else if !result.ok {
                    self.state
                        .notify("Extension action failed".to_string(), ToastLevel::Error);
                }
                if result.refresh != Some(false)
                    && let Some((ext_id, view_id)) = self.state.active_extension_view.clone()
                {
                    self.spawn_load_extension_view(ext_id, view_id);
                }
            }
            AsyncAction::ExtensionCommandDone {
                generation,
                op_key,
                seq,
                result,
            } if generation == active_gen
                && seq >= self.extension_op_seq.get(&op_key).copied().unwrap_or(0) =>
            {
                if let Some(target) = result.open_view {
                    // Never hijack or retarget the active extension view while an extension modal is open.
                    if self.ext_ui.has_modal() {
                        self.state.notify(
                            format!(
                                "Finish open dialog before opening {}/{}",
                                pf_core::sanitize_terminal_text(&target.extension_id),
                                pf_core::sanitize_terminal_text(&target.view_id)
                            ),
                            ToastLevel::Info,
                        );
                    } else {
                        self.open_extension_view(target.extension_id, target.view_id);
                    }
                } else if let Some(out) = result.output.filter(|s| !s.is_empty()) {
                    self.state
                        .notify(pf_core::sanitize_terminal_text(&out), ToastLevel::Info);
                } else {
                    self.state.notify(
                        if result.ok {
                            "Command ran"
                        } else {
                            "Command failed"
                        }
                        .to_string(),
                        if result.ok {
                            ToastLevel::Info
                        } else {
                            ToastLevel::Error
                        },
                    );
                }
            }
            AsyncAction::ExtensionMutationDone {
                generation,
                op_key,
                seq,
                message,
                reload,
            } if generation == active_gen
                && seq >= self.extension_op_seq.get(&op_key).copied().unwrap_or(0) =>
            {
                self.state
                    .notify(pf_core::sanitize_terminal_text(&message), ToastLevel::Info);
                if reload {
                    self.spawn_load_extensions();
                }
            }
            AsyncAction::ExtensionMutationFailed {
                generation,
                op_key,
                seq,
                error,
            } if generation == active_gen
                && seq >= self.extension_op_seq.get(&op_key).copied().unwrap_or(0) =>
            {
                self.state
                    .notify(pf_core::sanitize_terminal_text(&error), ToastLevel::Error);
            }
            AsyncAction::WikiCullActionFailed {
                generation,
                batch_id,
                prev_status,
                error,
            } if generation == active_gen => {
                if let Some(b) = self
                    .state
                    .wiki_cull_batches
                    .iter_mut()
                    .find(|b| b.id == batch_id)
                {
                    b.status = prev_status;
                }
                self.state.notify(
                    format!("Wiki cull action failed: {error}"),
                    ToastLevel::Error,
                );
            }
            AsyncAction::WikiTreeLoaded {
                generation,
                seq,
                entries,
            } if generation == active_gen && seq >= self.wiki_tree_req_seq => {
                self.wiki_tree_req_seq = seq;
                self.state.wiki_tree = entries;
            }
            AsyncAction::PlacementEncoded {
                generation,
                key,
                cache_key,
                raw_bytes,
                placement,
            } if generation == active_gen => {
                self.media_overlay.inflight.remove(&cache_key);
                // If zoomed onto this design and image bytes were not yet attached, attach them
                // strictly when the completed key matches the active zoom target's current revision
                // so a stale thumbnail revision can never overwrite the current zoom image.
                if let Some(ZoomTarget::DesignScreen {
                    design_id: Some(zd),
                    screen_title,
                    thumbnail_rev,
                    image_bytes,
                    ..
                }) = self.zoom_target.as_mut()
                    && image_bytes.is_none()
                {
                    let rev = thumbnail_rev.as_deref().unwrap_or("");
                    let exact_thumb = format!("design_thumb:{zd}:{rev}");
                    let exact_zoom = format!("zoom:{zd}:{screen_title}:{rev}");
                    if key == exact_thumb || key == exact_zoom {
                        *image_bytes = Some(raw_bytes.clone());
                    }
                }
                self.media_overlay.store_raw_bytes(key, raw_bytes);
                self.media_overlay
                    .store_encoded_placement(cache_key, placement);
            }
            AsyncAction::MediaLoadFailed { generation, key } if generation == active_gen => {
                self.media_overlay.inflight.remove(&key);
            }
            _ => {}
        }
    }

    pub fn open_page(&mut self, id: &str) {
        self.state.active_page_id = Some(id.to_string());
        self.state.main_surface = MainSurface::PageReader;
        self.reader_ui.scroll = 0;
        self.reader_ui.comment_selected = 0;
        self.reader_ui.comment_input_mode = CommentInputMode::None;
        self.reader_ui.selected_link_idx = 0;

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            self.page_req_seq = self.page_req_seq.wrapping_add(1);
            let seq = self.page_req_seq;
            let tx = self.action_tx.clone();
            let page_id = id.to_string();
            tokio::spawn(async move {
                if let Ok(page) = client.page_read(&page_id).await {
                    let _ = tx.send(AsyncAction::PageDetailLoaded {
                        generation,
                        seq,
                        page: Box::new(page),
                    });
                }
            });
        }
    }

    pub fn open_design(&mut self, id: &str) {
        self.state.active_design_id = Some(id.to_string());
        self.state.active_design_screen_idx = 0;
        self.state.main_surface = MainSurface::DesignReader;
        self.reader_ui.scroll = 0;
        self.reader_ui.comment_selected = 0;
        self.reader_ui.comment_input_mode = CommentInputMode::None;

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            self.design_req_seq = self.design_req_seq.wrapping_add(1);
            let seq = self.design_req_seq;
            let tx = self.action_tx.clone();
            let design_id = id.to_string();
            tokio::spawn(async move {
                if let Ok(design) = client.design_read(&design_id).await {
                    let _ = tx.send(AsyncAction::DesignDetailLoaded {
                        generation,
                        seq,
                        design: Box::new(design),
                    });
                }
            });
        }
    }

    pub fn open_wiki(&mut self, path: Option<&str>) {
        self.state.main_surface = MainSurface::Wiki;
        if let Some(target) = path {
            self.wiki_ui.select_path(&self.state, target);
        }
        self.fetch_selected_wiki_node();
    }

    fn fetch_selected_wiki_node(&mut self) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let Some(entry) = self.wiki_ui.selected_entry(&self.state) else {
            return;
        };
        let path = entry.path.clone();
        let generation = client.current_generation();
        self.wiki_node_req_seq = self.wiki_node_req_seq.wrapping_add(1);
        let seq = self.wiki_node_req_seq;
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            if let Ok(node) = client.wiki_node(&path).await {
                let _ = tx.send(AsyncAction::WikiNodeLoaded {
                    generation,
                    seq,
                    node: Box::new(node),
                });
            }
        });
    }

    pub fn handle_term_event(&mut self, event: Event) {
        match event {
            Event::Key(key) => self.handle_key(key),
            Event::Mouse(mouse) => {
                if mouse.kind == MouseEventKind::Down(crossterm::event::MouseButton::Left) {
                    self.handle_click(mouse.column, mouse.row);
                } else if mouse.kind == MouseEventKind::ScrollUp {
                    self.scroll_active(2);
                } else if mouse.kind == MouseEventKind::ScrollDown {
                    self.scroll_active(-2);
                }
            }
            Event::Resize(_, _) => {}
            _ => {}
        }
    }

    fn scroll_active(&mut self, delta: isize) {
        match self.state.main_surface {
            MainSurface::Main => match self.state.main_view_mode {
                MainViewMode::Chat => {
                    if delta > 0 {
                        self.state.chat_scroll =
                            self.state.chat_scroll.saturating_add(delta as usize);
                    } else {
                        self.state.chat_scroll =
                            self.state.chat_scroll.saturating_sub((-delta) as usize);
                    }
                }
                MainViewMode::Ledger => {
                    self.ledger_manual_scroll = true;
                    let max_scroll = self
                        .last_layout
                        .as_ref()
                        .and_then(|l| l.main_layout.as_ref())
                        .map(|m| m.ledger_max_scroll);
                    if delta > 0 {
                        self.state.ledger_scroll =
                            self.state.ledger_scroll.saturating_sub(delta as usize);
                    } else {
                        let next = self.state.ledger_scroll.saturating_add((-delta) as usize);
                        self.state.ledger_scroll = match max_scroll {
                            Some(max) => next.min(max),
                            None => next,
                        };
                    }
                }
            },
            MainSurface::PageReader => {
                if delta > 0 {
                    self.reader_ui.scroll = self.reader_ui.scroll.saturating_sub(delta as usize);
                } else {
                    self.reader_ui.scroll = self.reader_ui.scroll.saturating_add((-delta) as usize);
                }
            }
            MainSurface::Wiki => {
                if delta > 0 {
                    self.wiki_ui.scroll = self.wiki_ui.scroll.saturating_sub(delta as usize);
                } else {
                    self.wiki_ui.scroll = self.wiki_ui.scroll.saturating_add((-delta) as usize);
                }
            }
            MainSurface::Settings => {
                if delta > 0 {
                    self.settings_scroll = self.settings_scroll.saturating_sub(delta as usize);
                } else {
                    self.settings_scroll = self.settings_scroll.saturating_add((-delta) as usize);
                }
            }
            _ => {}
        }
    }

    fn handle_click(&mut self, col: u16, row: u16) {
        let Some(layout) = self.last_layout.as_ref() else {
            return;
        };
        if let Some(ra) = layout.rail_area
            && col >= ra.x
            && col < ra.x + ra.width
        {
            if let Some(hit) = layout.rail_hits.iter().find(|h| h.y == row) {
                let action = if matches!(hit.action, RailHitAction::ToggleSort)
                    && col >= ra.x + ra.width.saturating_sub(6)
                {
                    RailHitAction::NewProject
                } else {
                    hit.action.clone()
                };
                self.narrow_drawer_open = false;
                self.dispatch_rail_action(action);
            }
            return;
        }
        if let Some(hit) = layout
            .wiki_hits
            .iter()
            .find(|h| h.rect.contains(ratatui::layout::Position::new(col, row)))
        {
            self.wiki_ui.selected = hit.row_index;
            if hit.is_folder {
                self.wiki_ui.toggle_selected_folder(&self.state);
            } else {
                self.wiki_ui.scroll = 0;
                self.fetch_selected_wiki_node();
            }
            return;
        }
        if let Some(ml) = layout.main_layout.as_ref()
            && let Some(toggle_rect) = ml.header_toggle_rect
            && toggle_rect.contains(ratatui::layout::Position::new(col, row))
        {
            self.toggle_chat_ledger();
        }
    }

    fn dispatch_rail_action(&mut self, action: RailHitAction) {
        match action {
            RailHitAction::MainAll => {
                self.state.focus_project(None);
            }
            RailHitAction::Library => {
                self.state.main_surface = MainSurface::Library;
            }
            RailHitAction::Wiki => {
                self.open_wiki(None);
            }
            RailHitAction::Settings => {
                self.state.main_surface = MainSurface::Settings;
            }
            RailHitAction::ToggleSort => {
                self.state.project_sort = self.state.project_sort.toggle();
            }
            RailHitAction::NewProject => {
                self.new_project_open = true;
                self.new_project_title.clear();
                self.new_project_delegated = false;
            }
            RailHitAction::FocusProject(id) => {
                let prev = self.state.focus_project(Some(id.clone()));
                if let (Some(prev_count), Some(client)) = (prev, self.client.clone()) {
                    let generation = client.current_generation();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        if let Err(err) = client.mark_topic_quiet_read(&id).await {
                            let _ = tx.send(AsyncAction::QuietReadFailed {
                                generation,
                                topic_id: id,
                                prev_count,
                                error: err.to_string(),
                            });
                        }
                    });
                }
            }
            RailHitAction::ToggleOlder => {
                self.state.older_projects_open = !self.state.older_projects_open;
            }
        }
    }

    pub fn toggle_chat_ledger(&mut self) {
        self.state.main_surface = MainSurface::Main;
        self.ledger_searching = false;
        self.ledger_manual_scroll = false;
        self.state.main_view_mode = match self.state.main_view_mode {
            MainViewMode::Chat => MainViewMode::Ledger,
            MainViewMode::Ledger => MainViewMode::Chat,
        };
    }

    fn cycle_active_project_keyboard(&mut self) {
        let active_ids: Vec<String> = self
            .state
            .topics
            .iter()
            .filter(|t| t.status != "dropped")
            .map(|t| t.id.clone())
            .collect();
        if active_ids.is_empty() {
            return;
        }
        let next = match self.state.topic_filter.as_deref() {
            None => Some(active_ids[0].clone()),
            Some(cur) => {
                let pos = active_ids.iter().position(|id| id == cur);
                match pos {
                    Some(i) if i + 1 < active_ids.len() => Some(active_ids[i + 1].clone()),
                    _ => None,
                }
            }
        };
        let prev = self.state.focus_project(next.clone());
        if let (Some(id), Some(prev_count), Some(client)) = (next, prev, self.client.clone()) {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Err(err) = client.mark_topic_quiet_read(&id).await {
                    let _ = tx.send(AsyncAction::QuietReadFailed {
                        generation,
                        topic_id: id,
                        prev_count,
                        error: err.to_string(),
                    });
                }
            });
        }
    }

    fn is_in_text_input(&self) -> bool {
        self.goal_editing
            || self.new_project_open
            || self.ledger_searching
            || self.library_ui.new_modal_open
            || self.library_ui.searching
            || self.reader_ui.comment_input_mode != CommentInputMode::None
            || self.wiki_ui.editing
            || self.wiki_ui.searching
    }

    pub fn handle_key(&mut self, key: KeyEvent) {
        // Global quit: Ctrl+Q always quits immediately; Ctrl+C interrupts an
        // active streaming turn first, then quits when idle or pressed twice.
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('q') {
            self.should_quit = true;
            return;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            if self.has_active_main_turn() {
                let now = std::time::Instant::now();
                let second_press = self
                    .last_ctrl_c_at
                    .is_some_and(|prev| now.duration_since(prev) <= Duration::from_secs(2));
                if second_press {
                    self.should_quit = true;
                } else {
                    self.last_ctrl_c_at = Some(now);
                    self.interrupt_active_turn(true);
                }
            } else {
                self.should_quit = true;
            }
            return;
        }
        self.last_ctrl_c_at = None;

        // Server switcher toggle works from every surface except active Wiki editing
        // (where Ctrl+S saves the wiki page). Opening the switcher closes Help/Zoom
        // so input dispatch and top-modal render precedence always agree.
        let wiki_edit_owns_ctrl_s = self.state.main_surface == MainSurface::Wiki
            && self.wiki_ui.editing
            && !self.server_switcher.open
            && self.zoom_target.is_none()
            && !self.help_open
            && !self.new_project_open
            && !self.goal_editing
            && !self.attention_open
            && !self.composer.model_picker_open
            && !self.composer.split_menu_open
            && !self.ledger_searching;
        if key.modifiers.contains(KeyModifiers::CONTROL)
            && key.code == KeyCode::Char('s')
            && !wiki_edit_owns_ctrl_s
        {
            if self.server_switcher.open {
                self.server_switcher.close();
            } else {
                self.zoom_target = None;
                self.help_open = false;
                self.server_switcher.open_on_active(&self.server_store);
            }
            return;
        }

        // Fullscreen zoom modal takes top priority (matches render Z-order)
        if let Some(target) = self.zoom_target.clone() {
            match key.code {
                KeyCode::Esc | KeyCode::Char('q') | KeyCode::Char('z') => {
                    self.zoom_target = None;
                }
                KeyCode::Char('o') if self.tg_available => {
                    self.pending_tg_launch = Some(target);
                }
                _ => {}
            }
            return;
        }

        // Server switcher renders above Help and other workspace modals
        if self.server_switcher.open {
            self.handle_server_switcher_key(key);
            return;
        }

        // Global modal overlays take precedence
        if self.help_open {
            if matches!(key.code, KeyCode::Esc | KeyCode::Enter | KeyCode::Char('?')) {
                self.help_open = false;
            }
            return;
        }

        if self.new_project_open {
            self.handle_new_project_key(key);
            return;
        }

        if self.goal_editing {
            self.handle_goal_edit_key(key);
            return;
        }

        if self.attention_open {
            self.handle_attention_key(key);
            return;
        }

        if self.composer.model_picker_open {
            self.handle_model_picker_key(key);
            return;
        }

        if self.composer.split_menu_open {
            self.handle_split_menu_key(key);
            return;
        }

        // Route active inline text editors/search bars BEFORE global Ctrl/Alt hotkeys so
        // editing never gets hijacked by Inbox/NewTab shortcuts.
        if self.is_in_text_input() {
            if self.ledger_searching {
                self.handle_ledger_search_key(key);
                return;
            }
            match self.state.main_surface {
                MainSurface::Library => {
                    self.handle_library_key(key);
                    return;
                }
                MainSurface::PageReader => {
                    self.handle_page_reader_key(key);
                    return;
                }
                MainSurface::DesignReader => {
                    self.handle_design_reader_key(key);
                    return;
                }
                MainSurface::Wiki => {
                    self.handle_wiki_key(key);
                    return;
                }
                _ => {}
            }
        }

        // Global surface & utility shortcuts
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            match key.code {
                KeyCode::Char('a') => {
                    self.attention_open = !self.attention_open;
                    if !self.attention_open {
                        self.secret_entry = None;
                        self.state.attention_error = None;
                    }
                    return;
                }
                KeyCode::Char('b') => {
                    let is_narrow = self
                        .last_layout
                        .as_ref()
                        .is_some_and(|l| l.workspace_width < 80);
                    if is_narrow {
                        self.narrow_drawer_open = !self.narrow_drawer_open;
                    } else {
                        self.rail_open = !self.rail_open;
                        self.narrow_drawer_open = false;
                    }
                    return;
                }
                KeyCode::Char('m') => {
                    self.composer.model_picker_open = !self.composer.model_picker_open;
                    if self.composer.model_picker_open {
                        self.sync_model_picker_selection();
                    }
                    return;
                }
                KeyCode::Char('n') => {
                    self.new_project_open = true;
                    self.new_project_title.clear();
                    self.new_project_delegated = false;
                    return;
                }
                KeyCode::Char('t') => {
                    self.library_ui.new_modal_open = false;
                    self.state.main_surface = MainSurface::NewTab;
                    self.new_tab_ui.query.clear();
                    self.new_tab_ui.selected = 0;
                    return;
                }
                KeyCode::Char('j') if self.state.main_surface == MainSurface::Main => {
                    self.composer.draft.push('\n');
                    return;
                }
                _ => {}
            }
        }

        if key.modifiers.contains(KeyModifiers::ALT) {
            match key.code {
                KeyCode::Char('t') => {
                    self.theme = self.theme.toggle();
                    return;
                }
                KeyCode::Char('1') => {
                    self.state.main_surface = MainSurface::Main;
                    return;
                }
                KeyCode::Char('2') => {
                    self.state.main_surface = MainSurface::Library;
                    return;
                }
                KeyCode::Char('3') => {
                    self.open_wiki(None);
                    return;
                }
                KeyCode::Char('4') => {
                    self.state.main_surface = MainSurface::Settings;
                    return;
                }
                KeyCode::Char('l') => {
                    self.toggle_chat_ledger();
                    return;
                }
                KeyCode::Char('f') if self.state.main_view_mode == MainViewMode::Ledger => {
                    self.state.ledger_filter = self.state.ledger_filter.next();
                    self.state.ledger_selected = 0;
                    return;
                }
                KeyCode::Char('s') => {
                    if self.state.main_view_mode == MainViewMode::Ledger {
                        self.ledger_searching = true;
                    } else {
                        self.state.project_sort = self.state.project_sort.toggle();
                    }
                    return;
                }
                KeyCode::Char('p') => {
                    self.cycle_active_project_keyboard();
                    return;
                }
                KeyCode::Char('d') => {
                    self.toggle_active_project_delegated();
                    return;
                }
                KeyCode::Char('c') => {
                    self.cycle_active_project_cadence();
                    return;
                }
                KeyCode::Char('b') => {
                    self.enable_monologue();
                    return;
                }
                KeyCode::Char('g') => {
                    if let Some(topic) = self.state.active_topic() {
                        self.goal_draft = topic.standing_bar.clone().unwrap_or_default();
                        self.goal_editing = true;
                    }
                    return;
                }
                KeyCode::Char('x') => {
                    self.send_first_queued_now();
                    return;
                }
                KeyCode::Char('k') => {
                    self.cancel_first_queued_item();
                    return;
                }
                KeyCode::Up if self.state.main_surface == MainSurface::Main => {
                    self.move_chat_quiet_selection(-1);
                    return;
                }
                KeyCode::Down if self.state.main_surface == MainSurface::Main => {
                    self.move_chat_quiet_selection(1);
                    return;
                }
                KeyCode::Char('e') if self.state.main_surface == MainSurface::Main => {
                    self.toggle_selected_quiet_update();
                    return;
                }
                KeyCode::Enter if self.state.main_surface == MainSurface::Main => {
                    self.submit_composer(true);
                    return;
                }
                _ => {}
            }
        }

        // Dispatch to active non-Main surfaces
        match self.state.main_surface {
            MainSurface::Library => {
                self.handle_library_key(key);
                return;
            }
            MainSurface::PageReader => {
                self.handle_page_reader_key(key);
                return;
            }
            MainSurface::DesignReader => {
                self.handle_design_reader_key(key);
                return;
            }
            MainSurface::Wiki => {
                self.handle_wiki_key(key);
                return;
            }
            MainSurface::NewTab => {
                self.handle_new_tab_key(key);
                return;
            }
            MainSurface::Settings => {
                if self.handle_extension_modal_key(key) {
                    return;
                }
                match key.code {
                    KeyCode::Esc => self.state.main_surface = MainSurface::Main,
                    KeyCode::Char('t') => self.theme = self.theme.toggle(),
                    KeyCode::Char('m') => {
                        self.composer.model_picker_open = true;
                        self.sync_model_picker_selection();
                    }
                    KeyCode::Char('j') if !self.state.extensions.is_empty() => {
                        self.ext_ui.selected_ext = (self.ext_ui.selected_ext + 1)
                            .min(self.state.extensions.len().saturating_sub(1));
                    }
                    KeyCode::Char('k') => {
                        self.ext_ui.selected_ext = self.ext_ui.selected_ext.saturating_sub(1);
                    }
                    KeyCode::Char('e') => {
                        if let Some(ext) = self.ext_ui.active_extension(&self.state).cloned()
                            && ext.is_user()
                        {
                            let next_enabled = !ext.is_enabled();
                            self.spawn_toggle_extension(ext.id, next_enabled);
                        }
                    }
                    KeyCode::Char('a') => {
                        if let Some(ext) = self.ext_ui.active_extension(&self.state) {
                            self.ext_ui.review_ext_id = Some(ext.id.clone());
                        }
                    }
                    KeyCode::Char('c') => {
                        if let Some(ext) = self.ext_ui.active_extension(&self.state).cloned()
                            && !ext.settings_fields().is_empty()
                        {
                            let existing = self.state.extension_settings_values.get(&ext.id);
                            self.ext_ui.settings_modal =
                                Some(ExtensionSettingsModalState::open(&ext, existing));
                        }
                    }
                    KeyCode::Char('o') => {
                        if let Some(ext) = self.ext_ui.active_extension(&self.state).cloned() {
                            if let Some(view_id) = ext.preferred_fallback_view_id() {
                                self.open_extension_view(ext.id.clone(), view_id.to_string());
                            } else {
                                self.state.notify(
                                    format!(
                                        "'{}' has no declarative views.",
                                        pf_core::sanitize_terminal_text(&ext.name)
                                    ),
                                    ToastLevel::Info,
                                );
                            }
                        }
                    }
                    KeyCode::Char('R') => {
                        self.spawn_reload_extensions();
                    }
                    KeyCode::Char('x') => {
                        if let Some(ext) = self.ext_ui.active_extension(&self.state)
                            && ext.is_user()
                        {
                            self.ext_ui.pending_delete_ext_id = Some(ext.id.clone());
                        }
                    }
                    KeyCode::Down | KeyCode::PageDown => {
                        self.settings_scroll = self.settings_scroll.saturating_add(2);
                    }
                    KeyCode::Up | KeyCode::PageUp => {
                        self.settings_scroll = self.settings_scroll.saturating_sub(2);
                    }
                    _ => {}
                }
                return;
            }
            MainSurface::ExtensionView => {
                if self.handle_extension_modal_key(key) {
                    return;
                }
                self.handle_extension_view_key(key);
                return;
            }
            MainSurface::Main => {}
        }

        // Ledger navigation when in Ledger mode and composer draft is empty
        if self.state.main_view_mode == MainViewMode::Ledger && self.composer.draft.is_empty() {
            let topic_filters = effective_topic_filters(&self.state);
            let base = build_main_ledger_tree_with_summaries(
                &self.state.threads,
                &self.state.ledger,
                &self.state.topics,
                topic_filters,
                &self.state.ledger_summaries,
                Some(now_unix_ms()),
            );
            let filtered =
                filter_main_ledger_tree(&base, self.state.ledger_filter, &self.state.ledger_query);
            match key.code {
                KeyCode::Down if !filtered.is_empty() => {
                    self.ledger_manual_scroll = false;
                    self.state.ledger_selected = (self.state.ledger_selected + 1) % filtered.len();
                    return;
                }
                KeyCode::Up if !filtered.is_empty() => {
                    self.ledger_manual_scroll = false;
                    self.state.ledger_selected = if self.state.ledger_selected == 0 {
                        filtered.len() - 1
                    } else {
                        self.state.ledger_selected - 1
                    };
                    return;
                }
                KeyCode::Enter if !filtered.is_empty() => {
                    self.ledger_manual_scroll = false;
                    let sel = self
                        .state
                        .ledger_selected
                        .min(filtered.len().saturating_sub(1));
                    let id = filtered[sel].id.clone();
                    if !self.state.expanded_ledger_ids.remove(&id) {
                        self.state.expanded_ledger_ids.insert(id);
                    }
                    return;
                }
                _ => {}
            }
        }

        // Slash autocomplete popup navigation
        let suggestions = self.composer.active_slash_suggestions(&self.state);
        if !suggestions.is_empty() {
            match key.code {
                KeyCode::Down => {
                    self.composer.slash_selected =
                        (self.composer.slash_selected + 1) % suggestions.len();
                    return;
                }
                KeyCode::Up => {
                    self.composer.slash_selected = if self.composer.slash_selected == 0 {
                        suggestions.len() - 1
                    } else {
                        self.composer.slash_selected - 1
                    };
                    return;
                }
                KeyCode::Tab | KeyCode::Enter => {
                    let sel = self
                        .composer
                        .slash_selected
                        .min(suggestions.len().saturating_sub(1));
                    let cmd = suggestions[sel].command.clone();
                    if cmd == "/new" {
                        self.composer.draft.clear();
                        self.reset_main_segment();
                    } else if cmd == "/ledger" {
                        self.composer.draft.clear();
                        self.toggle_chat_ledger();
                    } else if cmd == "/inbox" {
                        self.composer.draft.clear();
                        self.attention_open = true;
                    } else if cmd == "/projects" {
                        self.composer.draft.clear();
                        self.state.focus_project(None);
                    } else if cmd == "/model" {
                        self.composer.draft.clear();
                        self.composer.model_picker_open = true;
                        self.sync_model_picker_selection();
                    } else if cmd == "/help" {
                        self.composer.draft.clear();
                        self.help_open = true;
                    } else if cmd == "/servers" {
                        self.composer.draft.clear();
                        self.zoom_target = None;
                        self.help_open = false;
                        self.server_switcher.open_on_active(&self.server_store);
                    } else if let Some(ext_id) = suggestions[sel].extension_id.clone()
                        && let Some(cmd_name) = suggestions[sel].command_name.clone()
                    {
                        self.composer.draft.clear();
                        self.spawn_run_extension_command(ext_id, cmd_name);
                    } else {
                        self.composer.draft = format!("{cmd} ");
                    }
                    self.composer.slash_selected = 0;
                    return;
                }
                KeyCode::Esc => {
                    self.composer.slash_dismissed = true;
                    return;
                }
                _ => {}
            }
        }

        // Composer typing & navigation (ignore CONTROL/ALT modified chars!)
        match key.code {
            KeyCode::F(1) => self.help_open = true,
            KeyCode::F(2) => {
                self.composer.split_menu_open = !self.composer.split_menu_open;
                self.composer.split_menu_selected = usize::from(self.composer.send_mode_queue);
            }
            KeyCode::Enter => {
                if self.composer.draft.is_empty()
                    && self.state.main_view_mode == MainViewMode::Chat
                    && self.state.chat_selected.is_some()
                {
                    self.toggle_selected_quiet_update();
                } else {
                    self.submit_composer(self.composer.send_mode_queue);
                }
            }
            KeyCode::Backspace => {
                self.composer.draft.pop();
                self.composer.slash_dismissed = false;
            }
            KeyCode::PageUp => self.scroll_active(6),
            KeyCode::PageDown => self.scroll_active(-6),
            KeyCode::Esc => {
                if self.discuss_attached.is_none()
                    && !self.composer.split_menu_open
                    && !self.narrow_drawer_open
                    && self.has_active_main_turn()
                {
                    self.interrupt_active_turn(false);
                } else {
                    self.composer.split_menu_open = false;
                    self.narrow_drawer_open = false;
                    self.state.toast = None;
                    self.discuss_attached = None;
                }
            }
            _ => {
                if let Some(c) = is_plain_char(key) {
                    self.composer.draft.push(c);
                    self.composer.slash_dismissed = false;
                }
            }
        }
    }

    fn move_chat_quiet_selection(&mut self, dir: isize) {
        let expandable_indices: Vec<usize> = self
            .timeline
            .iter()
            .enumerate()
            .filter(|(_, it)| {
                matches!(
                    it.kind,
                    pf_core::TimelineItemKind::QuietUpdate
                        | pf_core::TimelineItemKind::ActivityGroup
                )
            })
            .map(|(i, _)| i)
            .collect();
        if expandable_indices.is_empty() {
            return;
        }
        let next = match self
            .state
            .chat_selected
            .and_then(|cur| expandable_indices.iter().position(|&i| i == cur))
        {
            None => expandable_indices[expandable_indices.len() - 1],
            Some(pos) => {
                let len = expandable_indices.len() as isize;
                let np = (pos as isize + dir).rem_euclid(len) as usize;
                expandable_indices[np]
            }
        };
        self.state.chat_selected = Some(next);
    }

    fn toggle_selected_quiet_update(&mut self) {
        let Some(idx) = self.state.chat_selected else {
            return;
        };
        let Some(item) = self.timeline.get(idx) else {
            return;
        };
        if item.kind == pf_core::TimelineItemKind::ActivityGroup {
            let next_expanded = match self.state.activity_drawer_overrides.get(&item.key).copied() {
                Some(true) => false,
                Some(false) => true,
                None => {
                    let preview_open =
                        !pf_core::activity_preview_indices(item, pf_core::format::now_unix_ms())
                            .is_empty();
                    !preview_open
                }
            };
            self.state
                .activity_drawer_overrides
                .insert(item.key.clone(), next_expanded);
            return;
        }
        if item.kind != pf_core::TimelineItemKind::QuietUpdate {
            return;
        }
        if !self.state.expanded_quiet_keys.remove(&item.key) {
            self.state.expanded_quiet_keys.insert(item.key.clone());
        }
    }

    fn handle_ledger_search_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc | KeyCode::Enter => {
                self.ledger_searching = false;
            }
            KeyCode::Backspace => {
                self.state.ledger_query.pop();
                self.state.ledger_selected = 0;
            }
            _ => {
                if let Some(c) = is_plain_char(key) {
                    self.state.ledger_query.push(c);
                    self.state.ledger_selected = 0;
                }
            }
        }
    }

    fn handle_library_key(&mut self, key: KeyEvent) {
        if self.library_ui.new_modal_open {
            match key.code {
                KeyCode::Esc => self.library_ui.new_modal_open = false,
                KeyCode::Tab => self.library_ui.new_modal_kind = 1 - self.library_ui.new_modal_kind,
                KeyCode::Backspace => {
                    self.library_ui.new_modal_title.pop();
                }
                KeyCode::Enter => {
                    let title = if self.library_ui.new_modal_title.trim().is_empty() {
                        if self.library_ui.new_modal_kind == 0 {
                            "Untitled page".to_string()
                        } else {
                            "Untitled design".to_string()
                        }
                    } else {
                        self.library_ui.new_modal_title.trim().to_string()
                    };
                    let is_page = self.library_ui.new_modal_kind == 0;
                    self.library_ui.new_modal_open = false;
                    self.library_ui.new_modal_title.clear();
                    self.create_artifact(is_page, title);
                }
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.library_ui.new_modal_title.push(c);
                    }
                }
            }
            return;
        }

        if self.library_ui.searching {
            match key.code {
                KeyCode::Esc | KeyCode::Enter => self.library_ui.searching = false,
                KeyCode::Backspace => {
                    self.library_ui.query.pop();
                    self.library_ui.selected = 0;
                    self.library_ui.scroll = 0;
                }
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.library_ui.query.push(c);
                        self.library_ui.selected = 0;
                        self.library_ui.scroll = 0;
                    }
                }
            }
            return;
        }

        let items = self.library_ui.items(&self.state);
        match key.code {
            KeyCode::Esc => self.state.main_surface = MainSurface::Main,
            KeyCode::Tab => {
                self.library_ui.kind_filter = self.library_ui.kind_filter.next();
                self.library_ui.selected = 0;
                self.library_ui.scroll = 0;
            }
            KeyCode::Char('1') => {
                self.library_ui.kind_filter = LibraryKindFilter::All;
                self.library_ui.selected = 0;
                self.library_ui.scroll = 0;
            }
            KeyCode::Char('2') => {
                self.library_ui.kind_filter = LibraryKindFilter::Pages;
                self.library_ui.selected = 0;
                self.library_ui.scroll = 0;
            }
            KeyCode::Char('3') => {
                self.library_ui.kind_filter = LibraryKindFilter::Designs;
                self.library_ui.selected = 0;
                self.library_ui.scroll = 0;
            }
            KeyCode::Char('v') => {
                self.library_ui.view_mode = self.library_ui.view_mode.toggle();
            }
            KeyCode::Char('p') => {
                self.library_ui.cycle_project_filter(&self.state);
            }
            KeyCode::Char('/') => {
                self.library_ui.searching = true;
            }
            KeyCode::Char('n') | KeyCode::Char('+') => {
                self.library_ui.new_modal_open = true;
                self.library_ui.new_modal_title.clear();
            }
            KeyCode::Down if !items.is_empty() => {
                self.library_ui.selected = (self.library_ui.selected + 1) % items.len();
                let vis_rows = 6usize;
                if self.library_ui.selected >= self.library_ui.scroll.saturating_add(vis_rows) {
                    self.library_ui.scroll = self
                        .library_ui
                        .selected
                        .saturating_add(1)
                        .saturating_sub(vis_rows);
                } else if self.library_ui.selected < self.library_ui.scroll {
                    self.library_ui.scroll = self.library_ui.selected;
                }
            }
            KeyCode::Up if !items.is_empty() => {
                self.library_ui.selected = if self.library_ui.selected == 0 {
                    items.len() - 1
                } else {
                    self.library_ui.selected - 1
                };
                if self.library_ui.selected < self.library_ui.scroll {
                    self.library_ui.scroll = self.library_ui.selected;
                }
            }
            KeyCode::Enter if !items.is_empty() => {
                let item = &items[self.library_ui.selected.min(items.len() - 1)];
                match item.kind {
                    ArtifactKind::Page => self.open_page(&item.id.clone()),
                    ArtifactKind::Design => self.open_design(&item.id.clone()),
                }
            }
            KeyCode::Char('z') if !items.is_empty() => {
                let item = &items[self.library_ui.selected.min(items.len() - 1)];
                if item.kind == ArtifactKind::Design {
                    let rev = (!item.thumbnail_rev.is_empty()).then(|| item.thumbnail_rev.clone());
                    let existing_bytes = self
                        .media_overlay
                        .get_raw_bytes(&format!("design_thumb:{}:{}", item.id, item.thumbnail_rev));
                    self.zoom_target = Some(ZoomTarget::DesignScreen {
                        title: item.title.clone(),
                        screen_title: "Preview".to_string(),
                        subtitle: item.excerpt.clone(),
                        design_id: Some(item.id.clone()),
                        thumbnail_rev: rev,
                        image_bytes: existing_bytes,
                        html_preview: None,
                    });
                }
            }
            _ => {}
        }
    }

    fn create_artifact(&mut self, is_page: bool, title: String) {
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if is_page {
                    let body = format!("# {title}\n\n");
                    match client.page_create(&title, &body, None).await {
                        Ok(page) => {
                            let _ = tx.send(AsyncAction::PageCreated {
                                generation,
                                page: Box::new(page),
                            });
                        }
                        Err(err) => {
                            let _ = tx.send(AsyncAction::Toast {
                                generation,
                                message: format!("Create page failed: {err}"),
                                level: ToastLevel::Error,
                            });
                        }
                    }
                } else {
                    match client.design_create(&title, None).await {
                        Ok(design) => {
                            let _ = tx.send(AsyncAction::DesignCreated {
                                generation,
                                design: Box::new(design),
                            });
                        }
                        Err(err) => {
                            let _ = tx.send(AsyncAction::Toast {
                                generation,
                                message: format!("Create design failed: {err}"),
                                level: ToastLevel::Error,
                            });
                        }
                    }
                }
            });
        } else if is_page {
            let id = format!("pg_local_{}", self.state.pages.len() + 1);
            let page = PageDetail {
                id: id.clone(),
                title: title.clone(),
                kind: "note".to_string(),
                status: "active".to_string(),
                body: format!("# {title}\n\n"),
                created_at: now_iso_utc(),
                updated_at: now_iso_utc(),
                ..PageDetail::default()
            };
            self.apply_async_action(AsyncAction::PageCreated {
                generation: self.active_generation(),
                page: Box::new(page),
            });
        } else {
            let id = format!("des_local_{}", self.state.designs.len() + 1);
            let design = DesignDetail {
                id: id.clone(),
                title,
                status: "active".to_string(),
                updated_at: now_iso_utc(),
                ..DesignDetail::default()
            };
            self.apply_async_action(AsyncAction::DesignCreated {
                generation: self.active_generation(),
                design: Box::new(design),
            });
        }
    }

    fn handle_page_reader_key(&mut self, key: KeyEvent) {
        if self.reader_ui.comment_input_mode != CommentInputMode::None {
            match key.code {
                KeyCode::Esc => {
                    self.reader_ui.comment_input_mode = CommentInputMode::None;
                    self.reader_ui.comment_draft.clear();
                }
                KeyCode::Backspace => {
                    self.reader_ui.comment_draft.pop();
                }
                KeyCode::Enter => {
                    let body = self.reader_ui.comment_draft.trim().to_string();
                    let mode = self.reader_ui.comment_input_mode;
                    let reply_target = self.reader_ui.reply_target_id.clone();
                    self.reader_ui.comment_input_mode = CommentInputMode::None;
                    self.reader_ui.comment_draft.clear();
                    if !body.is_empty()
                        && let Some(page_id) = self.state.active_page_id.clone()
                    {
                        self.submit_page_comment(page_id, body, mode, reply_target);
                    }
                }
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.reader_ui.comment_draft.push(c);
                    }
                }
            }
            return;
        }

        let comment_count = self
            .state
            .active_page_id
            .as_deref()
            .and_then(|id| self.state.page_details.get(id))
            .map(|p| p.comments.len())
            .unwrap_or(0);

        match key.code {
            KeyCode::Esc => self.state.main_surface = MainSurface::Library,
            KeyCode::Down | KeyCode::Char('j') => {
                if self.reader_ui.comments_open && comment_count > 0 {
                    self.reader_ui.comment_selected =
                        (self.reader_ui.comment_selected + 1).min(comment_count - 1);
                } else {
                    self.reader_ui.scroll = self.reader_ui.scroll.saturating_add(1);
                }
            }
            KeyCode::Up | KeyCode::Char('k') => {
                if self.reader_ui.comments_open {
                    self.reader_ui.comment_selected =
                        self.reader_ui.comment_selected.saturating_sub(1);
                } else {
                    self.reader_ui.scroll = self.reader_ui.scroll.saturating_sub(1);
                }
            }
            KeyCode::PageDown => {
                self.reader_ui.scroll = self.reader_ui.scroll.saturating_add(6);
            }
            KeyCode::PageUp => {
                self.reader_ui.scroll = self.reader_ui.scroll.saturating_sub(6);
            }
            KeyCode::Char('c') => {
                self.reader_ui.comments_open = !self.reader_ui.comments_open;
            }
            KeyCode::Char('a') => {
                self.reader_ui.comments_open = true;
                self.reader_ui.comment_input_mode = CommentInputMode::NewComment;
                self.reader_ui.comment_draft.clear();
            }
            KeyCode::Char('r') => {
                if let Some(pid) = self.state.active_page_id.as_deref()
                    && let Some(page) = self.state.page_details.get(pid)
                    && !page.comments.is_empty()
                {
                    let idx = self.reader_ui.comment_selected.min(page.comments.len() - 1);
                    self.reader_ui.reply_target_id = Some(page.comments[idx].id.clone());
                    self.reader_ui.comments_open = true;
                    self.reader_ui.comment_input_mode = CommentInputMode::Reply;
                    self.reader_ui.comment_draft.clear();
                }
            }
            KeyCode::Char('x') => self.resolve_selected_page_comment(),
            KeyCode::Char('S') => self.send_draft_reviews_async(),
            KeyCode::Char('o') => {
                if let Some(pid) = self.state.active_page_id.as_deref()
                    && let Some(page) = self.state.page_details.get(pid)
                {
                    let links = extract_inline_links(&page.body);
                    if !links.is_empty() {
                        let lnk = &links[self.reader_ui.selected_link_idx % links.len()];
                        self.reader_ui.selected_link_idx =
                            self.reader_ui.selected_link_idx.wrapping_add(1);
                        let id = lnk.id.clone();
                        match lnk.kind {
                            ArtifactKind::Page => self.open_page(&id),
                            ArtifactKind::Design => self.open_design(&id),
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_design_reader_key(&mut self, key: KeyEvent) {
        if self.reader_ui.comment_input_mode != CommentInputMode::None {
            match key.code {
                KeyCode::Esc => {
                    self.reader_ui.comment_input_mode = CommentInputMode::None;
                    self.reader_ui.comment_draft.clear();
                }
                KeyCode::Backspace => {
                    self.reader_ui.comment_draft.pop();
                }
                KeyCode::Enter => {
                    let body = self.reader_ui.comment_draft.trim().to_string();
                    let mode = self.reader_ui.comment_input_mode;
                    let reply_target = self.reader_ui.reply_target_id.clone();
                    self.reader_ui.comment_input_mode = CommentInputMode::None;
                    self.reader_ui.comment_draft.clear();
                    if !body.is_empty()
                        && let Some(design_id) = self.state.active_design_id.clone()
                    {
                        self.submit_design_comment(design_id, body, mode, reply_target);
                    }
                }
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.reader_ui.comment_draft.push(c);
                    }
                }
            }
            return;
        }

        let (screen_count, comment_count) = self
            .state
            .active_design_id
            .as_deref()
            .and_then(|id| self.state.design_details.get(id))
            .map(|d| (d.screens.len(), d.comments.len()))
            .unwrap_or((0, 0));

        match key.code {
            KeyCode::Esc => self.state.main_surface = MainSurface::Library,
            KeyCode::Down if screen_count > 0 && !self.reader_ui.comments_open => {
                self.state.active_design_screen_idx =
                    (self.state.active_design_screen_idx + 1) % screen_count;
            }
            KeyCode::Up if screen_count > 0 && !self.reader_ui.comments_open => {
                self.state.active_design_screen_idx = if self.state.active_design_screen_idx == 0 {
                    screen_count - 1
                } else {
                    self.state.active_design_screen_idx - 1
                };
            }
            KeyCode::Down if self.reader_ui.comments_open && comment_count > 0 => {
                self.reader_ui.comment_selected =
                    (self.reader_ui.comment_selected + 1).min(comment_count - 1);
            }
            KeyCode::Up if self.reader_ui.comments_open => {
                self.reader_ui.comment_selected = self.reader_ui.comment_selected.saturating_sub(1);
            }
            KeyCode::Char('z') | KeyCode::Enter => {
                if let Some(did) = self.state.active_design_id.as_deref()
                    && let Some(d) = self.state.design_details.get(did)
                {
                    let screen = d.screens.get(
                        self.state
                            .active_design_screen_idx
                            .min(d.screens.len().saturating_sub(1)),
                    );
                    let rev = d
                        .thumbnail_rev
                        .clone()
                        .filter(|r| !r.is_empty())
                        .or_else(|| (!d.rev.is_empty()).then(|| d.rev.clone()));
                    let existing_bytes = rev.as_deref().and_then(|r| {
                        self.media_overlay
                            .get_raw_bytes(&format!("design_thumb:{did}:{r}"))
                    });
                    self.zoom_target = Some(ZoomTarget::DesignScreen {
                        title: d.title.clone(),
                        screen_title: screen
                            .map(|s| s.title.clone())
                            .unwrap_or_else(|| "Preview".to_string()),
                        subtitle: screen
                            .and_then(|s| s.caption.clone())
                            .unwrap_or_else(|| d.notes.clone().unwrap_or_default()),
                        design_id: Some(d.id.clone()),
                        thumbnail_rev: rev,
                        image_bytes: existing_bytes,
                        html_preview: None,
                    });
                }
            }
            KeyCode::Char('c') => {
                self.reader_ui.comments_open = !self.reader_ui.comments_open;
            }
            KeyCode::Char('a') => {
                self.reader_ui.comments_open = true;
                self.reader_ui.comment_input_mode = CommentInputMode::NewComment;
                self.reader_ui.comment_draft.clear();
            }
            KeyCode::Char('r') => {
                if let Some(did) = self.state.active_design_id.as_deref()
                    && let Some(d) = self.state.design_details.get(did)
                    && !d.comments.is_empty()
                {
                    let idx = self.reader_ui.comment_selected.min(d.comments.len() - 1);
                    self.reader_ui.reply_target_id = Some(d.comments[idx].id.clone());
                    self.reader_ui.comments_open = true;
                    self.reader_ui.comment_input_mode = CommentInputMode::Reply;
                    self.reader_ui.comment_draft.clear();
                }
            }
            KeyCode::Char('x') => self.resolve_selected_design_comment(),
            KeyCode::Char('S') => self.send_draft_reviews_async(),
            _ => {}
        }
    }

    fn submit_page_comment(
        &mut self,
        page_id: String,
        body: String,
        mode: CommentInputMode,
        reply_target: Option<String>,
    ) {
        if mode == CommentInputMode::Reply
            && let Some(cid) = reply_target
        {
            self.local_reply_seq = self.local_reply_seq.wrapping_add(1);
            let reply_id = format!("rep_local_{}", self.local_reply_seq);
            if let Some(page) = self.state.page_details.get_mut(&page_id)
                && let Some(c) = page.comments.iter_mut().find(|c| c.id == cid)
            {
                c.replies.push(CommentReply {
                    id: reply_id.clone(),
                    author: "human".to_string(),
                    body: body.clone(),
                    created_at: now_iso_utc(),
                });
            }
            if let Some(client) = self.client.clone() {
                let generation = client.current_generation();
                let tx = self.action_tx.clone();
                tokio::spawn(async move {
                    if let Err(err) = client.page_comment_reply(&page_id, &cid, &body).await {
                        let _ = tx.send(AsyncAction::PageCommentReplyFailed {
                            generation,
                            page_id,
                            comment_id: cid,
                            reply_id,
                            error: err.to_string(),
                        });
                    }
                });
            }
            return;
        }

        let local_id = format!("draft_pg_{}", self.state.draft_review_notes.len() + 1);
        self.state.draft_review_notes.push(DraftReviewNote {
            id: local_id.clone(),
            artifact_kind: "page".to_string(),
            artifact_id: page_id.clone(),
            screen_id: None,
            comment_id: None,
            body: body.clone(),
            section_heading: None,
        });
        if let Some(page) = self.state.page_details.get_mut(&page_id) {
            page.comments.push(PageComment {
                id: local_id.clone(),
                page_id: page_id.clone(),
                body: body.clone(),
                author: "human".to_string(),
                status: "open".to_string(),
                state: Some("draft".to_string()),
                created_at: now_iso_utc(),
                ..PageComment::default()
            });
        }
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client
                    .page_comment_add(&page_id, &body, None, None, Some("draft"))
                    .await
                {
                    Ok(server_comment) => {
                        let _ = tx.send(AsyncAction::PageCommentAdded {
                            generation,
                            page_id,
                            local_id,
                            server_comment: Box::new(server_comment),
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::PageCommentAddFailed {
                            generation,
                            page_id,
                            local_id,
                            error: err.to_string(),
                        });
                    }
                }
            });
        }
    }

    fn resolve_selected_page_comment(&mut self) {
        let Some(page_id) = self.state.active_page_id.clone() else {
            return;
        };
        let Some(page) = self.state.page_details.get_mut(&page_id) else {
            return;
        };
        if page.comments.is_empty() {
            return;
        }
        let idx = self.reader_ui.comment_selected.min(page.comments.len() - 1);
        let cid = page.comments[idx].id.clone();
        let prev_status = page.comments[idx].status.clone();
        let prev_state = page.comments[idx].state.clone();
        page.comments[idx].status = "resolved".to_string();
        page.comments[idx].state = Some("resolved".to_string());

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Err(err) = client.page_comment_resolve(&page_id, &cid, None).await {
                    let _ = tx.send(AsyncAction::PageCommentResolveFailed {
                        generation,
                        page_id,
                        comment_id: cid,
                        prev_status,
                        prev_state,
                        error: err.to_string(),
                    });
                }
            });
        }
    }

    fn submit_design_comment(
        &mut self,
        design_id: String,
        body: String,
        mode: CommentInputMode,
        reply_target: Option<String>,
    ) {
        if mode == CommentInputMode::Reply
            && let Some(cid) = reply_target
        {
            self.local_reply_seq = self.local_reply_seq.wrapping_add(1);
            let reply_id = format!("rep_local_{}", self.local_reply_seq);
            if let Some(d) = self.state.design_details.get_mut(&design_id)
                && let Some(c) = d.comments.iter_mut().find(|c| c.id == cid)
            {
                c.replies.push(CommentReply {
                    id: reply_id.clone(),
                    author: "human".to_string(),
                    body: body.clone(),
                    created_at: now_iso_utc(),
                });
            }
            if let Some(client) = self.client.clone() {
                let generation = client.current_generation();
                let tx = self.action_tx.clone();
                tokio::spawn(async move {
                    if let Err(err) = client.design_comment_reply(&design_id, &cid, &body).await {
                        let _ = tx.send(AsyncAction::DesignCommentReplyFailed {
                            generation,
                            design_id,
                            comment_id: cid,
                            reply_id,
                            error: err.to_string(),
                        });
                    }
                });
            }
            return;
        }

        let screen_id = self
            .state
            .design_details
            .get(&design_id)
            .and_then(|d| d.screens.get(self.state.active_design_screen_idx))
            .map(|s| s.id.clone())
            .unwrap_or_default();
        let local_id = format!("draft_des_{}", self.state.draft_review_notes.len() + 1);
        self.state.draft_review_notes.push(DraftReviewNote {
            id: local_id.clone(),
            artifact_kind: "design".to_string(),
            artifact_id: design_id.clone(),
            screen_id: (!screen_id.is_empty()).then_some(screen_id.clone()),
            comment_id: None,
            body: body.clone(),
            section_heading: None,
        });
        if let Some(d) = self.state.design_details.get_mut(&design_id) {
            let pin = (d.comments.len() + 1) as u32;
            d.comments.push(DesignComment {
                id: local_id.clone(),
                design_id: design_id.clone(),
                screen_id: screen_id.clone(),
                body: body.clone(),
                pin,
                state: "draft".to_string(),
                author: "human".to_string(),
                created_at: now_iso_utc(),
                ..DesignComment::default()
            });
        }
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client
                    .design_comment_add(&design_id, &screen_id, &body, Some("draft"))
                    .await
                {
                    Ok(server_comment) => {
                        let _ = tx.send(AsyncAction::DesignCommentAdded {
                            generation,
                            design_id,
                            local_id,
                            server_comment: Box::new(server_comment),
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::DesignCommentAddFailed {
                            generation,
                            design_id,
                            local_id,
                            error: err.to_string(),
                        });
                    }
                }
            });
        }
    }

    fn resolve_selected_design_comment(&mut self) {
        let Some(design_id) = self.state.active_design_id.clone() else {
            return;
        };
        let Some(d) = self.state.design_details.get_mut(&design_id) else {
            return;
        };
        if d.comments.is_empty() {
            return;
        }
        let idx = self.reader_ui.comment_selected.min(d.comments.len() - 1);
        let cid = d.comments[idx].id.clone();
        let prev_state = d.comments[idx].state.clone();
        d.comments[idx].state = "resolved".to_string();

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Err(err) = client.design_comment_resolve(&design_id, &cid, None).await {
                    let _ = tx.send(AsyncAction::DesignCommentResolveFailed {
                        generation,
                        design_id,
                        comment_id: cid,
                        prev_state,
                        error: err.to_string(),
                    });
                }
            });
        }
    }

    /// Sends ONLY explicitly created server `commentIds` via `POST /api/v1/reviews/send`
    /// with `async: true`. Never omits `commentIds` (which would sweep unrelated drafts).
    /// Clears confirmed notes immediately and restores + notifies on failure.
    pub fn send_draft_reviews_async(&mut self) {
        if self.state.draft_review_notes.is_empty() || self.reader_ui.sending_reviews {
            return;
        }
        let (ready, pending): (Vec<DraftReviewNote>, Vec<DraftReviewNote>) = self
            .state
            .draft_review_notes
            .drain(..)
            .partition(|n| n.comment_id.is_some());
        self.state.draft_review_notes = pending;

        if ready.is_empty() {
            self.state.notify(
                "Waiting for comment save before sending review",
                ToastLevel::Info,
            );
            return;
        }

        let sent_n = ready.len() as u64;
        if let Some(client) = self.client.clone() {
            self.reader_ui.sending_reviews = true;
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                // Group explicit comment IDs by artifact so every item carries non-empty commentIds.
                let mut by_artifact: std::collections::HashMap<(String, String), Vec<String>> =
                    std::collections::HashMap::new();
                for n in &ready {
                    if let Some(cid) = n.comment_id.as_ref() {
                        by_artifact
                            .entry((n.artifact_kind.clone(), n.artifact_id.clone()))
                            .or_default()
                            .push(cid.clone());
                    }
                }
                let items: Vec<ReviewItemInput> = by_artifact
                    .into_iter()
                    .map(
                        |((artifact_kind, artifact_id), comment_ids)| ReviewItemInput {
                            artifact_kind,
                            artifact_id,
                            comment_ids,
                        },
                    )
                    .collect();
                let req = SendReviewRequest {
                    items,
                    target_thread_id: "main".to_string(),
                    is_async: true,
                };
                match client.send_review(req).await {
                    Ok(resp) if resp.ok || resp.sent_count > 0 => {
                        let _ = tx.send(AsyncAction::ReviewSent {
                            generation,
                            sent_count: resp.sent_count.max(sent_n),
                        });
                    }
                    Ok(_) => {
                        let _ = tx.send(AsyncAction::ReviewSendFailed {
                            generation,
                            restore_notes: ready,
                            error: "daemon confirmed no review comments".to_string(),
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::ReviewSendFailed {
                            generation,
                            restore_notes: ready,
                            error: err.to_string(),
                        });
                    }
                }
            });
        } else {
            self.state.notify(
                format!("Queued {sent_n} review note(s) asynchronously (demo)"),
                ToastLevel::Info,
            );
        }
    }

    fn handle_wiki_key(&mut self, key: KeyEvent) {
        if self.wiki_ui.editing {
            if self.wiki_ui.edit_reason_mode {
                match key.code {
                    KeyCode::Esc | KeyCode::Tab => self.wiki_ui.edit_reason_mode = false,
                    KeyCode::Backspace => {
                        self.wiki_ui.edit_reason.pop();
                    }
                    KeyCode::Enter => self.save_wiki_edit(),
                    _ => {
                        if let Some(c) = is_plain_char(key) {
                            self.wiki_ui.edit_reason.push(c);
                        }
                    }
                }
                return;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('s') {
                self.save_wiki_edit();
                return;
            }
            match key.code {
                KeyCode::Esc => {
                    self.wiki_ui.editing = false;
                    self.wiki_ui.edit_reason_mode = false;
                }
                KeyCode::Tab => self.wiki_ui.edit_reason_mode = true,
                KeyCode::Backspace => {
                    self.wiki_ui.edit_draft.pop();
                }
                KeyCode::Enter => self.wiki_ui.edit_draft.push('\n'),
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.wiki_ui.edit_draft.push(c);
                    }
                }
            }
            return;
        }

        if self.wiki_ui.searching {
            match key.code {
                KeyCode::Esc | KeyCode::Enter => self.wiki_ui.searching = false,
                KeyCode::Backspace => {
                    self.wiki_ui.query.pop();
                    if self.wiki_ui.query.trim().is_empty() {
                        self.wiki_ui.search_collapsed_folders.clear();
                    }
                    self.wiki_ui.selected = 0;
                }
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.wiki_ui.query.push(c);
                        self.wiki_ui.selected = 0;
                    }
                }
            }
            return;
        }

        let rows_len = self.wiki_ui.visible_rows(&self.state).len();
        match key.code {
            KeyCode::Esc => self.state.main_surface = MainSurface::Main,
            KeyCode::Char('/') => self.wiki_ui.searching = true,
            KeyCode::Down if rows_len > 0 => {
                self.wiki_ui.selected = (self.wiki_ui.selected + 1) % rows_len;
                self.wiki_ui.scroll = 0;
                self.fetch_selected_wiki_node();
            }
            KeyCode::Up if rows_len > 0 => {
                self.wiki_ui.selected = if self.wiki_ui.selected == 0 {
                    rows_len - 1
                } else {
                    self.wiki_ui.selected - 1
                };
                self.wiki_ui.scroll = 0;
                self.fetch_selected_wiki_node();
            }
            KeyCode::Enter | KeyCode::Char(' ') => {
                self.wiki_ui.toggle_selected_folder(&self.state);
            }
            KeyCode::Left => {
                if self.wiki_ui.collapse_or_parent(&self.state) {
                    self.fetch_selected_wiki_node();
                }
            }
            KeyCode::Right => {
                if self.wiki_ui.expand_or_enter_child(&self.state) {
                    self.fetch_selected_wiki_node();
                }
            }
            KeyCode::PageDown => self.wiki_ui.scroll = self.wiki_ui.scroll.saturating_add(6),
            KeyCode::PageUp => self.wiki_ui.scroll = self.wiki_ui.scroll.saturating_sub(6),
            KeyCode::Char('p') => self.wiki_ui.cull_expanded = !self.wiki_ui.cull_expanded,
            KeyCode::Char('[') => {
                let n = self
                    .state
                    .wiki_cull_batches
                    .iter()
                    .filter(|b| is_pending_cull_status(&b.status))
                    .count();
                if n > 1 {
                    let cur = self.wiki_ui.cull_selected.min(n - 1);
                    self.wiki_ui.cull_selected = if cur == 0 { n - 1 } else { cur - 1 };
                }
            }
            KeyCode::Char(']') => {
                let n = self
                    .state
                    .wiki_cull_batches
                    .iter()
                    .filter(|b| is_pending_cull_status(&b.status))
                    .count();
                if n > 1 {
                    let cur = self.wiki_ui.cull_selected.min(n - 1);
                    self.wiki_ui.cull_selected = (cur + 1) % n;
                }
            }
            KeyCode::Char('e') => {
                if let Some(entry) = self.wiki_ui.selected_entry(&self.state) {
                    let content = self
                        .state
                        .wiki_nodes
                        .get(&entry.path)
                        .map(|n| n.raw.clone())
                        .unwrap_or_default();
                    self.wiki_ui.edit_draft = content;
                    self.wiki_ui.edit_reason = "Edited in fk-rex".to_string();
                    self.wiki_ui.edit_reason_mode = false;
                    self.wiki_ui.editing = true;
                }
            }
            KeyCode::Char('A') => self.act_on_pending_cull(true),
            KeyCode::Char('X') => self.act_on_pending_cull(false),
            KeyCode::Char('u') => self.trigger_cull_audit(),
            _ => {}
        }
    }

    fn save_wiki_edit(&mut self) {
        let Some(entry) = self.wiki_ui.selected_entry(&self.state) else {
            return;
        };
        let path = entry.path.clone();
        let content = self.wiki_ui.edit_draft.clone();
        let reason = if self.wiki_ui.edit_reason.trim().is_empty() {
            "Edited in fk-rex".to_string()
        } else {
            self.wiki_ui.edit_reason.trim().to_string()
        };
        self.wiki_ui.editing = false;
        self.wiki_ui.edit_reason_mode = false;

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client.wiki_node_save(&path, &content, &reason).await {
                    Ok(node) => {
                        let _ = tx.send(AsyncAction::WikiNodeSaved {
                            generation,
                            node: Box::new(node),
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: format!("Wiki save failed: {err}"),
                            level: ToastLevel::Error,
                        });
                    }
                }
            });
        } else {
            let entry_node = self
                .state
                .wiki_nodes
                .entry(path.clone())
                .or_insert_with(|| WikiNodeResponse {
                    path,
                    ..WikiNodeResponse::default()
                });
            entry_node.raw = content;
            entry_node.body = None;
            self.state
                .notify(format!("Saved wiki node ({reason})"), ToastLevel::Info);
        }
    }

    fn act_on_pending_cull(&mut self, approve: bool) {
        let pending: Vec<(String, String)> = self
            .state
            .wiki_cull_batches
            .iter()
            .filter(|b| is_pending_cull_status(&b.status))
            .map(|b| (b.id.clone(), b.status.clone()))
            .collect();
        if pending.is_empty() {
            return;
        }
        let sel = self.wiki_ui.cull_selected.min(pending.len() - 1);
        let (batch_id, prev_status) = pending[sel].clone();
        if let Some(b) = self
            .state
            .wiki_cull_batches
            .iter_mut()
            .find(|b| b.id == batch_id)
        {
            b.status = if approve { "applied" } else { "dismissed" }.to_string();
        }
        let remaining = pending.len().saturating_sub(1);
        if remaining == 0 {
            self.wiki_ui.cull_selected = 0;
        } else {
            self.wiki_ui.cull_selected = sel.min(remaining - 1);
        }
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            self.cull_req_seq = self.cull_req_seq.wrapping_add(1);
            let cull_seq = self.cull_req_seq;
            self.wiki_tree_req_seq = self.wiki_tree_req_seq.wrapping_add(1);
            let tree_seq = self.wiki_tree_req_seq;
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client.wiki_cull_action(&batch_id, approve).await {
                    Ok(_) => {
                        if let Ok(cull) = client.wiki_cull().await {
                            let _ = tx.send(AsyncAction::WikiCullLoaded {
                                generation,
                                seq: cull_seq,
                                batches: cull.batches,
                            });
                        }
                        if approve && let Ok(wt) = client.wiki_tree(None).await {
                            let _ = tx.send(AsyncAction::WikiTreeLoaded {
                                generation,
                                seq: tree_seq,
                                entries: wt.entries,
                            });
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::WikiCullActionFailed {
                            generation,
                            batch_id,
                            prev_status,
                            error: err.to_string(),
                        });
                    }
                }
            });
        } else {
            self.state.notify(
                if approve {
                    "Approved wiki cull batch"
                } else {
                    "Rejected wiki cull batch"
                },
                ToastLevel::Info,
            );
        }
    }

    fn trigger_cull_audit(&mut self) {
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            self.cull_req_seq = self.cull_req_seq.wrapping_add(1);
            let cull_seq = self.cull_req_seq;
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client
                    .wiki_cull_trigger(Some("Triggered from fk-rex"))
                    .await
                {
                    Ok(_) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: "Wiki cull audit started".to_string(),
                            level: ToastLevel::Info,
                        });
                        if let Ok(cull) = client.wiki_cull().await {
                            let _ = tx.send(AsyncAction::WikiCullLoaded {
                                generation,
                                seq: cull_seq,
                                batches: cull.batches,
                            });
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: format!("Could not trigger cull audit: {err}"),
                            level: ToastLevel::Error,
                        });
                    }
                }
            });
        } else {
            self.state
                .notify("Wiki cull audit queued (demo)", ToastLevel::Info);
        }
    }

    fn handle_new_tab_key(&mut self, key: KeyEvent) {
        let entries = self.new_tab_ui.entries(&self.state, now_unix_ms());
        match key.code {
            KeyCode::Esc => self.state.main_surface = MainSurface::Main,
            KeyCode::Down if !entries.is_empty() => {
                self.new_tab_ui.selected = (self.new_tab_ui.selected + 1) % entries.len();
            }
            KeyCode::Up if !entries.is_empty() => {
                self.new_tab_ui.selected = if self.new_tab_ui.selected == 0 {
                    entries.len() - 1
                } else {
                    self.new_tab_ui.selected - 1
                };
            }
            KeyCode::Backspace => {
                self.new_tab_ui.query.pop();
                self.new_tab_ui.selected = 0;
            }
            KeyCode::Enter if !entries.is_empty() => {
                let act = entries[self.new_tab_ui.selected.min(entries.len() - 1)]
                    .action
                    .clone();
                match act {
                    NewTabAction::CreatePage => self.create_artifact(true, "Untitled page".into()),
                    NewTabAction::CreateDesign => {
                        self.create_artifact(false, "Untitled design".into())
                    }
                    NewTabAction::CreateProject => {
                        self.state.main_surface = MainSurface::Main;
                        self.new_project_open = true;
                        self.new_project_title.clear();
                        self.new_project_delegated = false;
                    }
                    NewTabAction::OpenUrl(url) => {
                        self.zoom_target = Some(ZoomTarget::HtmlEmbed {
                            title: url.clone(),
                            html: format!(
                                "Target URL: {url}\n\nOpen in browser or tg when available."
                            ),
                        });
                    }
                    NewTabAction::OpenProject(id) => {
                        self.state.focus_project(Some(id));
                    }
                    NewTabAction::OpenPage(id) => self.open_page(&id),
                    NewTabAction::OpenDesign(id) => self.open_design(&id),
                    NewTabAction::OpenWiki(path) => self.open_wiki(Some(&path)),
                }
            }
            _ => {
                if let Some(c) = is_plain_char(key) {
                    self.new_tab_ui.query.push(c);
                    self.new_tab_ui.selected = 0;
                }
            }
        }
    }

    /// Persists the shared `servers.json` atomically. Surfaces failures inline
    /// without dropping in-memory profiles.
    fn try_save_store(&self, store: &ServerStore) -> Result<(), String> {
        let Some(path) = self.servers_path.clone() else {
            return Err(
                "servers.json persistence is disabled (no servers path configured)".to_string(),
            );
        };
        servers::save_to(&path, store).map_err(|e| e.to_string())
    }

    fn persist_server_store(&mut self) -> Result<(), String> {
        let result = self.try_save_store(&self.server_store);
        match &result {
            Ok(()) => self.servers_error = None,
            Err(msg) => self.servers_error = Some(msg.clone()),
        }
        result
    }

    fn move_server_selection(&mut self, delta: isize) {
        let len = self.server_store.servers.len();
        if len == 0 {
            return;
        }
        let current = self.server_switcher.selected.min(len - 1);
        self.server_switcher.selected = if delta >= 0 {
            (current + 1) % len
        } else {
            (current + len - 1) % len
        };
    }

    fn handle_server_switcher_key(&mut self, key: KeyEvent) {
        match self.server_switcher.mode.clone() {
            ServerFormMode::List => match key.code {
                KeyCode::Esc => self.server_switcher.close(),
                KeyCode::Down | KeyCode::Char('j') => self.move_server_selection(1),
                KeyCode::Up | KeyCode::Char('k') => self.move_server_selection(-1),
                KeyCode::Enter => {
                    let selected = self.server_switcher.selected;
                    if let Some(profile) = self.server_store.servers.get(selected).cloned() {
                        let is_active = match self.server_store.resolved_token(&profile) {
                            Ok(target_token) => {
                                self.server_store
                                    .active_profile()
                                    .is_some_and(|p| p.id == profile.id)
                                    && self.client.as_ref().is_none_or(|c| {
                                        c.base_url() == profile.normalized_url()
                                            && c.token() == target_token.as_deref()
                                    })
                            }
                            Err(_) => false,
                        };
                        if is_active {
                            self.server_switcher.close();
                        } else {
                            self.begin_server_switch(profile);
                        }
                    } else {
                        self.server_switcher.close();
                    }
                }
                KeyCode::Char('a') => self.server_switcher.begin_add(),
                KeyCode::Char('d') | KeyCode::Char('x') => {
                    if self.server_store.servers.len() <= 1 {
                        self.server_switcher.status = Some(
                            "Keep at least one server (use --url for a one-off daemon)".to_string(),
                        );
                    } else if let Some(profile) =
                        self.server_store.servers.get(self.server_switcher.selected)
                    {
                        self.server_switcher.begin_remove(profile.id.clone());
                    }
                }
                _ => {}
            },
            ServerFormMode::Add => match key.code {
                KeyCode::Esc => {
                    self.server_switcher.mode = ServerFormMode::List;
                    self.server_switcher.status = None;
                }
                KeyCode::Tab | KeyCode::Down => self.server_switcher.field_next(),
                KeyCode::BackTab | KeyCode::Up => self.server_switcher.field_prev(),
                KeyCode::Backspace => self.server_switcher.field_backspace(),
                KeyCode::Enter => self.submit_new_server(),
                _ => {
                    if let Some(c) = is_plain_char(key) {
                        self.server_switcher.field_push(c);
                    }
                }
            },
            ServerFormMode::ConfirmRemove => match key.code {
                KeyCode::Char('y') | KeyCode::Char('Y') => self.confirm_remove_server(),
                KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => {
                    self.server_switcher.mode = ServerFormMode::List;
                    self.server_switcher.target = None;
                    self.server_switcher.status = None;
                }
                _ => {}
            },
        }
    }

    fn submit_new_server(&mut self) {
        let name = self.server_switcher.name.trim().to_string();
        let url = self.server_switcher.url.trim().to_string();
        if name.is_empty() || url.is_empty() {
            self.server_switcher.status = Some("Name and URL are required".to_string());
            return;
        }
        let normalized =
            match servers::validate_server_url(&url, std::path::Path::new("servers.json")) {
                Ok(normalized) => normalized,
                Err(servers::ServersError::Corrupt { message, .. }) => {
                    self.server_switcher.status = Some(message);
                    return;
                }
                Err(err) => {
                    self.server_switcher.status = Some(err.to_string());
                    return;
                }
            };
        if self.server_store.find(&name).is_some() {
            self.server_switcher.status =
                Some("A server with that name already exists".to_string());
            return;
        }
        if self
            .server_store
            .servers
            .iter()
            .any(|p| p.normalized_url() == normalized)
        {
            self.server_switcher.status = Some("That URL is already saved".to_string());
            return;
        }
        let Some(servers_path) = self.servers_path.clone() else {
            self.server_switcher.status = Some(
                "Not saved: servers.json persistence is disabled (no servers path configured)"
                    .to_string(),
            );
            return;
        };
        let id = self.server_store.next_generated_id();
        let token = self.server_switcher.token.trim();
        let written_token_file = if token.is_empty() {
            None
        } else {
            match servers::write_profile_token_file(&servers_path, &id, token) {
                Ok(path) => Some(path),
                Err(err) => {
                    self.server_switcher.status = Some(format!("Not saved: {err}"));
                    return;
                }
            }
        };
        let profile = ServerProfile {
            id,
            name,
            url: normalized,
            token_file: written_token_file
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            ..Default::default()
        };
        self.server_store.upsert(profile.clone());
        if let Err(err) = self.persist_server_store() {
            self.server_store.remove(&profile.id);
            if let Some(ref path) = written_token_file {
                let _ = std::fs::remove_file(path);
            }
            self.server_switcher.status = Some(format!("Not saved: {err}"));
            return;
        }
        self.server_switcher.selected = self.server_store.find_index(&profile.id).unwrap_or(0);
        self.server_switcher.mode = ServerFormMode::List;
        self.server_switcher.token.clear();
        self.server_switcher.status = Some(format!("Saved {}", profile.display_name()));
    }

    fn confirm_remove_server(&mut self) {
        let Some(target) = self.server_switcher.target.clone() else {
            return;
        };
        let mut candidate = self.server_store.clone();
        let Some(removed) = candidate.remove(&target) else {
            self.server_switcher.mode = ServerFormMode::List;
            self.server_switcher.target = None;
            return;
        };
        let was_active = self
            .server_store
            .active_profile()
            .is_some_and(|p| p.id == removed.id);
        let promoted = if was_active {
            candidate.active_profile().cloned()
        } else {
            None
        };
        // Validate the promoted profile before mutating disk/memory so removing
        // the active profile never leaves the UI claiming B is active while
        // talking to A.
        let prepared_client = if let Some(ref next) = promoted {
            let token = match candidate.resolved_token(next) {
                Ok(token) => token,
                Err(err) => {
                    let msg = format!(
                        "Not removed: cannot read token for {}: {err}",
                        next.display_name()
                    );
                    self.server_switcher.status = Some(msg.clone());
                    self.state.notify(msg, ToastLevel::Error);
                    return;
                }
            };
            match FkdClient::new(next.normalized_url(), token) {
                Ok(client) => Some(client),
                Err(_) => {
                    let msg = format!(
                        "Not removed: {} URL must be an http(s) address",
                        next.display_name()
                    );
                    self.server_switcher.status = Some(msg.clone());
                    self.state.notify(msg, ToastLevel::Error);
                    return;
                }
            }
        } else {
            None
        };

        if let Err(err) = self.try_save_store(&candidate) {
            self.server_switcher.status = Some(format!("Not removed: {err}"));
            return;
        }
        self.servers_error = None;
        self.server_store = candidate;

        if let (Some(next), Some(client)) = (promoted, prepared_client) {
            let prefix = format!("Removed {}", removed.display_name());
            self.apply_server_switch(next, client, false, Some(&prefix));
        } else {
            self.server_switcher.mode = ServerFormMode::List;
            self.server_switcher.target = None;
            self.server_switcher.selected = self
                .server_store
                .active_index()
                .unwrap_or(0)
                .min(self.server_store.servers.len().saturating_sub(1));
            self.server_switcher.status = Some(if was_active {
                format!("Removed {target} (active profile cleared)")
            } else {
                format!("Removed {target}")
            });
        }
    }

    fn handle_new_project_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc => self.new_project_open = false,
            KeyCode::Tab => self.new_project_delegated = !self.new_project_delegated,
            KeyCode::Backspace => {
                self.new_project_title.pop();
            }
            KeyCode::Enter => {
                let title = self.new_project_title.trim().to_string();
                if title.is_empty() {
                    return;
                }
                let ownership_mode = if self.new_project_delegated {
                    OwnershipMode::Delegated
                } else {
                    OwnershipMode::Pairing
                };
                self.new_project_open = false;
                if let Some(client) = self.client.clone() {
                    let generation = client.current_generation();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        match client
                            .create_topic(&CreateTopicRequest {
                                title,
                                ownership_mode,
                                ..CreateTopicRequest::default()
                            })
                            .await
                        {
                            Ok(topic) => {
                                let _ = tx.send(AsyncAction::TopicUpserted {
                                    generation,
                                    topic: Box::new(topic),
                                });
                            }
                            Err(err) => {
                                let _ = tx.send(AsyncAction::Toast {
                                    generation,
                                    message: format!("Could not create project: {err}"),
                                    level: ToastLevel::Error,
                                });
                            }
                        }
                    });
                } else {
                    let id = format!("top_local_{}", self.state.topics.len() + 1);
                    self.state.upsert_topic(pf_core::Topic {
                        id,
                        title,
                        status: "active".to_string(),
                        ownership_mode: Some(ownership_mode),
                        summary: "Created locally in demo mode".to_string(),
                        ..pf_core::Topic::default()
                    });
                }
            }
            _ => {
                if let Some(c) = is_plain_char(key) {
                    self.new_project_title.push(c);
                }
            }
        }
    }

    fn bump_topic_field_seq(&mut self, topic_id: &str, field: TopicPatchField) -> u64 {
        self.next_topic_mutation_seq = self.next_topic_mutation_seq.wrapping_add(1);
        let seq = self.next_topic_mutation_seq;
        self.topic_field_seq
            .insert((topic_id.to_string(), field), seq);
        seq
    }

    fn is_latest_topic_field_seq(&self, topic_id: &str, field: TopicPatchField, seq: u64) -> bool {
        self.topic_field_seq
            .get(&(topic_id.to_string(), field))
            .copied()
            == Some(seq)
    }

    fn bump_monologue_enabled_seq(&mut self) -> u64 {
        self.monologue_enabled_seq = self.monologue_enabled_seq.wrapping_add(1);
        self.monologue_enabled_seq
    }

    fn apply_monologue_enabled_if_latest(&mut self, mono_seq: u64, enabled: Option<bool>) {
        if mono_seq < self.applied_monologue_enabled_seq {
            return;
        }
        if let Some(val) = enabled {
            self.applied_monologue_enabled_seq = mono_seq;
            self.state.monologue_enabled = Some(val);
        }
    }

    fn handle_goal_edit_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc => self.goal_editing = false,
            KeyCode::Backspace => {
                self.goal_draft.pop();
            }
            KeyCode::Enter => {
                let clean = self.goal_draft.trim().to_string();
                self.goal_editing = false;
                if let Some(topic_id) = self.state.active_topic().map(|t| t.id.clone()) {
                    let next_goal = (!clean.is_empty()).then_some(clean);
                    let prev_goal = self
                        .state
                        .topics
                        .iter()
                        .find(|t| t.id == topic_id)
                        .map(|t| t.standing_bar.clone());
                    let seq = self.bump_topic_field_seq(&topic_id, TopicPatchField::StandingBar);
                    let mono_seq = self.bump_monologue_enabled_seq();
                    if let Some(t) = self.state.topics.iter_mut().find(|t| t.id == topic_id) {
                        t.standing_bar = next_goal.clone();
                    }
                    if let Some(client) = self.client.clone() {
                        let generation = client.current_generation();
                        let tx = self.action_tx.clone();
                        tokio::spawn(async move {
                            let patch = TopicPatch {
                                standing_bar: Some(next_goal),
                                ..TopicPatch::default()
                            };
                            match client.patch_topic_envelope(&topic_id, &patch).await {
                                Ok(env) => {
                                    let _ = tx.send(AsyncAction::TopicPatched {
                                        generation,
                                        topic_id,
                                        field: TopicPatchField::StandingBar,
                                        seq,
                                        mono_seq,
                                        topic: Box::new(env.topic),
                                        monologue_enabled: env.monologue_enabled,
                                    });
                                }
                                Err(err) => {
                                    let _ = tx.send(AsyncAction::TopicPatchFailed {
                                        generation,
                                        topic_id,
                                        field: TopicPatchField::StandingBar,
                                        seq,
                                        prev_ownership_mode: None,
                                        prev_standing_bar: prev_goal,
                                        prev_check_interval_minutes: None,
                                        error: format!("Could not update goal: {err}"),
                                    });
                                }
                            }
                        });
                    }
                }
            }
            _ => {
                if let Some(c) = is_plain_char(key) {
                    self.goal_draft.push(c);
                }
            }
        }
    }

    fn toggle_active_project_delegated(&mut self) {
        let Some((id, prev_mode, next_mode)) = self.state.active_topic().map(|t| {
            let cur = t.ownership_mode.unwrap_or(OwnershipMode::Pairing);
            (t.id.clone(), cur, cur.toggle())
        }) else {
            return;
        };
        let seq = self.bump_topic_field_seq(&id, TopicPatchField::OwnershipMode);
        let mono_seq = self.bump_monologue_enabled_seq();
        if let Some(t) = self.state.topics.iter_mut().find(|t| t.id == id) {
            t.ownership_mode = Some(next_mode);
        }
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                let patch = TopicPatch {
                    ownership_mode: Some(next_mode),
                    ..TopicPatch::default()
                };
                match client.patch_topic_envelope(&id, &patch).await {
                    Ok(env) => {
                        let enabled = env.monologue_enabled;
                        let _ = tx.send(AsyncAction::TopicPatched {
                            generation,
                            topic_id: id,
                            field: TopicPatchField::OwnershipMode,
                            seq,
                            mono_seq,
                            topic: Box::new(env.topic),
                            monologue_enabled: enabled,
                        });
                        if next_mode == OwnershipMode::Delegated && enabled == Some(false) {
                            let _ = tx.send(AsyncAction::Toast {
                                generation,
                                message:
                                    "Monologue paused — press Alt+B to enable automatic checks"
                                        .to_string(),
                                level: ToastLevel::Info,
                            });
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::TopicPatchFailed {
                            generation,
                            topic_id: id,
                            field: TopicPatchField::OwnershipMode,
                            seq,
                            prev_ownership_mode: Some(prev_mode),
                            prev_standing_bar: None,
                            prev_check_interval_minutes: None,
                            error: format!("Could not toggle delegated mode: {err}"),
                        });
                    }
                }
            });
        }
    }

    fn cycle_active_project_cadence(&mut self) {
        const CADENCES: [i32; 5] = [60, 180, 360, 720, 1440];
        let Some((id, prev_interval, next_interval)) = self.state.active_topic().and_then(|t| {
            if t.ownership_mode != Some(OwnershipMode::Delegated) {
                return None;
            }
            let cur = t.check_interval_minutes.unwrap_or(360);
            let idx = CADENCES.iter().position(|&c| c == cur).unwrap_or(2);
            let next = CADENCES[(idx + 1) % CADENCES.len()];
            Some((t.id.clone(), t.check_interval_minutes, next))
        }) else {
            return;
        };
        let seq = self.bump_topic_field_seq(&id, TopicPatchField::CheckIntervalMinutes);
        let mono_seq = self.bump_monologue_enabled_seq();
        if let Some(t) = self.state.topics.iter_mut().find(|t| t.id == id) {
            t.check_interval_minutes = Some(next_interval);
        }
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                let patch = TopicPatch {
                    check_interval_minutes: Some(Some(next_interval)),
                    ..TopicPatch::default()
                };
                match client.patch_topic_envelope(&id, &patch).await {
                    Ok(env) => {
                        let _ = tx.send(AsyncAction::TopicPatched {
                            generation,
                            topic_id: id,
                            field: TopicPatchField::CheckIntervalMinutes,
                            seq,
                            mono_seq,
                            topic: Box::new(env.topic),
                            monologue_enabled: env.monologue_enabled,
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::TopicPatchFailed {
                            generation,
                            topic_id: id,
                            field: TopicPatchField::CheckIntervalMinutes,
                            seq,
                            prev_ownership_mode: None,
                            prev_standing_bar: None,
                            prev_check_interval_minutes: Some(prev_interval),
                            error: format!("Could not update cadence: {err}"),
                        });
                    }
                }
            });
        }
    }

    fn enable_monologue(&mut self) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = client.current_generation();
        let mono_seq = self.bump_monologue_enabled_seq();
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            let patch = serde_json::json!({
                "extensions": { "monologue": { "enabled": true } }
            });
            match client.patch_settings(&patch).await {
                Ok(_) => {
                    let _ = tx.send(AsyncAction::MonologueEnabledUpdated {
                        generation,
                        mono_seq,
                        enabled: Some(true),
                    });
                    let _ = tx.send(AsyncAction::Toast {
                        generation,
                        message: "Background Monologue enabled".to_string(),
                        level: ToastLevel::Info,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::Toast {
                        generation,
                        message: format!("Could not enable Monologue: {err}"),
                        level: ToastLevel::Error,
                    });
                }
            }
        });
    }

    fn refresh_attention(&self) {
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Ok(snap) = client.list_attention().await {
                    let _ = tx.send(AsyncAction::AttentionLoaded {
                        generation,
                        items: snap.items,
                    });
                }
            });
        }
    }
    fn handle_attention_key(&mut self, key: KeyEvent) {
        // Ctrl+A while open = toggle-close (never an approval shortcut).
        if key.code == KeyCode::Char('a') && key.modifiers.contains(KeyModifiers::CONTROL) {
            self.attention_open = false;
            self.secret_entry = None;
            self.state.attention_error = None;
            return;
        }
        if self.secret_entry.is_some() {
            match key.code {
                KeyCode::Esc => {
                    self.secret_entry = None;
                    self.state.attention_error = None;
                }
                KeyCode::Enter => {
                    let Some((pinned_id, value)) = self.secret_entry.as_ref().cloned() else {
                        return;
                    };
                    if self.state.attention_pending.contains(&pinned_id) {
                        return;
                    }
                    if value.is_empty() {
                        self.state.attention_error = Some("Secret value required.".to_string());
                        return;
                    }
                    self.secret_entry = None;
                    self.state.attention_error = None;
                    // Verify pinned id still open + Secret by id, never by index.
                    let still = self
                        .state
                        .open_attention_items()
                        .into_iter()
                        .find(|i| i.id == pinned_id)
                        .filter(|i| i.kind == pf_core::AttentionKind::Secret);
                    if still.is_none() {
                        let msg = "Secret item no longer open; not sent.".to_string();
                        self.state.attention_error = Some(msg.clone());
                        self.state.notify(msg, ToastLevel::Error);
                        return;
                    }
                    if let Some(client) = self.client.clone() {
                        self.state.mark_attention_pending(&pinned_id);
                        self.attention_open = false;
                        let generation = client.current_generation();
                        let tx = self.action_tx.clone();
                        tokio::spawn(async move {
                            match client.submit_secret(&pinned_id, &value).await {
                                Ok(item) => {
                                    let _ = tx.send(AsyncAction::AttentionResolved {
                                        generation,
                                        item: Box::new(item),
                                    });
                                }
                                Err(err) => {
                                    let _ = tx.send(AsyncAction::AttentionFailed {
                                        generation,
                                        id: pinned_id,
                                        error: err.to_string(),
                                    });
                                }
                            }
                        });
                    } else {
                        self.attention_open = false;
                        self.state.notify(
                            "Offline: connect to a daemon to submit secrets.".to_string(),
                            ToastLevel::Info,
                        );
                    }
                }
                KeyCode::Backspace => {
                    if let Some((_, b)) = self.secret_entry.as_mut() {
                        b.pop();
                    }
                }
                KeyCode::Char(c) if key.modifiers.is_empty() => {
                    if let Some((_, b)) = self.secret_entry.as_mut() {
                        b.push(c);
                    }
                }
                _ => {}
            }
            return;
        }
        let items = self.state.open_attention_items();
        let sel = if items.is_empty() {
            0
        } else {
            self.attention_selected.min(items.len() - 1)
        };
        let plain = key.modifiers.is_empty();
        match key.code {
            KeyCode::Esc => {
                self.attention_open = false;
                self.secret_entry = None;
                self.state.attention_error = None;
            }
            KeyCode::Down if !items.is_empty() => {
                self.attention_selected = (sel + 1) % items.len();
            }
            KeyCode::Up if !items.is_empty() => {
                self.attention_selected = sel.checked_sub(1).unwrap_or(items.len() - 1);
            }
            KeyCode::Char('d') if plain && !items.is_empty() => {
                let it = items[sel].clone();
                self.discuss_attached = Some(it.id);
                self.state.attention_error = None;
                self.attention_open = false;
            }
            // ack for non-blocking notices; cancel/dismiss for secret and decision prompts.
            // Approvals remain fail-closed (explicit allow/session/deny only).
            KeyCode::Char('x')
                if plain
                    && items.get(sel).is_some_and(|i| {
                        (i.kind == pf_core::AttentionKind::Notice && !i.blocking)
                            || matches!(
                                i.kind,
                                pf_core::AttentionKind::Secret | pf_core::AttentionKind::Decision
                            )
                    }) =>
            {
                let it = items[sel].clone();
                if self.state.attention_pending.contains(&it.id) {
                    return;
                }
                self.state.attention_error = None;
                let use_cancel = matches!(
                    it.kind,
                    pf_core::AttentionKind::Secret | pf_core::AttentionKind::Decision
                );
                if let Some(client) = self.client.clone() {
                    self.state.mark_attention_pending(&it.id);
                    let generation = client.current_generation();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        let result = if use_cancel {
                            client.cancel_attention(&it.id, None).await.and_then(|item| {
                                if item.id != it.id
                                    || item.status != pf_core::AttentionStatus::Cancelled
                                {
                                    return Err(pf_client::ClientError::Invalid(format!(
                                        "unexpected cancel response for {}: got id={}, status={:?}",
                                        it.id, item.id, item.status
                                    )));
                                }
                                Ok(item)
                            })
                        } else {
                            client.dismiss_attention(&it.id).await
                        };
                        match result {
                            Ok(item) => {
                                let _ = tx.send(AsyncAction::AttentionResolved {
                                    generation,
                                    item: Box::new(item),
                                });
                            }
                            Err(err) => {
                                let _ = tx.send(AsyncAction::AttentionFailed {
                                    generation,
                                    id: it.id,
                                    error: err.to_string(),
                                });
                            }
                        }
                    });
                } else {
                    self.state.notify(
                        if use_cancel {
                            "Offline: connect to a daemon to cancel attention items."
                        } else {
                            "Offline: connect to a daemon to dismiss notices."
                        }
                        .to_string(),
                        ToastLevel::Info,
                    );
                }
            }
            // Execute backend `item.action` via POST /api/v1/attention/:id/action
            KeyCode::Enter
                if plain
                    && items
                        .get(sel)
                        .is_some_and(crate::ui::attention::can_trigger_action) =>
            {
                let it = items[sel].clone();
                if self.state.attention_pending.contains(&it.id) {
                    return;
                }
                self.state.attention_error = None;
                if let Some(client) = self.client.clone() {
                    self.state.mark_attention_pending(&it.id);
                    let generation = client.current_generation();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        match client.post_attention_action(&it.id).await {
                            Ok(item) => {
                                let _ = tx.send(AsyncAction::AttentionResolved {
                                    generation,
                                    item: Box::new(item),
                                });
                            }
                            Err(err) => {
                                let _ = tx.send(AsyncAction::AttentionFailed {
                                    generation,
                                    id: it.id,
                                    error: err.to_string(),
                                });
                            }
                        }
                    });
                } else {
                    self.state.notify(
                        "Offline: connect to a daemon to run attention actions.".to_string(),
                        ToastLevel::Info,
                    );
                }
            }
            KeyCode::Char('s')
                if plain
                    && items
                        .get(sel)
                        .is_some_and(|i| i.kind == pf_core::AttentionKind::Secret) =>
            {
                let id = items[sel].id.clone();
                if self.state.attention_pending.contains(&id) {
                    return;
                }
                self.state.attention_error = None;
                self.secret_entry = Some((id, String::new()));
            }
            KeyCode::Char(c @ ('a' | 'n' | 'S' | 'e'))
                if (plain || (c == 'S' && key.modifiers == KeyModifiers::SHIFT))
                    && items
                        .get(sel)
                        .is_some_and(|i| i.kind == pf_core::AttentionKind::Approval) =>
            {
                let decision = match c {
                    'a' => "allow",
                    'S' | 'e' => "allow_session",
                    _ => "deny",
                };
                let it = items[sel].clone();
                if self.state.attention_pending.contains(&it.id) {
                    return;
                }
                self.state.attention_error = None;
                if let Some(client) = self.client.clone() {
                    self.state.mark_attention_pending(&it.id);
                    let generation = client.current_generation();
                    let tx = self.action_tx.clone();
                    tokio::spawn(async move {
                        match client.resolve_attention(&it, Some(decision), None).await {
                            Ok(item) => {
                                let _ = tx.send(AsyncAction::AttentionResolved {
                                    generation,
                                    item: Box::new(item),
                                });
                            }
                            Err(err) => {
                                let _ = tx.send(AsyncAction::AttentionFailed {
                                    generation,
                                    id: it.id,
                                    error: err.to_string(),
                                });
                            }
                        }
                    });
                } else {
                    self.state.notify(
                        "Offline: connect to a daemon to resolve approvals.".to_string(),
                        ToastLevel::Info,
                    );
                }
            }
            KeyCode::Char(c @ '1'..='4') if plain && !items.is_empty() => {
                let it = items[sel].clone();
                let n = (c as u8 - b'1') as usize;
                if let Some(opt) = it.options.as_ref().and_then(|o| o.get(n)).cloned() {
                    if self.state.attention_pending.contains(&it.id) {
                        return;
                    }
                    self.state.attention_error = None;
                    if let Some(client) = self.client.clone() {
                        self.state.mark_attention_pending(&it.id);
                        let generation = client.current_generation();
                        let tx = self.action_tx.clone();
                        tokio::spawn(async move {
                            match client.resolve_attention(&it, Some(&opt.id), None).await {
                                Ok(item) => {
                                    let _ = tx.send(AsyncAction::AttentionResolved {
                                        generation,
                                        item: Box::new(item),
                                    });
                                }
                                Err(err) => {
                                    let _ = tx.send(AsyncAction::AttentionFailed {
                                        generation,
                                        id: it.id,
                                        error: err.to_string(),
                                    });
                                }
                            }
                        });
                    } else {
                        self.state.notify(
                            "Offline: connect to a daemon to answer decisions.".to_string(),
                            ToastLevel::Info,
                        );
                    }
                }
            }
            _ => {}
        }
    }

    fn has_active_main_turn(&self) -> bool {
        self.state.active_turns.contains_key("main")
    }

    fn sync_model_picker_selection(&mut self) {
        let providers = visible_providers_for_picker(&self.state.providers);
        if providers.is_empty() {
            self.composer.picker_provider_idx = 0;
            self.composer.picker_group_idx = 0;
            self.composer.picker_reasoning_idx = 0;
            return;
        }
        let p_idx = self
            .state
            .selected_provider
            .as_deref()
            .and_then(|sel| providers.iter().position(|p| p.id == sel))
            .unwrap_or(0);
        self.composer.picker_provider_idx = p_idx;
        let provider_id = &providers[p_idx].id;
        let models = self
            .state
            .models_by_provider
            .get(provider_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let groups = collapse_model_effort_variants(models, Some(provider_id));
        let mut g_idx = 0usize;
        let mut r_idx = 0usize;
        if let Some(sel_model) = self.state.selected_model.as_deref()
            && let Some(pos) = groups.iter().position(|g| {
                g.default_model.id == sel_model
                    || g.variants_by_level.values().any(|v| v.id == sel_model)
            })
        {
            g_idx = pos;
            if let Some(sel_r) = self.state.selected_reasoning.as_deref()
                && let Some(rp) = groups[pos]
                    .reasoning_levels
                    .iter()
                    .position(|l| l.eq_ignore_ascii_case(sel_r))
            {
                r_idx = rp;
            }
        }
        self.composer.picker_group_idx = g_idx;
        self.composer.picker_reasoning_idx = r_idx;
    }

    pub fn reset_main_segment(&mut self) {
        self.composer.slash_selected = 0;
        self.composer.slash_dismissed = false;
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client.reset_main().await {
                    Ok(_) => {
                        let _ = tx.send(AsyncAction::MainResetSucceeded { generation });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: format!("Could not start new segment: {err}"),
                            level: ToastLevel::Error,
                        });
                    }
                }
            });
        } else {
            self.state.active_turns.remove("main");
            self.state.chat_scroll = 0;
            self.state
                .notify("Started a new Main segment (demo)", ToastLevel::Info);
        }
    }

    pub fn interrupt_active_turn(&mut self, from_ctrl_c: bool) {
        if !self.has_active_main_turn() {
            return;
        }
        let msg = if from_ctrl_c {
            "Interrupting active turn (press Ctrl+C again to quit)"
        } else {
            "Interrupting active turn"
        };
        if let Some(client) = self.client.clone() {
            self.state.notify(msg, ToastLevel::Info);
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Err(err) = client.interrupt_main().await {
                    let _ = tx.send(AsyncAction::Toast {
                        generation,
                        message: format!("Interrupt failed: {err}"),
                        level: ToastLevel::Error,
                    });
                }
            });
        } else {
            self.state.active_turns.remove("main");
            self.state.notify(msg, ToastLevel::Info);
        }
    }

    fn handle_model_picker_key(&mut self, key: KeyEvent) {
        let providers = visible_providers_for_picker(&self.state.providers);
        if providers.is_empty() {
            if key.code == KeyCode::Esc {
                self.composer.model_picker_open = false;
            }
            return;
        }
        let p_idx = self
            .composer
            .picker_provider_idx
            .min(providers.len().saturating_sub(1));
        let provider_id = providers[p_idx].id.clone();
        let models = self
            .state
            .models_by_provider
            .get(&provider_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let groups = collapse_model_effort_variants(models, Some(&provider_id));

        match key.code {
            KeyCode::Esc => self.composer.model_picker_open = false,
            KeyCode::Tab => {
                self.composer.picker_provider_idx = (p_idx + 1) % providers.len();
                self.composer.picker_group_idx = 0;
                self.composer.picker_reasoning_idx = 0;
            }
            KeyCode::BackTab => {
                self.composer.picker_provider_idx = if p_idx == 0 {
                    providers.len() - 1
                } else {
                    p_idx - 1
                };
                self.composer.picker_group_idx = 0;
                self.composer.picker_reasoning_idx = 0;
            }
            KeyCode::Down if !groups.is_empty() => {
                self.composer.picker_group_idx =
                    (self.composer.picker_group_idx + 1) % groups.len();
                self.composer.picker_reasoning_idx = 0;
            }
            KeyCode::Up if !groups.is_empty() => {
                self.composer.picker_group_idx = if self.composer.picker_group_idx == 0 {
                    groups.len() - 1
                } else {
                    self.composer.picker_group_idx - 1
                };
                self.composer.picker_reasoning_idx = 0;
            }
            KeyCode::Right if !groups.is_empty() => {
                let g = &groups[self.composer.picker_group_idx.min(groups.len() - 1)];
                if !g.reasoning_levels.is_empty() {
                    self.composer.picker_reasoning_idx =
                        (self.composer.picker_reasoning_idx + 1) % g.reasoning_levels.len();
                }
            }
            KeyCode::Left if !groups.is_empty() => {
                let g = &groups[self.composer.picker_group_idx.min(groups.len() - 1)];
                if !g.reasoning_levels.is_empty() {
                    self.composer.picker_reasoning_idx = if self.composer.picker_reasoning_idx == 0
                    {
                        g.reasoning_levels.len() - 1
                    } else {
                        self.composer.picker_reasoning_idx - 1
                    };
                }
            }
            KeyCode::Enter if !groups.is_empty() => {
                let g = &groups[self.composer.picker_group_idx.min(groups.len() - 1)];
                let level = g
                    .reasoning_levels
                    .get(
                        self.composer
                            .picker_reasoning_idx
                            .min(g.reasoning_levels.len().saturating_sub(1)),
                    )
                    .map(String::as_str);
                let chosen = g.model_for_level(level);
                self.state.selected_provider = Some(provider_id);
                self.state.selected_model = Some(chosen.id.clone());
                self.state.selected_reasoning = level.map(ToOwned::to_owned);
                self.composer.model_picker_open = false;
            }
            _ => {}
        }
    }

    fn handle_split_menu_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc | KeyCode::F(2) => self.composer.split_menu_open = false,
            KeyCode::Up | KeyCode::Down | KeyCode::Tab => {
                self.composer.split_menu_selected = 1 - self.composer.split_menu_selected.min(1);
            }
            KeyCode::Char('1') => {
                self.composer.split_menu_selected = 0;
                self.composer.send_mode_queue = false;
                self.composer.split_menu_open = false;
            }
            KeyCode::Char('2') => {
                self.composer.split_menu_selected = 1;
                self.composer.send_mode_queue = true;
                self.composer.split_menu_open = false;
            }
            KeyCode::Enter => {
                let queue_mode = self.composer.split_menu_selected == 1;
                self.composer.send_mode_queue = queue_mode;
                self.composer.split_menu_open = false;
                if !self.composer.draft.trim().is_empty() {
                    self.submit_composer(queue_mode);
                }
            }
            _ => {}
        }
    }

    fn send_first_queued_now(&mut self) {
        let Some(first) = self
            .state
            .visible_main_queue()
            .first()
            .map(|q| (*q).clone())
        else {
            return;
        };
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client.send_queue_now(&first.id).await {
                    Ok(_) => {
                        let _ = tx.send(AsyncAction::QueueItemRemoved {
                            generation,
                            id: first.id,
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: format!("Could not send queued item: {err}"),
                            level: ToastLevel::Error,
                        });
                    }
                }
            });
        } else {
            if let Some(list) = self.state.queue.get_mut("main") {
                list.retain(|q| q.id != first.id);
            }
            let next_seq = self.state.latest_seq + 1;
            self.state.upsert_ledger_entries(vec![LedgerEntry {
                seq: next_seq,
                id: format!("ent_local_{next_seq}"),
                actor: "human".to_string(),
                created_at: now_iso_utc(),
                refs: Vec::new(),
                payload: pf_core::LedgerPayload::Message {
                    role: "human".to_string(),
                    text: first.text,
                    quoted_text: None,
                    reply_to_entry_id: None,
                    concurrent_fork: None,
                    provider: None,
                    model: None,
                    attachment_blobs: Vec::new(),
                    tool_calls: Vec::new(),
                    visibility: None,
                    quiet: None,
                    topic_id: first
                        .topic_id
                        .clone()
                        .or_else(|| {
                            first
                                .triage_decision
                                .as_ref()
                                .and_then(|d| d.topic_id.clone())
                        })
                        .or_else(|| self.state.active_topic().map(|t| t.id.clone())),
                    trace_ref: None,
                },
            }]);
        }
    }

    fn cancel_first_queued_item(&mut self) {
        let Some(first) = self
            .state
            .visible_main_queue()
            .first()
            .map(|q| (*q).clone())
        else {
            return;
        };
        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                match client.delete_queue_item(&first.id).await {
                    Ok(_) => {
                        let _ = tx.send(AsyncAction::QueueItemRemoved {
                            generation,
                            id: first.id,
                        });
                    }
                    Err(err) => {
                        let _ = tx.send(AsyncAction::Toast {
                            generation,
                            message: format!("Could not cancel queued item: {err}"),
                            level: ToastLevel::Error,
                        });
                    }
                }
            });
        } else if let Some(list) = self.state.queue.get_mut("main") {
            list.retain(|q| q.id != first.id);
            self.state
                .notify("Cancelled queued message", ToastLevel::Info);
        }
    }

    fn submit_composer(&mut self, queue_mode: bool) {
        let text = self.composer.draft.trim().to_string();
        if text.is_empty() {
            return;
        }
        self.composer.draft.clear();
        self.composer.slash_selected = 0;
        self.composer.slash_dismissed = false;
        self.composer.split_menu_open = false;

        let topic_id = self.state.active_topic().map(|t| t.id.clone());
        let reply_to_attention_id = self.discuss_attached.take();
        let mode_str = if queue_mode { "queue" } else { "immediate" }.to_string();

        if let Some(client) = self.client.clone() {
            let generation = client.current_generation();
            let req = SendMessageRequest {
                text,
                mode: Some(mode_str),
                provider: self.state.selected_provider.clone(),
                model: self.state.selected_model.clone(),
                reasoning_level: self.state.selected_reasoning.clone(),
                topic_id,
                reply_to_attention_id,
                is_async: true,
            };
            let tx = self.action_tx.clone();
            tokio::spawn(async move {
                if let Err(err) = client.send_main_message(&req).await {
                    let _ = tx.send(AsyncAction::Toast {
                        generation,
                        message: format!("Send failed: {err}"),
                        level: ToastLevel::Error,
                    });
                }
            });
        } else if queue_mode {
            let list = self.state.queue.entry("main".to_string()).or_default();
            list.push(pf_core::QueuedMessage {
                id: format!("q_local_{}", list.len() + 1),
                text,
                topic_id,
                created_at: now_iso_utc(),
                ..pf_core::QueuedMessage::default()
            });
        } else {
            let next_seq = self.state.latest_seq + 1;
            self.state.upsert_ledger_entries(vec![LedgerEntry {
                seq: next_seq,
                id: format!("ent_local_{next_seq}"),
                actor: "human".to_string(),
                created_at: now_iso_utc(),
                refs: Vec::new(),
                payload: pf_core::LedgerPayload::Message {
                    role: "human".to_string(),
                    text,
                    quoted_text: None,
                    reply_to_entry_id: None,
                    concurrent_fork: None,
                    provider: None,
                    model: None,
                    attachment_blobs: Vec::new(),
                    tool_calls: Vec::new(),
                    visibility: None,
                    quiet: None,
                    topic_id,
                    trace_ref: None,
                },
            }]);
        }
    }

    // ── Extension System v2 (Phase 2) Helpers ───────────────────────────────

    pub fn spawn_load_extensions(&mut self) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        self.extensions_req_seq = self.extensions_req_seq.wrapping_add(1);
        let seq = self.extensions_req_seq;
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            if let Ok(snap) = client.extensions().await {
                let _ = tx.send(AsyncAction::ExtensionsLoaded {
                    generation,
                    seq,
                    extensions: snap.extensions,
                });
            }
        });
    }

    pub fn open_extension_view(&mut self, ext_id: String, view_id: String) {
        self.state.active_extension_view = Some((ext_id.clone(), view_id.clone()));
        self.state.extension_view_payload = None;
        self.state.extension_view_error = None;
        self.ext_ui.selected_item = 0;
        self.ext_ui.scroll = 0;
        self.state.main_surface = MainSurface::ExtensionView;
        self.spawn_load_extension_view(ext_id, view_id);
    }

    fn next_extension_op_seq_for(&mut self, op_key: &str) -> u64 {
        self.next_extension_op_seq = self.next_extension_op_seq.wrapping_add(1);
        let seq = self.next_extension_op_seq;
        self.extension_op_seq.insert(op_key.to_string(), seq);
        seq
    }

    pub fn spawn_load_extension_view(&mut self, ext_id: String, view_id: String) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        self.extension_view_req_seq = self.extension_view_req_seq.wrapping_add(1);
        let seq = self.extension_view_req_seq;
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.extension_view(&ext_id, &view_id).await {
                Ok(payload) => {
                    let _ = tx.send(AsyncAction::ExtensionViewLoaded {
                        generation,
                        seq,
                        ext_id,
                        view_id,
                        payload: Box::new(payload),
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionViewFailed {
                        generation,
                        seq,
                        ext_id,
                        view_id,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_toggle_extension(&mut self, ext_id: String, enabled: bool) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("toggle:{ext_id}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.set_extension_enabled(&ext_id, enabled).await {
                Ok(res) if res.ok => {
                    let _ = tx.send(AsyncAction::ExtensionMutationDone {
                        generation,
                        op_key,
                        seq,
                        message: if enabled {
                            format!("Enabled {ext_id}")
                        } else {
                            format!("Disabled {ext_id}")
                        },
                        reload: true,
                    });
                }
                Ok(res) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: res
                            .error
                            .unwrap_or_else(|| format!("Approve {ext_id} before enabling.")),
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_approve_extension(&mut self, ext_id: String, capabilities: Vec<String>) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("approve:{ext_id}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client
                .approve_extension(&ext_id, Some(capabilities.as_slice()))
                .await
            {
                Ok(res) if res.ok => {
                    let _ = tx.send(AsyncAction::ExtensionMutationDone {
                        generation,
                        op_key,
                        seq,
                        message: format!("Approved {ext_id}"),
                        reload: true,
                    });
                }
                Ok(res) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: res
                            .error
                            .unwrap_or_else(|| format!("Couldn't approve {ext_id}")),
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_delete_extension(&mut self, ext_id: String) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("delete:{ext_id}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.delete_extension(&ext_id).await {
                Ok(_) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationDone {
                        generation,
                        op_key,
                        seq,
                        message: format!("Removed {ext_id}"),
                        reload: true,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_reload_extensions(&mut self) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = "reload".to_string();
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.reload_extensions().await {
                Ok(res) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationDone {
                        generation,
                        op_key,
                        seq,
                        message: format!("Reloaded extensions ({} loaded)", res.loaded.len()),
                        reload: true,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_extension_action(
        &mut self,
        ext_id: String,
        action_id: String,
        payload: serde_json::Value,
    ) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("action:{ext_id}:{action_id}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.extension_action(&ext_id, &action_id, &payload).await {
                Ok(result) => {
                    let _ = tx.send(AsyncAction::ExtensionActionDone {
                        generation,
                        op_key,
                        seq,
                        result,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    pub fn spawn_run_extension_command(&mut self, ext_id: String, cmd_name: String) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("command:{ext_id}:{cmd_name}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.extension_command(&ext_id, &cmd_name, &[]).await {
                Ok(result) => {
                    let _ = tx.send(AsyncAction::ExtensionCommandDone {
                        generation,
                        op_key,
                        seq,
                        result,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    fn spawn_save_extension_settings(&mut self, ext_id: String, patch: serde_json::Value) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let generation = self.connection_generation;
        let op_key = format!("settings:{ext_id}");
        let seq = self.next_extension_op_seq_for(&op_key);
        let tx = self.action_tx.clone();
        tokio::spawn(async move {
            match client.patch_settings(&patch).await {
                Ok(_) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationDone {
                        generation,
                        op_key,
                        seq,
                        message: format!("Saved {ext_id} settings"),
                        reload: false,
                    });
                }
                Err(err) => {
                    let _ = tx.send(AsyncAction::ExtensionMutationFailed {
                        generation,
                        op_key,
                        seq,
                        error: err.to_string(),
                    });
                }
            }
        });
    }

    fn trigger_extension_action(
        &mut self,
        action: pf_core::ExtensionViewActionDef,
        item_id: Option<String>,
    ) {
        let Some((ext_id, view_id)) = self.state.active_extension_view.clone() else {
            return;
        };
        if action.confirm.as_deref().is_some_and(|c| !c.is_empty()) {
            self.ext_ui.pending_confirm = Some(crate::ui::extensions::ExtensionPendingConfirm {
                ext_id,
                view_id,
                action,
                item_id,
            });
        } else if !action.fields.is_empty() {
            self.ext_ui.pending_form = Some(ExtensionActionFormState::open(
                ext_id, view_id, action, item_id,
            ));
        } else {
            let mut map = action.payload.clone().unwrap_or_default();
            if let Some(id) = item_id {
                map.insert("itemId".to_string(), serde_json::json!(id));
            }
            self.spawn_extension_action(ext_id, action.id, serde_json::Value::Object(map));
        }
    }

    fn handle_extension_modal_key(&mut self, key: KeyEvent) -> bool {
        // Delete confirmation modal
        if let Some(del_id) = self.ext_ui.pending_delete_ext_id.clone() {
            match key.code {
                KeyCode::Char('y') | KeyCode::Enter => {
                    self.ext_ui.pending_delete_ext_id = None;
                    self.spawn_delete_extension(del_id);
                }
                KeyCode::Char('n') | KeyCode::Esc => {
                    self.ext_ui.pending_delete_ext_id = None;
                }
                _ => {}
            }
            return true;
        }
        // Action confirmation modal (bound to immutable ext_id/view_id captured on open)
        if let Some(confirm) = self.ext_ui.pending_confirm.clone() {
            match key.code {
                KeyCode::Char('y') | KeyCode::Enter => {
                    self.ext_ui.pending_confirm = None;
                    if !confirm.action.fields.is_empty() {
                        self.ext_ui.pending_form = Some(ExtensionActionFormState::open(
                            confirm.ext_id,
                            confirm.view_id,
                            confirm.action,
                            confirm.item_id,
                        ));
                    } else {
                        let mut map = confirm.action.payload.clone().unwrap_or_default();
                        if let Some(id) = confirm.item_id {
                            map.insert("itemId".to_string(), serde_json::json!(id));
                        }
                        self.spawn_extension_action(
                            confirm.ext_id,
                            confirm.action.id,
                            serde_json::Value::Object(map),
                        );
                    }
                }
                KeyCode::Char('n') | KeyCode::Esc => {
                    self.ext_ui.pending_confirm = None;
                }
                _ => {}
            }
            return true;
        }
        // Permission & Capability Review modal
        if let Some(ext_id) = self.ext_ui.review_ext_id.clone() {
            match key.code {
                KeyCode::Esc => self.ext_ui.review_ext_id = None,
                KeyCode::Char('a') => {
                    if let Some(ext) = self.state.extensions.iter().find(|e| e.id == ext_id)
                        && ext.needs_approval()
                    {
                        let caps = ext.capabilities.clone();
                        self.ext_ui.review_ext_id = None;
                        self.spawn_approve_extension(ext_id, caps);
                    }
                }
                _ => {}
            }
            return true;
        }
        // Declarative settings editor modal
        if let Some(mut modal) = self.ext_ui.settings_modal.take() {
            let mut keep = true;
            if key.code == KeyCode::Esc {
                keep = false;
            } else if key.modifiers.contains(KeyModifiers::CONTROL)
                && key.code == KeyCode::Char('s')
            {
                match modal.build_patch() {
                    Ok(patch) => {
                        let ext_id = modal.ext_id.clone();
                        self.spawn_save_extension_settings(ext_id, patch);
                        keep = false;
                    }
                    Err(_) => {
                        keep = true;
                    }
                }
            } else if key.code == KeyCode::Tab || key.code == KeyCode::Down {
                if !modal.fields.is_empty() {
                    modal.field_idx = (modal.field_idx + 1) % modal.fields.len();
                }
            } else if key.code == KeyCode::BackTab || key.code == KeyCode::Up {
                if !modal.fields.is_empty() {
                    modal.field_idx =
                        (modal.field_idx + modal.fields.len() - 1) % modal.fields.len();
                }
            } else if let Some(field) = modal.fields.get(modal.field_idx).cloned() {
                match key.code {
                    KeyCode::Char(' ')
                        if field.kind == pf_core::ExtensionConfigFieldKind::Boolean =>
                    {
                        let cur = modal.drafts.get(&field.key).map(String::as_str) == Some("true");
                        modal
                            .drafts
                            .insert(field.key, if cur { "false" } else { "true" }.to_string());
                    }
                    KeyCode::Char(' ')
                        if field.kind == pf_core::ExtensionConfigFieldKind::Select
                            && !field.enum_values.is_empty() =>
                    {
                        let cur = modal
                            .drafts
                            .get(&field.key)
                            .map(String::as_str)
                            .unwrap_or("");
                        let pos = field.enum_values.iter().position(|v| v == cur).unwrap_or(0);
                        let next = &field.enum_values[(pos + 1) % field.enum_values.len()];
                        modal.drafts.insert(field.key, next.clone());
                    }
                    KeyCode::Backspace => {
                        if let Some(buf) = modal.drafts.get_mut(&field.key) {
                            buf.pop();
                        }
                    }
                    _ => {
                        if let Some(c) = is_plain_char(key)
                            && field.kind != pf_core::ExtensionConfigFieldKind::Boolean
                            && field.kind != pf_core::ExtensionConfigFieldKind::Select
                        {
                            modal.drafts.entry(field.key).or_default().push(c);
                        }
                    }
                }
            }
            if keep {
                self.ext_ui.settings_modal = Some(modal);
            }
            return true;
        }
        // Inline action form modal
        if let Some(mut form) = self.ext_ui.pending_form.take() {
            let mut keep = true;
            if key.code == KeyCode::Esc {
                keep = false;
            } else if key.code == KeyCode::Enter {
                match form.build_payload() {
                    Ok(payload) => {
                        self.spawn_extension_action(
                            form.ext_id.clone(),
                            form.action.id.clone(),
                            payload,
                        );
                        keep = false;
                    }
                    Err(_) => {
                        keep = true;
                    }
                }
            } else if key.code == KeyCode::Tab || key.code == KeyCode::Down {
                if !form.action.fields.is_empty() {
                    form.field_idx = (form.field_idx + 1) % form.action.fields.len();
                }
            } else if key.code == KeyCode::BackTab || key.code == KeyCode::Up {
                if !form.action.fields.is_empty() {
                    form.field_idx =
                        (form.field_idx + form.action.fields.len() - 1) % form.action.fields.len();
                }
            } else if key.modifiers.contains(KeyModifiers::CONTROL)
                && key.code == KeyCode::Char('k')
            {
                if let Some(field) = form.action.fields.get(form.field_idx)
                    && field.kind == "select"
                    && field.allow_custom
                {
                    let next = !form.custom_mode.get(&field.name).copied().unwrap_or(false);
                    form.custom_mode.insert(field.name.clone(), next);
                    if next {
                        form.values.insert(field.name.clone(), String::new());
                    } else if let Some(first) = field.resolved_choices().first() {
                        form.values.insert(field.name.clone(), first.value.clone());
                    }
                }
            } else if let Some(field) = form.action.fields.get(form.field_idx).cloned() {
                let is_custom = form.custom_mode.get(&field.name).copied().unwrap_or(false);
                match key.code {
                    KeyCode::Char(' ') if field.kind == "boolean" => {
                        let cur = form.values.get(&field.name).map(String::as_str) == Some("true");
                        form.values
                            .insert(field.name, if cur { "false" } else { "true" }.to_string());
                    }
                    KeyCode::Char(' ') if field.kind == "select" && !is_custom => {
                        let choices = field.resolved_choices();
                        if !choices.is_empty() {
                            let cur = form
                                .values
                                .get(&field.name)
                                .map(String::as_str)
                                .unwrap_or("");
                            let pos = choices.iter().position(|c| c.value == cur).unwrap_or(0);
                            form.values.insert(
                                field.name,
                                choices[(pos + 1) % choices.len()].value.clone(),
                            );
                        }
                    }
                    KeyCode::Backspace => {
                        if let Some(buf) = form.values.get_mut(&field.name) {
                            buf.pop();
                        }
                    }
                    _ => {
                        if let Some(c) = is_plain_char(key)
                            && field.kind != "boolean"
                            && (field.kind != "select" || is_custom)
                        {
                            form.values.entry(field.name).or_default().push(c);
                        }
                    }
                }
            }
            if keep {
                self.ext_ui.pending_form = Some(form);
            }
            return true;
        }
        false
    }

    fn handle_extension_view_key(&mut self, key: KeyEvent) {
        match key.code {
            KeyCode::Esc => {
                self.state.main_surface = MainSurface::Settings;
            }
            KeyCode::Char('r') => {
                if let Some((ext_id, view_id)) = self.state.active_extension_view.clone() {
                    self.spawn_load_extension_view(ext_id, view_id);
                }
            }
            KeyCode::Char('j') | KeyCode::Down => {
                if let Some(payload) = &self.state.extension_view_payload {
                    if payload.kind == "list_detail" && !payload.items.is_empty() {
                        self.ext_ui.selected_item = (self.ext_ui.selected_item + 1)
                            .min(payload.items.len().saturating_sub(1));
                    } else {
                        self.ext_ui.scroll = self.ext_ui.scroll.saturating_add(1);
                    }
                }
            }
            KeyCode::Char('k') | KeyCode::Up => {
                if let Some(payload) = &self.state.extension_view_payload {
                    if payload.kind == "list_detail" {
                        self.ext_ui.selected_item = self.ext_ui.selected_item.saturating_sub(1);
                    } else {
                        self.ext_ui.scroll = self.ext_ui.scroll.saturating_sub(1);
                    }
                }
            }
            KeyCode::Enter => {
                let first_action = self.state.extension_view_payload.as_ref().and_then(|p| {
                    if let Some(item) = p.items.get(self.ext_ui.selected_item)
                        && let Some(act) = item.actions.first()
                    {
                        return Some((act.clone(), Some(item.id.clone())));
                    }
                    p.global_actions.first().map(|act| (act.clone(), None))
                });
                if let Some((action, item_id)) = first_action {
                    self.trigger_extension_action(action, item_id);
                }
            }
            KeyCode::Char(c) => {
                let key_str = c.to_string();
                let matched = self.state.extension_view_payload.as_ref().and_then(|p| {
                    if let Some(item) = p.items.get(self.ext_ui.selected_item)
                        && let Some(act) = item
                            .actions
                            .iter()
                            .find(|a| a.key.as_deref() == Some(key_str.as_str()))
                    {
                        return Some((act.clone(), Some(item.id.clone())));
                    }
                    p.global_actions
                        .iter()
                        .find(|a| a.key.as_deref() == Some(key_str.as_str()))
                        .map(|act| (act.clone(), None))
                });
                if let Some((action, item_id)) = matched {
                    self.trigger_extension_action(action, item_id);
                }
            }
            _ => {}
        }
    }
}

static TEMP_PNG_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Creates a unique, unpredictable, mode-0600 temp PNG file using `create_new(true)`
/// so concurrent runs or symlink attacks cannot collide or hijack the file.
fn create_unique_temp_png(bytes: &[u8]) -> std::io::Result<(std::fs::File, std::path::PathBuf)> {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::io::Write;

    let tmp_dir = std::env::temp_dir();
    for _ in 0..16 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(TEMP_PNG_COUNTER.fetch_add(1, Ordering::Relaxed));
        h.write_u32(std::process::id());
        let nonce = h.finish();
        let path = tmp_dir.join(format!("fk-rex-zoom-{nonce:016x}.png"));

        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(mut file) => {
                if let Err(err) = file.write_all(bytes).and_then(|_| file.flush()) {
                    drop(file);
                    let _ = std::fs::remove_file(&path);
                    return Err(err);
                }
                return Ok((file, path));
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not allocate unique temp PNG file",
    ))
}

#[cfg(test)]
mod attention_tests {
    use super::*;
    use pf_media::probe::{GraphicsMode, MediaCapability};
    fn demo() -> App {
        App::new_demo(MediaCapability {
            mode: GraphicsMode::TextOnly,
            terminal: String::new(),
            in_tmux: false,
            over_ssh: false,
            tmux_passthrough_hint: None,
        })
    }
    fn key(code: KeyCode, mods: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, mods)
    }
    #[test]
    fn ctrl_a_twice_opens_then_closes_without_approval() {
        let mut app = demo();
        assert!(
            app.state.open_attention_items().len() >= 4,
            "demo seeds attention"
        );
        app.handle_key(key(KeyCode::Char('a'), KeyModifiers::CONTROL));
        assert!(app.attention_open);
        app.handle_key(key(KeyCode::Char('a'), KeyModifiers::CONTROL));
        assert!(!app.attention_open);
        // No approval resolved: demo items still open.
        assert!(app.state.open_attention_items().len() >= 4);
    }
    #[test]
    fn secret_entry_pins_id_after_reorder() {
        let mut app = demo();
        app.attention_open = true;
        // Select secret item by finding its index.
        let idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.kind == pf_core::AttentionKind::Secret)
            .expect("secret seeded");
        app.attention_selected = idx;
        app.handle_attention_key(key(KeyCode::Char('s'), KeyModifiers::NONE));
        assert_eq!(
            app.secret_entry.as_ref().map(|(id, _)| id.clone()),
            Some("att_demo_secret".to_string())
        );
        // Reorder state: move secret to front via snapshot shuffle (reverse).
        let mut items = app.state.open_attention_items();
        items.reverse();
        app.state.set_attention_snapshot(items);
        for c in "abc".chars() {
            app.handle_attention_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
        assert_eq!(
            app.secret_entry.as_ref().map(|(_, b)| b.as_str()),
            Some("abc")
        );
        // Enter with no client: item stays (pending only if client present); buffer cleared.
        app.handle_attention_key(key(KeyCode::Enter, KeyModifiers::NONE));
        assert!(app.secret_entry.is_none());
    }
    #[test]
    fn discuss_tether_clears_on_esc() {
        let mut app = demo();
        app.attention_open = true;
        app.handle_attention_key(key(KeyCode::Char('d'), KeyModifiers::NONE));
        assert!(app.discuss_attached.is_some());
        // Simulate composer Esc via handle_key (main surface text input path).
        app.handle_key(key(KeyCode::Esc, KeyModifiers::NONE));
        assert!(app.discuss_attached.is_none());
    }

    async fn spawn_mock_attention_server(
        status: u16,
        body_json: String,
    ) -> (
        String,
        std::sync::Arc<tokio::sync::Mutex<Vec<(String, String, String)>>>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let requests = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let req_log = requests.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let log = req_log.clone();
                let resp_body = body_json.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                    let mut lines = raw.lines();
                    let req_line = lines.next().unwrap_or("");
                    let mut parts = req_line.split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    let body = raw
                        .split_once("\r\n\r\n")
                        .map(|(_, b)| b.to_string())
                        .unwrap_or_default();
                    log.lock().await.push((method, path, body));

                    let reason = match status {
                        200 => "OK",
                        500 => "Internal Server Error",
                        _ => "Status",
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        (format!("http://{addr}"), requests)
    }

    async fn drain_one_action(app: &mut App) {
        let act = tokio::time::timeout(Duration::from_secs(3), app.action_rx.recv())
            .await
            .expect("action timeout")
            .expect("channel open");
        app.apply_async_action(act);
    }

    #[tokio::test]
    async fn secret_submit_after_ws_reorder_hits_only_pinned_secret_endpoint() {
        let resolved_json = serde_json::json!({
            "item": {
                "id": "att_pin_secret",
                "kind": "secret",
                "title": "API key",
                "status": "fulfilled",
                "createdAt": "2026-01-01T00:00:00Z"
            }
        })
        .to_string();
        let (base_url, reqs) = spawn_mock_attention_server(200, resolved_json).await;
        let mut app = demo();
        app.client = Some(FkdClient::new(base_url, None).expect("client"));

        let sec = pf_core::AttentionItem {
            id: "att_pin_secret".into(),
            kind: pf_core::AttentionKind::Secret,
            title: "API key".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        };
        let dec = pf_core::AttentionItem {
            id: "att_front_decision".into(),
            kind: pf_core::AttentionKind::Decision,
            title: "Track?".into(),
            urgent: true,
            options: Some(vec![pf_core::AttentionOption {
                id: "opt1".into(),
                label: "Stable".into(),
                ..Default::default()
            }]),
            created_at: "2026-01-01T00:01:00Z".into(),
            ..Default::default()
        };
        // Start with only secret open at index 0.
        app.state.set_attention_snapshot(vec![sec.clone()]);
        app.attention_open = true;
        app.attention_selected = 0;
        app.handle_attention_key(key(KeyCode::Char('s'), KeyModifiers::NONE));
        assert_eq!(
            app.secret_entry.as_ref().map(|(id, _)| id.as_str()),
            Some("att_pin_secret")
        );
        // Simulate WS snapshot pushing a Decision to the front (index 0) and moving secret down.
        let mut approval_front = dec.clone();
        approval_front.kind = pf_core::AttentionKind::Approval;
        app.state
            .set_attention_snapshot(vec![approval_front, dec, sec]);
        app.attention_selected = 0;
        for c in "topsecret".chars() {
            app.handle_attention_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
        app.handle_attention_key(key(KeyCode::Enter, KeyModifiers::NONE));
        assert!(app.state.attention_pending.contains("att_pin_secret"));
        drain_one_action(&mut app).await;

        let captured = reqs.lock().await;
        assert_eq!(
            captured.len(),
            1,
            "expected exactly 1 HTTP request: {captured:?}"
        );
        assert_eq!(captured[0].0, "POST");
        assert_eq!(captured[0].1, "/api/v1/attention/att_pin_secret/secret");
        assert!(
            !captured[0].1.contains("/answer"),
            "secret must never route to /answer"
        );
        let parsed: serde_json::Value = serde_json::from_str(&captured[0].2).expect("json body");
        assert_eq!(parsed["value"], "topsecret");
        assert!(!app.state.attention_pending.contains("att_pin_secret"));
        assert!(
            app.state
                .open_attention_items()
                .iter()
                .all(|i| i.id != "att_pin_secret")
        );
    }

    #[tokio::test]
    async fn secret_submit_aborts_when_pinned_item_removed_before_enter() {
        let (base_url, reqs) = spawn_mock_attention_server(200, "{}".into()).await;
        let mut app = demo();
        app.client = Some(FkdClient::new(base_url, None).expect("client"));
        app.state
            .set_attention_snapshot(vec![pf_core::AttentionItem {
                id: "att_gone".into(),
                kind: pf_core::AttentionKind::Secret,
                title: "API key".into(),
                created_at: "2026-01-01T00:00:00Z".into(),
                ..Default::default()
            }]);
        app.attention_open = true;
        app.attention_selected = 0;
        app.handle_attention_key(key(KeyCode::Char('s'), KeyModifiers::NONE));
        for c in "secret".chars() {
            app.handle_attention_key(key(KeyCode::Char(c), KeyModifiers::NONE));
        }
        // Remove pinned item before Enter (e.g., cancelled/resolved elsewhere).
        app.state
            .set_attention_snapshot(vec![pf_core::AttentionItem {
                id: "att_other_dec".into(),
                kind: pf_core::AttentionKind::Decision,
                title: "Other".into(),
                created_at: "2026-01-01T00:02:00Z".into(),
                ..Default::default()
            }]);
        app.handle_attention_key(key(KeyCode::Enter, KeyModifiers::NONE));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(reqs.lock().await.is_empty(), "must not send removed secret");
        assert!(app.secret_entry.is_none());
        assert!(app.state.attention_error.is_some());
    }

    #[tokio::test]
    async fn pending_blocks_duplicate_submissions_and_error_clears_on_close() {
        let (base_url, reqs) = spawn_mock_attention_server(500, r#"{"error":"boom"}"#.into()).await;
        let mut app = demo();
        app.client = Some(FkdClient::new(base_url, None).expect("client"));
        let apr = pf_core::AttentionItem {
            id: "att_dup_apr".into(),
            kind: pf_core::AttentionKind::Approval,
            title: "Deploy prod".into(),
            blocking: true,
            created_at: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        };
        app.state.set_attention_snapshot(vec![apr]);
        app.attention_open = true;
        app.attention_selected = 0;

        // First press dispatches and marks pending.
        app.handle_attention_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
        assert!(app.state.attention_pending.contains("att_dup_apr"));
        // Repeat presses across all approval shortcuts are no-ops while pending.
        app.handle_attention_key(key(KeyCode::Char('a'), KeyModifiers::NONE));
        app.handle_attention_key(key(KeyCode::Char('S'), KeyModifiers::SHIFT));
        app.handle_attention_key(key(KeyCode::Char('n'), KeyModifiers::NONE));
        drain_one_action(&mut app).await;
        tokio::time::sleep(Duration::from_millis(50)).await;

        assert_eq!(
            reqs.lock().await.len(),
            1,
            "duplicate submits must be blocked"
        );
        assert!(!app.state.attention_pending.contains("att_dup_apr"));
        assert!(
            app.state.attention_error.is_some(),
            "error must be stored for drawer"
        );

        // Closing the drawer clears transient attention_error.
        app.handle_attention_key(key(KeyCode::Esc, KeyModifiers::NONE));
        assert!(!app.attention_open);
        assert!(app.state.attention_error.is_none());
    }

    #[tokio::test]
    async fn custom_action_enter_calls_post_attention_action_endpoint() {
        let resolved_json = serde_json::json!({
            "item": {
                "id": "att_retry_1",
                "kind": "notice",
                "title": "Worker stalled",
                "status": "acknowledged",
                "createdAt": "2026-01-01T00:00:00Z"
            }
        })
        .to_string();
        let (base_url, reqs) = spawn_mock_attention_server(200, resolved_json).await;
        let mut app = demo();
        app.client = Some(FkdClient::new(base_url, None).expect("client"));
        app.state
            .set_attention_snapshot(vec![pf_core::AttentionItem {
                id: "att_retry_1".into(),
                kind: pf_core::AttentionKind::Notice,
                title: "Worker stalled".into(),
                action: Some(serde_json::json!({
                    "label": "Retry",
                    "kind": "retry_thread",
                    "target": "thr_1"
                })),
                created_at: "2026-01-01T00:00:00Z".into(),
                ..Default::default()
            }]);
        app.attention_open = true;
        app.attention_selected = 0;

        app.handle_attention_key(key(KeyCode::Enter, KeyModifiers::NONE));
        assert!(app.state.attention_pending.contains("att_retry_1"));
        // Repeat Enter while pending is blocked.
        app.handle_attention_key(key(KeyCode::Enter, KeyModifiers::NONE));
        drain_one_action(&mut app).await;

        let captured = reqs.lock().await;
        assert_eq!(captured.len(), 1);
        assert_eq!(captured[0].0, "POST");
        assert_eq!(captured[0].1, "/api/v1/attention/att_retry_1/action");
        assert_eq!(captured[0].2, "{}");
        assert!(app.state.open_attention_items().is_empty());
    }

    #[tokio::test]
    async fn x_cancels_secret_and_blocking_decision_via_cancel_endpoint_and_ignores_approval() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let reqs = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let req_log = reqs.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let log = req_log.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = sock.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let raw = String::from_utf8_lossy(&buf[..n]).to_string();
                    let mut parts = raw.lines().next().unwrap_or("").split_whitespace();
                    let method = parts.next().unwrap_or("").to_string();
                    let path = parts.next().unwrap_or("").to_string();
                    let body = raw
                        .split_once("\r\n\r\n")
                        .map(|(_, b)| b.to_string())
                        .unwrap_or_default();
                    log.lock().await.push((method, path.clone(), body));

                    let resp_body = match path.as_str() {
                        "/api/v1/attention/att_cancel_sec/cancel" => serde_json::json!({
                            "item": {
                                "id": "att_cancel_sec",
                                "kind": "secret",
                                "title": "Optional key",
                                "status": "cancelled",
                                "createdAt": "2026-01-01T00:01:00Z"
                            }
                        }),
                        "/api/v1/attention/att_cancel_dec/cancel" => serde_json::json!({
                            "item": {
                                "id": "att_cancel_dec",
                                "kind": "decision",
                                "title": "Blocking pick",
                                "status": "cancelled",
                                "createdAt": "2026-01-01T00:02:00Z"
                            }
                        }),
                        "/api/v1/attention/att_mismatch_id/cancel" => serde_json::json!({
                            "item": {
                                "id": "att_other_item",
                                "kind": "decision",
                                "title": "Wrong item",
                                "status": "cancelled",
                                "createdAt": "2026-01-01T00:03:00Z"
                            }
                        }),
                        "/api/v1/attention/att_mismatch_status/cancel" => serde_json::json!({
                            "item": {
                                "id": "att_mismatch_status",
                                "kind": "secret",
                                "title": "Still open",
                                "status": "open",
                                "createdAt": "2026-01-01T00:04:00Z"
                            }
                        }),
                        _ => serde_json::json!({ "error": "unexpected path" }),
                    }
                    .to_string();

                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let mut app = demo();
        app.client = Some(FkdClient::new(format!("http://{addr}"), None).expect("client"));
        app.state.set_attention_snapshot(vec![
            pf_core::AttentionItem {
                id: "att_cancel_apr".into(),
                kind: pf_core::AttentionKind::Approval,
                title: "Approve deploy".into(),
                blocking: true,
                created_at: "2026-01-01T00:00:00Z".into(),
                ..Default::default()
            },
            pf_core::AttentionItem {
                id: "att_cancel_sec".into(),
                kind: pf_core::AttentionKind::Secret,
                title: "Optional key".into(),
                created_at: "2026-01-01T00:01:00Z".into(),
                ..Default::default()
            },
            pf_core::AttentionItem {
                id: "att_cancel_dec".into(),
                kind: pf_core::AttentionKind::Decision,
                title: "Blocking pick".into(),
                blocking: true,
                created_at: "2026-01-01T00:02:00Z".into(),
                ..Default::default()
            },
            pf_core::AttentionItem {
                id: "att_mismatch_id".into(),
                kind: pf_core::AttentionKind::Decision,
                title: "Wrong id response".into(),
                blocking: true,
                created_at: "2026-01-01T00:03:00Z".into(),
                ..Default::default()
            },
            pf_core::AttentionItem {
                id: "att_mismatch_status".into(),
                kind: pf_core::AttentionKind::Secret,
                title: "Wrong status response".into(),
                created_at: "2026-01-01T00:04:00Z".into(),
                ..Default::default()
            },
        ]);
        app.attention_open = true;

        // Approval must ignore 'x'
        let apr_idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.id == "att_cancel_apr")
            .expect("approval open");
        app.attention_selected = apr_idx;
        app.handle_attention_key(key(KeyCode::Char('x'), KeyModifiers::NONE));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(reqs.lock().await.is_empty());

        // Secret calls POST /api/v1/attention/att_cancel_sec/cancel
        let sec_idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.id == "att_cancel_sec")
            .expect("secret open");
        app.attention_selected = sec_idx;
        app.handle_attention_key(key(KeyCode::Char('x'), KeyModifiers::NONE));
        drain_one_action(&mut app).await;
        {
            let captured = reqs.lock().await;
            assert_eq!(captured.len(), 1);
            assert_eq!(captured[0].0, "POST");
            assert_eq!(captured[0].1, "/api/v1/attention/att_cancel_sec/cancel");
            assert_eq!(captured[0].2, "{}");
        }
        assert!(
            app.state
                .open_attention_items()
                .iter()
                .all(|i| i.id != "att_cancel_sec")
        );
        assert!(!app.state.attention_pending.contains("att_cancel_sec"));

        // Blocking decision also calls /cancel
        let dec_idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.id == "att_cancel_dec")
            .expect("decision still open");
        app.attention_selected = dec_idx;
        app.handle_attention_key(key(KeyCode::Char('x'), KeyModifiers::NONE));
        drain_one_action(&mut app).await;
        {
            let captured = reqs.lock().await;
            assert_eq!(captured.len(), 2);
            assert_eq!(captured[1].1, "/api/v1/attention/att_cancel_dec/cancel");
        }
        assert!(
            app.state
                .open_attention_items()
                .iter()
                .all(|i| i.id != "att_cancel_dec")
        );
        assert!(!app.state.attention_pending.contains("att_cancel_dec"));

        // Mismatched id response must fail closed and preserve local queue item
        let mis_id_idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.id == "att_mismatch_id")
            .expect("mismatch_id open");
        app.attention_selected = mis_id_idx;
        app.handle_attention_key(key(KeyCode::Char('x'), KeyModifiers::NONE));
        drain_one_action(&mut app).await;
        assert!(
            app.state
                .open_attention_items()
                .iter()
                .any(|i| i.id == "att_mismatch_id")
        );
        assert!(!app.state.attention_pending.contains("att_mismatch_id"));
        assert!(app.state.attention_error.is_some());

        // Mismatched status response must fail closed and preserve local queue item
        let mis_status_idx = app
            .state
            .open_attention_items()
            .iter()
            .position(|i| i.id == "att_mismatch_status")
            .expect("mismatch_status open");
        app.attention_selected = mis_status_idx;
        app.handle_attention_key(key(KeyCode::Char('x'), KeyModifiers::NONE));
        drain_one_action(&mut app).await;
        assert!(
            app.state
                .open_attention_items()
                .iter()
                .any(|i| i.id == "att_mismatch_status")
        );
        assert!(!app.state.attention_pending.contains("att_mismatch_status"));
        assert!(app.state.attention_error.is_some());

        // Final queue retains approval + both rejected items; pending set is empty.
        let remaining_ids: Vec<String> = app
            .state
            .open_attention_items()
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(remaining_ids.len(), 3);
        assert!(remaining_ids.contains(&"att_cancel_apr".to_string()));
        assert!(remaining_ids.contains(&"att_mismatch_id".to_string()));
        assert!(remaining_ids.contains(&"att_mismatch_status".to_string()));
        assert!(app.state.attention_pending.is_empty());
    }

    #[test]
    fn stale_topic_patch_responses_and_failures_do_not_clobber_newer_edits() {
        let mut app = demo();
        let generation = app.active_generation();
        let id = "top_seq_test".to_string();
        app.state.topics.push(pf_core::Topic {
            id: id.clone(),
            title: "Seq Test".to_string(),
            status: "active".to_string(),
            ownership_mode: Some(OwnershipMode::Delegated),
            check_interval_minutes: Some(360),
            standing_bar: Some("Initial".to_string()),
            ..pf_core::Topic::default()
        });
        app.state.focus_project(Some(id.clone()));

        // Rapid cadence 360 -> 720 (seq1) -> 1440 (seq2)
        let seq1 = app.bump_topic_field_seq(&id, TopicPatchField::CheckIntervalMinutes);
        let seq2 = app.bump_topic_field_seq(&id, TopicPatchField::CheckIntervalMinutes);
        if let Some(t) = app.state.topics.iter_mut().find(|t| t.id == id) {
            t.check_interval_minutes = Some(1440);
        }

        // seq2 succeeds, then stale seq1 fails -> MUST stay 1440!
        let mono_seq2 = app.bump_monologue_enabled_seq();
        let mut server_topic_2 = app
            .state
            .topics
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .clone();
        server_topic_2.check_interval_minutes = Some(1440);
        app.apply_async_action(AsyncAction::TopicPatched {
            generation,
            topic_id: id.clone(),
            field: TopicPatchField::CheckIntervalMinutes,
            seq: seq2,
            mono_seq: mono_seq2,
            topic: Box::new(server_topic_2),
            monologue_enabled: Some(true),
        });
        app.apply_async_action(AsyncAction::TopicPatchFailed {
            generation,
            topic_id: id.clone(),
            field: TopicPatchField::CheckIntervalMinutes,
            seq: seq1,
            prev_ownership_mode: None,
            prev_standing_bar: None,
            prev_check_interval_minutes: Some(Some(360)),
            error: "stale failure".to_string(),
        });
        let after = app
            .state
            .topics
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .clone();
        assert_eq!(after.check_interval_minutes, Some(1440));
        assert_eq!(app.state.monologue_enabled, Some(true));

        // Overlapping slow goal edit must NOT overwrite newer cadence, ownership_mode, OR newer Alt+B enable!
        let goal_seq = app.bump_topic_field_seq(&id, TopicPatchField::StandingBar);
        let stale_mono_seq = app.bump_monologue_enabled_seq();
        let newer_enable_seq = app.bump_monologue_enabled_seq();
        app.apply_async_action(AsyncAction::MonologueEnabledUpdated {
            generation,
            mono_seq: newer_enable_seq,
            enabled: Some(true),
        });
        let mut stale_snapshot = after;
        stale_snapshot.standing_bar = Some("New goal".to_string());
        stale_snapshot.ownership_mode = Some(OwnershipMode::Pairing);
        stale_snapshot.check_interval_minutes = Some(60);
        app.apply_async_action(AsyncAction::TopicPatched {
            generation,
            topic_id: id.clone(),
            field: TopicPatchField::StandingBar,
            seq: goal_seq,
            mono_seq: stale_mono_seq,
            topic: Box::new(stale_snapshot),
            monologue_enabled: Some(false),
        });
        let final_topic = app
            .state
            .topics
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .clone();
        assert_eq!(final_topic.standing_bar.as_deref(), Some("New goal"));
        assert_eq!(final_topic.ownership_mode, Some(OwnershipMode::Delegated));
        assert_eq!(final_topic.check_interval_minutes, Some(1440));
        assert_eq!(
            app.state.monologue_enabled,
            Some(true),
            "Stale TopicPatched monologue_enabled:false must not overwrite newer Alt+B enable"
        );

        // A genuinely newer false update (seq > newer_enable_seq) DOES apply cleanly.
        let latest_false_seq = app.bump_monologue_enabled_seq();
        app.apply_async_action(AsyncAction::MonologueEnabledUpdated {
            generation,
            mono_seq: latest_false_seq,
            enabled: Some(false),
        });
        assert_eq!(app.state.monologue_enabled, Some(false));
        let blurb = pf_core::projects::project_row_blurb_with_monologue(
            &final_topic,
            &app.state.threads,
            app.state.monologue_enabled,
        );
        assert_eq!(blurb.text, "Monologue paused");
        assert_eq!(blurb.tone, pf_core::ProjectBlurbTone::Warning);
    }
}
