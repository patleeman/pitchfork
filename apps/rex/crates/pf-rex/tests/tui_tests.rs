use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use pf_core::MainViewMode;
use pf_media::{GraphicsMode, MediaCapability};
use pf_rex::app::App;
use ratatui::Terminal;
use ratatui::backend::TestBackend;

fn test_cap() -> MediaCapability {
    MediaCapability {
        mode: GraphicsMode::TextOnly,
        terminal: "test".into(),
        in_tmux: false,
        over_ssh: false,
        tmux_passthrough_hint: None,
    }
}

fn buffer_text(terminal: &Terminal<TestBackend>) -> String {
    let buf = terminal.backend().buffer();
    let area = buf.area;
    let mut out = String::new();
    for y in 0..area.height {
        for x in 0..area.width {
            out.push_str(buf[(x, y)].symbol());
        }
        out.push('\n');
    }
    out
}

#[test]
fn demo_renders_wide_140x42_and_narrow_46x24_without_panics() {
    let mut app = App::new_demo(test_cap());

    let mut wide = Terminal::new(TestBackend::new(140, 42)).expect("wide terminal");
    app.draw(&mut wide).expect("draw wide");
    let wide_txt = buffer_text(&wide);
    assert!(wide_txt.contains("Main"));
    assert!(wide_txt.contains("Rex Terminal Shell"));
    assert!(wide_txt.contains("Ledger"));
    assert!(wide_txt.contains("Settings"));

    // Narrow 46x24 pane starts UNOCCLUDED (narrow drawer closed by default).
    let mut narrow = Terminal::new(TestBackend::new(46, 24)).expect("narrow terminal");
    app.draw(&mut narrow).expect("draw narrow");
    assert!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .rail_area
            .is_none(),
        "narrow startup must not occlude workspace with rail drawer"
    );
    let narrow_txt = buffer_text(&narrow);
    assert!(narrow_txt.contains("Main"));
    assert!(narrow_txt.contains("[↑|▾]"));
    assert!(
        !wide_txt.contains(".md"),
        "Main Chat leaked raw .md path: {wide_txt}"
    );
    assert!(
        !wide_txt.contains("thr_"),
        "Main Chat leaked raw thr_ ID: {wide_txt}"
    );
}

#[test]
fn activity_drawer_preserves_explicit_manual_collapse_on_live_group() {
    let mut app = App::new_demo(test_cap());
    let now_iso = "2099-01-01T00:00:00Z".to_string();
    app.state.threads.insert(
        "thr_live_drawer".to_string(),
        pf_core::ThreadRecord {
            id: "thr_live_drawer".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "main".to_string(),
            depth: 1,
            fork_ref: "seq:999".to_string(),
            title: "Live preview check worker".to_string(),
            goal: "Verify manual collapse".to_string(),
            role: "worker".to_string(),
            status: pf_core::ThreadStatus::Active,
            interactive: Some(false),
            origin: None,
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "abc".to_string(),
            wiki_paths: vec![],
            land_summary: None,
            created_at: now_iso.clone(),
            updated_at: now_iso.clone(),
            sealed_at: None,
        },
    );
    app.state.ledger.push(pf_core::LedgerEntry {
        seq: 9001,
        id: "ent_live_1".to_string(),
        actor: "main".to_string(),
        created_at: now_iso.clone(),
        refs: vec![],
        payload: pf_core::LedgerPayload::WikiCommit {
            git_commit: "abc".to_string(),
            paths: vec!["/root.md".to_string()],
            source_entries: vec![],
            proposal_id: None,
        },
    });
    app.state.ledger.push(pf_core::LedgerEntry {
        seq: 9002,
        id: "ent_live_2".to_string(),
        actor: "main".to_string(),
        created_at: now_iso,
        refs: vec![],
        payload: pf_core::LedgerPayload::ThreadFork {
            origin: None,
            thread_id: "thr_live_drawer".to_string(),
            title: "Live preview check worker".to_string(),
            goal: "Verify manual collapse".to_string(),
            role: "worker".to_string(),
            provider: "antigravity".to_string(),
            model: None,
            host: "local".to_string(),
            cwd: None,
        },
    });
    app.state.dirty_timeline = true;

    let mut term = Terminal::new(TestBackend::new(120, 32)).expect("term");
    app.draw(&mut term).expect("draw auto preview");
    let auto_txt = buffer_text(&term);
    assert!(
        auto_txt.contains("Live preview check worker"),
        "live active worker should auto-preview in Auto mode"
    );

    // Select the ActivityGroup and press Enter -> explicit manual collapse (Some(false)).
    let grp_idx = app
        .timeline
        .iter()
        .position(|it| it.kind == pf_core::TimelineItemKind::ActivityGroup && it.key == "act:9001")
        .expect("activity group index");
    app.state.chat_selected = Some(grp_idx);
    app.composer.draft.clear();
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Enter,
        KeyModifiers::NONE,
    )));
    assert_eq!(
        app.state.activity_drawer_overrides.get("act:9001"),
        Some(&false)
    );
    app.draw(&mut term).expect("draw manually collapsed");
    let collapsed_txt = buffer_text(&term);
    assert!(
        !collapsed_txt.contains("Live preview check worker"),
        "manual collapse must suppress automatic live preview"
    );

    // Pressing Enter again expands all rows (Some(true)).
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Enter,
        KeyModifiers::NONE,
    )));
    assert_eq!(
        app.state.activity_drawer_overrides.get("act:9001"),
        Some(&true)
    );
    app.draw(&mut term).expect("draw manually expanded");
    let expanded_txt = buffer_text(&term);
    assert!(expanded_txt.contains("Live preview check worker"));
    assert!(expanded_txt.contains("Operating Root"));
}

#[test]
fn chat_ledger_toggle_preserves_scroll_and_draft() {
    let mut app = App::new_demo(test_cap());
    app.composer.draft = "draft keeps alive".into();
    app.state.chat_scroll = 3;

    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('l'),
        KeyModifiers::ALT,
    )));
    assert_eq!(app.state.main_view_mode, MainViewMode::Ledger);
    assert_eq!(app.state.chat_scroll, 3);
    assert_eq!(app.composer.draft, "draft keeps alive");

    let mut term = Terminal::new(TestBackend::new(120, 32)).expect("term");
    app.draw(&mut term).expect("draw ledger");
    let txt = buffer_text(&term);
    assert!(txt.contains("Active Now") || txt.contains("Earlier Today"));

    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('l'),
        KeyModifiers::ALT,
    )));
    assert_eq!(app.state.main_view_mode, MainViewMode::Chat);
    assert_eq!(app.state.chat_scroll, 3);
}

#[test]
fn slash_autocomplete_and_collapsed_model_picker_render() {
    let mut app = App::new_demo(test_cap());
    app.composer.draft = "/sw".into();

    let mut term = Terminal::new(TestBackend::new(120, 36)).expect("term");
    app.draw(&mut term).expect("draw slash");
    let txt = buffer_text(&term);
    assert!(txt.contains("/swarm"));

    app.composer.draft.clear();
    app.composer.model_picker_open = true;
    app.draw(&mut term).expect("draw model picker");
    let picker_txt = buffer_text(&term);
    assert!(picker_txt.contains("Neon"));
    assert!(picker_txt.contains("Reasoning:"));
}

