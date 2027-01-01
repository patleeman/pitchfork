use std::collections::HashMap;
use std::time::Instant;

use pf_core::demo::generate_scale_fixture;
use pf_core::{
    AppState, ClockCache, InstalledSkill, LedgerEntry, LedgerFilter, LedgerPayload,
    MainTimelineInput, ModelInfo, OwnershipMode, TimelineItemKind, Topic, TopicPatch,
    build_main_ledger_tree_base, build_main_timeline, build_slash_suggestions,
    collapse_model_effort_variants, filter_main_ledger_tree, topic_windows,
};

#[test]
fn topic_patch_explicitly_serializes_null_standing_bar() {
    let patch = TopicPatch {
        standing_bar: Some(None),
        ownership_mode: Some(OwnershipMode::Delegated),
        ..TopicPatch::default()
    };
    let json = serde_json::to_value(&patch).expect("serialize TopicPatch");
    assert_eq!(json.get("standingBar"), Some(&serde_json::Value::Null));
    assert_eq!(
        json.get("ownershipMode"),
        Some(&serde_json::Value::String("delegated".to_string()))
    );
    assert!(json.get("title").is_none());
}

#[test]
fn collapse_model_effort_only_merges_baked_suffixes() {
    let models = vec![
        ModelInfo {
            id: "gemini-neon-low".into(),
            label: "Gemini Neon (Low)".into(),
            context_window: Some(1_000_000),
            reasoning_levels: Vec::new(),
            is_default: Some(false),
        },
        ModelInfo {
            id: "gemini-neon-high".into(),
            label: "Gemini Neon (High)".into(),
            context_window: Some(1_000_000),
            reasoning_levels: Vec::new(),
            is_default: Some(true),
        },
        ModelInfo {
            id: "model-alpha".into(),
            label: "Shared Name".into(),
            context_window: Some(128_000),
            reasoning_levels: vec!["low".into(), "high".into()],
            is_default: Some(false),
        },
        ModelInfo {
            id: "model-beta".into(),
            label: "Shared Name".into(),
            context_window: Some(256_000),
            reasoning_levels: vec!["medium".into()],
            is_default: Some(false),
        },
    ];

    let groups = collapse_model_effort_variants(&models, Some("antigravity"));
    assert_eq!(
        groups.len(),
        3,
        "only baked effort variants should collapse"
    );
    assert_eq!(groups[0].base_label, "Gemini Neon");
    assert!(groups[0].has_baked_variants);
    assert_eq!(groups[0].reasoning_levels, vec!["low", "high"]);
    assert_eq!(groups[0].model_for_level(Some("low")).id, "gemini-neon-low");
    assert_eq!(
        groups[0].model_for_level(Some("high")).id,
        "gemini-neon-high"
    );
    assert_eq!(groups[1].default_model.id, "model-alpha");
    assert_eq!(groups[2].default_model.id, "model-beta");
}

#[test]
fn slash_autocomplete_merges_builtins_and_dynamic_skills() {
    let skills = vec![
        InstalledSkill {
            slug: "swarm".into(),
            title: "Swarm".into(),
            summary: "Parallel workers".into(),
            source: "installed".into(),
            path: None,
        },
        InstalledSkill {
            slug: "design".into(),
            title: "Design".into(),
            summary: "UI craft".into(),
            source: "installed".into(),
            path: None,
        },
    ];

    let all = build_slash_suggestions("", &skills);
    assert!(all.iter().any(|s| s.command == "/swarm"));
    assert!(all.iter().any(|s| s.command == "/new"));

    let sw = build_slash_suggestions("sw", &skills);
    assert_eq!(sw[0].command, "/swarm");
}

