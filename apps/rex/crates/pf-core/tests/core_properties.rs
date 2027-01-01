use std::collections::{HashMap, HashSet};

use pf_core::{
    AppState, ApprovalRecord, ClockCache, EntryRef, LedgerEntry, LedgerPayload, LedgerTag,
    MainTimelineInput, ThreadRecord, ThreadStatus, Topic, WikiProposalRecord, build_main_timeline,
    compact_tokens, effective_topic_filters, format_wiki_breadcrumb, format_wiki_display_name,
    plain_truncate, relative_time, sanitize_ledger_text, short_sha, strip_markdown_excerpt,
};
use proptest::prelude::*;

fn arbitrary_text() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            any::<char>(),
            Just('é'),
            Just('😀'),
            Just('\u{1B}'),
            Just('\u{200B}'),
            Just('\r'),
            Just('\n'),
        ],
        0..48,
    )
    .prop_map(|chars| chars.into_iter().collect())
}

fn ledger_entry_strategy() -> impl Strategy<Value = LedgerEntry> {
    (1u64..30, arbitrary_text(), arbitrary_text()).prop_map(|(seq, id, text)| LedgerEntry {
        seq,
        id: id.clone(),
        actor: format!("actor-{seq}"),
        created_at: format!("2027-01-{:#02}T00:00:00Z", seq % 28),
        refs: vec![EntryRef {
            target: format!("ent_{}", seq % 7),
            relation: "replies_to".to_owned(),
        }],
        payload: LedgerPayload::Message {
            role: if seq % 2 == 0 { "human" } else { "assistant" }.to_owned(),
            text: text.clone(),
            quoted_text: Some(arbitrary_text_for_entry(seq)),
            reply_to_entry_id: Some(id),
            concurrent_fork: Some(seq % 3 == 0),
            provider: Some("local".to_owned()),
            model: Some(text.clone()),
            attachment_blobs: vec![format!("blob-{seq}")],
            tool_calls: Vec::new(),
            visibility: if seq % 5 == 0 {
                Some("quiet".to_owned())
            } else {
                None
            },
            quiet: if seq % 7 == 0 { Some(true) } else { None },
            topic_id: Some("top_alpha".to_owned()),
            trace_ref: None,
        },
    })
}

fn thread_record_strategy() -> BoxedStrategy<ThreadRecord> {
    (arbitrary_text(), any::<bool>())
        .prop_map(|(title, interactive)| ThreadRecord {
            id: "thr_1".to_owned(),
            parent_id: String::new(),
            root_ancestor_id: String::new(),
            depth: 1,
            fork_ref: "main".to_owned(),
            title,
            goal: "Exercise structured timeline updates".to_owned(),
            role: "worker".to_owned(),
            status: ThreadStatus::Active,
            interactive: Some(interactive),
            origin: Some("worker".to_owned()),
            cwd: None,
            host: "local".to_owned(),
            wiki_commit: "a1b2c3d".to_owned(),
            wiki_paths: Vec::new(),
            land_summary: None,
            created_at: "2027-01-01T00:00:00Z".to_owned(),
            updated_at: "2027-01-01T00:00:01Z".to_owned(),
            sealed_at: None,
        })
        .boxed()
}