#[test]
fn project_focus_shows_header_strip_and_filters_quiet_updates() {
    let mut app = App::new_demo(test_cap());
    app.state.focus_project(Some("top_alpha".into()));
    let mut term = Terminal::new(TestBackend::new(120, 36)).expect("term");
    app.draw(&mut term).expect("draw project");
    let txt = buffer_text(&term);
    assert!(txt.contains("Delegated: ON"));
    assert!(txt.contains("Goal:"));
    assert!(txt.contains("Timeline cache tuned"));
    assert!(!txt.contains("Benchmark snapshot"));
}

#[test]
fn stale_generation_async_actions_are_dropped() {
    let mut app = App::new_demo(test_cap());
    let current = app.active_generation();
    // Simulate the monotonic bump a live server switch performs.
    app.advance_connection_generation();

    app.apply_async_action(pf_rex::app::AsyncAction::Toast {
        generation: current,
        message: "stale toast".into(),
        level: pf_core::ToastLevel::Error,
    });
    assert!(app.state.toast.is_none());

    let fresh = app.active_generation();
    app.apply_async_action(pf_rex::app::AsyncAction::Toast {
        generation: fresh,
        message: "fresh toast".into(),
        level: pf_core::ToastLevel::Info,
    });
    assert_eq!(
        app.state.toast.as_ref().map(|t| t.message.as_str()),
        Some("fresh toast")
    );
}

#[test]
fn stale_resync_ledger_action_is_dropped_without_mutating_state() {
    use std::sync::atomic::Ordering;

    let make_entry = |seq: u64, text: &str| pf_core::LedgerEntry {
        seq,
        id: format!("ent_{seq}"),
        actor: "human".into(),
        created_at: "2027-01-01T00:00:00Z".into(),
        refs: Vec::new(),
        payload: pf_core::LedgerPayload::Message {
            role: "human".into(),
            text: text.into(),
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
    };
    let entry_text = |app: &App, seq: u64| -> Option<String> {
        app.state
            .ledger
            .iter()
            .find(|e| e.seq == seq)
            .and_then(|e| match &e.payload {
                pf_core::LedgerPayload::Message { text, .. } => Some(text.clone()),
                _ => None,
            })
    };

    let mut app = App::new_demo(test_cap());
    let generation = app.active_generation();
    app.state.ledger.clear();
    app.state.latest_seq = 10;
    app.latest_seq_atomic.store(10, Ordering::SeqCst);
    app.state
        .upsert_ledger_entries(vec![make_entry(10, "original-10")]);

    let (ctrl_tx, mut ctrl_rx) = tokio::sync::mpsc::unbounded_channel();
    app.set_active_resync(generation, 2, 5);

    // Same generation, stale connection_id: dropped without touching ledger or cursor.
    app.apply_async_action(pf_rex::app::AsyncAction::ResyncLedger {
        generation,
        connection_id: 1,
        resync_id: 5,
        after_seq: 10,
        resync_ctrl_tx: ctrl_tx.clone(),
        entries: vec![
            make_entry(10, "stale-conn-overwrite"),
            make_entry(11, "stale-conn-11"),
        ],
    });
    assert_eq!(entry_text(&app, 10).as_deref(), Some("original-10"));
    assert_eq!(entry_text(&app, 11), None);
    assert_eq!(app.state.latest_seq, 10);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 10);
    assert!(ctrl_rx.try_recv().is_err());

    // Same generation and connection_id, stale resync_id: dropped without touching ledger or cursor.
    app.apply_async_action(pf_rex::app::AsyncAction::ResyncLedger {
        generation,
        connection_id: 2,
        resync_id: 4,
        after_seq: 10,
        resync_ctrl_tx: ctrl_tx.clone(),
        entries: vec![
            make_entry(10, "stale-resync-overwrite"),
            make_entry(11, "stale-resync-11"),
        ],
    });
    assert_eq!(entry_text(&app, 10).as_deref(), Some("original-10"));
    assert_eq!(entry_text(&app, 11), None);
    assert_eq!(app.state.latest_seq, 10);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 10);
    assert!(ctrl_rx.try_recv().is_err());

    // Matching (generation, connection_id, resync_id): applies and sends ResyncCompleted.
    app.apply_async_action(pf_rex::app::AsyncAction::ResyncLedger {
        generation,
        connection_id: 2,
        resync_id: 5,
        after_seq: 10,
        resync_ctrl_tx: ctrl_tx.clone(),
        entries: vec![make_entry(11, "fresh-11")],
    });
    assert_eq!(entry_text(&app, 10).as_deref(), Some("original-10"));
    assert_eq!(entry_text(&app, 11).as_deref(), Some("fresh-11"));
    assert_eq!(app.state.latest_seq, 11);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 11);
    assert!(matches!(
        ctrl_rx.try_recv(),
        Ok(pf_client::WsControl::ResyncCompleted {
            generation: g,
            connection_id: 2,
            resync_id: 5,
            after_seq: 10,
        }) if g == generation
    ));

    // Replaying the already-consumed (generation, connection_id, resync_id) is also ignored.
    app.apply_async_action(pf_rex::app::AsyncAction::ResyncLedger {
        generation,
        connection_id: 2,
        resync_id: 5,
        after_seq: 10,
        resync_ctrl_tx: ctrl_tx,
        entries: vec![
            make_entry(11, "replay-overwrite"),
            make_entry(12, "replay-12"),
        ],
    });
    assert_eq!(entry_text(&app, 11).as_deref(), Some("fresh-11"));
    assert_eq!(entry_text(&app, 12), None);
    assert_eq!(app.state.latest_seq, 11);
    assert_eq!(app.latest_seq_atomic.load(Ordering::SeqCst), 11);
    assert!(ctrl_rx.try_recv().is_err());
}

#[test]
fn failed_approval_rolls_back_status_and_sets_error_toast() {
    let mut app = App::new_demo(test_cap());
    let generation = app.active_generation();
    let apr_id = app.state.approvals[0].id.clone();
    assert_eq!(app.state.approvals[0].status, "pending");

    app.state.approvals[0].status = "approved".into();
    app.apply_async_action(pf_rex::app::AsyncAction::ApprovalFailed {
        generation,
        id: apr_id,
        prev_status: "pending".into(),
        error: "500 boom".into(),
    });
    assert_eq!(app.state.approvals[0].status, "pending");
    assert_eq!(
        app.state.toast.as_ref().map(|t| t.level),
        Some(pf_core::ToastLevel::Error)
    );
    assert!(
        app.state
            .toast
            .as_ref()
            .is_some_and(|t| t.message.contains("500 boom"))
    );
}

#[test]
fn split_send_menu_queues_and_manages_queue_items() {
    let mut app = App::new_demo(test_cap());
    let initial_queue_len = app.state.main_queue().len();
    app.composer.draft = "queued via split menu".into();

    // Open split-send menu with F2, move to "Queue after turn", press Enter to submit.
    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::F(2), KeyModifiers::NONE)));
    assert!(app.composer.split_menu_open);

    let mut term = Terminal::new(TestBackend::new(120, 36)).expect("term");
    app.draw(&mut term).expect("draw split menu");
    let menu_txt = buffer_text(&term);
    assert!(menu_txt.contains("Send now"));
    assert!(menu_txt.contains("Queue after turn"));

    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)));
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Enter,
        KeyModifiers::NONE,
    )));
    assert!(!app.composer.split_menu_open);
    assert!(app.composer.send_mode_queue);
    assert!(app.composer.draft.is_empty());
    assert_eq!(app.state.main_queue().len(), initial_queue_len + 1);

    // Cancel first queued item with Alt+K.
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('k'),
        KeyModifiers::ALT,
    )));
    assert_eq!(app.state.main_queue().len(), initial_queue_len);

    // Send remaining queued item immediately with Alt+X.
    let before_ledger = app.state.ledger.len();
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('x'),
        KeyModifiers::ALT,
    )));
    assert_eq!(
        app.state.main_queue().len(),
        initial_queue_len.saturating_sub(1)
    );
    assert_eq!(app.state.ledger.len(), before_ledger + 1);
}