#[test]
fn quiet_updates_do_not_bleed_across_projects() {
    let topics = vec![
        Topic {
            id: "t1".into(),
            title: "Alpha".into(),
            ledger_seq: Some(1),
            ..Topic::default()
        },
        Topic {
            id: "t2".into(),
            title: "Beta".into(),
            ledger_seq: Some(10),
            ..Topic::default()
        },
    ];
    let ledger = vec![
        LedgerEntry {
            seq: 2,
            id: "e2".into(),
            actor: "system".into(),
            created_at: "2026-12-30T12:00:00Z".into(),
            refs: Vec::new(),
            payload: LedgerPayload::Message {
                role: "assistant".into(),
                text: "Beta quiet update".into(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: Some("quiet".into()),
                quiet: Some(true),
                topic_id: Some("t2".into()),
                trace_ref: None,
            },
        },
        LedgerEntry {
            seq: 3,
            id: "e3".into(),
            actor: "system".into(),
            created_at: "2026-12-30T12:01:00Z".into(),
            refs: Vec::new(),
            payload: LedgerPayload::Message {
                role: "assistant".into(),
                text: "Untagged quiet update".into(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: Some("quiet".into()),
                quiet: Some(true),
                topic_id: None,
                trace_ref: None,
            },
        },
    ];
    let threads = HashMap::new();
    let tags = HashMap::new();
    let mut clock = ClockCache::new();
    let items = build_main_timeline(
        MainTimelineInput {
            ledger: &ledger,
            threads: &threads,
            topics: &topics,
            topic_filters: &["t1".into()],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(1_798_632_100_000),
        },
        &mut clock,
    );
    assert!(
        items
            .iter()
            .all(|i| i.kind != TimelineItemKind::QuietUpdate),
        "neither t2's quiet update nor untagged quiet update should bleed into t1"
    );
    assert_eq!(topic_windows(&topics).len(), 2);
}

#[test]
fn resolved_approvals_collapse_in_ledger_tree() {
    let ledger = vec![
        LedgerEntry {
            seq: 1,
            id: "a1".into(),
            actor: "system".into(),
            created_at: "2026-12-30T12:00:00Z".into(),
            refs: Vec::new(),
            payload: LedgerPayload::Approval {
                approval_id: "apr_1".into(),
                thread_id: "main".into(),
                source: "provider".into(),
                status: "requested".into(),
                decision: None,
                summary: "Run check".into(),
            },
        },
        LedgerEntry {
            seq: 2,
            id: "a2".into(),
            actor: "human".into(),
            created_at: "2026-12-30T12:01:00Z".into(),
            refs: Vec::new(),
            payload: LedgerPayload::Approval {
                approval_id: "apr_1".into(),
                thread_id: "main".into(),
                source: "provider".into(),
                status: "resolved".into(),
                decision: Some("allow".into()),
                summary: "Run check".into(),
            },
        },
    ];
    let base = build_main_ledger_tree_base(&HashMap::new(), &ledger, &[], &[], None);
    let decisions = filter_main_ledger_tree(&base, LedgerFilter::Decisions, "");
    assert!(
        decisions.is_empty(),
        "resolved approval must collapse out of Active Now"
    );
}

#[test]
fn mark_quiet_read_rolls_back_on_error() {
    let mut state = AppState::new();
    state.topics.push(Topic {
        id: "t1".into(),
        title: "One".into(),
        unread_quiet_count: Some(3),
        ..Topic::default()
    });
    let prev = state.focus_project(Some("t1".into()));
    assert_eq!(prev, Some(3));
    assert_eq!(state.topics[0].unread_quiet_count, Some(0));

    state.rollback_quiet_read("t1", prev.unwrap(), "500 Internal Server Error");
    assert_eq!(state.topics[0].unread_quiet_count, Some(3));
    assert!(state.toast.is_some());
}

#[test]
fn synthetic_scale_5k_entries_200_projects_under_budget() {
    let state = generate_scale_fixture(5_000, 200);
    let mut clock = ClockCache::new();
    // Warm one pass so cache allocation mirrors steady state, then measure full derivation.
    let _ = build_main_timeline(
        MainTimelineInput {
            ledger: &state.ledger,
            threads: &state.threads,
            topics: &state.topics,
            topic_filters: &[],
            ledger_tags: &state.ledger_tags,
            last_seen_seq: Some(4_900),
            now_ms: Some(1_798_632_100_000),
        },
        &mut clock,
    );

    let t0 = Instant::now();
    let timeline = build_main_timeline(
        MainTimelineInput {
            ledger: &state.ledger,
            threads: &state.threads,
            topics: &state.topics,
            topic_filters: &[],
            ledger_tags: &state.ledger_tags,
            last_seen_seq: Some(4_900),
            now_ms: Some(1_798_632_100_000),
        },
        &mut clock,
    );
    let timeline_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    let base = build_main_ledger_tree_base(
        &state.threads,
        &state.ledger,
        &state.topics,
        &[],
        Some(1_798_632_100_000),
    );
    let filtered = filter_main_ledger_tree(&base, LedgerFilter::All, "slice 42");
    let ledger_ms = t1.elapsed().as_secs_f64() * 1000.0;

    assert!(timeline.len() >= 5_000);
    assert!(!filtered.is_empty());
    // Debug builds are ~5-10x slower than release; verify comfortably fast in both.
    let ceiling = if cfg!(debug_assertions) { 120.0 } else { 16.0 };
    assert!(
        timeline_ms < ceiling,
        "timeline took {timeline_ms:.2} ms (ceiling {ceiling} ms)"
    );
    assert!(
        ledger_ms < ceiling,
        "ledger tree took {ledger_ms:.2} ms (ceiling {ceiling} ms)"
    );
}

#[test]
fn markdown_excerpt_strips_syntax_and_preserves_hyphens() {
    let raw = "---\ntitle: Spec\nsources:\n  - ledger:ent_123\n---\n# Spec Title\n\nEnd-to-end **tgk-protocol** integration with [docs](https://example.com) and `read-only` fallback.\n- First item\n- Second item\n";
    let excerpt = pf_core::strip_markdown_excerpt(raw, Some("Spec Title"), 160);
    assert!(excerpt.contains("End-to-end"), "got: {excerpt}");
    assert!(excerpt.contains("tgk-protocol"), "got: {excerpt}");
    assert!(excerpt.contains("read-only"), "got: {excerpt}");
    assert!(
        !excerpt.contains("sources:"),
        "frontmatter leaked: {excerpt}"
    );
    assert!(!excerpt.contains("**"), "bold leaked: {excerpt}");
    assert!(!excerpt.contains("https://"), "url leaked: {excerpt}");
}

#[test]
fn ledger_sanitization_reviewer_attachment_and_wiki_coalescing() {
    let cleaned = pf_core::sanitize_ledger_text(
        "Landed a1b2c3d4e5f6 deadbeef abcdefab cafebabe thr_worker_123 pc_abcd1 dc_efgh2 dsn_9999 seg_4444 on /projects/client/index.md with \"/srv/app/config.toml\" (/etc/foo/bar.rs). /tmp /var/log Preserved acceded baggage beaded beefed cabbed cabbage decaffeinated deeded defaced effaced fabbed facade facaded feedback dark/light Chat/Ledger end-to-end.",
    );
    assert!(!cleaned.contains("a1b2c3d4e5f6"), "sha leaked: {cleaned}");
    assert!(
        !cleaned.contains("deadbeef"),
        "all-letter sha leaked: {cleaned}"
    );
    assert!(
        !cleaned.contains("abcdefab"),
        "all-letter sha leaked: {cleaned}"
    );
    assert!(
        !cleaned.contains("cafebabe"),
        "all-letter sha leaked: {cleaned}"
    );
    assert!(!cleaned.contains("thr_worker_123"), "id leaked: {cleaned}");
    assert!(!cleaned.contains("pc_abcd1"), "pc_ id leaked: {cleaned}");
    assert!(!cleaned.contains("dc_efgh2"), "dc_ id leaked: {cleaned}");
    assert!(!cleaned.contains("dsn_9999"), "dsn_ id leaked: {cleaned}");
    assert!(!cleaned.contains("seg_4444"), "seg_ id leaked: {cleaned}");
    assert!(!cleaned.contains(".md"), "raw .md leaked: {cleaned}");
    assert!(
        !cleaned.contains("/srv/app/config.toml"),
        "quoted path leaked: {cleaned}"
    );
    assert!(
        !cleaned.contains("/etc/foo/bar.rs"),
        "punctuated path leaked: {cleaned}"
    );
    assert!(
        !cleaned.contains("/tmp"),
        "extensionless path leaked: {cleaned}"
    );
    assert!(
        !cleaned.contains("/var/log"),
        "extensionless path leaked: {cleaned}"
    );
    assert!(
        cleaned.contains("Client"),
        "human wiki label missing: {cleaned}"
    );
    for word in [
        "acceded",
        "baggage",
        "beaded",
        "beefed",
        "cabbed",
        "cabbage",
        "decaffeinated",
        "deeded",
        "defaced",
        "effaced",
        "fabbed",
        "facade",
        "facaded",
        "feedback",
        "dark/light",
        "Chat/Ledger",
        "end-to-end",
    ] {
        assert!(
            cleaned.contains(word),
            "english word {word} stripped: {cleaned}"
        );
    }

    // Safe UTF-8 slicing on malformed non-ASCII timestamps
    assert_eq!(
        pf_core::format::minute_bucket_key("2026-12-30T12:34:56Z"),
        "2026-12-30T12:34"
    );
    let _ = pf_core::format::minute_bucket_key("2026-12-30T12:34é");

    let state = pf_core::demo::load_demo_state();
    let summaries = HashMap::from([(
        "thr:thr_worker_1".to_string(),
        pf_core::LedgerSummary {
            key: "thr:thr_worker_1".into(),
            kind: "thread".into(),
            headline: "Build timeline".into(),
            summary: "Calm server recap for worker".into(),
            recap: Some("Profiled cleanly under budget.".into()),
            ..pf_core::LedgerSummary::default()
        },
    )]);
    let base = pf_core::build_main_ledger_tree_with_summaries(
        &state.threads,
        &state.ledger,
        &state.topics,
        &[],
        &summaries,
        Some(1_798_667_200_000),
    );
    let worker = base
        .iter()
        .find(|i| i.id == "thr:thr_worker_1")
        .expect("worker item");
    assert_eq!(worker.summary, "Calm server recap for worker");
    assert_eq!(worker.review_rounds.len(), 1, "sibling reviewer attached");
    assert!(!base.iter().any(|i| i.id == "thr:thr_reviewer_1"));

    let wiki_items: Vec<_> = base
        .iter()
        .filter(|i| i.kind == pf_core::LedgerTreeKind::Wiki)
        .collect();
    assert_eq!(wiki_items.len(), 1, "2-min wiki commits must coalesce");
    assert_eq!(wiki_items[0].burst_count, 2);
}

#[test]
fn unified_library_inline_links_and_wiki_frontmatter() {
    let state = pf_core::demo::load_demo_state();
    let all = pf_core::build_unified_library(
        &state.pages,
        &state.designs,
        &state.topics,
        pf_core::LibraryKindFilter::All,
        None,
        "",
    );
    assert!(all.len() >= 3);
    let pages_only = pf_core::build_unified_library(
        &state.pages,
        &state.designs,
        &state.topics,
        pf_core::LibraryKindFilter::Pages,
        Some("top_alpha"),
        "end-to-end",
    );
    assert_eq!(pages_only.len(), 1);
    assert_eq!(pages_only[0].id, "pg_spec");

    let links = pf_core::extract_inline_links(
        "Check ::page{id=\"pg_1\" title=\"Spec\"} and ::design[Shell](des_2).",
    );
    assert_eq!(links.len(), 2);
    assert_eq!(links[0].kind, pf_core::ArtifactKind::Page);
    assert_eq!(links[1].kind, pf_core::ArtifactKind::Design);

    assert!(pf_core::looks_like_url("https://example.com"));
    assert!(pf_core::looks_like_url("localhost:4790"));
    assert!(!pf_core::looks_like_url("search query with spaces"));

    let raw_wiki = "---\ntitle: Root\nsources:\n  - secret_1\n---\n# Root\n\nBody text.\n";
    let no_fm = pf_core::strip_wiki_frontmatter(raw_wiki);
    assert!(!no_fm.contains("sources:"));
    let no_h1 = pf_core::strip_duplicate_leading_h1(no_fm, "Root");
    assert_eq!(no_h1.trim(), "Body text.");

    assert!(pf_core::ThreadStatus::ReadyToLand.is_cull_refresh_status());
    assert!(pf_core::ThreadStatus::Landed.is_cull_refresh_status());
    assert!(pf_core::ThreadStatus::Failed.is_cull_refresh_status());
    assert!(pf_core::ThreadStatus::Interrupted.is_cull_refresh_status());
    assert!(pf_core::ThreadStatus::Discarded.is_cull_refresh_status());
    assert!(!pf_core::ThreadStatus::Active.is_cull_refresh_status());
}

#[test]
fn hides_monologue_from_chat_timeline_and_labels_in_ledger_tree() {
    let mut threads = HashMap::new();
    threads.insert(
        "thr_mono".to_string(),
        pf_core::ThreadRecord {
            id: "thr_mono".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_mono".to_string(),
            depth: 1,
            fork_ref: "f1".to_string(),
            title: "Internal monologue".to_string(),
            goal: "Periodic check".to_string(),
            role: "supervisor".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: Some("monologue".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "abc".to_string(),
            wiki_paths: vec!["/root.md".to_string()],
            land_summary: Some("Done".to_string()),
            created_at: "2026-12-31T18:50:00Z".to_string(),
            updated_at: "2026-12-31T18:55:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:55:00Z".to_string()),
        },
    );
    threads.insert(
        "thr_job".to_string(),
        pf_core::ThreadRecord {
            id: "thr_job".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_job".to_string(),
            depth: 1,
            fork_ref: "f2".to_string(),
            title: "Morning sweep".to_string(),
            goal: "Check jobs".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::ReadyToLand,
            interactive: Some(false),
            origin: Some("monologue_job".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "abc".to_string(),
            wiki_paths: vec!["/root.md".to_string()],
            land_summary: None,
            created_at: "2026-12-31T18:51:00Z".to_string(),
            updated_at: "2026-12-31T18:56:00Z".to_string(),
            sealed_at: None,
        },
    );
    threads.insert(
        "thr_user".to_string(),
        pf_core::ThreadRecord {
            id: "thr_user".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_user".to_string(),
            depth: 1,
            fork_ref: "f3".to_string(),
            title: "Fix paste".to_string(),
            goal: "Mobile fix".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: Some("supervisor".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "abc".to_string(),
            wiki_paths: vec!["/projects/pitchfork/mobile.md".to_string()],
            land_summary: Some("Fixed".to_string()),
            created_at: "2026-12-31T18:52:00Z".to_string(),
            updated_at: "2026-12-31T18:57:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:57:00Z".to_string()),
        },
    );

    let ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "e1".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:50:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue".to_string()),
                thread_id: "thr_mono".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Periodic check".to_string(),
                role: "supervisor".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "e2".to_string(),
            actor: "thr_mono".to_string(),
            created_at: "2026-12-31T18:52:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "111".to_string(),
                paths: vec!["/monologue/notes.md".to_string()],
                source_entries: vec!["extension:monologue".to_string()],
                proposal_id: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "e3".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T18:53:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "222".to_string(),
                paths: vec!["/projects/pitchfork/desktop.md".to_string()],
                source_entries: vec![],
                proposal_id: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 4,
            id: "e4".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:54:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("supervisor".to_string()),
                thread_id: "thr_user".to_string(),
                title: "Fix paste".to_string(),
                goal: "Mobile fix".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 5,
            id: "e5".to_string(),
            actor: "monologue".to_string(),
            created_at: "2026-12-31T18:55:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::Message {
                role: "assistant".to_string(),
                text: "Pitchfork — all green.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                tool_calls: vec![],
                attachment_blobs: vec![],
                visibility: Some("quiet".to_string()),
                quiet: Some(true),
                topic_id: None,
                trace_ref: None,
            },
        },
    ];

    let mut clock = pf_core::ClockCache::default();
    let tags = HashMap::new();
    let timeline = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &threads,
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(1_798_743_600_000),
        },
        &mut clock,
    );
    assert!(!timeline.iter().any(|it| it.title == "Internal monologue"));
    let grp = timeline
        .iter()
        .find(|it| it.kind == pf_core::TimelineItemKind::ActivityGroup)
        .expect("unified activity group");
    assert!(grp.activity_has_non_monologue);
    assert!(grp.activity_entries.iter().any(|e| e.is_monologue));
    assert!(
        grp.activity_entries
            .iter()
            .any(|e| e.kind == pf_core::TimelineItemKind::Worker && e.title == "Fix paste")
    );
    assert_eq!(
        grp.activity_entries
            .iter()
            .filter(|e| e.kind == pf_core::TimelineItemKind::Wiki)
            .count(),
        1
    );
    assert!(
        timeline
            .iter()
            .any(|it| it.kind == pf_core::TimelineItemKind::QuietUpdate)
    );

    let tree = build_main_ledger_tree_base(&threads, &ledger, &[], &[], Some(1_798_743_600_000));
    assert!(
        tree.iter()
            .any(|it| it.title == "Internal monologue" && it.is_monologue)
    );
    assert!(
        tree.iter()
            .any(|it| it.title == "Morning sweep" && it.is_monologue)
    );
    assert!(
        tree.iter()
            .any(|it| it.title == "Fix paste" && !it.is_monologue)
    );
    let wiki_rows: Vec<_> = tree
        .iter()
        .filter(|it| it.kind == pf_core::LedgerTreeKind::Wiki)
        .collect();
    assert_eq!(wiki_rows.len(), 2);
    assert!(wiki_rows.iter().any(|w| w.is_monologue));
    assert!(wiki_rows.iter().any(|w| !w.is_monologue));
}

