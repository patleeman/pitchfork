//! Neutral offline demo fixtures and synthetic-scale generator (zero personal identifiers).

use std::collections::HashMap;

use crate::state::{AppState, ConnectionMode, WsState};
use crate::types::{
    ApprovalRecord, CommentReply, CompactToolCall, ContextUsage, DelegationState, DesignComment,
    DesignDetail, DesignRound, DesignScreen, DesignSummary, DesignViewport, EntryRef,
    InstalledSkill, LedgerEntry, LedgerPayload, ModelInfo, OwnershipMode, PageComment, PageDetail,
    PageSummary, ProviderCapabilities, ProviderHealth, ProviderStatus, QueuedMessage, ThreadRecord,
    ThreadStatus, Topic, WikiCullBatch, WikiCullProposal, WikiNodeResponse, WikiTreeEntry,
    WikiUsageStats,
};

pub fn load_demo_state() -> AppState {
    let mut state = AppState::new();
    state.mode = Some(ConnectionMode::Demo);
    state.ws_state = Some(WsState::Open);
    state.host_label = "demo-host".to_string();
    state.base_url = "http://localhost:4790".to_string();
    state.wiki_commit = "a1b2c3d4e5f6".to_string();
    state.last_seen_seq = Some(4);
    state.set_attention_snapshot(vec![
        crate::attention::AttentionItem {
            id: "att_demo_decision".into(),
            kind: crate::attention::AttentionKind::Decision,
            title: "Ship the Rex shell?".into(),
            body: "Pick a release track.".into(),
            options: Some(vec![
                crate::attention::AttentionOption {
                    id: "stable".into(),
                    label: "Stable".into(),
                    detail: None,
                    style: None,
                },
                crate::attention::AttentionOption {
                    id: "beta".into(),
                    label: "Beta".into(),
                    detail: None,
                    style: None,
                },
            ]),
            created_at: "2026-12-30T21:40:00Z".into(),
            ..Default::default()
        },
        crate::attention::AttentionItem {
            id: "att_demo_approval".into(),
            kind: crate::attention::AttentionKind::Approval,
            title: "Approve deploy".into(),
            body: "Deploy the demo build.".into(),
            blocking: true,
            created_at: "2026-12-30T21:41:00Z".into(),
            ..Default::default()
        },
        crate::attention::AttentionItem {
            id: "att_demo_secret".into(),
            kind: crate::attention::AttentionKind::Secret,
            title: "API key needed".into(),
            body: "Provide the demo API key.".into(),
            secret_meta: Some(crate::attention::AttentionSecretMeta {
                name: "DEMO_API_KEY".into(),
                hint: Some("starts with demo_".into()),
                key: None,
                env_file: None,
                inject_threads: true,
            }),
            created_at: "2026-12-30T21:42:00Z".into(),
            ..Default::default()
        },
        crate::attention::AttentionItem {
            id: "att_demo_notice".into(),
            kind: crate::attention::AttentionKind::Notice,
            title: "Benchmark baseline ready".into(),
            body: "Baseline results are in.".into(),
            created_at: "2026-12-30T21:43:00Z".into(),
            ..Default::default()
        },
    ]);

    let now_ts = "2026-12-30T21:45:00Z";
    state.topics = vec![
        Topic {
            id: "top_alpha".to_string(),
            title: "Rex Terminal Shell".to_string(),
            status: "active".to_string(),
            priority: Some(2),
            ownership_mode: Some(OwnershipMode::Delegated),
            delegation_state: Some(DelegationState::Moving),
            standing_bar: Some("Fast keyboard-first client with zero panics at 46x24".to_string()),
            check_interval_minutes: Some(180),
            summary: "Hybrid Rust TUI over fkd HTTP/WS".to_string(),
            next_action: Some("Verify Milestone 1 layout and tests".to_string()),
            ledger_seq: Some(1),
            thread_ids: vec!["thr_worker_1".to_string(), "thr_reviewer_1".to_string()],
            page_ids: vec!["pg_spec".to_string()],
            design_ids: vec!["des_shell".to_string()],
            unread_quiet_count: Some(2),
            updated_at: Some(now_ts.to_string()),
            last_touched_at: Some(now_ts.to_string()),
            ..Topic::default()
        },
        Topic {
            id: "top_beta".to_string(),
            title: "Protocol Benchmarks".to_string(),
            status: "active".to_string(),
            priority: Some(0),
            ownership_mode: Some(OwnershipMode::Pairing),
            delegation_state: Some(DelegationState::WaitingOnYou),
            standing_bar: Some("Keep timeline derivation under 16 ms at 5k entries".to_string()),
            check_interval_minutes: Some(720),
            summary: "Synthetic-scale latency tracking".to_string(),
            next_action: Some("Approve benchmark baseline".to_string()),
            ledger_seq: Some(6),
            thread_ids: vec!["thr_worker_2".to_string()],
            unread_quiet_count: Some(1),
            updated_at: Some("2026-12-30T21:10:00Z".to_string()),
            last_touched_at: Some("2026-12-30T21:10:00Z".to_string()),
            ..Topic::default()
        },
        Topic {
            id: "top_parked".to_string(),
            title: "Archive Exporter".to_string(),
            status: "parked".to_string(),
            priority: Some(-1),
            ownership_mode: Some(OwnershipMode::Pairing),
            summary: "Put aside until Milestone 2".to_string(),
            updated_at: Some("2026-12-28T15:00:00Z".to_string()),
            ..Topic::default()
        },
        Topic {
            id: "top_done".to_string(),
            title: "Wire Schema Audit".to_string(),
            status: "done".to_string(),
            priority: Some(0),
            ownership_mode: Some(OwnershipMode::Pairing),
            summary: "Verified REST and WS envelopes".to_string(),
            updated_at: Some("2026-12-25T10:00:00Z".to_string()),
            ..Topic::default()
        },
    ];

    state.threads = HashMap::from([
        (
            "thr_worker_1".to_string(),
            ThreadRecord {
                id: "thr_worker_1".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_worker_1".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Build pf-core timeline".to_string(),
                goal: "Implement cached clock and binary-search windows".to_string(),
                role: "worker".to_string(),
                status: ThreadStatus::Active,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "a1b2c3d".to_string(),
                wiki_paths: vec!["/root.md".to_string()],
                land_summary: None,
                created_at: "2026-12-30T21:20:00Z".to_string(),
                updated_at: "2026-12-30T21:42:00Z".to_string(),
                sealed_at: None,
            },
        ),
        (
            "thr_reviewer_1".to_string(),
            ThreadRecord {
                id: "thr_reviewer_1".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_reviewer_1".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Audit timeline allocations".to_string(),
                goal: "Check end-to-end latency budget".to_string(),
                role: "reviewer".to_string(),
                status: ThreadStatus::Landed,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "a1b2c3d".to_string(),
                wiki_paths: Vec::new(),
                land_summary: Some("Zero blockers in 5k entry profile".to_string()),
                created_at: "2026-12-30T21:35:00Z".to_string(),
                updated_at: "2026-12-30T21:44:00Z".to_string(),
                sealed_at: Some("2026-12-30T21:44:00Z".to_string()),
            },
        ),
        (
            "thr_worker_2".to_string(),
            ThreadRecord {
                id: "thr_worker_2".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_worker_2".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Verify API envelopes".to_string(),
                goal: "Compare client DTOs against daemon routes".to_string(),
                role: "reviewer".to_string(),
                status: ThreadStatus::Landed,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "a1b2c3d".to_string(),
                wiki_paths: Vec::new(),
                land_summary: Some("All REST and WS routes matched".to_string()),
                created_at: "2026-12-30T20:10:00Z".to_string(),
                updated_at: "2026-12-30T20:55:00Z".to_string(),
                sealed_at: Some("2026-12-30T20:55:00Z".to_string()),
            },
        ),
    ]);

    state.ledger = vec![
        LedgerEntry {
            seq: 1,
            id: "ent_1".to_string(),
            actor: "human".to_string(),
            created_at: "2026-12-30T21:00:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::Message {
                role: "human".to_string(),
                text: "Start Milestone 1 for the Rust Rex terminal client.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: None,
                quiet: None,
                topic_id: Some("top_alpha".to_string()),
                trace_ref: None,
            },
        },
        LedgerEntry {
            seq: 2,
            id: "ent_2".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-30T21:01:00Z".to_string(),
            refs: vec![EntryRef {
                target: "ent_1".to_string(),
                relation: "replies_to".to_string(),
            }],
            payload: LedgerPayload::Message {
                role: "assistant".to_string(),
                text: "Workspace scaffolded with pf-core, pf-client, pf-media, and fk-rex.".to_string(),
                quoted_text: None,
                reply_to_entry_id: Some("ent_1".to_string()),
                concurrent_fork: None,
                provider: Some("antigravity".to_string()),
                model: Some("gemini-neon-high".to_string()),
                attachment_blobs: Vec::new(),
                tool_calls: vec![CompactToolCall {
                    name: "read_file".to_string(),
                    label: Some("Read spec".to_string()),
                    summary: Some("Loaded daemon routes".to_string()),
                    ok: true,
                    duration_ms: Some(12),
                }],
                visibility: None,
                quiet: None,
                topic_id: Some("top_alpha".to_string()),
                trace_ref: None,
            },
        },
        LedgerEntry {
            seq: 3,
            id: "ent_3".to_string(),
            actor: "system".to_string(),
            created_at: "2026-12-30T21:12:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::Message {
                role: "assistant".to_string(),
                text: "Timeline cache tuned — Minute-bucketed clock formatting dropped 5k derivation time under 4 ms.\nBenchmarked on synthetic 200-project workload.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: Some("quiet".to_string()),
                quiet: Some(true),
                topic_id: Some("top_alpha".to_string()),
                trace_ref: None,
            },
        },
        LedgerEntry {
            seq: 4,
            id: "ent_4".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-30T21:20:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_worker_1".to_string(),
                title: "Build pf-core timeline".to_string(),
                goal: "Implement cached clock and binary-search windows".to_string(),
                role: "worker".to_string(),
                provider: "codex".to_string(),
                model: Some("gpt-5".to_string()),
                host: "local".to_string(),
                cwd: None,
            },
        },
        LedgerEntry {
            seq: 5,
            id: "ent_5".to_string(),
            actor: "system".to_string(),
            created_at: "2026-12-30T21:30:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::Approval {
                approval_id: "apr_demo_1".to_string(),
                thread_id: "thr_worker_2".to_string(),
                source: "provider".to_string(),
                status: "requested".to_string(),
                decision: None,
                summary: "Run cargo test --workspace --release benchmark".to_string(),
            },
        },
        LedgerEntry {
            seq: 6,
            id: "ent_6".to_string(),
            actor: "system".to_string(),
            created_at: "2026-12-30T21:38:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::Message {
                role: "assistant".to_string(),
                text: "Benchmark snapshot — 5,000 entries / 200 projects ready for comparison.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: Some("quiet".to_string()),
                quiet: Some(true),
                topic_id: Some("top_beta".to_string()),
                trace_ref: None,
            },
        },
        LedgerEntry {
            seq: 7,
            id: "ent_7".to_string(),
            actor: "wiki".to_string(),
            created_at: "2026-12-30T21:40:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::WikiCommit {
                git_commit: "a1b2c3d".to_string(),
                paths: vec!["/projects/client/index.md".to_string()],
                source_entries: Vec::new(),
                proposal_id: None,
            },
        },
        LedgerEntry {
            seq: 8,
            id: "ent_8".to_string(),
            actor: "wiki".to_string(),
            created_at: "2026-12-30T21:42:00Z".to_string(),
            refs: Vec::new(),
            payload: LedgerPayload::WikiCommit {
                git_commit: "b2c3d4e".to_string(),
                paths: vec!["/root.md".to_string()],
                source_entries: Vec::new(),
                proposal_id: None,
            },
        },
    ];
    state.latest_seq = 8;

    state.approvals = vec![ApprovalRecord {
        id: "apr_demo_1".to_string(),
        thread_id: "thr_worker_2".to_string(),
        source: "provider".to_string(),
        status: "pending".to_string(),
        request: serde_json::json!({
            "kind": "approval",
            "title": "Run cargo test --workspace --release benchmark",
            "detail": "Verifies synthetic-scale timeline and ledger budgets"
        }),
        decision: None,
        created_at: "2026-12-30T21:30:00Z".to_string(),
        resolved_at: None,
    }];

    state.providers = vec![
        ProviderStatus {
            id: "antigravity".to_string(),
            enabled: Some(true),
            default_model: Some("gemini-neon-high".to_string()),
            login_command: None,
            capabilities: ProviderCapabilities {
                steer_mode: Some("queue".to_string()),
                reasoning_levels: vec!["low".to_string(), "medium".to_string(), "high".to_string()],
                permission_modes: vec!["ask".to_string(), "auto".to_string()],
            },
            health: ProviderHealth {
                status: "ready".to_string(),
                version: Some("1.4.0".to_string()),
                message: None,
                authenticated: Some(true),
            },
        },
        ProviderStatus {
            id: "codex".to_string(),
            enabled: Some(true),
            default_model: Some("gpt-5".to_string()),
            login_command: None,
            capabilities: ProviderCapabilities {
                steer_mode: Some("inject".to_string()),
                reasoning_levels: vec![
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                ],
                permission_modes: vec!["ask".to_string(), "full".to_string()],
            },
            health: ProviderHealth {
                status: "ready".to_string(),
                version: Some("0.9.0".to_string()),
                message: None,
                authenticated: Some(true),
            },
        },
    ];

    state.models_by_provider = HashMap::from([
        (
            "antigravity".to_string(),
            vec![
                ModelInfo {
                    id: "gemini-neon-low".to_string(),
                    label: "Gemini Neon (Low)".to_string(),
                    context_window: Some(1_000_000),
                    reasoning_levels: Vec::new(),
                    is_default: Some(false),
                },
                ModelInfo {
                    id: "gemini-neon-medium".to_string(),
                    label: "Gemini Neon (Medium)".to_string(),
                    context_window: Some(1_000_000),
                    reasoning_levels: Vec::new(),
                    is_default: Some(false),
                },
                ModelInfo {
                    id: "gemini-neon-high".to_string(),
                    label: "Gemini Neon (High)".to_string(),
                    context_window: Some(1_000_000),
                    reasoning_levels: Vec::new(),
                    is_default: Some(true),
                },
                ModelInfo {
                    id: "gemini-helium-medium".to_string(),
                    label: "Gemini Helium (Medium)".to_string(),
                    context_window: Some(1_000_000),
                    reasoning_levels: Vec::new(),
                    is_default: Some(false),
                },
            ],
        ),
        (
            "codex".to_string(),
            vec![ModelInfo {
                id: "gpt-5".to_string(),
                label: "GPT-5".to_string(),
                context_window: Some(400_000),
                reasoning_levels: vec![
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                ],
                is_default: Some(true),
            }],
        ),
    ]);

    state.selected_provider = Some("antigravity".to_string());
    state.selected_model = Some("gemini-neon-high".to_string());
    state.selected_reasoning = Some("high".to_string());

    state.installed_skills = vec![
        InstalledSkill {
            slug: "swarm".to_string(),
            title: "Swarm".to_string(),
            summary: "Fan out parallel workers on independent slices".to_string(),
            source: "installed".to_string(),
            path: None,
        },
        InstalledSkill {
            slug: "design".to_string(),
            title: "Design".to_string(),
            summary: "Build, render, and critique UI layouts".to_string(),
            source: "installed".to_string(),
            path: None,
        },
        InstalledSkill {
            slug: "wiki-maintenance".to_string(),
            title: "Wiki Maintenance".to_string(),
            summary: "Propose, split, and lint wiki pages".to_string(),
            source: "installed".to_string(),
            path: None,
        },
        InstalledSkill {
            slug: "writing-style".to_string(),
            title: "Writing Style".to_string(),
            summary: "Apply Simple English editing rules".to_string(),
            source: "installed".to_string(),
            path: None,
        },
    ];

    state.queue.insert(
        "main".to_string(),
        vec![QueuedMessage {
            id: "q_demo_1".to_string(),
            text: "Run fk-rex doctor after Milestone 1 builds".to_string(),
            created_at: "2026-12-30T21:44:00Z".to_string(),
            ..QueuedMessage::default()
        }],
    );

    state.context_usage.insert(
        "main".to_string(),
        ContextUsage {
            owner_id: "main".to_string(),
            context_tokens: 42_000,
            max_tokens: Some(1_000_000),
        },
    );

    state.pages = vec![
        PageSummary {
            id: "pg_spec".to_string(),
            rel_path: "rex-client-spec.md".to_string(),
            title: "Rust Rex Client Spec".to_string(),
            kind: "spec".to_string(),
            status: "active".to_string(),
            pinned: true,
            created_at: now_ts.to_string(),
            updated_at: now_ts.to_string(),
            body_preview: "# Rust Rex Client Spec\n\nEnd-to-end architecture for **tgk-protocol** Kitty graphics and five-concept parity.".to_string(),
            open_comment_count: 1,
            draft_comment_count: 0,
            thread_id: Some("thr_worker_1".to_string()),
        },
        PageSummary {
            id: "pg_notes".to_string(),
            rel_path: "media-notes.md".to_string(),
            title: "Kitty Graphics Notes".to_string(),
            kind: "note".to_string(),
            status: "active".to_string(),
            pinned: false,
            created_at: "2026-12-29T18:00:00Z".to_string(),
            updated_at: "2026-12-29T19:30:00Z".to_string(),
            body_preview: "- Use Unicode placeholders inside tmux\n- Wrap escapes in DCS passthrough\n- Zero unsafe across pf-media".to_string(),
            open_comment_count: 0,
            draft_comment_count: 0,
            thread_id: None,
        },
    ];

    state.page_details.insert(
        "pg_spec".to_string(),
        PageDetail {
            id: "pg_spec".to_string(),
            rev: "rev_spec_1".to_string(),
            rel_path: "rex-client-spec.md".to_string(),
            title: "Rust Rex Client Spec".to_string(),
            kind: "spec".to_string(),
            status: "active".to_string(),
            pinned: true,
            created_at: now_ts.to_string(),
            updated_at: now_ts.to_string(),
            body: "# Rust Rex Client Spec\n\nEnd-to-end terminal client using `ratatui` and `tgk-protocol`.\n\n## Goals\n- Keep chat, ledger, library, wiki, and settings fast\n- Preserve native copy/paste over SSH and tmux\n- Render real Kitty graphics inside reserved cell rects\n\n```rust\nlet writer = PlaceholderWriter::new(id, cols, rows)?;\n```\n\n```diff\n- old stub renderer\n+ real tgk-protocol Kitty graphics\n```\n\nSee ::page{id=\"pg_notes\" title=\"Kitty Graphics Notes\"} and ::design{id=\"des_shell\" title=\"Five-Concept Terminal Shell\"}.\n".to_string(),
            comments: vec![PageComment {
                id: "cmt_pg_1".to_string(),
                page_id: "pg_spec".to_string(),
                body: "Double-check tmux DCS passthrough escaping for multi-chunk uploads.".to_string(),
                quote: Some("Render real Kitty graphics".to_string()),
                section_heading: Some("Goals".to_string()),
                author: "human".to_string(),
                status: "open".to_string(),
                state: Some("open".to_string()),
                replies: vec![CommentReply {
                    id: "rep_1".to_string(),
                    author: "assistant".to_string(),
                    body: "Using tgk-protocol Framing::Tmux handles chunk framing cleanly.".to_string(),
                    created_at: now_ts.to_string(),
                }],
                created_at: now_ts.to_string(),
            }],
            thread_id: Some("thr_worker_1".to_string()),
        },
    );

    state.page_details.insert(
        "pg_notes".to_string(),
        PageDetail {
            id: "pg_notes".to_string(),
            rev: "rev_notes_1".to_string(),
            rel_path: "media-notes.md".to_string(),
            title: "Kitty Graphics Notes".to_string(),
            kind: "note".to_string(),
            status: "active".to_string(),
            pinned: false,
            created_at: "2026-12-29T18:00:00Z".to_string(),
            updated_at: "2026-12-29T19:30:00Z".to_string(),
            body: "# Kitty Graphics Notes\n\n- Always cap MediaCache below 64 MB\n- Emit delete commands on eviction and view switch\n- Fall back to crisp framed text on non-Kitty terminals\n".to_string(),
            comments: Vec::new(),
            thread_id: None,
        },
    );

    let demo_screens = vec![
        DesignScreen {
            id: "scr_main".to_string(),
            round: 1,
            title: "Main + Ledger Shell".to_string(),
            caption: Some(
                "High-density keyboard-first layout for 140x42 and 46x24 panes".to_string(),
            ),
            viewport: DesignViewport {
                width: 1280,
                height: 800,
                preset: Some("desktop".to_string()),
            },
            version: 2,
            html_rev: Some("hrev_1".to_string()),
            updated_at: now_ts.to_string(),
        },
        DesignScreen {
            id: "scr_library".to_string(),
            round: 1,
            title: "Library Grid View".to_string(),
            caption: Some("Unified Pages and Designs grid with Kitty thumbnails".to_string()),
            viewport: DesignViewport {
                width: 1280,
                height: 800,
                preset: Some("desktop".to_string()),
            },
            version: 1,
            html_rev: Some("hrev_2".to_string()),
            updated_at: now_ts.to_string(),
        },
    ];

    state.designs = vec![DesignSummary {
        id: "des_shell".to_string(),
        title: "Five-Concept Terminal Shell".to_string(),
        status: "active".to_string(),
        rev: "drev_1".to_string(),
        thumbnail_url: Some("/api/v1/designs/des_shell/thumbnail?v=trev_1".to_string()),
        thumbnail_rev: Some("trev_1".to_string()),
        thumbnail_screen_id: Some("scr_main".to_string()),
        updated_at: now_ts.to_string(),
        rounds: vec![DesignRound {
            round: 1,
            title: Some("Initial Concepts".to_string()),
        }],
        screens: demo_screens.clone(),
        open_comment_count: 1,
        draft_comment_count: 0,
        thread_id: Some("thr_worker_1".to_string()),
    }];

    state.design_details.insert(
        "des_shell".to_string(),
        DesignDetail {
            id: "des_shell".to_string(),
            title: "Five-Concept Terminal Shell".to_string(),
            status: "active".to_string(),
            rev: "drev_1".to_string(),
            thumbnail_url: Some("/api/v1/designs/des_shell/thumbnail?v=trev_1".to_string()),
            thumbnail_rev: Some("trev_1".to_string()),
            thumbnail_screen_id: Some("scr_main".to_string()),
            updated_at: now_ts.to_string(),
            rounds: vec![DesignRound {
                round: 1,
                title: Some("Initial Concepts".to_string()),
            }],
            screens: demo_screens,
            notes: Some("Keep left rail sparse with zero numeric sidebar badges. Support end-to-end keyboard flows.".to_string()),
            comments: vec![DesignComment {
                id: "cmt_des_1".to_string(),
                design_id: "des_shell".to_string(),
                screen_id: "scr_main".to_string(),
                body: "Verify contrast on muted quiet updates in light theme.".to_string(),
                pin: 1,
                state: "open".to_string(),
                author: "human".to_string(),
                replies: Vec::new(),
                created_at: now_ts.to_string(),
            }],
            open_comment_count: 1,
            draft_comment_count: 0,
            thread_id: Some("thr_worker_1".to_string()),
        },
    );

    let root_usage = WikiUsageStats {
        path: "/root.md".to_string(),
        reads: 18,
        mounts: 12,
        hints: 4,
        total_hits: 34,
        last_used_at: Some(now_ts.to_string()),
        last_kind: Some("mount".to_string()),
    };
    let client_usage = WikiUsageStats {
        path: "/projects/client/index.md".to_string(),
        reads: 5,
        mounts: 2,
        hints: 1,
        total_hits: 8,
        last_used_at: Some(now_ts.to_string()),
        last_kind: Some("read".to_string()),
    };
    state
        .wiki_usage
        .insert("/root.md".to_string(), root_usage.clone());
    state.wiki_usage.insert(
        "/projects/client/index.md".to_string(),
        client_usage.clone(),
    );

    state.wiki_tree = vec![
        WikiTreeEntry {
            path: "/root.md".to_string(),
            title: "Operating Root".to_string(),
            summary: "Shared contract and delegation rules".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: Some(root_usage),
        },
        WikiTreeEntry {
            path: "/domains/hosts/alpha.md".to_string(),
            title: "Alpha Host".to_string(),
            summary: "Primary Linux compute host".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
        WikiTreeEntry {
            path: "/domains/hosts/beta.md".to_string(),
            title: "Beta Host".to_string(),
            summary: "Secondary storage and media host".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
        WikiTreeEntry {
            path: "/domains/design/index.md".to_string(),
            title: "Design".to_string(),
            summary: "Shared interface craft rules".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
        WikiTreeEntry {
            path: "/domains/design/visual-craft.md".to_string(),
            title: "Visual Craft".to_string(),
            summary: "Typography, density, and contrast guidance".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
        WikiTreeEntry {
            path: "/projects/client/index.md".to_string(),
            title: "Rex Client".to_string(),
            summary: "Terminal client architecture and checks".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: Some(client_usage),
        },
        WikiTreeEntry {
            path: "/projects/client/desktop.md".to_string(),
            title: "Desktop Shell".to_string(),
            summary: "Desktop layout and verification rules".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
        WikiTreeEntry {
            path: "/projects/client/mobile.md".to_string(),
            title: "Mobile App".to_string(),
            summary: "Native mobile layout and ergonomics".to_string(),
            involvement: Some("hands-off".to_string()),
            usage: None,
        },
    ];

    state.wiki_nodes.insert(
        "/root.md".to_string(),
        WikiNodeResponse {
            path: "/root.md".to_string(),
            raw: "---\ntitle: Operating Root\nsummary: Shared contract and delegation rules\ninvolvement: hands-off\nsources:\n  - ledger:ent_123456\n---\n# Operating Root\n\n## Rules\n- Speak in Simple English\n- Keep raw tool work in child threads\n- Verify changes before landing\n".to_string(),
            body: None,
            title: Some("Operating Root".to_string()),
            summary: Some("Shared contract and delegation rules".to_string()),
            frontmatter: HashMap::from([(
                "involvement".to_string(),
                serde_json::json!("hands-off"),
            )]),
            wiki_commit: Some("a1b2c3d4e5f6".to_string()),
        },
    );
    state.wiki_nodes.insert(
        "/projects/client/index.md".to_string(),
        WikiNodeResponse {
            path: "/projects/client/index.md".to_string(),
            raw: "---\ntitle: Rex Client\nsummary: Terminal client architecture and checks\ninvolvement: hands-off\nsources:\n  - ledger:ent_789012\n---\n# Rex Client\n\n## Architecture\n- Hybrid ratatui shell with tgk-protocol Kitty graphics\n- Safe zero-unsafe media pipeline\n- Graceful text fallback outside Kitty terminals\n".to_string(),
            body: None,
            title: Some("Rex Client".to_string()),
            summary: Some("Terminal client architecture and checks".to_string()),
            frontmatter: HashMap::from([(
                "involvement".to_string(),
                serde_json::json!("hands-off"),
            )]),
            wiki_commit: Some("a1b2c3d4e5f6".to_string()),
        },
    );

    state.wiki_cull_batches = vec![WikiCullBatch {
        id: "cull_demo_1".to_string(),
        status: "pending_review".to_string(),
        summary: "1 stale node candidate".to_string(),
        proposals: vec![WikiCullProposal {
            path: "/notes/old-draft.md".to_string(),
            action: "trim".to_string(),
            reason: "Zero hits in 90 days".to_string(),
            target_path: None,
        }],
        thread_id: None,
        created_at: now_ts.to_string(),
        resolved_at: None,
    }];

    state
}

/// Generates a deterministic neutral workload for synthetic-scale benchmarking.
pub fn generate_scale_fixture(entry_count: usize, project_count: usize) -> AppState {
    let mut state = AppState::new();
    let mut topics = Vec::with_capacity(project_count);
    let step = (entry_count / project_count.max(1)).max(1);
    for p in 0..project_count {
        let tid = format!("thr_scale_{p}");
        topics.push(Topic {
            id: format!("top_scale_{p}"),
            title: format!("Project {p:03}"),
            status: if p % 15 == 0 {
                "parked"
            } else if p % 20 == 0 {
                "done"
            } else {
                "active"
            }
            .to_string(),
            priority: Some((p % 5) as i32 - 1),
            ownership_mode: Some(if p % 3 == 0 {
                OwnershipMode::Delegated
            } else {
                OwnershipMode::Pairing
            }),
            summary: format!("Synthetic workstream {p}"),
            ledger_seq: Some((p * step + 1) as u64),
            thread_ids: vec![tid.clone()],
            updated_at: Some(format!("2026-12-{:02}T12:{:02}:00Z", 1 + (p % 28), p % 60)),
            ..Topic::default()
        });
        state.threads.insert(
            tid.clone(),
            ThreadRecord {
                id: tid,
                parent_id: "main".to_string(),
                root_ancestor_id: format!("thr_scale_{p}"),
                depth: 1,
                fork_ref: "main".to_string(),
                title: format!("Worker {p:03}"),
                goal: format!("Process slice {p}"),
                role: "worker".to_string(),
                status: if p % 4 == 0 {
                    ThreadStatus::Active
                } else {
                    ThreadStatus::Landed
                },
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "0000000".to_string(),
                wiki_paths: Vec::new(),
                land_summary: (p % 4 != 0).then(|| format!("Completed slice {p}")),
                created_at: format!("2026-12-{:02}T10:{:02}:00Z", 1 + (p % 28), p % 60),
                updated_at: format!("2026-12-{:02}T11:{:02}:00Z", 1 + (p % 28), p % 60),
                sealed_at: (p % 4 != 0).then(|| "2026-12-28T11:00:00Z".to_string()),
            },
        );
    }
    state.topics = topics;

    let mut ledger = Vec::with_capacity(entry_count);
    for i in 0..entry_count {
        let seq = (i + 1) as u64;
        let day = 1 + ((i / 200) % 28);
        let hour = (i / 60) % 24;
        let minute = i % 60;
        let created_at = format!("2026-12-{day:02}T{hour:02}:{minute:02}:00Z");
        let topic_idx = i % project_count.max(1);
        let payload = if i % 17 == 0 {
            LedgerPayload::Message {
                role: "assistant".to_string(),
                text: format!("Quiet update {i} — slice {topic_idx} progressing"),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: Some("quiet".to_string()),
                quiet: Some(true),
                topic_id: Some(format!("top_scale_{topic_idx}")),
                trace_ref: None,
            }
        } else if i % 53 == 0 {
            LedgerPayload::Approval {
                approval_id: format!("apr_scale_{i}"),
                thread_id: format!("thr_scale_{topic_idx}"),
                source: "provider".to_string(),
                status: if i % 2 == 0 { "resolved" } else { "requested" }.to_string(),
                decision: (i % 2 == 0).then(|| "allow".to_string()),
                summary: format!("Synthetic approval {i}"),
            }
        } else if i % 2 == 0 {
            LedgerPayload::Message {
                role: "human".to_string(),
                text: format!("Synthetic prompt {i} for topic {topic_idx}"),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: None,
                quiet: None,
                topic_id: Some(format!("top_scale_{topic_idx}")),
                trace_ref: None,
            }
        } else {
            LedgerPayload::Message {
                role: "assistant".to_string(),
                text: format!("Synthetic reply {i} covering topic {topic_idx}"),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: Some("codex".to_string()),
                model: Some("gpt-5".to_string()),
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: None,
                quiet: None,
                topic_id: Some(format!("top_scale_{topic_idx}")),
                trace_ref: None,
            }
        };
        ledger.push(LedgerEntry {
            seq,
            id: format!("ent_scale_{seq}"),
            actor: if i % 2 == 0 { "human" } else { "assistant" }.to_string(),
            created_at,
            refs: Vec::new(),
            payload,
        });
    }
    state.ledger = ledger;
    state.latest_seq = entry_count as u64;
    state
}