#[test]
fn all_milestone_2_and_3_views_render_wide_and_narrow_without_panics_or_raw_paths() {
    use pf_core::MainSurface;
    use pf_media::ZoomTarget;
    use pf_rex::ui::media_overlay::{MediaOverlayManager, MediaSlot};
    use ratatui::layout::Rect;

    let mut app = App::new_demo(test_cap());
    let mut wide = Terminal::new(TestBackend::new(140, 42)).expect("wide");
    let mut narrow = Terminal::new(TestBackend::new(46, 24)).expect("narrow");

    // 1. Library List + Grid
    app.state.main_surface = MainSurface::Library;
    app.library_ui.view_mode = pf_core::LibraryViewMode::List;
    app.draw(&mut wide).expect("lib list wide");
    app.draw(&mut narrow).expect("lib list narrow");
    let lib_txt = buffer_text(&wide);
    assert!(lib_txt.contains("Library"));
    assert!(lib_txt.contains("Pages"));
    assert!(lib_txt.contains("Designs"));
    assert!(lib_txt.contains("End-to-end"), "hyphen must be preserved");
    assert!(!lib_txt.contains("sources:"), "no frontmatter leak");

    app.library_ui.view_mode = pf_core::LibraryViewMode::Grid;
    app.draw(&mut wide).expect("lib grid wide");
    assert!(
        !app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "Library grid wide must reserve a media slot for design thumbnails"
    );
    app.draw(&mut narrow).expect("lib grid narrow");
    assert!(
        !app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "Unoccluded narrow Library grid must keep media slot active"
    );
    // Explicitly open narrow drawer with Ctrl+B: rail_area becomes clickable Some(drawer) and clears media slots.
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('b'),
        KeyModifiers::CONTROL,
    )));
    app.draw(&mut narrow).expect("lib grid narrow drawer open");
    assert!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .rail_area
            .is_some(),
        "open narrow drawer must expose clickable rail_area"
    );
    assert!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "open narrow drawer must clear media slots"
    );
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('b'),
        KeyModifiers::CONTROL,
    )));

    // 2. Page Reader + Comments panel (zero raw ::page / ::design directives!)
    app.open_page("pg_spec");
    app.reader_ui.comments_open = true;
    app.draw(&mut wide).expect("page wide");
    app.draw(&mut narrow).expect("page narrow");
    let pg_txt = buffer_text(&wide);
    assert!(pg_txt.contains("Rust Rex Client Spec"));
    assert!(pg_txt.contains("Comments & Review Tray"));
    assert!(pg_txt.contains("real tgk-protocol Kitty graphics"));
    assert!(pg_txt.contains("[Page: Kitty Graphics Notes]"));
    assert!(pg_txt.contains("[Design: Five-Concept Terminal Shell]"));
    assert!(!pg_txt.contains("::page{"), "raw ::page directive leaked");
    assert!(
        !pg_txt.contains("::design{"),
        "raw ::design directive leaked"
    );

    // 3. Design Reader + Zoom overlay (retains real design_id!)
    app.open_design("des_shell");
    app.draw(&mut wide).expect("design wide");
    app.draw(&mut narrow).expect("design narrow");
    let des_txt = buffer_text(&wide);
    assert!(des_txt.contains("Five-Concept Terminal Shell"));
    assert!(des_txt.contains("Main + Ledger Shell"));

    app.zoom_target = Some(ZoomTarget::DesignScreen {
        title: "Five-Concept Terminal Shell".into(),
        screen_title: "Main + Ledger Shell".into(),
        subtitle: "Fullscreen zoom check".into(),
        design_id: Some("des_shell".into()),
        thumbnail_rev: Some("trev_1".into()),
        image_bytes: None,
        html_preview: Some("<div>Preview</div>".into()),
    });
    app.draw(&mut wide).expect("zoom wide");
    app.draw(&mut narrow).expect("zoom narrow");
    assert!(buffer_text(&wide).contains("Zoom:"));
    assert_eq!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .first()
            .and_then(|s| s.design_id.as_deref()),
        Some("des_shell"),
        "zoom must forward real design_id"
    );
    app.zoom_target = None;

    // 4. Wiki + Usage telemetry + Cull banner (ZERO raw .md paths or sources:)
    app.state.wiki_cull_batches[0]
        .proposals
        .push(pf_core::WikiCullProposal {
            path: "/projects/sample/rules.md".to_string(),
            action: "promote".to_string(),
            reason: "Recurring rule belongs in doctrine".to_string(),
            target_path: Some("/domains/doctrine.md".to_string()),
        });
    app.open_wiki(Some("/root.md"));
    app.wiki_ui.cull_expanded = true;
    app.draw(&mut wide).expect("wiki wide");
    app.draw(&mut narrow).expect("wiki narrow");
    let wiki_txt = buffer_text(&wide);
    assert!(wiki_txt.contains("Operating Root"));
    assert!(wiki_txt.contains("18 reads"));
    assert!(wiki_txt.contains("Wiki Cull Audit"));
    assert!(wiki_txt.contains("[promote]"));
    assert!(wiki_txt.contains("→ Doctrine"));
    assert!(
        !wiki_txt.contains(".md"),
        "raw .md path leaked in Wiki: {wiki_txt}"
    );
    assert!(!wiki_txt.contains("sources:"), "sources: leaked in Wiki");

    // 5. New Tab (Ctrl+T)
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('t'),
        KeyModifiers::CONTROL,
    )));
    assert_eq!(app.state.main_surface, MainSurface::NewTab);
    app.draw(&mut wide).expect("newtab wide");
    app.draw(&mut narrow).expect("newtab narrow");
    let nt_txt = buffer_text(&wide);
    assert!(nt_txt.contains("New Page"));
    assert!(nt_txt.contains("New Design"));

    // 6. Settings + [m] opens collapsed model picker visibly (no invisible focus trap!)
    app.state.main_surface = MainSurface::Settings;
    app.draw(&mut wide).expect("settings wide");
    app.draw(&mut narrow).expect("settings narrow");
    let set_txt = buffer_text(&wide);
    assert!(set_txt.contains("Default Model & Reasoning"));
    assert!(set_txt.contains("Neon"));
    assert!(set_txt.contains("Alt+T"));

    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('m'),
        KeyModifiers::NONE,
    )));
    assert!(app.composer.model_picker_open);
    app.draw(&mut wide).expect("settings model picker");
    assert!(
        buffer_text(&wide).contains("Reasoning:"),
        "model picker must render visibly on Settings"
    );
    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)));

    // 7. Real Kitty + tmux passthrough overlay manager test (pre-encoded placement, zero UI decode!)
    let tmux_cap = MediaCapability {
        mode: GraphicsMode::UnicodePlaceholder,
        terminal: "Rex".into(),
        in_tmux: true,
        over_ssh: false,
        tmux_passthrough_hint: Some("set -g allow-passthrough on".into()),
    };
    let mut overlay = MediaOverlayManager::new(tmux_cap.clone());
    let png = pf_media::generate_demo_thumbnail_png(64, 32, 0);
    let decoded = pf_media::decode_and_fit(&png, 12, 6, 8, 16).expect("decode");
    let backend = pf_media::ProtocolMediaBackend::new(tmux_cap);
    let id = overlay.cache.allocate_id();
    let transmit_bytes = pf_media::MediaBackend::encode_rgba_placement(
        &backend,
        id,
        decoded.width,
        decoded.height,
        12,
        6,
        &decoded.rgba,
    )
    .expect("encode");
    overlay.store_encoded_placement(
        "thumb_1@12x6".into(),
        pf_media::CachedPlacement {
            image_id: id,
            width_px: decoded.width,
            height_px: decoded.height,
            cols: 12,
            rows: 6,
            transmit_bytes,
        },
    );
    let bytes = overlay.build_flush_bytes(&[MediaSlot {
        key: "thumb_1".into(),
        design_id: Some("des_shell".into()),
        thumbnail_rev: Some("r1".into()),
        rect: Rect::new(4, 3, 12, 6),
        seed: 0,
    }]);
    assert!(!bytes.is_empty());
    assert!(bytes.windows(7).any(|w| w == b"\x1bPtmux;"));
    assert!(String::from_utf8_lossy(&bytes).contains('\u{10EEEE}'));

    // Clearing active slots emits delete command
    let del_bytes = overlay.build_flush_bytes(&[]);
    assert!(del_bytes.starts_with(b"\x1bPtmux;\x1b\x1b_Ga=d"));

    // Invalidating design queues delete command flushed on next build_flush_bytes
    overlay.store_encoded_placement(
        "design_thumb:des_shell:r1@12x6".into(),
        pf_media::CachedPlacement {
            image_id: 99,
            width_px: 10,
            height_px: 10,
            cols: 12,
            rows: 6,
            transmit_bytes: vec![1, 2, 3],
        },
    );
    let inv = overlay.invalidate_design("des_shell");
    assert_eq!(inv, vec![99]);
    let inv_bytes = overlay.build_flush_bytes(&[]);
    assert!(inv_bytes.starts_with(b"\x1bPtmux;\x1b\x1b_Ga=d"));
}