#[test]
fn monologue_fallback_never_overrides_origin_and_running_counts_only_active_jobs() {
    let mut threads = HashMap::new();
    threads.insert(
        "thr_editor".to_string(),
        pf_core::ThreadRecord {
            id: "thr_editor".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_editor".to_string(),
            depth: 1,
            fork_ref: "f1".to_string(),
            title: "Internal monologue editor".to_string(),
            goal: "Editor".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: Some("supervisor".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T18:50:00Z".to_string(),
            updated_at: "2026-12-31T18:55:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:55:00Z".to_string()),
        },
    );
    threads.insert(
        "thr_exact_human".to_string(),
        pf_core::ThreadRecord {
            id: "thr_exact_human".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_exact_human".to_string(),
            depth: 1,
            fork_ref: "f2".to_string(),
            title: "Internal monologue".to_string(),
            goal: "Human doc".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: Some("supervisor".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T18:51:00Z".to_string(),
            updated_at: "2026-12-31T18:55:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:55:00Z".to_string()),
        },
    );
    threads.insert(
        "thr_wake".to_string(),
        pf_core::ThreadRecord {
            id: "thr_wake".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_wake".to_string(),
            depth: 1,
            fork_ref: "f3".to_string(),
            title: "Internal monologue".to_string(),
            goal: "Wake".to_string(),
            role: "supervisor".to_string(),
            status: pf_core::ThreadStatus::Active,
            interactive: Some(false),
            origin: Some("monologue".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T18:52:00Z".to_string(),
            updated_at: "2026-12-31T18:55:00Z".to_string(),
            sealed_at: None,
        },
    );
    threads.insert(
        "thr_done_job".to_string(),
        pf_core::ThreadRecord {
            id: "thr_done_job".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_done_job".to_string(),
            depth: 1,
            fork_ref: "f4".to_string(),
            title: "Done job".to_string(),
            goal: "Done".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: Some("monologue_job".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T18:53:00Z".to_string(),
            updated_at: "2026-12-31T18:54:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:54:00Z".to_string()),
        },
    );
    threads.insert(
        "thr_live_job".to_string(),
        pf_core::ThreadRecord {
            id: "thr_live_job".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_live_job".to_string(),
            depth: 1,
            fork_ref: "f5".to_string(),
            title: "Live job".to_string(),
            goal: "Live".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Active,
            interactive: Some(false),
            origin: Some("monologue_job".to_string()),
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T18:54:00Z".to_string(),
            updated_at: "2026-12-31T18:55:00Z".to_string(),
            sealed_at: None,
        },
    );

    let ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "e1".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:50:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_editor".to_string(),
                title: "Internal monologue editor".to_string(),
                goal: "Editor".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "e2".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:51:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_exact_human".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Human doc".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "e3".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:52:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue".to_string()),
                thread_id: "thr_wake".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Wake".to_string(),
                role: "supervisor".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 4,
            id: "e4".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:53:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue_job".to_string()),
                thread_id: "thr_done_job".to_string(),
                title: "Done job".to_string(),
                goal: "Done".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 5,
            id: "e5".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:54:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue_job".to_string()),
                thread_id: "thr_live_job".to_string(),
                title: "Live job".to_string(),
                goal: "Live".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 6,
            id: "e6".to_string(),
            actor: "thr_wake".to_string(),
            created_at: "2026-12-31T18:55:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "b".to_string(),
                paths: vec!["/monologue/notes.md".to_string()],
                source_entries: vec!["extension:monologue".to_string()],
                proposal_id: None,
            },
        },
    ];

    let mut clock = pf_core::ClockCache::default();
    let tags = HashMap::new();
    let timeline = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &threads,
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(1_798_743_600_000),
        },
        &mut clock,
    );
    let grp = timeline
        .iter()
        .find(|i| i.kind == pf_core::TimelineItemKind::ActivityGroup)
        .expect("activity group");
    assert_eq!(
        grp.activity_entries
            .iter()
            .filter(|i| i.kind == pf_core::TimelineItemKind::Worker)
            .count(),
        2
    );
    let mono = grp
        .activity_entries
        .iter()
        .find(|i| i.is_monologue)
        .expect("monologue sub-entry");
    assert_eq!(mono.text, " · Running 1 job");

    // Reverse direction: fork entry carries explicit non-monologue origin while resolved thread lacks origin.
    let mut rev_threads: HashMap<String, pf_core::ThreadRecord> = HashMap::new();
    rev_threads.insert(
        "thr_rev_sup".to_string(),
        pf_core::ThreadRecord {
            id: "thr_rev_sup".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_rev_sup".to_string(),
            depth: 1,
            fork_ref: "r1".to_string(),
            title: "Internal monologue".to_string(),
            goal: "Human-requested supervisor thread".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Landed,
            interactive: Some(false),
            origin: None,
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: Some("Done.".to_string()),
            created_at: "2026-12-31T18:50:00Z".to_string(),
            updated_at: "2026-12-31T18:51:00Z".to_string(),
            sealed_at: Some("2026-12-31T18:51:00Z".to_string()),
        },
    );
    let rev_ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "r1".to_string(),
            actor: "assistant".to_string(),
            created_at: "2026-12-31T18:50:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("supervisor".to_string()),
                thread_id: "thr_rev_sup".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Human-requested supervisor thread".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "r2".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T18:51:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadLand {
                thread_id: "thr_rev_sup".to_string(),
                summary: "Done.".to_string(),
                landed_by: "main".to_string(),
            },
        },
    ];
    assert!(pf_core::types::collect_monologue_thread_ids(&rev_threads, &rev_ledger).is_empty());
    let rev_timeline = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &rev_ledger,
            threads: &rev_threads,
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(1_798_743_600_000),
        },
        &mut clock,
    );
    assert!(
        rev_timeline
            .iter()
            .all(|i| i.kind != pf_core::TimelineItemKind::ActivityGroup)
    );
    assert_eq!(
        rev_timeline
            .iter()
            .filter(|i| i.kind == pf_core::TimelineItemKind::Worker)
            .count(),
        1
    );
}