fn valid_server_event_strategy() -> BoxedStrategy<pf_core::ServerEvent> {
    prop_oneof![
        ledger_entry_strategy()
            .prop_map(|entry| pf_core::ServerEvent::LedgerEntry {
                entry: Box::new(entry)
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::TextDelta {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                text,
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::ThinkingDelta {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                text,
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::TurnStarted {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                reply_to_entry_id: None,
                concurrent_fork: Some(false),
                provider: "local".to_owned(),
                model: Some(text),
                started_at: "2027-01-01T00:00:00Z".to_owned(),
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::TurnFinished {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                status: if text.is_empty() {
                    "failed"
                } else {
                    "completed"
                }
                .to_owned(),
                error: if text.is_empty() { Some(text) } else { None },
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|owner_id| pf_core::ServerEvent::OutputReset {
                owner_id,
                turn_id: Some("turn-1".to_owned()),
            })
            .boxed(),
        (arbitrary_text(), arbitrary_json(2))
            .prop_map(|(call_id, input)| pf_core::ServerEvent::ToolCall {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                call_id,
                tool: "read_file".to_owned(),
                input,
            })
            .boxed(),
        (arbitrary_text(), arbitrary_text(), any::<bool>())
            .prop_map(|(call_id, summary, ok)| pf_core::ServerEvent::ToolResult {
                owner_id: "owner-😀".to_owned(),
                turn_id: Some("turn-1".to_owned()),
                call_id,
                tool: "read_file".to_owned(),
                ok,
                summary,
                output: None,
            })
            .boxed(),
        (any::<u64>(), any::<Option<u64>>())
            .prop_map(
                |(used_tokens, max_tokens)| pf_core::ServerEvent::ContextWindow {
                    owner_id: "owner-😀".to_owned(),
                    used_tokens,
                    max_tokens,
                }
            )
            .boxed(),
        thread_record_strategy()
            .prop_map(|thread| pf_core::ServerEvent::ThreadUpdated {
                thread: Box::new(thread)
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::ApprovalCreated {
                approval: Box::new(ApprovalRecord {
                    id: format!("apr-{text}"),
                    thread_id: "thr_1".to_owned(),
                    source: "provider".to_owned(),
                    status: "requested".to_owned(),
                    request: serde_json::json!({ "title": text, "command": "echo 😀" }),
                    decision: None,
                    created_at: "2027-01-01T00:00:00Z".to_owned(),
                    resolved_at: None,
                }),
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::ApprovalResolved {
                approval: Box::new(ApprovalRecord {
                    id: format!("apr-{text}"),
                    thread_id: "thr_1".to_owned(),
                    source: "provider".to_owned(),
                    status: "resolved".to_owned(),
                    request: serde_json::json!({ "title": text }),
                    decision: Some(serde_json::json!({ "approved": true })),
                    created_at: "2027-01-01T00:00:00Z".to_owned(),
                    resolved_at: Some("2027-01-01T00:00:01Z".to_owned()),
                }),
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::WikiProposalCreated {
                proposal: Box::new(WikiProposalRecord {
                    id: format!("prop-{text}"),
                    thread_id: "thr_1".to_owned(),
                    path: "/projects/pitchfork/index.md".to_owned(),
                    action: "update".to_owned(),
                    diff_text: text.clone(),
                    content_text: Some(text.clone()),
                    reason: text,
                    status: "pending".to_owned(),
                    created_at: "2027-01-01T00:00:00Z".to_owned(),
                }),
            })
            .boxed(),
        arbitrary_text()
            .prop_map(|text| pf_core::ServerEvent::WikiProposalResolved {
                proposal: Box::new(WikiProposalRecord {
                    id: format!("prop-{text}"),
                    thread_id: "thr_1".to_owned(),
                    path: "/projects/pitchfork/index.md".to_owned(),
                    action: "update".to_owned(),
                    diff_text: text.clone(),
                    content_text: Some(text.clone()),
                    reason: text,
                    status: "resolved".to_owned(),
                    created_at: "2027-01-01T00:00:00Z".to_owned(),
                }),
            })
            .boxed(),
        (1u64..30, arbitrary_text())
            .prop_map(|(seq, topic_id)| pf_core::ServerEvent::LedgerTagged {
                tag: LedgerTag {
                    ledger_seq: seq,
                    topic_id: Some(topic_id),
                    ..LedgerTag::default()
                },
            })
            .boxed(),
        Just(pf_core::ServerEvent::PagesUpdated).boxed(),
        Just(pf_core::ServerEvent::DesignsUpdated).boxed(),
        Just(pf_core::ServerEvent::InboxUpdated).boxed(),
        Just(pf_core::ServerEvent::StatusBoardUpdated).boxed(),
        arbitrary_text()
            .prop_map(|message| pf_core::ServerEvent::RecoveryHint {
                owner_id: "owner-😀".to_owned(),
                hint: message.clone(),
                message,
            })
            .boxed(),
        Just("wiki-cull".to_owned())
            .prop_map(|extension_id| pf_core::ServerEvent::ExtensionUpdated {
                extension_id,
                view_id: None,
            })
            .boxed(),
    ]
    .boxed()
}

fn arbitrary_text_for_entry(seq: u64) -> String {
    format!("quoted {seq} 😀 \u{1B}[0m \u{200B}")
}

fn assert_ledger_invariants(state: &AppState, previous_cursor: u64) {
    assert!(state.latest_seq >= previous_cursor);
    for pair in state.ledger.windows(2) {
        assert!(pair[0].seq <= pair[1].seq, "unsorted ledger rows");
    }
    let mut seqs = HashSet::new();
    for entry in &state.ledger {
        assert!(seqs.insert(entry.seq), "duplicate sequence {}", entry.seq);
    }
}

fn assert_contiguous_prefix(state: &AppState) {
    let present: HashSet<u64> = state.ledger.iter().map(|entry| entry.seq).collect();
    assert_contiguous_prefix_with(state, &present);
}

fn assert_contiguous_prefix_with(state: &AppState, present: &HashSet<u64>) {
    let mut expected = 0;
    while expected < u64::MAX {
        let next = match expected.checked_add(1) {
            Some(next) => next,
            None => break,
        };
        if !present.contains(&next) {
            break;
        }
        expected = next;
    }
    assert_eq!(
        state.latest_seq, expected,
        "cursor is not the contiguous applied prefix"
    );
}

fn arbitrary_json_leaf() -> BoxedStrategy<serde_json::Value> {
    prop_oneof![
        any::<bool>().prop_map(serde_json::Value::Bool).boxed(),
        any::<i64>().prop_map(serde_json::Value::from).boxed(),
        any::<u64>().prop_map(serde_json::Value::from).boxed(),
        any::<String>().prop_map(serde_json::Value::String).boxed(),
        Just("".to_owned())
            .prop_map(serde_json::Value::String)
            .boxed(),
        Just("ledger_entry".to_owned())
            .prop_map(serde_json::Value::String)
            .boxed(),
    ]
    .boxed()
}

fn arbitrary_json(depth: u8) -> BoxedStrategy<serde_json::Value> {
    if depth == 0 {
        return arbitrary_json_leaf();
    }
    let child = arbitrary_json(depth - 1).boxed();
    prop_oneof![
        prop::collection::vec(child.clone(), 0..4).prop_map(serde_json::Value::Array),
        prop::collection::hash_map(any::<String>(), child, 0..4)
            .prop_map(|map| serde_json::Value::Object(map.into_iter().collect())),
        arbitrary_json_leaf(),
    ]
    .boxed()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn shuffled_batched_ledger_inputs_advance_only_the_contiguous_cursor(
        entries in prop::collection::vec(ledger_entry_strategy(), 0..45),
    ) {
        let mut state = AppState::new();
        let mut previous = 0;
        let frames = entries;
        let mut offset = 0;

        while offset < frames.len() {
            let take = 1 + (offset * 7) % 5;
            let end = (offset + take).min(frames.len());
            state.upsert_ledger_entries(frames[offset..end].to_vec());
            offset = end;
            let seen: HashSet<u64> = frames[..offset].iter().map(|entry| entry.seq).collect();
            assert_contiguous_prefix_with(&state, &seen);
            assert_ledger_invariants(&state, previous);
            previous = state.latest_seq;
        }

        let present: HashSet<u64> = frames.iter().map(|entry| entry.seq).collect();
        assert_contiguous_prefix(&state);
        assert_eq!(state.ledger.len(), present.len());
    }

    #[test]
    fn arbitrary_state_json_and_timelines_never_panic_or_corrupt_ledger(
        events in prop::collection::vec(arbitrary_json(4), 0..45),
        timestamps in prop::collection::vec(arbitrary_text(), 1..12),
        now_ms in any::<i64>(),
        truncate_at in 0usize..96,
    ) {
        let mut state = AppState::new();
        let mut clock = ClockCache::new();
        let topics = vec![Topic {
            id: "top_alpha".to_owned(),
            title: arbitrary_text_for_entry(1),
            summary: arbitrary_text_for_entry(2),
            ledger_seq: Some(1),
            thread_ids: vec!["thr_1".to_owned()],
            ..Topic::default()
        }];
        let mut tags = HashMap::new();
        tags.insert(
            1,
            LedgerTag {
                ledger_seq: 1,
                topic_id: Some("top_alpha".to_owned()),
                ..LedgerTag::default()
            },
        );

        for event in &events {
            let previous = state.latest_seq;
            if let Ok(server_event) = serde_json::from_value::<pf_core::ServerEvent>(event.clone()) {
                state.apply_server_event(server_event);
            }
            assert_ledger_invariants(&state, previous);

            state.topic_filter = Some("top_alpha".to_owned());
            let filters = effective_topic_filters(&state);
            assert_eq!(filters, vec!["top_alpha".to_owned()]);

            let input = MainTimelineInput {
                ledger: &state.ledger,
                threads: &HashMap::new(),
                topics: &topics,
                topic_filters: filters,
                ledger_tags: &tags,
                last_seen_seq: Some(previous),
                now_ms: Some(now_ms),
            };
            let timeline = build_main_timeline(input, &mut clock);
            for item in &timeline {
                let _ = pf_core::activity_preview_indices(item, now_ms);
            }

            let timestamp = timestamps[usize::from(event.is_number()) % timestamps.len()].clone();
            let _ = clock.clock_time(&timestamp);
            let _ = clock.day_label(&timestamp, now_ms);
            let _ = parse_for_test(&timestamp);
            let _ = relative_time(&timestamp, now_ms);
            let _ = pf_core::format::minute_bucket_key(&timestamp);
            let _ = plain_truncate(&timestamp, truncate_at);
            let _ = strip_markdown_excerpt(&timestamp, Some("title"), truncate_at);
            let _ = sanitize_ledger_text(&timestamp);
            let _ = short_sha(&timestamp);
            let _ = compact_tokens(u64::MAX - truncate_at as u64);
            let _ = format_wiki_display_name(&timestamp, Some(&timestamp));
            let _ = format_wiki_breadcrumb(&timestamp, None);
        }
    }

    #[test]
    fn structured_valid_events_exercise_rich_state_timeline_and_format_paths(
        events in prop::collection::vec(valid_server_event_strategy(), 0..60),
        now_ms in any::<i64>(),
    ) {
        let mut state = AppState::new();
        let mut clock = ClockCache::new();
        let thread = ThreadRecord {
            id: "thr_1".to_owned(),
            parent_id: String::new(),
            root_ancestor_id: String::new(),
            depth: 1,
            fork_ref: "main".to_owned(),
            title: "Structured 😀 thread".to_owned(),
            goal: "Exercise timeline grouping".to_owned(),
            role: "worker".to_owned(),
            status: ThreadStatus::Active,
            interactive: Some(true),
            origin: Some("worker".to_owned()),
            cwd: None,
            host: "local".to_owned(),
            wiki_commit: "a1b2c3d".to_owned(),
            wiki_paths: vec!["/projects/pitchfork/index.md".to_owned()],
            land_summary: None,
            created_at: "2027-01-01T00:00:00Z".to_owned(),
            updated_at: "2027-01-01T00:00:01Z".to_owned(),
            sealed_at: None,
        };
        let threads = HashMap::from([(thread.id.clone(), thread)]);
        let topics = vec![Topic {
            id: "top_alpha".to_owned(),
            title: "Project 😀".to_owned(),
            summary: "ANSI \u{1B}[0m and zero-width \u{200B}".to_owned(),
            ledger_seq: Some(1),
            thread_ids: vec!["thr_1".to_owned()],
            ..Topic::default()
        }];
        let tags = HashMap::from([(1, LedgerTag {
            ledger_seq: 1,
            topic_id: Some("top_alpha".to_owned()),
            ..LedgerTag::default()
        })]);

        for event in events {
            let previous = state.latest_seq;
            state.apply_server_event(event);
            assert!(state.latest_seq >= previous);
            assert_contiguous_prefix(&state);
            assert_ledger_invariants(&state, previous);

            let input = MainTimelineInput {
                ledger: &state.ledger,
                threads: &threads,
                topics: &topics,
                topic_filters: &[],
                ledger_tags: &tags,
                last_seen_seq: Some(previous),
                now_ms: Some(now_ms),
            };
            let timeline = build_main_timeline(input, &mut clock);
            for item in &timeline {
                let _ = pf_core::activity_preview_indices(item, now_ms);
            }
            let _ = plain_truncate(&topics[0].title, 3);
            let _ = strip_markdown_excerpt(&topics[0].summary, None, 12);
            let _ = sanitize_ledger_text(&threads["thr_1"].title);
        }
    }
}

fn parse_for_test(text: &str) -> Option<i64> {
    pf_core::parse_iso_ms(text)
}