#[test]
fn wcag_aa_contrast_passes_all_semantic_pairs_dark_and_light() {
    use pf_rex::ui::theme::{Theme, wcag_contrast_ratio};

    for theme in [Theme::dark(), Theme::light()] {
        let name = format!("{:?}", theme.kind);
        let bgs = [
            ("bg", theme.bg),
            ("surface", theme.surface),
            ("sidebar_bg", theme.sidebar_bg),
            ("active_bg", theme.active_bg),
        ];
        let fgs = [
            ("text", theme.text),
            ("heading", theme.heading),
            ("muted", theme.muted),
            ("subtle", theme.subtle),
            ("accent", theme.accent),
            ("success", theme.success),
            ("warning", theme.warning),
            ("danger", theme.danger),
            ("info", theme.info),
        ];
        for (bg_name, bg) in bgs {
            for (fg_name, fg) in fgs {
                let ratio = wcag_contrast_ratio(fg, bg);
                assert!(
                    ratio >= 4.5,
                    "{name} {fg_name} on {bg_name} contrast {ratio:.2}:1 < 4.5:1"
                );
            }
        }
        let btn_ratio = wcag_contrast_ratio(theme.on_accent, theme.accent);
        assert!(
            btn_ratio >= 4.5,
            "{name} on_accent on accent contrast {btn_ratio:.2}:1 < 4.5:1"
        );
    }
}

#[test]
fn rollbacks_sequence_guards_and_input_hygiene() {
    let mut app = App::new_demo(test_cap());
    let generation = app.active_generation();

    // Wiki cull failure rolls back status
    let batch_id = app.state.wiki_cull_batches[0].id.clone();
    app.state.wiki_cull_batches[0].status = "approved".into();
    app.apply_async_action(pf_rex::app::AsyncAction::WikiCullActionFailed {
        generation,
        batch_id,
        prev_status: "pending_review".into(),
        error: "500 err".into(),
    });
    assert_eq!(app.state.wiki_cull_batches[0].status, "pending_review");

    // Modified Ctrl/Alt char never leaks into draft
    app.composer.draft.clear();
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('d'),
        KeyModifiers::CONTROL,
    )));
    assert!(app.composer.draft.is_empty());

    // Ledger Alt+F cycles filter and Alt+S enters search mode
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('l'),
        KeyModifiers::ALT,
    )));
    let before = app.state.ledger_filter;
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('f'),
        KeyModifiers::ALT,
    )));
    assert_ne!(app.state.ledger_filter, before);
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('s'),
        KeyModifiers::ALT,
    )));
    assert!(app.ledger_searching);
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char('x'),
        KeyModifiers::NONE,
    )));
    assert_eq!(app.state.ledger_query, "x");
}

#[test]
fn review_send_failure_restores_draft_tray_and_notifies() {
    let mut app = App::new_demo(test_cap());
    let generation = app.active_generation();
    let note = pf_core::DraftReviewNote {
        id: "draft_1".into(),
        artifact_kind: "page".into(),
        artifact_id: "pg_spec".into(),
        screen_id: None,
        comment_id: Some("cmt_1".into()),
        body: "Keep end-to-end check".into(),
        section_heading: None,
    };
    app.apply_async_action(pf_rex::app::AsyncAction::ReviewSendFailed {
        generation,
        restore_notes: vec![note],
        error: "503 unavailable".into(),
    });
    assert_eq!(app.state.draft_review_notes.len(), 1);
    assert_eq!(
        app.state.toast.as_ref().map(|t| t.level),
        Some(pf_core::ToastLevel::Error)
    );
}