#[test]
fn hides_reviewer_from_chat_timeline_and_labels_in_ledger_tree() {
    let mut clock = pf_core::ClockCache::new();
    let tags = HashMap::new();

    let threads = HashMap::from([
        (
            "thr_worker_landed".to_string(),
            pf_core::ThreadRecord {
                id: "thr_worker_landed".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_worker_landed".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Fix scroll jump".to_string(),
                goal: "Clamp scroll offset".to_string(),
                role: "worker".to_string(),
                status: pf_core::ThreadStatus::Landed,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: Some("Clamped offset".to_string()),
                created_at: "2026-12-31T20:38:00Z".to_string(),
                updated_at: "2026-12-31T20:42:00Z".to_string(),
                sealed_at: Some("2026-12-31T20:42:00Z".to_string()),
            },
        ),
        (
            "thr_worker_discarded".to_string(),
            pf_core::ThreadRecord {
                id: "thr_worker_discarded".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_worker_discarded".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Experiment boxed reply".to_string(),
                goal: "Try box".to_string(),
                role: "worker".to_string(),
                status: pf_core::ThreadStatus::Discarded,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: None,
                created_at: "2026-12-31T20:43:00Z".to_string(),
                updated_at: "2026-12-31T20:44:00Z".to_string(),
                sealed_at: Some("2026-12-31T20:44:00Z".to_string()),
            },
        ),
        (
            "thr_sup_landed".to_string(),
            pf_core::ThreadRecord {
                id: "thr_sup_landed".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_sup_landed".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Coordinate mobile layout".to_string(),
                goal: "Sync postures".to_string(),
                role: "supervisor".to_string(),
                status: pf_core::ThreadStatus::Active,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: None,
                created_at: "2026-12-31T20:45:00Z".to_string(),
                updated_at: "2026-12-31T20:46:00Z".to_string(),
                sealed_at: None,
            },
        ),
        (
            "thr_rev_via_thread".to_string(),
            pf_core::ThreadRecord {
                id: "thr_rev_via_thread".to_string(),
                parent_id: "thr_sup_landed".to_string(),
                root_ancestor_id: "thr_sup_landed".to_string(),
                depth: 2,
                fork_ref: "thr_sup_landed".to_string(),
                title: "Audit from thread map".to_string(),
                goal: "Inspect diff".to_string(),
                role: "reviewer".to_string(),
                status: pf_core::ThreadStatus::Landed,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: Some("Passed".to_string()),
                created_at: "2026-12-31T20:30:00Z".to_string(),
                updated_at: "2026-12-31T20:34:00Z".to_string(),
                sealed_at: Some("2026-12-31T20:34:00Z".to_string()),
            },
        ),
        (
            "thr_rev_solo".to_string(),
            pf_core::ThreadRecord {
                id: "thr_rev_solo".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_rev_solo".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Standalone security review".to_string(),
                goal: "Check auth".to_string(),
                role: "reviewer".to_string(),
                status: pf_core::ThreadStatus::Active,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: None,
                created_at: "2026-12-31T20:47:00Z".to_string(),
                updated_at: "2026-12-31T20:48:00Z".to_string(),
                sealed_at: None,
            },
        ),
        (
            "thr_rev_unattached".to_string(),
            pf_core::ThreadRecord {
                id: "thr_rev_unattached".to_string(),
                parent_id: "main".to_string(),
                root_ancestor_id: "thr_rev_unattached".to_string(),
                depth: 1,
                fork_ref: "main".to_string(),
                title: "Detached audit review".to_string(),
                goal: "Spot check".to_string(),
                role: "reviewer".to_string(),
                status: pf_core::ThreadStatus::Active,
                interactive: Some(false),
                origin: None,
                cwd: None,
                host: "local".to_string(),
                wiki_commit: "abc1234".to_string(),
                wiki_paths: Vec::new(),
                land_summary: None,
                created_at: "2026-12-31T20:49:00Z".to_string(),
                updated_at: "2026-12-31T20:49:00Z".to_string(),
                sealed_at: None,
            },
        ),
    ]);

    let topic = pf_core::Topic {
        id: "top_rev".to_string(),
        title: "Desktop".to_string(),
        status: "active".to_string(),
        thread_ids: vec!["thr_sup_landed".to_string(), "thr_rev_solo".to_string()],
        ..pf_core::Topic::default()
    };

    // Project running count excludes active reviewer threads.
    let blurb = pf_core::projects::project_row_blurb(&topic, &threads);
    assert_eq!(blurb.text, "1 worker running");

    let ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "e1".to_string(),
            actor: "human".to_string(),
            created_at: "2026-12-31T20:30:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::Message {
                role: "human".to_string(),
                text: "Ship scroll fix.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: Vec::new(),
                tool_calls: Vec::new(),
                visibility: None,
                quiet: None,
                topic_id: None,
                trace_ref: None,
            },
        },
        // Reviewer discovered ONLY via thread_fork (not in `threads` map)
        pf_core::LedgerEntry {
            seq: 2,
            id: "e2".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:31:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_rev_fork_only".to_string(),
                title: "Review pass 1 (changes requested)".to_string(),
                goal: "Inspect diff".to_string(),
                role: "reviewer".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "e3".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:32:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadDiscard {
                thread_id: "thr_rev_fork_only".to_string(),
                reason: "Needs fixes".to_string(),
                discarded_by: "main".to_string(),
            },
        },
        // Reviewer discovered ONLY via `threads` map (fork predated loaded slice)
        pf_core::LedgerEntry {
            seq: 4,
            id: "e4".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:34:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadLand {
                thread_id: "thr_rev_via_thread".to_string(),
                summary: "Passed".to_string(),
                landed_by: "main".to_string(),
            },
        },
        // Active/running reviewer fork
        pf_core::LedgerEntry {
            seq: 5,
            id: "e5".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:47:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_rev_solo".to_string(),
                title: "Standalone security review".to_string(),
                goal: "Check auth".to_string(),
                role: "reviewer".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        // Normal landed worker
        pf_core::LedgerEntry {
            seq: 6,
            id: "e6".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:38:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_worker_landed".to_string(),
                title: "Fix scroll jump".to_string(),
                goal: "Clamp".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 7,
            id: "e7".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:42:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadLand {
                thread_id: "thr_worker_landed".to_string(),
                summary: "Clamped".to_string(),
                landed_by: "main".to_string(),
            },
        },
        // Normal discarded worker
        pf_core::LedgerEntry {
            seq: 8,
            id: "e8".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:43:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_worker_discarded".to_string(),
                title: "Experiment boxed reply".to_string(),
                goal: "Try box".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 9,
            id: "e9".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:44:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadDiscard {
                thread_id: "thr_worker_discarded".to_string(),
                reason: "Clutter".to_string(),
                discarded_by: "main".to_string(),
            },
        },
        // Normal supervisor
        pf_core::LedgerEntry {
            seq: 10,
            id: "e10".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T20:45:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_sup_landed".to_string(),
                title: "Coordinate mobile layout".to_string(),
                goal: "Sync".to_string(),
                role: "supervisor".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
    ];

    let timeline = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &threads,
            topics: std::slice::from_ref(&topic),
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: Some(1),
            now_ms: Some(1_798_743_600_000),
        },
        &mut clock,
    );

    let mut tids: Vec<&str> = Vec::new();
    for it in &timeline {
        if let Some(tid) = it.thread_id.as_deref() {
            tids.push(tid);
        }
        for sub in &it.activity_entries {
            if let Some(tid) = sub.thread_id.as_deref() {
                tids.push(tid);
            }
        }
    }
    assert!(!tids.contains(&"thr_rev_fork_only"));
    assert!(!tids.contains(&"thr_rev_via_thread"));
    assert!(!tids.contains(&"thr_rev_solo"));
    assert!(tids.contains(&"thr_worker_landed"));
    assert!(tids.contains(&"thr_worker_discarded"));
    assert!(tids.contains(&"thr_sup_landed"));

    // Unread count excludes all reviewer entries (seq 6..10 -> 5 entries).
    let unread = timeline
        .iter()
        .find(|it| it.kind == pf_core::TimelineItemKind::Unread)
        .expect("unread divider");
    assert_eq!(unread.unread_count, 5);

    // Monologue entries separated only by a reviewer entry stay collapsed into one line.
    let mono_ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "m1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-30T12:00:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_rev_day1".to_string(),
                title: "Old review".to_string(),
                goal: "Check".to_string(),
                role: "reviewer".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "m2".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T10:00:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue".to_string()),
                thread_id: "thr_mono_1".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Check".to_string(),
                role: "supervisor".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "m3".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T10:05:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_rev_mid".to_string(),
                title: "Mid review".to_string(),
                goal: "Check".to_string(),
                role: "reviewer".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 4,
            id: "m4".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T10:10:00Z".to_string(),
            refs: Vec::new(),
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: Some("monologue".to_string()),
                thread_id: "thr_mono_2".to_string(),
                title: "Internal monologue".to_string(),
                goal: "Check".to_string(),
                role: "supervisor".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
    ];
    let mono_tl = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &mono_ledger,
            threads: &HashMap::new(),
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(1_798_743_600_000),
        },
        &mut clock,
    );
    assert_eq!(
        mono_tl
            .iter()
            .filter(|i| i.kind == pf_core::TimelineItemKind::Day)
            .count(),
        1
    );
    assert_eq!(
        mono_tl
            .iter()
            .filter(|i| i.kind == pf_core::TimelineItemKind::ActivityGroup)
            .count(),
        1
    );
    assert!(!mono_tl.iter().any(|i| i.activity_has_non_monologue));

    // Ledger tree preserves reviewer runs and marks is_reviewer cleanly.
    let base = pf_core::build_main_ledger_tree_base(&threads, &ledger, &[topic], &[], None);
    let sup_row = base
        .iter()
        .find(|i| i.thread_id.as_deref() == Some("thr_sup_landed"))
        .expect("supervisor row");
    assert!(!sup_row.is_reviewer);
    assert!(
        sup_row
            .review_rounds
            .iter()
            .any(|r| r.thread_id == "thr_rev_via_thread" && r.is_reviewer)
    );
    assert!(
        sup_row
            .review_rounds
            .iter()
            .any(|r| r.thread_id == "thr_rev_solo" && r.is_reviewer),
        "sibling reviewer in same topic attaches as review round"
    );

    let solo_row = base
        .iter()
        .find(|i| i.thread_id.as_deref() == Some("thr_rev_unattached"))
        .expect("unattached standalone reviewer row");
    assert!(solo_row.is_reviewer);

    let searched = pf_core::filter_main_ledger_tree(&base, pf_core::LedgerFilter::All, "review");
    assert!(
        searched
            .iter()
            .any(|i| i.thread_id.as_deref() == Some("thr_sup_landed"))
    );
    assert!(
        searched
            .iter()
            .any(|i| i.thread_id.as_deref() == Some("thr_rev_unattached"))
    );
}