#[test]
fn raw_bytes_cap_resize_delete_wiki_tree_seq_and_zoom_bytes() {
    use pf_rex::ui::media_overlay::{MediaOverlayManager, MediaSlot};
    use ratatui::layout::Rect;

    // 1. Bounded raw image cache is true LRU (a read entry survives eviction ahead of older unread)
    // and rejects oversized single items.
    let cap = MediaCapability {
        mode: GraphicsMode::KittyInline,
        terminal: "Rex".into(),
        in_tmux: false,
        over_ssh: true,
        tmux_passthrough_hint: None,
    };
    let mut overlay = MediaOverlayManager::with_raw_budget(cap, 100);
    overlay.store_raw_bytes("k1", vec![1; 40]);
    overlay.store_raw_bytes("k2", vec![2; 40]);
    // Reading k1 promotes it to MRU so k2 is evicted next instead of k1.
    assert_eq!(overlay.get_raw_bytes("k1"), Some(vec![1; 40]));
    overlay.store_raw_bytes("k3", vec![3; 40]);
    assert!(
        overlay.raw_bytes.contains_key("k1"),
        "read LRU entry k1 must survive eviction"
    );
    assert!(
        !overlay.raw_bytes.contains_key("k2"),
        "older unread entry k2 must be evicted"
    );
    assert!(overlay.raw_bytes.contains_key("k3"));
    assert_eq!(overlay.raw_resident_bytes(), 80);
    overlay.store_raw_bytes("huge", vec![9; 150]);
    assert!(!overlay.raw_bytes.contains_key("huge"));

    // 2. Replacing an active Kitty image ID on resize emits delete for the previous ID.
    overlay.store_encoded_placement(
        "slot_a@10x5".into(),
        pf_media::CachedPlacement {
            image_id: 11,
            width_px: 80,
            height_px: 80,
            cols: 10,
            rows: 5,
            transmit_bytes: vec![b'X'],
        },
    );
    let _ = overlay.build_flush_bytes(&[MediaSlot {
        key: "slot_a".into(),
        design_id: None,
        thumbnail_rev: None,
        rect: Rect::new(0, 0, 10, 5),
        seed: 0,
    }]);
    overlay.store_encoded_placement(
        "slot_a@20x10".into(),
        pf_media::CachedPlacement {
            image_id: 22,
            width_px: 160,
            height_px: 160,
            cols: 20,
            rows: 10,
            transmit_bytes: vec![b'Y'],
        },
    );
    let resized_bytes = overlay.build_flush_bytes(&[MediaSlot {
        key: "slot_a".into(),
        design_id: None,
        thumbnail_rev: None,
        rect: Rect::new(0, 0, 20, 10),
        seed: 0,
    }]);
    let resized_str = String::from_utf8_lossy(&resized_bytes);
    assert!(
        resized_str.contains("a=d,d=I,i=11"),
        "expected delete for replaced image ID 11, got: {resized_str:?}"
    );

    // 3. Stale WikiTreeLoaded sequence is ignored, newer sequence updates tree.
    let mut app = App::new_demo(test_cap());
    let generation = app.active_generation();
    app.apply_async_action(pf_rex::app::AsyncAction::WikiTreeLoaded {
        generation,
        seq: 10,
        entries: vec![pf_core::WikiTreeEntry {
            path: "/fresh.md".into(),
            title: "Fresh".into(),
            summary: "Newer tree".into(),
            ..pf_core::WikiTreeEntry::default()
        }],
    });
    assert_eq!(app.state.wiki_tree.len(), 1);
    app.apply_async_action(pf_rex::app::AsyncAction::WikiTreeLoaded {
        generation,
        seq: 5,
        entries: Vec::new(),
    });
    assert_eq!(app.state.wiki_tree.len(), 1, "older seq must be ignored");

    // 4. PlacementEncoded fills image_bytes on an active matching zoom target,
    // and ignores stale thumbnail revisions.
    app.zoom_target = Some(pf_media::ZoomTarget::DesignScreen {
        title: "Shell".into(),
        screen_title: "Preview".into(),
        subtitle: "desc".into(),
        design_id: Some("des_shell".into()),
        thumbnail_rev: Some("trev_2".into()),
        image_bytes: None,
        html_preview: None,
    });
    app.apply_async_action(pf_rex::app::AsyncAction::PlacementEncoded {
        generation,
        key: "design_thumb:des_shell:trev_1".into(),
        cache_key: "design_thumb:des_shell:trev_1@10x5".into(),
        raw_bytes: vec![1, 2, 3, 4],
        placement: pf_media::CachedPlacement {
            image_id: 32,
            width_px: 10,
            height_px: 10,
            cols: 10,
            rows: 5,
            transmit_bytes: vec![1],
        },
    });
    assert_eq!(
        app.zoom_target.as_ref().and_then(|z| z.image_bytes()),
        None,
        "stale thumbnail rev must not populate active zoom target"
    );
    app.apply_async_action(pf_rex::app::AsyncAction::PlacementEncoded {
        generation,
        key: "design_thumb:des_shell:trev_2".into(),
        cache_key: "design_thumb:des_shell:trev_2@10x5".into(),
        raw_bytes: vec![137, 80, 78, 71],
        placement: pf_media::CachedPlacement {
            image_id: 33,
            width_px: 10,
            height_px: 10,
            cols: 10,
            rows: 5,
            transmit_bytes: vec![1],
        },
    });
    assert_eq!(
        app.zoom_target.as_ref().and_then(|z| z.image_bytes()),
        Some(&[137_u8, 80, 78, 71][..])
    );
}

#[test]
fn wiki_nests_collapsible_subfolders_auto_expands_search_and_hides_raw_md_paths() {
    use pf_rex::ui::wiki::WikiVisibleRow;

    let mut app = App::new_demo(test_cap());
    app.open_wiki(Some("/root.md"));

    // Verify nested hierarchy: Operating Root at depth 0, Domains -> Design / Hosts, Projects -> Client.
    let rows = app.wiki_ui.visible_rows(&app.state);
    let summary: Vec<(usize, String, bool)> = rows
        .iter()
        .map(|r| match r {
            WikiVisibleRow::Folder { depth, label, .. } => (*depth, label.clone(), true),
            WikiVisibleRow::Page { depth, label, .. } => (*depth, label.clone(), false),
        })
        .collect();
    assert_eq!(summary[0], (0, "Operating Root".into(), false));
    assert!(summary.contains(&(0, "Domains".into(), true)));
    assert!(summary.contains(&(1, "Design".into(), true)));
    assert!(summary.contains(&(2, "Visual Craft".into(), false)));
    assert!(summary.contains(&(1, "Hosts".into(), true)));
    assert!(summary.contains(&(2, "Alpha Host".into(), false)));
    assert!(summary.contains(&(2, "Beta Host".into(), false)));
    assert!(summary.contains(&(0, "Projects".into(), true)));
    assert!(summary.contains(&(1, "Client".into(), true)));
    assert!(summary.contains(&(2, "Rex Client".into(), false)));
    assert!(summary.contains(&(2, "Desktop Shell".into(), false)));
    assert!(summary.contains(&(2, "Mobile App".into(), false)));

    // Render wide and narrow: zero raw `.md` paths and zero `sources:`.
    let mut wide = Terminal::new(TestBackend::new(120, 36)).expect("wide");
    let mut narrow = Terminal::new(TestBackend::new(46, 24)).expect("narrow");
    app.draw(&mut wide).expect("wiki wide");
    app.draw(&mut narrow).expect("wiki narrow");
    let wide_txt = buffer_text(&wide);
    let narrow_txt = buffer_text(&narrow);
    assert!(wide_txt.contains("Domains"));
    assert!(wide_txt.contains("Hosts"));
    assert!(wide_txt.contains("Alpha Host"));
    assert!(!wide_txt.contains(".md"), "raw .md leaked wide: {wide_txt}");
    assert!(!wide_txt.contains("sources:"), "sources: leaked wide");
    assert!(
        !narrow_txt.contains(".md"),
        "raw .md leaked narrow: {narrow_txt}"
    );

    // Move Down to `Domains` folder (index 1) and collapse with Enter.
    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)));
    assert_eq!(app.wiki_ui.selected, 1);
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Enter,
        KeyModifiers::NONE,
    )));
    let collapsed = app.wiki_ui.visible_rows(&app.state);
    assert!(
        !collapsed.iter().any(|r| matches!(
            r,
            WikiVisibleRow::Page { label, .. } if label == "Alpha Host"
        )),
        "collapsing Domains must hide nested Alpha Host"
    );

    // Render collapsed folder overview cleanly without raw `.md`.
    app.draw(&mut wide).expect("wiki folder overview");
    let folder_txt = buffer_text(&wide);
    assert!(folder_txt.contains("Collapsed"));
    assert!(!folder_txt.contains(".md"));

    // Search auto-expands collapsed ancestor folders without mutating collapsed_folders.
    app.wiki_ui.query = "alpha".into();
    let searched = app.wiki_ui.visible_rows(&app.state);
    assert!(searched.iter().any(|r| matches!(
        r,
        WikiVisibleRow::Folder { label, expanded: true, .. } if label == "Domains"
    )));
    assert!(searched.iter().any(|r| matches!(
        r,
        WikiVisibleRow::Folder { label, expanded: true, .. } if label == "Hosts"
    )));
    assert!(searched.iter().any(|r| matches!(
        r,
        WikiVisibleRow::Page { label, .. } if label == "Alpha Host"
    )));
    assert!(!searched.iter().any(|r| matches!(
        r,
        WikiVisibleRow::Page { label, .. } if label == "Mobile App"
    )));

    // Clearing search restores collapsed state.
    app.wiki_ui.query.clear();
    assert!(app.wiki_ui.collapsed_folders.contains("domains"));
    let restored = app.wiki_ui.visible_rows(&app.state);
    assert!(!restored.iter().any(|r| matches!(
        r,
        WikiVisibleRow::Page { label, .. } if label == "Alpha Host"
    )));

    // Expand Domains with Space, expand/enter with Right, navigate Left back to parent.
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Char(' '),
        KeyModifiers::NONE,
    )));
    assert!(!app.wiki_ui.collapsed_folders.contains("domains"));
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Right,
        KeyModifiers::NONE,
    )));
    assert!(matches!(
        app.wiki_ui.selected_row(&app.state),
        Some(WikiVisibleRow::Folder { key, .. }) if key == "domains/design"
    ));
    // Collapse Design with Left.
    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::Left, KeyModifiers::NONE)));
    assert!(app.wiki_ui.collapsed_folders.contains("domains/design"));
    // Left again jumps to parent folder Domains.
    app.handle_term_event(Event::Key(KeyEvent::new(KeyCode::Left, KeyModifiers::NONE)));
    assert!(matches!(
        app.wiki_ui.selected_row(&app.state),
        Some(WikiVisibleRow::Folder { key, .. }) if key == "domains"
    ));

    // open_wiki auto-expands collapsed ancestors of the target path.
    app.wiki_ui.collapsed_folders.insert("domains".into());
    app.open_wiki(Some("/domains/hosts/alpha.md"));
    assert!(!app.wiki_ui.collapsed_folders.contains("domains"));
    assert!(!app.wiki_ui.collapsed_folders.contains("domains/hosts"));
    assert_eq!(
        app.wiki_ui
            .selected_entry(&app.state)
            .map(|e| e.path.as_str()),
        Some("/domains/hosts/alpha.md")
    );
}

#[test]
fn wiki_tree_mouse_clicks_toggle_folders_and_select_pages() {
    use crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
    use pf_rex::ui::wiki::WikiVisibleRow;

    let mut app = App::new_demo(test_cap());
    app.open_wiki(Some("/root.md"));
    let mut wide = Terminal::new(TestBackend::new(120, 36)).expect("wide");
    app.draw(&mut wide).expect("draw wiki");

    // Click the `Domains` folder row (row index 1) to collapse it.
    let domains_hit = app
        .last_layout
        .as_ref()
        .expect("layout")
        .wiki_hits
        .iter()
        .find(|h| h.row_index == 1 && h.is_folder)
        .expect("domains folder hit")
        .clone();
    app.handle_term_event(Event::Mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: domains_hit.rect.x + 1,
        row: domains_hit.rect.y,
        modifiers: KeyModifiers::NONE,
    }));
    assert!(app.wiki_ui.collapsed_folders.contains("domains"));
    assert!(
        !app.wiki_ui
            .visible_rows(&app.state)
            .iter()
            .any(|r| matches!(
                r,
                WikiVisibleRow::Page { label, .. } if label == "Alpha Host"
            ))
    );

    // Redraw and click `Domains` again to re-expand it.
    app.draw(&mut wide).expect("draw collapsed");
    let domains_hit2 = app
        .last_layout
        .as_ref()
        .expect("layout")
        .wiki_hits
        .iter()
        .find(|h| h.row_index == 1 && h.is_folder)
        .expect("domains folder hit 2")
        .clone();
    app.handle_term_event(Event::Mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: domains_hit2.rect.x + 1,
        row: domains_hit2.rect.y,
        modifiers: KeyModifiers::NONE,
    }));
    assert!(!app.wiki_ui.collapsed_folders.contains("domains"));

    // Redraw and click the `Alpha Host` page row.
    app.draw(&mut wide).expect("draw expanded");
    let rows = app.wiki_ui.visible_rows(&app.state);
    let alpha_idx = rows
        .iter()
        .position(|r| matches!(r, WikiVisibleRow::Page { entry, .. } if entry.path == "/domains/hosts/alpha.md"))
        .expect("alpha idx");
    let alpha_hit = app
        .last_layout
        .as_ref()
        .expect("layout")
        .wiki_hits
        .iter()
        .find(|h| h.row_index == alpha_idx && !h.is_folder)
        .expect("alpha page hit")
        .clone();
    app.handle_term_event(Event::Mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column: alpha_hit.rect.x + 1,
        row: alpha_hit.rect.y,
        modifiers: KeyModifiers::NONE,
    }));
    assert_eq!(
        app.wiki_ui
            .selected_entry(&app.state)
            .map(|e| e.path.as_str()),
        Some("/domains/hosts/alpha.md")
    );
}

#[test]
fn wiki_search_isolates_fold_state_and_open_wiki_clears_hiding_search() {
    use pf_rex::ui::wiki::WikiVisibleRow;

    let mut app = App::new_demo(test_cap());
    app.open_wiki(Some("/root.md"));
    // Pre-collapse `projects`, leave `domains` expanded.
    app.wiki_ui.collapsed_folders.insert("projects".into());

    // Enter search matching `alpha`, then collapse `Domains` while search is active.
    app.wiki_ui.query = "alpha".into();
    app.wiki_ui.selected = 0;
    let search_rows = app.wiki_ui.visible_rows(&app.state);
    assert!(matches!(
        search_rows.first(),
        Some(WikiVisibleRow::Folder { key, expanded: true, .. }) if key == "domains"
    ));
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Enter,
        KeyModifiers::NONE,
    )));
    assert!(app.wiki_ui.search_collapsed_folders.contains("domains"));
    assert!(
        !app.wiki_ui.collapsed_folders.contains("domains"),
        "search fold must not mutate saved collapsed_folders"
    );
    assert!(app.wiki_ui.collapsed_folders.contains("projects"));

    // Clearing search via Backspace restores exact pre-search fold state (`domains` expanded, `projects` collapsed).
    app.wiki_ui.query = "a".into();
    app.wiki_ui.searching = true;
    app.handle_term_event(Event::Key(KeyEvent::new(
        KeyCode::Backspace,
        KeyModifiers::NONE,
    )));
    assert!(app.wiki_ui.query.is_empty());
    assert!(app.wiki_ui.search_collapsed_folders.is_empty());
    assert!(!app.wiki_ui.collapsed_folders.contains("domains"));
    assert!(app.wiki_ui.collapsed_folders.contains("projects"));

    // open_wiki clears an active search that hides the target and expands its ancestors.
    app.wiki_ui.searching = false;
    app.wiki_ui.query = "alpha".into();
    app.wiki_ui
        .search_collapsed_folders
        .insert("domains".into());
    app.wiki_ui
        .collapsed_folders
        .insert("projects/client".into());
    app.open_wiki(Some("/projects/client/mobile.md"));
    assert!(app.wiki_ui.query.is_empty());
    assert!(app.wiki_ui.search_collapsed_folders.is_empty());
    assert!(!app.wiki_ui.collapsed_folders.contains("projects"));
    assert!(!app.wiki_ui.collapsed_folders.contains("projects/client"));
    assert_eq!(
        app.wiki_ui
            .selected_entry(&app.state)
            .map(|e| e.path.as_str()),
        Some("/projects/client/mobile.md")
    );
}