#[test]
fn groups_consecutive_operational_events_into_activity_group_with_live_preview_and_reviewer_exclusion()
 {
    let mut clock = pf_core::ClockCache::new();
    let tags = HashMap::new();
    let now_ms = pf_core::parse_iso_ms("2026-12-31T22:30:00Z").expect("valid now");
    let mut threads = HashMap::new();
    threads.insert(
        "thr_r1".to_string(),
        pf_core::ThreadRecord {
            id: "thr_r1".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "main".to_string(),
            depth: 1,
            fork_ref: "e2".to_string(),
            title: "Borderless grid".to_string(),
            goal: "Strip borders".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::ReadyToLand,
            interactive: Some(false),
            origin: None,
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T22:20:00Z".to_string(),
            updated_at: "2026-12-31T22:22:00Z".to_string(),
            sealed_at: None,
        },
    );
    threads.insert(
        "thr_live".to_string(),
        pf_core::ThreadRecord {
            id: "thr_live".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "main".to_string(),
            depth: 1,
            fork_ref: "e6".to_string(),
            title: "Live check".to_string(),
            goal: "Verify contrast".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Active,
            interactive: Some(false),
            origin: None,
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "a".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: "2026-12-31T22:29:50Z".to_string(),
            updated_at: "2026-12-31T22:29:58Z".to_string(),
            sealed_at: None,
        },
    );

    let ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "e1".to_string(),
            actor: "human".to_string(),
            created_at: "2026-12-31T22:19:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::Message {
                role: "human".to_string(),
                text: "Unify activity rows.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                tool_calls: vec![],
                attachment_blobs: vec![],
                visibility: None,
                quiet: None,
                topic_id: None,
                trace_ref: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "e2".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:20:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_r1".to_string(),
                title: "Borderless grid".to_string(),
                goal: "Strip borders".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "e3".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:21:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_rev_hidden".to_string(),
                title: "Hidden review".to_string(),
                goal: "Audit".to_string(),
                role: "reviewer".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 4,
            id: "e4".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:22:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "abc".to_string(),
                paths: vec!["/projects/pitchfork/desktop.md".to_string()],
                source_entries: vec![],
                proposal_id: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 5,
            id: "e5".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:29:57Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "def".to_string(),
                paths: vec!["/projects/pitchfork/index.md".to_string()],
                source_entries: vec![],
                proposal_id: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 6,
            id: "e6".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:29:58Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_live".to_string(),
                title: "Live check".to_string(),
                goal: "Verify contrast".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 7,
            id: "e7".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:29:59Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::Message {
                role: "assistant".to_string(),
                text: "All unified.".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                tool_calls: vec![],
                attachment_blobs: vec![],
                visibility: None,
                quiet: None,
                topic_id: None,
                trace_ref: None,
            },
        },
    ];

    let tl = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &threads,
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(now_ms),
        },
        &mut clock,
    );
    let grp = tl
        .iter()
        .find(|i| i.kind == pf_core::TimelineItemKind::ActivityGroup)
        .expect("unified activity group");
    assert_eq!(grp.activity_entries.len(), 4);
    assert!(
        grp.activity_entries
            .iter()
            .all(|e| e.title != "Hidden review")
    );
    assert!(grp.title.contains("1 running"));
    assert!(grp.title.contains("1 ready"));
    assert!(grp.title.contains("2 wiki"));

    // Live active worker + just-streamed wiki commit (<8s grace) both preview.
    let preview = pf_core::activity_preview_indices(grp, now_ms);
    assert_eq!(preview, vec![2, 3]);

    // After grace expires, only active worker stays in live preview.
    let later =
        pf_core::activity_preview_indices(grp, now_ms + pf_core::ACTIVITY_LIVE_GRACE_MS + 1);
    assert_eq!(later, vec![3]);

    // Conversation messages never collapse into ActivityGroup.
    assert!(tl.iter().any(|i| i.kind == pf_core::TimelineItemKind::User));
    assert!(
        tl.iter()
            .any(|i| i.kind == pf_core::TimelineItemKind::Assistant)
    );
}