#[test]
fn ledger_preserves_review_badge_at_narrow_width() {
    let mut app = App::new_demo(test_cap());
    app.state.main_view_mode = pf_core::MainViewMode::Ledger;
    app.state.threads.insert(
        "thr_rev_long_title".to_string(),
        pf_core::ThreadRecord {
            id: "thr_rev_long_title".to_string(),
            parent_id: "main".to_string(),
            root_ancestor_id: "thr_rev_long_title".to_string(),
            depth: 1,
            fork_ref: "main".to_string(),
            title: "Extremely long reviewer thread title that definitely exceeds a narrow forty-six column terminal viewport"
                .to_string(),
            goal: "Verify narrow Ledger badge visibility".to_string(),
            role: "reviewer".to_string(),
            status: pf_core::ThreadStatus::Active,
            interactive: Some(false),
            origin: None,
            cwd: None,
            host: "local".to_string(),
            wiki_commit: "abc1234".to_string(),
            wiki_paths: Vec::new(),
            land_summary: None,
            created_at: "2026-12-31T21:40:00Z".to_string(),
            updated_at: "2026-12-31T21:41:00Z".to_string(),
            sealed_at: None,
        },
    );

    let mut narrow = Terminal::new(TestBackend::new(46, 24)).expect("narrow");
    app.draw(&mut narrow).expect("draw narrow ledger");
    let text = buffer_text(&narrow);
    assert!(
        text.contains("[Review]"),
        "expected [Review] badge to remain visible at 46x24, got:\n{text}"
    );
}

#[test]
fn attention_dock_and_drawer_render_all_postures_dark_and_light() {
    for (w, h, expected_hint) in [
        (46, 24, "[Ctrl+A]"),
        (80, 24, "[Ctrl+A open]"),
        (140, 40, "[Ctrl+A open · d discuss]"),
    ] {
        for light in [false, true] {
            let mut app = App::new_demo(test_cap());
            if light {
                app.theme = app.theme.toggle();
            }
            // Force a very long title to prove right-hand shortcut hint is never truncated.
            let mut items = app.state.open_attention_items();
            items[0].title =
                "Extremely long approval request title that would otherwise swallow the hint"
                    .to_string();
            app.state.set_attention_snapshot(items);

            let mut term = Terminal::new(TestBackend::new(w, h)).expect("term");
            app.draw(&mut term).expect("draw dock");
            let txt = buffer_text(&term);
            assert!(
                txt.contains("● 4 Attention"),
                "dock prefix missing at {w}x{h} light={light}: {txt}"
            );
            assert!(
                txt.contains(expected_hint),
                "dock hint {expected_hint} truncated at {w}x{h} light={light}: {txt}"
            );

            app.attention_open = true;
            // Find the approval item and assert approval key hints render cleanly.
            let apr_idx = app
                .state
                .open_attention_items()
                .iter()
                .position(|i| i.kind == pf_core::AttentionKind::Approval)
                .expect("approval seeded");
            app.attention_selected = apr_idx;
            let apr_id = app.state.open_attention_items()[apr_idx].id.clone();
            let mut term2 = Terminal::new(TestBackend::new(w, h)).expect("term2");
            app.draw(&mut term2).expect("draw drawer");
            let txt2 = buffer_text(&term2);
            assert!(
                txt2.contains("(Esc close)"),
                "drawer title truncated at {w}x{h} light={light}: {txt2}"
            );
            assert!(
                txt2.contains("a allow · S session · n deny · d discuss"),
                "approval hints missing at {w}x{h} light={light}: {txt2}"
            );

            // Pending badge + error row render visibly in both dark & light themes.
            app.state.mark_attention_pending(&apr_id);
            app.state.attention_error = Some("HTTP 500 server error".into());
            let mut term3 = Terminal::new(TestBackend::new(w, h)).expect("term3");
            app.draw(&mut term3).expect("draw pending/error drawer");
            let txt3 = buffer_text(&term3);
            assert!(
                txt3.contains("[sending…]"),
                "pending badge missing at {w}x{h} light={light}: {txt3}"
            );
            assert!(
                txt3.contains("Error: HTTP 500 server error"),
                "error row missing at {w}x{h} light={light}: {txt3}"
            );
        }
    }
}

#[test]
fn attention_drawer_shows_notice_custom_action_and_kind_hints() {
    let mut app = App::new_demo(test_cap());
    app.state.set_attention_snapshot(vec![
        pf_core::AttentionItem {
            id: "att_notice_act".into(),
            kind: pf_core::AttentionKind::Notice,
            title: "Worker stalled".into(),
            body: "Click retry to resume.".into(),
            action: Some(serde_json::json!({
                "label": "Retry",
                "kind": "retry_thread",
                "target": "thr_1"
            })),
            created_at: "2026-01-01T00:00:00Z".into(),
            ..Default::default()
        },
        pf_core::AttentionItem {
            id: "att_sec".into(),
            kind: pf_core::AttentionKind::Secret,
            title: "Token".into(),
            created_at: "2026-01-01T00:01:00Z".into(),
            ..Default::default()
        },
    ]);
    app.attention_open = true;
    app.attention_selected = 0; // Secret sorts first
    let mut term = Terminal::new(TestBackend::new(80, 24)).expect("term");
    app.draw(&mut term).expect("draw secret");
    assert!(buffer_text(&term).contains("s enter secret · d discuss"));

    app.attention_selected = 1; // Notice with action
    let mut term2 = Terminal::new(TestBackend::new(80, 24)).expect("term2");
    app.draw(&mut term2).expect("draw notice");
    let txt2 = buffer_text(&term2);
    assert!(txt2.contains("Enter: Retry"), "{txt2}");
    assert!(
        txt2.contains("Enter Retry · x dismiss · d discuss"),
        "{txt2}"
    );
}

#[test]
fn discuss_tether_own_row_no_overlap() {
    let mut app = App::new_demo(test_cap());
    app.attention_open = true;
    app.handle_term_event(Event::Key(crossterm::event::KeyEvent::new(
        crossterm::event::KeyCode::Char('d'),
        crossterm::event::KeyModifiers::NONE,
    )));
    assert!(app.discuss_attached.is_some());
    app.composer.draft = "k".into();
    let mut term = Terminal::new(TestBackend::new(80, 24)).expect("term");
    app.draw(&mut term).expect("draw");
    let txt = buffer_text(&term);
    assert!(txt.contains("Discussing:"), "{txt}");
    assert!(txt.contains("k▌"), "typed input must render cleanly: {txt}");
    assert!(
        !txt.contains("k▌scussing"),
        "tether overlapped draft: {txt}"
    );
}