#[test]
fn late_outcome_recomputes_grouped_activity_header_summary_and_dot() {
    let mut clock = pf_core::ClockCache::new();
    let tags = HashMap::new();
    let now_ms = pf_core::parse_iso_ms("2026-12-31T22:30:00Z").expect("valid now");
    let ledger = vec![
        pf_core::LedgerEntry {
            seq: 1,
            id: "f1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:20:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_late".to_string(),
                title: "Late landing worker".to_string(),
                goal: "Finish cleanly".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 2,
            id: "w1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:21:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "abc".to_string(),
                paths: vec!["/root.md".to_string()],
                source_entries: vec![],
                proposal_id: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 3,
            id: "m1".to_string(),
            actor: "human".to_string(),
            created_at: "2026-12-31T22:22:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::Message {
                role: "human".to_string(),
                text: "How is it going?".to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                tool_calls: vec![],
                attachment_blobs: vec![],
                visibility: None,
                quiet: None,
                topic_id: None,
                trace_ref: None,
            },
        },
        pf_core::LedgerEntry {
            seq: 4,
            id: "l1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:25:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadLand {
                thread_id: "thr_late".to_string(),
                summary: "All green.".to_string(),
                landed_by: "main".to_string(),
            },
        },
    ];
    let tl = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &HashMap::new(),
            topics: &[],
            topic_filters: &[],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(now_ms),
        },
        &mut clock,
    );
    let grp = tl
        .iter()
        .find(|i| i.kind == pf_core::TimelineItemKind::ActivityGroup)
        .expect("activity group");
    assert_eq!(grp.title, "1 landed · 1 wiki update");
    assert!(grp.outcome.is_none());
    assert_eq!(grp.activity_entries[0].outcome.as_deref(), Some("landed"));
}