#[test]
fn empty_queue_discuss_shows_pill_and_draft_on_distinct_rows_dark_and_light() {
    for (w, h) in [(80, 24), (46, 24)] {
        for light in [false, true] {
            let mut app = App::new_demo(test_cap());
            if light {
                app.theme = app.theme.toggle();
            }
            app.state.queue.clear();
            assert!(app.state.visible_main_queue().is_empty());

            app.attention_open = true;
            app.handle_term_event(Event::Key(KeyEvent::new(
                KeyCode::Char('d'),
                KeyModifiers::NONE,
            )));
            assert!(app.discuss_attached.is_some());
            app.composer.draft = "hello world".into();

            let mut term = Terminal::new(TestBackend::new(w, h)).expect("term");
            app.draw(&mut term).expect("draw empty-queue discuss");
            let txt = buffer_text(&term);
            let lines: Vec<&str> = txt.lines().collect();

            let dock_row = lines
                .iter()
                .position(|l| l.contains("● 4 Attention"))
                .unwrap_or_else(|| panic!("dock missing at {w}x{h} light={light}:\n{txt}"));
            let pill_row = lines
                .iter()
                .position(|l| l.contains("Discussing:") && l.contains("(Esc to clear)"))
                .unwrap_or_else(|| panic!("discuss pill missing at {w}x{h} light={light}:\n{txt}"));
            let draft_row = lines
                .iter()
                .position(|l| l.contains("hello world▌"))
                .unwrap_or_else(|| {
                    panic!("typed draft+cursor missing at {w}x{h} light={light}:\n{txt}")
                });

            assert!(
                dock_row < pill_row && pill_row < draft_row,
                "expected dock < pill < draft at {w}x{h} light={light}, got dock={dock_row} pill={pill_row} draft={draft_row}:\n{txt}"
            );
        }
    }
}

#[test]
fn dock_and_queue_coexist_with_optical_padding_and_flush_drawer() {
    for (w, h, expected_hint) in [
        (80, 24, "[Ctrl+A open]"),
        (140, 40, "[Ctrl+A open · d discuss]"),
    ] {
        let mut app = App::new_demo(test_cap());
        assert_eq!(app.state.visible_main_queue().len(), 1);

        let mut term = Terminal::new(TestBackend::new(w, h)).expect("term");
        app.draw(&mut term).expect("draw dock+queue");
        let txt = buffer_text(&term);
        let lines: Vec<&str> = txt.lines().collect();

        let dock_row = lines
            .iter()
            .position(|l| l.contains("● 4 Attention") && l.contains(expected_hint))
            .unwrap_or_else(|| panic!("dock missing at {w}x{h}:\n{txt}"));
        let queue_row = lines
            .iter()
            .position(|l| l.contains("Queued (1):"))
            .unwrap_or_else(|| panic!("Queued (1) hidden by dock at {w}x{h}:\n{txt}"));
        assert!(
            lines[queue_row].contains("  [Alt+X send · Alt+K drop] "),
            "Queued (1) suffix clipped or missing trailing pad at {w}x{h}: {:?}",
            lines[queue_row]
        );
        assert!(
            dock_row < queue_row,
            "dock must render above Queued (1) at {w}x{h}: dock={dock_row} queue={queue_row}"
        );

        // Optical 1-space leading/trailing padding aligns with Main / Queued (1) / footer.
        let content_x = if w >= 80 { 28 } else { 0 };
        let dock_slice = &lines[dock_row][lines[dock_row]
            .char_indices()
            .nth(content_x)
            .map(|(i, _)| i)
            .unwrap_or(0)..];
        assert!(
            dock_slice.starts_with(" ● 4 Attention"),
            "missing 1-space leading pad at {w}x{h}: {dock_slice:?}"
        );
        assert!(
            dock_slice.ends_with(&format!("{expected_hint} ")),
            "missing 1-space trailing pad at {w}x{h}: {dock_slice:?}"
        );

        // Open drawer: sits flush right above the dock with Queued (1) intact below.
        if w == 80 && h == 24 {
            app.attention_open = true;
            let mut term2 = Terminal::new(TestBackend::new(w, h)).expect("term2");
            app.draw(&mut term2).expect("draw open drawer");
            let txt2 = buffer_text(&term2);
            let lines2: Vec<&str> = txt2.lines().collect();
            let drawer_bottom_row = lines2
                .iter()
                .rposition(|l| l.contains('└') && l.contains('┘'))
                .unwrap_or_else(|| panic!("drawer bottom border missing:\n{txt2}"));
            let dock_row2 = lines2
                .iter()
                .position(|l| l.contains("● 4 Attention") && l.contains(expected_hint))
                .unwrap_or_else(|| panic!("dock occluded by drawer:\n{txt2}"));
            let queue_row2 = lines2
                .iter()
                .position(|l| l.contains("Queued (1):"))
                .unwrap_or_else(|| panic!("Queued (1) occluded by drawer:\n{txt2}"));
            assert_eq!(
                drawer_bottom_row + 1,
                dock_row2,
                "drawer must sit flush above dock (no gap, no overlap): bottom={drawer_bottom_row} dock={dock_row2}\n{txt2}"
            );
            assert!(
                dock_row2 < queue_row2,
                "dock must sit above Queued (1): dock={dock_row2} queue={queue_row2}\n{txt2}"
            );
        }
    }
}

#[test]
fn discuss_pill_keeps_esc_to_clear_untruncated_for_100_char_title() {
    let long_title = "X".repeat(100);
    for (w, h) in [(80, 24), (46, 24)] {
        let mut app = App::new_demo(test_cap());
        app.state.queue.clear();
        app.state
            .set_attention_snapshot(vec![pf_core::AttentionItem {
                id: "att_long".into(),
                kind: pf_core::AttentionKind::Approval,
                title: long_title.clone(),
                created_at: "2026-01-01T00:00:00Z".into(),
                ..Default::default()
            }]);
        app.attention_open = true;
        app.handle_term_event(Event::Key(KeyEvent::new(
            KeyCode::Char('d'),
            KeyModifiers::NONE,
        )));
        app.composer.draft = "check".into();

        let mut term = Terminal::new(TestBackend::new(w, h)).expect("term");
        app.draw(&mut term).expect("draw long discuss title");
        let txt = buffer_text(&term);
        assert!(
            txt.contains("Discussing:") && txt.contains(" (Esc to clear)"),
            "expected untruncated (Esc to clear) at {w}x{h}:\n{txt}"
        );
        assert!(
            txt.contains("… (Esc to clear)"),
            "expected title ellipsis immediately before (Esc to clear) at {w}x{h}:\n{txt}"
        );
        assert!(
            txt.contains("check▌"),
            "draft+cursor must remain visible with long discuss title at {w}x{h}:\n{txt}"
        );
    }
}

#[test]
fn attention_drawer_occludes_kitty_media_slots_on_library_and_design_reader() {
    use pf_core::{LibraryViewMode, MainSurface};

    let mut app = App::new_demo(test_cap());
    let mut term = Terminal::new(TestBackend::new(120, 32)).expect("term");

    // 1. Library Grid
    app.state.main_surface = MainSurface::Library;
    app.library_ui.view_mode = LibraryViewMode::Grid;
    app.draw(&mut term).expect("library grid unoccluded");
    assert!(
        !app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "Library Grid must reserve media slots when Attention Drawer is closed"
    );
    app.attention_open = true;
    app.draw(&mut term).expect("library grid occluded");
    assert!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "Attention Drawer must clear Kitty media slots on Library Grid"
    );

    // 2. Design Reader
    app.attention_open = false;
    app.open_design("des_shell");
    app.draw(&mut term).expect("design reader unoccluded");
    let had_design_slots = !app
        .last_layout
        .as_ref()
        .expect("layout")
        .media_slots
        .is_empty();
    assert!(
        had_design_slots,
        "Design Reader must reserve media slots when Attention Drawer is closed"
    );
    app.attention_open = true;
    app.draw(&mut term).expect("design reader occluded");
    assert!(
        app.last_layout
            .as_ref()
            .expect("layout")
            .media_slots
            .is_empty(),
        "Attention Drawer must clear Kitty media slots on Design Reader"
    );
}