#[test]
fn hides_leaked_silent_assistant_messages_without_splitting_activity_group() {
    assert!(pf_core::is_strictly_silent_message("<silent/>"));
    assert!(pf_core::is_strictly_silent_message("  <SILENT />  "));
    assert!(pf_core::is_strictly_silent_message("\u{FEFF}<silent/>"));
    assert!(pf_core::is_strictly_silent_message(
        "\u{FEFF}<silent\u{FEFF}/>\u{FEFF}"
    ));
    assert!(pf_core::is_strictly_silent_message(
        "<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast -> ok</silent>"
    ));
    assert!(!pf_core::is_strictly_silent_message(
        "<silent>a<silent>b</silent>"
    ));
    assert!(!pf_core::is_strictly_silent_message(
        "<silent>a</silent><silent>b</silent>"
    ));
    assert!(!pf_core::is_strictly_silent_message(
        "Use `<silent/>` to stay quiet."
    ));
    let over_cap = format!(
        "<silent>{}</silent>",
        "a".repeat(pf_core::MAX_SILENT_MESSAGE_LENGTH)
    );
    assert!(!pf_core::is_strictly_silent_message(&over_cap));

    let msg = |seq: u64, id: &str, role: &str, text: &str| pf_core::LedgerEntry {
        seq,
        id: id.to_string(),
        actor: if role == "human" {
            "human".to_string()
        } else {
            "main".to_string()
        },
        created_at: format!("2026-12-31T22:2{}:00Z", seq.min(9)),
        refs: vec![],
        payload: pf_core::LedgerPayload::Message {
            role: role.to_string(),
            text: text.to_string(),
            quoted_text: None,
            reply_to_entry_id: None,
            concurrent_fork: None,
            provider: None,
            model: None,
            tool_calls: vec![],
            attachment_blobs: vec![],
            visibility: None,
            quiet: None,
            topic_id: None,
            trace_ref: None,
        },
    };

    let ledger = vec![
        msg(1, "m1", "human", "Run checks."),
        pf_core::LedgerEntry {
            seq: 2,
            id: "w1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:21:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::ThreadFork {
                origin: None,
                thread_id: "thr_s1".to_string(),
                title: "Perf check".to_string(),
                goal: "Verify <16ms".to_string(),
                role: "worker".to_string(),
                provider: "antigravity".to_string(),
                model: None,
                host: "local".to_string(),
                cwd: None,
            },
        },
        msg(
            3,
            "sil1",
            "assistant",
            "<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast</silent>",
        ),
        msg(4, "sil2", "assistant", "  <SILENT />  "),
        pf_core::LedgerEntry {
            seq: 5,
            id: "wk1".to_string(),
            actor: "main".to_string(),
            created_at: "2026-12-31T22:24:00Z".to_string(),
            refs: vec![],
            payload: pf_core::LedgerPayload::WikiCommit {
                git_commit: "abc".to_string(),
                paths: vec!["/projects/pitchfork/desktop.md".to_string()],
                source_entries: vec![],
                proposal_id: None,
            },
        },
        msg(
            6,
            "m2",
            "assistant",
            "Tip: use `<silent/>` for quiet wakes.",
        ),
        msg(7, "h2", "human", "<silent/>"),
    ];

    let mut clock = pf_core::ClockCache::new();
    let tl = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &HashMap::new(),
            topics: &[],
            topic_filters: &[],
            ledger_tags: &HashMap::new(),
            last_seen_seq: None,
            now_ms: Some(1_798_756_200_000),
        },
        &mut clock,
    );
    let kinds: Vec<_> = tl.iter().map(|i| i.kind).collect();
    assert_eq!(
        kinds,
        vec![
            pf_core::TimelineItemKind::Day,
            pf_core::TimelineItemKind::User,
            pf_core::TimelineItemKind::ActivityGroup,
            pf_core::TimelineItemKind::Assistant,
            pf_core::TimelineItemKind::User,
        ]
    );
    assert_eq!(tl[2].activity_entries.len(), 2);
    assert_eq!(tl[3].text, "Tip: use `<silent/>` for quiet wakes.");
}

#[test]
fn filtered_topics_block_recent_grace_undone_tags_tail_windows_cross_replies_and_queue_bleed() {
    let older = "2027-01-01T03:40:00Z";
    let fresh = "2027-01-01T03:57:10Z";
    let now_ms = pf_core::format::parse_iso_ms("2027-01-01T03:57:16Z").unwrap();

    let msg = |seq: u64,
               id: &str,
               role: &str,
               text: &str,
               created_at: &str,
               topic_id: Option<&str>,
               reply_to: Option<&str>| {
        pf_core::LedgerEntry {
            seq,
            id: id.to_string(),
            actor: if role == "human" { "human" } else { "main" }.to_string(),
            created_at: created_at.to_string(),
            refs: reply_to
                .map(|target| {
                    vec![pf_core::EntryRef {
                        target: target.to_string(),
                        relation: "replies_to".to_string(),
                    }]
                })
                .unwrap_or_default(),
            payload: pf_core::LedgerPayload::Message {
                role: role.to_string(),
                text: text.to_string(),
                quoted_text: None,
                reply_to_entry_id: None,
                concurrent_fork: None,
                provider: None,
                model: None,
                attachment_blobs: vec![],
                tool_calls: vec![],
                visibility: None,
                quiet: None,
                topic_id: topic_id.map(ToOwned::to_owned),
                trace_ref: None,
            },
        }
    };

    let topics = vec![
        pf_core::Topic {
            id: "top_a".to_string(),
            title: "Job search".to_string(),
            status: "active".to_string(),
            summary: String::new(),
            ledger_seq: Some(1),
            ..pf_core::Topic::default()
        },
        pf_core::Topic {
            id: "top_b".to_string(),
            title: "docs.site".to_string(),
            status: "active".to_string(),
            summary: String::new(),
            ledger_seq: Some(20),
            ..pf_core::Topic::default()
        },
    ];

    let ledger = vec![
        msg(2, "e_legacy", "human", "Bounded legacy", older, None, None),
        msg(
            3,
            "e_undone",
            "human",
            "Undone tag",
            older,
            Some("top_a"),
            None,
        ),
        msg(
            4,
            "e_cleared",
            "human",
            "Cleared tag",
            older,
            Some("top_a"),
            None,
        ),
        msg(5, "e_q_a", "human", "Job Q", older, Some("top_a"), None),
        msg(
            6,
            "e_r_b",
            "assistant",
            "Docs reply",
            older,
            None,
            Some("e_q_a"),
        ),
        msg(7, "e_q_b", "human", "Docs Q", older, Some("top_b"), None),
        msg(
            8,
            "e_r_a",
            "assistant",
            "Job reply",
            older,
            None,
            Some("e_q_b"),
        ),
        msg(
            21,
            "e_fresh_b",
            "human",
            "Fresh docs",
            fresh,
            Some("top_b"),
            None,
        ),
        msg(
            22,
            "e_fresh_untagged",
            "human",
            "Fresh untagged",
            fresh,
            None,
            None,
        ),
    ];

    let mut tags: HashMap<u64, pf_core::LedgerTag> = HashMap::new();
    tags.insert(
        3,
        pf_core::LedgerTag {
            ledger_seq: 3,
            topic_id: Some("top_a".to_string()),
            undone: Some(true),
            ..pf_core::LedgerTag::default()
        },
    );
    tags.insert(
        4,
        pf_core::LedgerTag {
            ledger_seq: 4,
            topic_id: None,
            undone: Some(false),
            ..pf_core::LedgerTag::default()
        },
    );
    tags.insert(
        6,
        pf_core::LedgerTag {
            ledger_seq: 6,
            topic_id: Some("top_b".to_string()),
            ..pf_core::LedgerTag::default()
        },
    );
    tags.insert(
        8,
        pf_core::LedgerTag {
            ledger_seq: 8,
            topic_id: Some("top_a".to_string()),
            ..pf_core::LedgerTag::default()
        },
    );
    tags.insert(
        21,
        pf_core::LedgerTag {
            ledger_seq: 21,
            topic_id: Some("top_b".to_string()),
            ..pf_core::LedgerTag::default()
        },
    );

    let mut clock = pf_core::ClockCache::new();
    let seqs_a: Vec<u64> = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &HashMap::new(),
            topics: &topics,
            topic_filters: &["top_a".to_string()],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(now_ms),
        },
        &mut clock,
    )
    .into_iter()
    .filter(|i| {
        matches!(
            i.kind,
            pf_core::TimelineItemKind::User | pf_core::TimelineItemKind::Assistant
        )
    })
    .filter_map(|i| i.seq)
    .collect();
    assert_eq!(seqs_a, vec![2, 5, 8]);

    let seqs_b: Vec<u64> = pf_core::build_main_timeline(
        pf_core::MainTimelineInput {
            ledger: &ledger,
            threads: &HashMap::new(),
            topics: &topics,
            topic_filters: &["top_b".to_string()],
            ledger_tags: &tags,
            last_seen_seq: None,
            now_ms: Some(now_ms),
        },
        &mut clock,
    )
    .into_iter()
    .filter(|i| {
        matches!(
            i.kind,
            pf_core::TimelineItemKind::User | pf_core::TimelineItemKind::Assistant
        )
    })
    .filter_map(|i| i.seq)
    .collect();
    assert_eq!(seqs_b, vec![6, 7, 21]);

    // Queue filtering parity.
    let mut state = pf_core::AppState::default();
    state.queue.insert(
        "main".to_string(),
        vec![
            pf_core::QueuedMessage {
                id: "q_job".to_string(),
                text: "Prep".to_string(),
                topic_id: Some("top_a".to_string()),
                ..pf_core::QueuedMessage::default()
            },
            pf_core::QueuedMessage {
                id: "q_triage".to_string(),
                text: "Bench".to_string(),
                triage_decision: Some(pf_core::QueuedTriageDecision {
                    action: "sequence".to_string(),
                    topic_id: Some("top_b".to_string()),
                    ..pf_core::QueuedTriageDecision::default()
                }),
                ..pf_core::QueuedMessage::default()
            },
            pf_core::QueuedMessage {
                id: "q_untagged".to_string(),
                text: "General".to_string(),
                ..pf_core::QueuedMessage::default()
            },
        ],
    );
    assert_eq!(state.visible_main_queue().len(), 3);
    state.topic_filters = vec!["top_a".to_string()];
    assert_eq!(
        state
            .visible_main_queue()
            .into_iter()
            .map(|q| q.id.as_str())
            .collect::<Vec<_>>(),
        vec!["q_job"]
    );
    state.topic_filters = vec!["top_b".to_string()];
    assert_eq!(
        state
            .visible_main_queue()
            .into_iter()
            .map(|q| q.id.as_str())
            .collect::<Vec<_>>(),
        vec!["q_triage"]
    );
    state.topic_filters = vec!["top_other".to_string()];
    assert!(state.visible_main_queue().is_empty());
}
