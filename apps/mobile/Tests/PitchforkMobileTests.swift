import SwiftUI
import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class PitchforkMobileTests: XCTestCase {

    // MARK: - ToolFormatter

    func testToolFormatterStripsPrefixes() {
        XCTAssertEqual(ToolFormatter.stripPrefixes("mcp_pitchfork_pitchfork_thread_fork"), "thread_fork")
        XCTAssertEqual(ToolFormatter.stripPrefixes("mcp__github__search_prs"), "search_prs")
        XCTAssertEqual(ToolFormatter.stripPrefixes("default_api:read_file"), "read_file")
        XCTAssertEqual(ToolFormatter.stripPrefixes("mcp_docs_get_page"), "get_page")
    }

    func testToolFormatterHumanizesAndSummarizes() {
        let fork = ToolFormatter.humanize("mcp_pitchfork_pitchfork_thread_fork")
        XCTAssertEqual(fork.label, "Started worker")
        XCTAssertEqual(fork.category, .worker)
        XCTAssertEqual(fork.sfSymbol, "arrow.branch")

        let summary = ToolFormatter.summarize([
            CompactToolCall(name: "read_file", ok: true, durationMs: 400),
            CompactToolCall(name: "read_file", ok: true, durationMs: 400),
            CompactToolCall(name: "run_command", ok: true, durationMs: 1000),
        ])
        XCTAssertEqual(summary, "Read 2 files, ran 1 command · 1.8s")
    }

    func testToolFormatterSanitizesErrorAndJSON() {
        XCTAssertEqual(ToolFormatter.sanitizeSubject("network error error timeout"), "network error timeout")
        XCTAssertEqual(ToolFormatter.sanitizeSubject("{\"thread\":{\"id\":\"123\"}}"), "")
    }

    func testToolFormatterExactMCPVerbs() {
        let expected: [(String, String, ToolCategory)] = [
            ("mcp_pitchfork_pitchfork_topics_upsert", "Updated topic", .topic),
            ("topics_close", "Closed topic", .topic),
            ("topics_list", "Checked topics", .topic),
            ("thread_list", "Checked workers", .worker),
            ("pages_create", "Created page", .page),
            ("pages_edit", "Edited page", .page),
            ("pages_read", "Read page", .page),
            ("designs_create", "Created design", .design),
            ("designs_write_screen", "Updated design", .design),
            ("designs_read", "Read design", .design),
            ("workbench_open", "Opened in Workbench", .tool),
            ("workbench_state", "Checked Workbench", .tool),
            ("ledger_read", "Read ledger", .read),
            ("inbox_list", "Checked inbox", .read),
            ("inbox_resolve", "Resolved inbox", .edit),
            ("host_exec", "Ran on host", .shell),
        ]
        for (raw, label, category) in expected {
            let desc = ToolFormatter.humanize(raw)
            XCTAssertEqual(desc.label, label, "Mismatch for \(raw)")
            XCTAssertEqual(desc.category, category, "Category mismatch for \(raw)")
        }
    }

    func testToolFormatterExtractHumanDetailHandlesTruncatedAndRawJSON() {
        // Pure ID / truncated JSON never leaks raw braces or ULIDs.
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "{\"threadId\":\"thr_01MAX2S3ABCDEFGHJKLMNPQRST\""))
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "{\"threadId\":\"thr_01MAX2S3"))
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "[{\"id\":\"pg_01MAX2S3"))
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "thr_01MAX2S3ABCDEFGHJKLMNPQRST"))
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "pg_01MAX2S3…"))

        // Truncated JSON with complete human field extracts cleanly.
        let truncatedWithTitle = "{\"threadId\":\"thr_01MAX2S3ABCDEFGHJKLMNPQRST\",\"title\":\"Rebuild Desktop with Phase 3 redesign\",\"status\":\"land"
        XCTAssertEqual(
            ToolFormatter.extractHumanDetail(from: truncatedWithTitle),
            "Rebuild Desktop with Phase 3 redesign"
        )

        // Truncated inside the human field value still extracts cleanly with ellipsis.
        let truncatedInsideSummary = "{\"threadId\":\"thr_01MAX2S3\",\"summary\":\"Merged Phase 3 redesign clean"
        XCTAssertEqual(
            ToolFormatter.extractHumanDetail(from: truncatedInsideSummary),
            "Merged Phase 3 redesign clean…"
        )

        // Redundant title is skipped and next human field is selected.
        let withLandSummary = "{\"title\":\"Rebuild Desktop\",\"landSummary\":\"Verified on Duo Simulator\"}"
        XCTAssertEqual(
            ToolFormatter.extractHumanDetail(from: withLandSummary, excludingTitle: "Rebuild Desktop"),
            "Verified on Duo Simulator"
        )
        XCTAssertNil(
            ToolFormatter.extractHumanDetail(from: "{\"title\":\"Rebuild Desktop\"}", excludingTitle: "Rebuild Desktop")
        )

        // Fallback priority: error, message, path, status.
        XCTAssertEqual(ToolFormatter.extractHumanDetail(from: "{\"status\":\"ready_to_land\"}"), "ready_to_land")
        XCTAssertEqual(ToolFormatter.extractHumanDetail(from: "{\"path\":\"apps/mobile/project.yml\"}"), "apps/mobile/project.yml")
        XCTAssertEqual(ToolFormatter.extractHumanDetail(from: "{\"error\":\"Build error error failed\"}"), "Build error failed")
        XCTAssertEqual(ToolFormatter.extractHumanDetail(from: "{\"message\":\"Synced cleanly\"}"), "Synced cleanly")

        // Escaped quotes inside truncated JSON.
        XCTAssertEqual(
            ToolFormatter.extractHumanDetail(from: "{\"title\":\"Fix \\\"0s\\\" badge\",\"status\":\"ok"),
            "Fix \"0s\" badge"
        )

        // Plain non-JSON strings pass through sanitized, unless redundant or filename-safe.
        XCTAssertEqual(ToolFormatter.extractHumanDetail(from: "pg_schema.sql"), "pg_schema.sql")
        XCTAssertNil(ToolFormatter.extractHumanDetail(from: "Merged cleanly", excludingTitle: "merged cleanly"))
    }

    func testToolFormatterResolvesEntityIDsAndDropsUnresolvedULIDs() {
        let index = ToolEntityIndex(
            threads: ["thr_01MAX2S3ABCDEFGHJKLMNPQRST": "Rebuild Desktop with Phase 3 redesign"],
            pages: ["pg_01MAX2PAGE000000000000000": "iOS Tool Trace Spec"],
            designs: ["dsn_01MAX2DSN0000000000000000": "Tool Call Mock"],
            topics: ["top_01MAX2TOP0000000000000000": "Mobile Polish"]
        )

        // Exact thread ID label resolves to title + tappable target.
        let threadRow = ToolFormatter.resolveRow(
            name: "thread_read",
            label: "thr_01MAX2S3ABCDEFGHJKLMNPQRST",
            summary: "{\"threadId\":\"thr_01MAX2S3ABCDEFGHJKLMNPQRST\",\"landSummary\":\"All checks green\"}",
            durationMs: 1200,
            entities: index
        )
        XCTAssertEqual(threadRow.descriptor.label, "Inspected worker")
        XCTAssertEqual(threadRow.subject, "Rebuild Desktop with Phase 3 redesign")
        XCTAssertEqual(threadRow.detail, "All checks green")
        XCTAssertEqual(threadRow.target, .thread(id: "thr_01MAX2S3ABCDEFGHJKLMNPQRST", title: "Rebuild Desktop with Phase 3 redesign"))
        XCTAssertEqual(threadRow.durationText, "1.2s")

        // Truncated unique ID prefix resolves cleanly.
        let prefixRow = ToolFormatter.resolveRow(
            name: "pages_read",
            label: "pg_01MAX2PAGE…",
            summary: nil,
            durationMs: 120,
            entities: index
        )
        XCTAssertEqual(prefixRow.subject, "iOS Tool Trace Spec")
        XCTAssertEqual(prefixRow.target, .page(id: "pg_01MAX2PAGE000000000000000", title: "iOS Tool Trace Spec"))
        XCTAssertNil(prefixRow.durationText) // < 500ms omitted

        // Entity ID embedded only inside truncated JSON summary resolves design target.
        let jsonDesignRow = ToolFormatter.resolveRow(
            name: "designs_read",
            label: nil,
            summary: "{\"designId\":\"dsn_01MAX2DSN0000000000000000\",\"title\":\"Tool Call Mock\",\"extra\":\"trun",
            durationMs: 0,
            entities: index
        )
        XCTAssertEqual(jsonDesignRow.subject, "Tool Call Mock")
        XCTAssertNil(jsonDesignRow.detail) // redundant with resolved title
        XCTAssertEqual(jsonDesignRow.target, .design(id: "dsn_01MAX2DSN0000000000000000", title: "Tool Call Mock"))
        XCTAssertNil(jsonDesignRow.durationText)

        // Topic resolves cleanly.
        let topicRow = ToolFormatter.resolveRow(
            name: "topics_upsert",
            label: "top_01MAX2TOP0000000000000000",
            summary: nil,
            durationMs: nil,
            entities: index
        )
        XCTAssertEqual(topicRow.subject, "Mobile Polish")
        XCTAssertEqual(topicRow.target, .topic(id: "top_01MAX2TOP0000000000000000", title: "Mobile Polish"))

        // Unresolved raw ID falls back to JSON "title" when available, never showing the raw ULID.
        let unresolvedWithTitle = ToolFormatter.resolveRow(
            name: "thread_land",
            label: "thr_99UNKNOWN000000000000000",
            summary: "{\"threadId\":\"thr_99UNKNOWN000000000000000\",\"title\":\"Recovered Worker Title\"}",
            durationMs: nil,
            entities: index
        )
        XCTAssertEqual(unresolvedWithTitle.subject, "Recovered Worker Title")
        XCTAssertNil(unresolvedWithTitle.detail)
        XCTAssertNil(unresolvedWithTitle.target)

        // Unresolved raw ID with no human summary omits the ULID cleanly.
        let unresolvedBare = ToolFormatter.resolveRow(
            name: "thread_read",
            label: "thr_99UNKNOWN000000000000000",
            summary: "{\"threadId\":\"thr_99UNKNOWN000000000000000\"}",
            durationMs: 499,
            entities: index
        )
        XCTAssertNil(unresolvedBare.subject)
        XCTAssertNil(unresolvedBare.detail)
        XCTAssertNil(unresolvedBare.target)
        XCTAssertNil(unresolvedBare.durationText)
    }

    func testToolFormatterOmitsZeroSecondDurationAndUsesSmartWorkerSummaries() {
        // Sub-500ms totals omit "· 0s"
        XCTAssertEqual(
            ToolFormatter.summarize([CompactToolCall(name: "thread_read", ok: true, durationMs: 120)]),
            "Checked 1 worker"
        )
        XCTAssertEqual(
            ToolFormatter.summarize([CompactToolCall(name: "thread_read", ok: true, durationMs: 499)]),
            "Checked 1 worker"
        )
        XCTAssertEqual(
            ToolFormatter.summarize([CompactToolCall(name: "thread_read", ok: true, durationMs: 500)]),
            "Checked 1 worker · 0.5s"
        )

        // Never says "Ran 2 workers" for thread_read / thread_land / thread_fork
        let readAndLand = ToolFormatter.summarize([
            CompactToolCall(name: "mcp_pitchfork_pitchfork_thread_read", ok: true, durationMs: 100),
            CompactToolCall(name: "mcp_pitchfork_pitchfork_thread_land", ok: true, durationMs: 200),
        ])
        XCTAssertEqual(readAndLand, "Checked 1 worker, landed 1 worker")
        XCTAssertFalse(readAndLand.contains("Ran"))

        let forked = ToolFormatter.summarize([
            CompactToolCall(name: "thread_fork", ok: true, durationMs: 0),
            CompactToolCall(name: "thread_fork", ok: true, durationMs: 0),
        ])
        XCTAssertEqual(forked, "Started 2 workers")

        let mixed = ToolFormatter.summarize([
            CompactToolCall(name: "thread_fork", ok: true),
            CompactToolCall(name: "thread_read", ok: true),
            CompactToolCall(name: "thread_list", ok: true),
            CompactToolCall(name: "thread_land", ok: true),
        ], durationMs: 2400)
        XCTAssertEqual(mixed, "Started 1 worker, checked 2 workers, landed 1 worker · 2.4s")

        // Distinct non-worker MCP summaries
        XCTAssertEqual(
            ToolFormatter.summarize([
                CompactToolCall(name: "inbox_list", ok: true),
                CompactToolCall(name: "ledger_read", ok: true),
                CompactToolCall(name: "workbench_open", ok: true),
            ]),
            "Checked inbox, read ledger, opened Workbench"
        )
        XCTAssertEqual(
            ToolFormatter.summarize([
                CompactToolCall(name: "designs_create", ok: true),
                CompactToolCall(name: "designs_write_screen", ok: true),
            ]),
            "Created 1 design, updated 1 design"
        )
        XCTAssertEqual(
            ToolFormatter.summarize([CompactToolCall(name: "host_exec", ok: true)]),
            "Ran 1 host command"
        )
    }

    // MARK: - QueueDisplayGroup

    func testQueueDisplayGroupingBatchesSharedGroupId() {
        let items = [
            QueuedMessageItem(id: "q1", text: "First", createdAt: "2026-12-27T08:00:00Z", groupId: "g1", triageDecision: QueuedTriageDecision(action: "sequence")),
            QueuedMessageItem(id: "q2", text: "Standalone", createdAt: "2026-12-27T08:01:00Z", triageDecision: QueuedTriageDecision(action: "would_fork")),
            QueuedMessageItem(id: "q3", text: "Second", createdAt: "2026-12-27T08:02:00Z", groupId: "g1"),
        ]
        let groups = QueueDisplayGroup.build(from: items)
        XCTAssertEqual(groups.count, 2)
        XCTAssertTrue(groups[0].isBatch)
        XCTAssertEqual(groups[0].items.map(\.id), ["q1", "q3"])
        XCTAssertEqual(groups[0].primaryDecision?.action, "sequence")
        XCTAssertFalse(groups[1].isBatch)
        XCTAssertEqual(groups[1].primaryDecision?.action, "would_fork")
    }

    // MARK: - Status Topic Grouping & forkRef Parsing

    func testParseForkRefSeq() {
        XCTAssertEqual(parseForkRefSeq("seq:104"), 104)
        XCTAssertEqual(parseForkRefSeq("#42"), 42)
        XCTAssertNil(parseForkRefSeq("unknown"))
        XCTAssertNil(parseForkRefSeq(nil))
    }

    func testStatusTopicGroupsTwoOrMoreSharedItems() {
        let items = [
            StatusBoardItem(id: "1", section: "running", kind: "worker", title: "A", status: "active", topicId: "t1", topicTitle: "Mobile", createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:00:00Z"),
            StatusBoardItem(id: "2", section: "running", kind: "worker", title: "B", status: "active", topicId: "t2", topicTitle: "Backend", createdAt: "2026-12-27T08:01:00Z", updatedAt: "2026-12-27T08:01:00Z"),
            StatusBoardItem(id: "3", section: "running", kind: "branch", title: "C", status: "active", topicId: "t1", topicTitle: "Mobile", createdAt: "2026-12-27T08:02:00Z", updatedAt: "2026-12-27T08:02:00Z"),
        ]
        let groups = StatusTopicGroup.group(items)
        XCTAssertEqual(groups.count, 2)
        XCTAssertTrue(groups[0].isGrouped)
        XCTAssertEqual(groups[0].topicId, "t1")
        XCTAssertEqual(groups[0].items.map(\.id), ["1", "3"])
        XCTAssertFalse(groups[1].isGrouped)
        XCTAssertEqual(groups[1].items.map(\.id), ["2"])
    }

    // MARK: - Timeline Reply Tether & Topic Zoom Pairing

    func testTimelineReplyTetherShowsOnlyNonAdjacentOrExplicit() {
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-27T08:00:00Z", role: "human", text: "First question"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "main", createdAt: "2026-12-27T08:01:00Z", refs: [LedgerRef(target: "e1", relation: "replies_to")], role: "assistant", text: "Direct answer"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: "2026-12-27T08:02:00Z", threadId: "thr_1", title: "Worker"),
            LedgerEntry(seq: 4, id: "e4", kind: "message", actor: "main", createdAt: "2026-12-27T08:03:00Z", refs: [LedgerRef(target: "e1", relation: "replies_to")], role: "assistant", text: "Follow-up after fork"),
        ]
        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 4)
        XCTAssertNil(items[1].replyPreview)
        XCTAssertNotNil(items[3].replyPreview)
        XCTAssertEqual(items[3].replyToSeq, 1)
    }

    func testTopicZoomPairsAdjacentPromptAndAnswer() {
        let topic = Topic(id: "t1", title: "Queue", summary: "")
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-27T08:00:00Z", role: "human", text: "How does queue grouping work?"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "main", createdAt: "2026-12-27T08:01:00Z", refs: [LedgerRef(target: "e1", relation: "replies_to")], role: "assistant", text: "Items sharing groupId batch together."),
            LedgerEntry(seq: 3, id: "e3", kind: "message", actor: "human", createdAt: "2026-12-27T08:02:00Z", role: "human", text: "Unrelated question"),
        ]
        let tags: [Int: LedgerTag] = [
            2: LedgerTag(ledgerSeq: 2, topicId: "t1", threadId: nil, routing: "stay_main", confidence: 0.9, reason: nil, source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:01:01Z")
        ]
        let all = TimelineItem.build(from: entries, threads: [:], topics: [topic], ledgerTags: tags)
        let zoomed = TimelineItem.filterByTopic(all, topicId: "t1")
        XCTAssertEqual(zoomed.map(\.seq), [1, 2])
    }

    // MARK: - Decoding & DemoFixtures Integrity

    func testSnapshotDecodingFromJSON() throws {
        let sample = """
        {
          "status": {
            "latestSeq": 12,
            "wikiCommit": "abc123",
            "defaultProvider": "codex",
            "activeMainSegment": null,
            "activeThreads": [],
            "pendingApprovalsCount": 0,
            "pendingWikiProposalsCount": 0
          },
          "ledger": { "entries": [], "latestSeq": 12 },
          "threads": [],
          "usage": {
            "main": { "contextTokens": 45000, "maxTokens": 200000, "inputTokens": 30000, "outputTokens": 15000 }
          }
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(SnapshotResponse.self, from: sample)
        XCTAssertEqual(decoded.status.latestSeq, 12)
        XCTAssertEqual(decoded.usage?["main"]?.displayText, "45k / 200k")
    }

    func testOwnerUsagePendingDisplay() {
        let pending = OwnerUsageSnapshot(contextTokens: nil, maxTokens: 1_000_000)
        XCTAssertEqual(pending.displayText, "— / 1M")
        XCTAssertEqual(pending.fraction, 0)
        XCTAssertEqual(pending.tooltipText(), "Context: — / 1M")
    }

    func testContextWindowFallbackAndRatio() {
        // Primary regression: used=400_000, server limit=0 on gemini-4-neon-high -> 1_000_000, ratio=0.4
        let raw = OwnerUsageSnapshot(contextTokens: 400_000, maxTokens: 0)
        let resolved = raw.resolved(modelId: "gemini-4-neon-high")
        XCTAssertEqual(resolved.maxTokens, 1_000_000)
        XCTAssertEqual(resolved.fillRatio(modelId: "gemini-4-neon-high"), 0.4, accuracy: 0.0001)
        XCTAssertEqual(resolved.displayText, "400k / 1M")
        XCTAssertEqual(resolved.tooltipText(modelId: "gemini-4-neon-high"), "Context: 400k / 1M (40%)")

        // Model-family defaults
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "gemini-4-neon-high"), 1_000_000)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "claude-sonnet-4"), 200_000)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "gpt-5-codex"), 200_000)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "codex-mini"), 200_000)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "qwen4-35b-a3b"), 155_648)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "local-worker"), 155_648)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: "custom-model"), 128_000)
        XCTAssertEqual(OwnerUsageSnapshot.defaultContextWindow(forModel: nil), 128_000)

        // Precedence: positive server limit > catalog contextWindow > model-family default
        XCTAssertEqual(
            OwnerUsageSnapshot.resolvedLimit(serverMaxTokens: 500_000, modelId: "gemini-4-neon-high", catalogContextWindow: 256_000),
            500_000
        )
        XCTAssertEqual(
            OwnerUsageSnapshot.resolvedLimit(serverMaxTokens: 0, modelId: "gemini-4-neon-high", catalogContextWindow: 256_000),
            256_000
        )
        XCTAssertEqual(
            OwnerUsageSnapshot.resolvedLimit(serverMaxTokens: -1, modelId: "claude-opus-4", catalogContextWindow: 0),
            200_000
        )

        // Safe clamping and never showing /0
        let zeroMax = OwnerUsageSnapshot(contextTokens: 64_000, maxTokens: 0)
        XCTAssertFalse(zeroMax.displayText.contains("/ 0"))
        XCTAssertEqual(zeroMax.fillRatio(), 0.5, accuracy: 0.0001)

        let overLimit = OwnerUsageSnapshot(contextTokens: 300_000, maxTokens: 200_000)
        XCTAssertEqual(overLimit.fraction, 1.0, accuracy: 0.0001)

        let negativeUsed = OwnerUsageSnapshot(contextTokens: -50, maxTokens: 200_000)
        XCTAssertEqual(negativeUsed.fraction, 0.0, accuracy: 0.0001)
    }

    @MainActor
    func testStoreMainUsageResolvesZeroLimitFromModel() {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.selectedModel = "gemini-4-neon-high"
        store.usageByOwner["main"] = OwnerUsageSnapshot(contextTokens: 400_000, maxTokens: 0)
        XCTAssertEqual(store.mainUsage.maxTokens, 1_000_000)
        XCTAssertEqual(store.mainUsage.fraction, 0.4, accuracy: 0.0001)
        XCTAssertEqual(store.mainUsage.displayText, "400k / 1M")

        // Catalog entry overrides model-family fallback when server reports 0
        store.settings.selectedProvider = "custom"
        store.modelsByProvider["custom"] = [
            ModelInfo(id: "gemini-4-neon-high", label: "Gemini Neon", contextWindow: 800_000, reasoningLevels: nil, isDefault: true)
        ]
        XCTAssertEqual(store.mainUsage.maxTokens, 800_000)
        XCTAssertEqual(store.mainUsage.fraction, 0.5, accuracy: 0.0001)
    }

    @MainActor
    func testRetapMainTabTriggersScrollToBottomSignal() {
        let nav = DuoNavigationCoordinator()
        XCTAssertEqual(nav.mainScrollToBottomToken, 0)

        // Switching to another tab proceeds normally without firing scroll-to-bottom.
        XCTAssertTrue(nav.handleTabTap(current: .main, tapped: .library))
        XCTAssertEqual(nav.mainScrollToBottomToken, 0)

        // Re-tapping Status or Library does not fire Main's scroll-to-bottom.
        XCTAssertTrue(nav.handleTabTap(current: .wiki, tapped: .wiki))
        XCTAssertTrue(nav.handleTabTap(current: .library, tapped: .library))
        XCTAssertEqual(nav.mainScrollToBottomToken, 0)

        // Re-tapping Main at root intercepts UIKit scroll-to-top and triggers scroll-to-bottom.
        XCTAssertFalse(nav.handleTabTap(current: .main, tapped: .main))
        XCTAssertEqual(nav.mainScrollToBottomToken, 1)

        XCTAssertFalse(nav.handleTabTap(current: .main, tapped: .main))
        XCTAssertEqual(nav.mainScrollToBottomToken, 2)

        // Re-tapping Main while pushed pops back to root without incrementing scroll-to-bottom.
        nav.pushThread("thr_9", on: .main)
        XCTAssertFalse(nav.mainPath.isEmpty)
        XCTAssertFalse(nav.handleTabTap(current: .main, tapped: .main))
        XCTAssertTrue(nav.mainPath.isEmpty)
        XCTAssertEqual(nav.mainScrollToBottomToken, 2)
    }

    func testServerEventDecode() throws {
        let json = #"{"type":"text_delta","ownerId":"main","text":"Hello"}"#.data(using: .utf8)!
        let event = ServerEvent.decode(from: json)
        if case .textDelta(let ownerId, let text, let turnId, let replyToEntryId, let concurrentFork) = event {
            XCTAssertEqual(ownerId, "main")
            XCTAssertEqual(text, "Hello")
            XCTAssertNil(turnId)
            XCTAssertNil(replyToEntryId)
            XCTAssertNil(concurrentFork)
        } else {
            XCTFail("Expected textDelta event")
        }

        let concurrentJSON = #"{"type":"delta","ownerId":"main","text":"Hi","turnId":"t_123","replyToEntryId":"e_42","concurrentFork":true}"#.data(using: .utf8)!
        let concurrentEvent = ServerEvent.decode(from: concurrentJSON)
        if case .textDelta(let ownerId, let text, let turnId, let replyToEntryId, let concurrentFork) = concurrentEvent {
            XCTAssertEqual(ownerId, "main")
            XCTAssertEqual(text, "Hi")
            XCTAssertEqual(turnId, "t_123")
            XCTAssertEqual(replyToEntryId, "e_42")
            XCTAssertEqual(concurrentFork, true)
        } else {
            XCTFail("Expected concurrent textDelta event")
        }
    }

    func testDemoFixturesIntegrity() {
        let snap = DemoFixtures.snapshot()
        XCTAssertFalse(snap.ledger.entries.isEmpty)
        XCTAssertFalse(snap.threads.isEmpty)
        XCTAssertFalse(DemoFixtures.pages.isEmpty)
        XCTAssertFalse(DemoFixtures.designs.isEmpty)
        XCTAssertFalse(DemoFixtures.wikiEntries.isEmpty)
        XCTAssertEqual(DemoFixtures.designs.first?.board?.elements.isEmpty, false)
    }

    // MARK: - Foldable iPhone Duo Posture & Panes

    func testShellPostureResolvesAllFivePostures() {
        // Standard iPhone
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 393, height: 852), screen: CGSize(width: 393, height: 852), phone: true, hinge: nil),
            .phone
        )

        // Folded Duo outer screen (466 x 678) in portrait and rotated landscape
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 466, height: 678), screen: CGSize(width: 466, height: 678), phone: true, hinge: .closed),
            .folded
        )
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 678, height: 466), screen: CGSize(width: 678, height: 466), phone: true, hinge: .closed),
            .folded
        )

        // Unfolded Duo wide, partially open or unknown hinge -> .book
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 960, height: 680), screen: CGSize(width: 960, height: 680), phone: true, hinge: .partiallyOpen),
            .book
        )
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 960, height: 680), screen: CGSize(width: 960, height: 680), phone: true, hinge: nil),
            .book
        )

        // Unfolded Duo wide, fully open hinge -> .flat
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 960, height: 680), screen: CGSize(width: 960, height: 680), phone: true, hinge: .fullyOpen),
            .flat
        )

        // iPad wide -> .flat; narrow iPad split -> .phone
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 1024, height: 768), screen: CGSize(width: 1024, height: 768), phone: false, hinge: nil),
            .flat
        )
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 500, height: 768), screen: CGSize(width: 1024, height: 768), phone: false, hinge: nil),
            .phone
        )

        // Unfolded Duo tall (hinge horizontal) -> .vertical
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 680, height: 960), screen: CGSize(width: 680, height: 960), phone: true, hinge: .partiallyOpen),
            .vertical
        )

        // Forced override wins over geometry
        XCTAssertEqual(
            ShellPosture.resolve(window: CGSize(width: 393, height: 852), screen: CGSize(width: 393, height: 852), phone: true, hinge: nil, forced: .book),
            .book
        )
    }

    func testShellPostureLaunchArgumentParsing() {
        for posture in ShellPosture.allCases {
            XCTAssertEqual(ShellPosture.parseLaunchArgument(["Pitchfork", "-qaPosture", posture.rawValue]), posture)
        }
        XCTAssertNil(ShellPosture.parseLaunchArgument(["Pitchfork", "-qaPosture", "unknown"]))
        XCTAssertNil(ShellPosture.parseLaunchArgument(["Pitchfork", "-qaPosture"]))
        XCTAssertNil(ShellPosture.parseLaunchArgument(["Pitchfork"]))
    }

    func testShellPanesSplitAndNarrowFallbackToVertical() {
        // At default body size (17pt), mainMin (~481) + workbenchMin (~304) = 785pt
        XCTAssertTrue(ShellPanes.splits(width: 900, body: 17))
        XCTAssertFalse(ShellPanes.splits(width: 700, body: 17))
        XCTAssertFalse(ShellPanes.splits(width: 900, body: 24)) // Large Dynamic Type forces single column

        // Wide posture falls back cleanly to .vertical when split isn't readable
        XCTAssertEqual(ShellPosture.book.laidOut(width: 960, body: 17), .book)
        XCTAssertEqual(ShellPosture.flat.laidOut(width: 960, body: 17), .flat)
        XCTAssertEqual(ShellPosture.book.laidOut(width: 680, body: 17), .vertical)
        XCTAssertEqual(ShellPosture.flat.laidOut(width: 900, body: 28), .vertical)
        XCTAssertEqual(ShellPosture.folded.laidOut(width: 466, body: 17), .folded)

        // Pane allocation when open vs closed
        let openPanes = ShellPanes.split(width: 960, body: 17, workbenchOpen: true)
        XCTAssertEqual(openPanes.main + openPanes.workbench, 960)
        XCTAssertGreaterThanOrEqual(openPanes.main, ShellPanes.mainMinimum(body: 17))
        XCTAssertGreaterThanOrEqual(openPanes.workbench, ShellPanes.workbenchMinimum(body: 17))

        let closedPanes = ShellPanes.split(width: 960, body: 17, workbenchOpen: false)
        XCTAssertEqual(closedPanes.main, 960)
        XCTAssertEqual(closedPanes.workbench, 0)
    }

    func testShellPostureFlagsAndInnerScreenDetection() {
        XCTAssertFalse(ShellPosture.phone.splitsWorkbench)
        XCTAssertFalse(ShellPosture.folded.splitsWorkbench)
        XCTAssertTrue(ShellPosture.book.splitsWorkbench)
        XCTAssertTrue(ShellPosture.flat.splitsWorkbench)
        XCTAssertFalse(ShellPosture.vertical.splitsWorkbench)

        XCTAssertFalse(ShellPosture.phone.innerScreen)
        XCTAssertFalse(ShellPosture.folded.innerScreen)
        XCTAssertTrue(ShellPosture.book.innerScreen)
        XCTAssertTrue(ShellPosture.flat.innerScreen)
        XCTAssertTrue(ShellPosture.vertical.innerScreen)

        XCTAssertTrue(ShellPosture.vertical.largeType)
        XCTAssertFalse(ShellPosture.book.largeType)
        XCTAssertFalse(ShellPosture.phone.largeType)

        XCTAssertTrue(ShellGeometry.isInnerScreen(CGSize(width: 960, height: 680), phone: true))
        XCTAssertFalse(ShellGeometry.isInnerScreen(CGSize(width: 960, height: 680), phone: false))
        XCTAssertFalse(ShellGeometry.isInnerScreen(CGSize(width: 466, height: 678), phone: true))
    }

    // MARK: - MainChatView Scroll-to-Bottom Metrics

    func testMainScrollMetricsShortAndLongTranscripts() {
        // Short content fits completely inside the viewport -> at bottom.
        XCTAssertTrue(
            MainScrollMetrics.isNearBottom(
                contentHeight: 320,
                topInset: 0,
                bottomInset: 16,
                containerHeight: 600,
                visibleMaxY: 600
            )
        )

        // Long transcript scrolled to the top -> not near bottom.
        XCTAssertFalse(
            MainScrollMetrics.isNearBottom(
                contentHeight: 4200,
                topInset: 0,
                bottomInset: 16,
                containerHeight: 600,
                visibleMaxY: 600
            )
        )

        // Long transcript within the 80pt bottom threshold -> near bottom.
        XCTAssertTrue(
            MainScrollMetrics.isNearBottom(
                contentHeight: 4200,
                topInset: 0,
                bottomInset: 16,
                containerHeight: 600,
                visibleMaxY: 4140
            )
        )

        // Long transcript just outside the threshold -> show button.
        XCTAssertFalse(
            MainScrollMetrics.isNearBottom(
                contentHeight: 4200,
                topInset: 0,
                bottomInset: 16,
                containerHeight: 600,
                visibleMaxY: 4135
            )
        )

        // Bottom inset (e.g., floating chrome) is accounted for properly.
        XCTAssertEqual(
            MainScrollMetrics.distanceFromBottom(contentHeight: 4200, bottomInset: 24, visibleMaxY: 4224),
            0
        )

        // Unmeasured container defaults to near-bottom to avoid flashing the button on load.
        XCTAssertTrue(
            MainScrollMetrics.isNearBottom(
                contentHeight: 4200,
                topInset: 0,
                bottomInset: 0,
                containerHeight: 0,
                visibleMaxY: 0
            )
        )
    }

    // MARK: - Pasteboard Image Extraction

    func testPasteboardImageExtractorDetectionAndFormats() {
        XCTAssertTrue(PasteboardImageExtractor.isImageTypeIdentifier("public.png"))
        XCTAssertTrue(PasteboardImageExtractor.isImageTypeIdentifier("public.jpeg"))
        XCTAssertTrue(PasteboardImageExtractor.isImageTypeIdentifier("public.heic"))
        XCTAssertFalse(PasteboardImageExtractor.isImageTypeIdentifier("public.plain-text"))

        XCTAssertEqual(PasteboardImageExtractor.format(forTypeIdentifier: "public.png").mimeType, "image/png")
        XCTAssertEqual(PasteboardImageExtractor.format(forTypeIdentifier: "public.png").fileExtension, "png")
        XCTAssertEqual(PasteboardImageExtractor.format(forTypeIdentifier: "public.jpeg").mimeType, "image/jpeg")
        XCTAssertEqual(PasteboardImageExtractor.format(forTypeIdentifier: "public.heic").mimeType, "image/heic")
        XCTAssertEqual(PasteboardImageExtractor.format(forTypeIdentifier: "com.compuserve.gif").mimeType, "image/gif")

        XCTAssertTrue(PasteboardImageExtractor.hasPasteableContent(hasImages: true, hasStrings: false, hasURLs: false))
        XCTAssertTrue(PasteboardImageExtractor.hasPasteableContent(hasImages: false, hasStrings: false, hasURLs: false, itemTypeIdentifiers: [["public.heic"]]))
        XCTAssertFalse(PasteboardImageExtractor.hasPasteableContent(hasImages: false, hasStrings: false, hasURLs: false, itemTypeIdentifiers: [["public.data"]]))
    }

    func testPasteboardImageExtractorNormalizesPayloads() {
        let smallPNG = Data(repeating: 0x89, count: 128)
        let kept = PasteboardImageExtractor.makePayload(rawData: smallPNG, typeIdentifier: "public.png", index: 1)
        XCTAssertEqual(kept?.mimeType, "image/png")
        XCTAssertEqual(kept?.filename, "pasted-image-1.png")
        XCTAssertEqual(kept?.data, smallPNG)

        let hugePNG = Data(repeating: 0x89, count: PasteboardImageExtractor.maxRawPNGBytes + 1)
        let compressedJPEG = Data(repeating: 0xFF, count: 256)
        let converted = PasteboardImageExtractor.makePayload(
            rawData: hugePNG,
            typeIdentifier: "public.png",
            jpegFallback: { compressedJPEG },
            index: 2
        )
        XCTAssertEqual(converted?.mimeType, "image/jpeg")
        XCTAssertEqual(converted?.filename, "pasted-image-2.jpg")
        XCTAssertEqual(converted?.data, compressedJPEG)

        let heicBytes = Data(repeating: 0x01, count: 64)
        let heic = PasteboardImageExtractor.makePayload(rawData: heicBytes, typeIdentifier: "public.heic", index: 3)
        XCTAssertEqual(heic?.mimeType, "image/heic")
        XCTAssertEqual(heic?.filename, "pasted-image-3.heic")

        let uiImageOnly = PasteboardImageExtractor.makePayload(
            rawData: nil,
            typeIdentifier: nil,
            jpegFallback: { compressedJPEG },
            pngFallback: { smallPNG },
            index: 4
        )
        XCTAssertEqual(uiImageOnly?.mimeType, "image/png")
        XCTAssertEqual(uiImageOnly?.filename, "pasted-image-4.png")

        XCTAssertNil(PasteboardImageExtractor.makePayload(rawData: nil, typeIdentifier: nil, index: 1))
    }

    // MARK: - Folded iPhone Duo Navigation Coordinator

    @MainActor
    func testDuoNavigationCoordinatorMultiTabStackAndPop() {
        let nav = DuoNavigationCoordinator()
        XCTAssertFalse(nav.canGoBack(on: .main))
        XCTAssertFalse(nav.canGoBack(on: .wiki))
        XCTAssertFalse(nav.canGoBack(on: .library))
        XCTAssertFalse(nav.pop(on: .library))

        // Nested Library push/pop
        nav.push(.pages)
        nav.push(.pageDetail(id: "pg_1", title: "Spec"))
        XCTAssertTrue(nav.canGoBack(on: .library))
        XCTAssertEqual(nav.pathDepth(for: .library), 2)
        XCTAssertFalse(nav.canGoBack(on: .wiki))

        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertEqual(nav.libraryPath, [.pages])
        XCTAssertTrue(nav.canGoBack(on: .library))

        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertFalse(nav.canGoBack(on: .library))

        // Thread push deduplication on active tab
        nav.pushThread("thr_1", on: .wiki)
        nav.pushThread("thr_1", on: .wiki)
        XCTAssertEqual(nav.wikiPath, [.thread(id: "thr_1")])

        // Transient overlay pops before NavigationStack route
        var overlayDismissed = false
        let actionId = UUID()
        nav.registerBackAction(id: actionId, on: .main, label: "Close search") {
            overlayDismissed = true
        }
        nav.pushThread("thr_2", on: .main)
        XCTAssertEqual(nav.totalDepth(for: .main), 2)
        XCTAssertEqual(nav.backLabel(on: .main), "Close search")

        XCTAssertTrue(nav.pop(on: .main))
        XCTAssertTrue(overlayDismissed)
        XCTAssertEqual(nav.mainPath, [.thread(id: "thr_2")])
        XCTAssertEqual(nav.backLabel(on: .main), "Back")

        nav.popToRoot(on: .main)
        XCTAssertFalse(nav.canGoBack(on: .main))
    }

    func testDuoRightRailBackLayoutClearsLiveFourTabPillAndCentersHorizontally() {
        let windowSize = ShellPosture.foldedScreen // 466 x 678
        let fourTabPill = CGRect(x: 393, y: 426, width: 52, height: 226)
        let layout = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: fourTabPill,
            tabCount: RootTab.allCases.count
        )
        let buttonFrame = layout.frame(in: windowSize)

        // Strictly above the vertical tab pill with zero overlap and clear gap.
        XCTAssertFalse(buttonFrame.intersects(fourTabPill))
        XCTAssertLessThanOrEqual(
            buttonFrame.maxY,
            fourTabPill.minY - DuoRightRailBackLayout.defaultGapAboveTabBar
        )
        // Centered horizontally on the pill spine.
        XCTAssertEqual(buttonFrame.midX, fourTabPill.midX, accuracy: 1.0)
        // Clears top clock/gauge chrome cleanly.
        XCTAssertGreaterThanOrEqual(buttonFrame.minY, DuoRightRailBackLayout.defaultTopChromeClearance)
        // Must sit well above the old hardcoded 202pt bottom padding regression.
        XCTAssertGreaterThan(layout.bottomPadding, 240)
    }

    func testDuoRightRailBackLayoutFallbackScalesWithTabCountAndRejectsInvalidFrames() {
        let windowSize = ShellPosture.foldedScreen // 466 x 678
        let threeTabs = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: nil,
            tabCount: 3
        )
        let fourTabs = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: nil,
            tabCount: 4
        )
        let fiveTabs = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: nil,
            tabCount: 5
        )
        XCTAssertLessThan(threeTabs.bottomPadding, fourTabs.bottomPadding)
        XCTAssertLessThan(fourTabs.bottomPadding, fiveTabs.bottomPadding)
        XCTAssertGreaterThan(fourTabs.bottomPadding, 240)

        // Full-height horizontal/rail containers must be ignored in favor of the safe fallback.
        let fullRailFrame = CGRect(x: 390, y: 0, width: 76, height: 678)
        let fromFullRail = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: fullRailFrame,
            tabCount: 4
        )
        XCTAssertEqual(fromFullRail, fourTabs)

        // Standard bottom horizontal tab bar must also fall back cleanly.
        let bottomBarFrame = CGRect(x: 0, y: 600, width: 466, height: 78)
        let fromBottomBar = DuoRightRailBackLayout.resolve(
            windowSize: windowSize,
            trailingInset: 76,
            tabBarFrame: bottomBarFrame,
            tabCount: 4
        )
        XCTAssertEqual(fromBottomBar, fourTabs)
    }

    @MainActor
    func testDuoNavigationCoordinatorPopsAllDetailRoutesAcrossFourTabs() {
        let nav = DuoNavigationCoordinator()

        // Status -> pushed worker detail
        nav.pushThread("thr_reflection", on: .wiki)
        XCTAssertTrue(nav.canGoBack(on: .wiki))
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertFalse(nav.canGoBack(on: .wiki))

        // Topics -> topic detail -> thread detail
        nav.wikiPath.append(.topicDetail(id: "top_1", title: "Mobile"))
        nav.pushThread("thr_topic_worker", on: .wiki)
        XCTAssertEqual(nav.pathDepth(for: .wiki), 2)
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertEqual(nav.wikiPath, [.topicDetail(id: "top_1", title: "Mobile")])
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertFalse(nav.canGoBack(on: .wiki))

        // Library -> Settings & Page detail
        nav.push(.settings)
        XCTAssertTrue(nav.canGoBack(on: .library))
        XCTAssertTrue(nav.pop(on: .library))
        nav.push(.pages)
        nav.push(.pageDetail(id: "pg_42", title: "Architecture"))
        XCTAssertEqual(nav.pathDepth(for: .library), 2)
        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertEqual(nav.libraryPath, [.pages])
        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertFalse(nav.canGoBack(on: .library))
    }

    #if canImport(UIKit)
    @MainActor
    func testLiveDuoFoldedRightRailBackButtonGeometryAndHitTest() async throws {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.screen.bounds.size == ShellPosture.foldedScreen })
            ?? scenes.first else {
            throw XCTSkip("No UIWindowScene available")
        }
        let screenSize = scene.screen.bounds.size
        guard abs(min(screenSize.width, screenSize.height) - ShellPosture.foldedScreen.width) < 1,
              abs(max(screenSize.width, screenSize.height) - ShellPosture.foldedScreen.height) < 1 else {
            throw XCTSkip("Requires folded iPhone Duo screen (466x678); got \(screenSize)")
        }

        let window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        let store = PitchforkStore()
        store.activateDemoMode()
        store.selectedTab = .library
        let root = RootView()
            .environment(store)
            .environment(\.palette, .dark)
        let host = UIHostingController(rootView: root)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        // Wait for TabView and initial layout to settle.
        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(40))
            window.layoutIfNeeded()
        }

        // Push a worker detail view onto the Status stack.
        store.selectedThreadId = "thr_demo_apns"
        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(40))
            window.layoutIfNeeded()
        }

        // Verify folded iPhone Duo right-rail geometry & hit-testing (no Projects monogram pill).
        let layout = DuoLiveRailLayout.resolve(
            windowSize: window.bounds.size,
            trailingSafeInset: window.safeAreaInsets.right
        )
        let pillFrame = layout.primaryPillFrame(in: window.bounds.size)
        let backFrame = layout.backButtonFrame(in: window.bounds.size)

        XCTAssertFalse(backFrame.intersects(pillFrame), "Back button \(backFrame) overlaps primary pill \(pillFrame)")
        XCTAssertLessThanOrEqual(
            backFrame.maxY,
            pillFrame.minY - DuoLiveRailLayout.defaultMinimumGapAboveTabBar
        )
        XCTAssertEqual(backFrame.midX, pillFrame.midX, accuracy: 1.5)
        XCTAssertGreaterThanOrEqual(
            backFrame.minY,
            DuoLiveRailLayout.hardwareStatusClearanceY,
            "Back button \(backFrame) must clear hardware clock/battery column"
        )

        var identifiers = Set<String>()
        func collectIdentifiers(from view: UIView) {
            if let id = view.accessibilityIdentifier, !id.isEmpty {
                identifiers.insert(id)
            }
            for sub in view.subviews {
                collectIdentifiers(from: sub)
            }
        }
        collectIdentifiers(from: window)
        XCTAssertFalse(identifiers.contains("duo-live-topic-rail"), "Folded Duo must not render the Projects monogram pill")
        XCTAssertFalse(identifiers.contains(where: { $0.hasPrefix("duo-topic-mono-") }))

        // Verify hit-testing: Back button center and primary pill center must resolve to interactive controls.
        let backHit = window.hitTest(CGPoint(x: backFrame.midX, y: backFrame.midY), with: nil)
        let mainSlotCenter = CGPoint(x: pillFrame.midX, y: pillFrame.minY + 28)
        let mainHit = window.hitTest(mainSlotCenter, with: nil)
        XCTAssertNotNil(backHit, "Back button hit-test must succeed")
        XCTAssertNotNil(mainHit, "Main pill slot hit-test must succeed")

        // Save rendered window snapshot only when DUO_RENDER_PATH is supplied.
        if let renderPath = ProcessInfo.processInfo.environment["DUO_RENDER_PATH"], !renderPath.isEmpty {
            let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
            let img = renderer.image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            if let png = img.pngData() {
                try png.write(to: URL(fileURLWithPath: renderPath))
            }
        }
    }
    #endif

    // MARK: - MarkdownRenderCache

    @MainActor
    func testMarkdownRenderCacheHitMissAndKeyIsolation() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let sample = "Hello **world**\n```swift\nlet x = 1\n```"

        let first = cache.blocks(for: sample, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 0)
        XCTAssertEqual(first.count, 2)
        XCTAssertFalse(first[0].isCode)
        XCTAssertNotNil(first[0].attributed)
        XCTAssertTrue(first[1].isCode)
        XCTAssertEqual(first[1].language, "swift")
        XCTAssertNil(first[1].attributed)

        // Same key -> cache hit, zero re-parsing
        let second = cache.blocks(for: sample, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 1)
        XCTAssertEqual(second.count, first.count)
        XCTAssertEqual(second[1].text, first[1].text)

        // Different palette signature -> cache miss
        _ = cache.blocks(for: sample, fontSize: 15, paletteSignature: "light")
        XCTAssertEqual(cache.parseCount, 2)
        XCTAssertEqual(cache.hitCount, 1)

        // Different font size -> cache miss
        _ = cache.blocks(for: sample, fontSize: 19, paletteSignature: "dark")
        XCTAssertEqual(cache.parseCount, 3)

        // Table chunk caching
        let doc = "# Spec\n\n| A | B |\n| --- | --- |\n| 1 | 2 |"
        let chunks1 = cache.tableChunks(for: doc)
        let chunks2 = cache.tableChunks(for: doc)
        XCTAssertEqual(chunks1.count, 2)
        XCTAssertEqual(chunks2.count, 2)
        XCTAssertEqual(cache.parseCount, 4)
        XCTAssertEqual(cache.hitCount, 2)
    }

    @MainActor
    func testMarkdownGFMTableParsingAlignmentsInlineAndEscapes() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        ### Why Hybrid wins
        | Option | Details | Score |
        | :--- | :---: | ---: |
        | **Hybrid** | `a \\| b` fast | 98 |
        | _Pure_ | empty middle | |
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 2)

        guard case .heading(let level, let headingText, let headingAttr) = blocks[0].kind else {
            return XCTFail("Expected heading block, got \(blocks[0].kind)")
        }
        XCTAssertEqual(level, 3)
        XCTAssertEqual(headingText, "Why Hybrid wins")
        XCTAssertFalse(headingText.contains("#"))
        XCTAssertNotNil(headingAttr)

        guard case .table(let table) = blocks[1].kind else {
            return XCTFail("Expected table block, got \(blocks[1].kind)")
        }
        XCTAssertEqual(table.headers.map(\.raw), ["Option", "Details", "Score"])
        XCTAssertEqual(table.alignments, [.left, .center, .right])
        XCTAssertEqual(table.rows.count, 2)
        XCTAssertEqual(table.rows[0].map(\.raw), ["**Hybrid**", "`a | b` fast", "98"])
        XCTAssertEqual(table.rows[1].map(\.raw), ["_Pure_", "empty middle", ""])

        // Verify inline formatting attributes are parsed (no raw ** or backticks in rendered AttributedString)
        let hybridRendered = table.rows[0][0].attributed.map { String($0.characters) }
        XCTAssertEqual(hybridRendered, "Hybrid")
        let codeRendered = table.rows[0][1].attributed.map { String($0.characters) }
        XCTAssertEqual(codeRendered, "a | b fast")

        // Verify cache hit reuse for blocks containing tables and headings
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 0)
        let cached = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(cached, blocks)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 1)
    }

    @MainActor
    func testMarkdownTableWithoutOuterPipesAndNonTablePipeLines() {
        let cache = MarkdownRenderCache(countLimit: 100)

        // Optional outer pipes still parse as a valid GFM table
        let bareTable = """
        Name | Value
        --- | ---:
        Alpha | 10
        Beta | 20
        """
        let tableBlocks = cache.blocks(for: bareTable, fontSize: 15, paletteSignature: "light")
        XCTAssertEqual(tableBlocks.count, 1)
        guard case .table(let table) = tableBlocks[0].kind else {
            return XCTFail("Expected table block without outer pipes")
        }
        XCTAssertEqual(table.headers.map(\.raw), ["Name", "Value"])
        XCTAssertEqual(table.alignments, [.left, .right])
        XCTAssertEqual(table.rows.count, 2)

        // Single pipe line without a separator row stays plain text
        let singlePipe = "Pick option A | option B depending on latency."
        let plainBlocks = cache.blocks(for: singlePipe, fontSize: 15, paletteSignature: "light")
        XCTAssertEqual(plainBlocks.count, 1)
        guard case .paragraph(let text, _) = plainBlocks[0].kind else {
            return XCTFail("Expected plain paragraph for pipe line without delimiter row")
        }
        XCTAssertEqual(text, singlePipe)

        // Mismatched column counts between header and delimiter row stay plain text
        let mismatched = """
        A | B
        ---
        1 | 2
        """
        let mismatchBlocks = cache.blocks(for: mismatched, fontSize: 15, paletteSignature: "light")
        if case .table = mismatchBlocks[0].kind {
            XCTFail("Mismatched header/delimiter column counts must not parse as a table")
        }
    }

    @MainActor
    func testMarkdownATXHeadingsAllLevelsAndNonHeadings() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        # Heading **One**
        ## Heading Two
        ### Why Hybrid wins
        #### Four
        ##### Five
        ###### Six ##
        #hashtag stays plain
        """
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 7)

        let expected: [(Int, String)] = [
            (1, "Heading **One**"),
            (2, "Heading Two"),
            (3, "Why Hybrid wins"),
            (4, "Four"),
            (5, "Five"),
            (6, "Six"),
        ]
        for (idx, (level, text)) in expected.enumerated() {
            guard case .heading(let actualLevel, let actualText, let attr) = blocks[idx].kind else {
                return XCTFail("Expected heading at block \(idx), got \(blocks[idx].kind)")
            }
            XCTAssertEqual(actualLevel, level)
            XCTAssertEqual(actualText, text)
            XCTAssertNotNil(attr)
        }
        if case .heading(_, let h1Text, let h1Attr) = blocks[0].kind {
            XCTAssertEqual(h1Text, "Heading **One**")
            XCTAssertEqual(h1Attr.map { String($0.characters) }, "Heading One")
        }

        // #hashtag without following space remains plain paragraph text
        guard case .paragraph(let tail, _) = blocks[6].kind else {
            return XCTFail("Expected paragraph for #hashtag, got \(blocks[6].kind)")
        }
        XCTAssertEqual(tail, "#hashtag stays plain")
    }

    @MainActor
    func testMarkdownBlockquotesHorizontalRulesListsAndInlineCache() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        > A quoted **note**
        > second line

        ---

        - First item
        - Second item

        1. Step one
        2. Step two
        """
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 4)

        guard case .blockquote(let quote, let quoteAttr) = blocks[0].kind else {
            return XCTFail("Expected blockquote")
        }
        XCTAssertEqual(quote, "A quoted **note**\nsecond line")
        XCTAssertEqual(quoteAttr.map { String($0.characters) }, "A quoted note\nsecond line")

        guard case .horizontalRule = blocks[1].kind else {
            return XCTFail("Expected horizontal rule")
        }

        guard case .list(let bullets) = blocks[2].kind else {
            return XCTFail("Expected unordered list")
        }
        XCTAssertEqual(bullets.map(\.marker), ["•", "•"])
        XCTAssertEqual(bullets.map(\.isOrdered), [false, false])

        guard case .list(let ordered) = blocks[3].kind else {
            return XCTFail("Expected ordered list")
        }
        XCTAssertEqual(ordered.map(\.marker), ["1.", "2."])
        XCTAssertEqual(ordered.map(\.isOrdered), [true, true])

        // Inline helper caches across repeated lookups
        let beforeParses = cache.parseCount
        let beforeHits = cache.hitCount
        let inline1 = cache.attributedInline(for: "**bold** and `code`", fontSize: 15, paletteSignature: "dark")
        let inline2 = cache.attributedInline(for: "**bold** and `code`", fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(String(inline1.characters), "bold and code")
        XCTAssertEqual(inline1, inline2)
        XCTAssertEqual(cache.parseCount, beforeParses + 1)
        XCTAssertEqual(cache.hitCount, beforeHits + 1)
    }

    // MARK: - Streaming Delta Coalescing

    @MainActor
    func testStreamingDeltaCoalescingAndFlush() {
        let store = PitchforkStore(settings: AppSettings())
        XCTAssertNil(store.mainActiveTurn)
        XCTAssertFalse(store.hasPendingDeltas)

        store.enqueueTextDelta(ownerId: "main", text: "Hello ")
        store.enqueueTextDelta(ownerId: "main", text: "from ")
        store.enqueueTextDelta(ownerId: "main", text: "Pitchfork")

        // Buffered until flush — mainActiveTurn is not mutated on every token.
        XCTAssertTrue(store.hasPendingDeltas)
        XCTAssertNil(store.mainActiveTurn)

        store.flushPendingDeltas()
        XCTAssertFalse(store.hasPendingDeltas)
        XCTAssertEqual(store.mainActiveTurn?.streamingText, "Hello from Pitchfork")

        // Thinking deltas also coalesce onto the active turn.
        store.enqueueThinkingDelta(ownerId: "main", text: "step 1; ")
        store.enqueueThinkingDelta(ownerId: "main", text: "step 2")
        XCTAssertTrue(store.hasPendingDeltas)
        store.flushPendingDeltas()
        XCTAssertEqual(store.mainActiveTurn?.thinkingText, "step 1; step 2")

        // Background pause clears pending scheduled flush cleanly.
        store.enqueueTextDelta(ownerId: "main", text: "!")
        store.handleSceneBackground()
        XCTAssertTrue(store.hasPendingDeltas)
        store.handleSceneActive()
        XCTAssertFalse(store.hasPendingDeltas)
        XCTAssertEqual(store.mainActiveTurn?.streamingText, "Hello from Pitchfork!")
    }

    // MARK: - Multi-line Composer Height Sizing

    func testPasteableTextSizingOneLineThreeLinesAndSixLineCap() {
        XCTAssertEqual(PasteableTextSizing.defaultMaxLines, 6)
        let lineHeight: CGFloat = 20
        let verticalInset: CGFloat = 14 // top 8 + bottom 6

        // 1-line minimum (even when UITextView reports smaller than 1 line)
        let oneLine = PasteableTextSizing.compute(
            fittedHeight: 18,
            lineHeight: lineHeight,
            verticalInset: verticalInset
        )
        XCTAssertEqual(oneLine.height, 34)
        XCTAssertFalse(oneLine.shouldScroll)

        // 3 lines expands smoothly without enabling internal scrolling
        let threeLines = PasteableTextSizing.compute(
            fittedHeight: 74,
            lineHeight: lineHeight,
            verticalInset: verticalInset
        )
        XCTAssertEqual(threeLines.height, 74)
        XCTAssertFalse(threeLines.shouldScroll)

        // Exact 6-line boundary fits without scrolling
        let sixLines = PasteableTextSizing.compute(
            fittedHeight: 134,
            lineHeight: lineHeight,
            verticalInset: verticalInset
        )
        XCTAssertEqual(sixLines.height, 134)
        XCTAssertFalse(sixLines.shouldScroll)

        // Beyond 6 lines caps at 6 lines and turns scrolling on
        let tenLines = PasteableTextSizing.compute(
            fittedHeight: 214,
            lineHeight: lineHeight,
            verticalInset: verticalInset
        )
        XCTAssertEqual(tenLines.height, 134)
        XCTAssertTrue(tenLines.shouldScroll)
    }

    // MARK: - Scroll-to-Bottom Clamping

    func testMainScrollMetricsClampedBottomOffsetPreventsOvershoot() {
        // Short transcript clamps to -topInset (never scrolls past top).
        XCTAssertEqual(
            MainScrollMetrics.clampedBottomOffsetY(
                contentHeight: 280,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            ),
            0
        )

        // Tall transcript clamps to exact tail offset.
        XCTAssertEqual(
            MainScrollMetrics.clampedBottomOffsetY(
                contentHeight: 2400,
                topInset: 10,
                bottomInset: 12,
                containerHeight: 600
            ),
            1812
        )

        // Nonzero topInset with short content respects -topInset.
        XCTAssertEqual(
            MainScrollMetrics.clampedBottomOffsetY(
                contentHeight: 200,
                topInset: 44,
                bottomInset: 0,
                containerHeight: 600
            ),
            -44
        )
    }

    func testMainScrollPreservesBottomPinAcrossOrientationAndReflowChanges() {
        // Portrait pinned at bottom.
        let portraitPinned = MainScrollSnapshot(
            nearBottom: true,
            contentOffsetY: 3312,
            contentHeight: 4000,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 390,
            containerHeight: 700
        )

        // Rotate portrait -> landscape: container width widens and height shrinks while
        // offsetY lags behind transiently (nearBottom == false, not user-driven).
        let landscapeTransient = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 2000,
            contentHeight: 2800,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 700,
            containerHeight: 320
        )
        let toLandscape = MainScrollMetrics.evaluateChange(
            previous: portraitPinned,
            current: landscapeTransient,
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: false
        )
        XCTAssertTrue(toLandscape.isLayoutReflow)
        XCTAssertTrue(toLandscape.nextPinnedToBottom)
        XCTAssertTrue(toLandscape.shouldReanchorToBottom)

        // Rotate landscape -> portrait: text re-wraps taller, contentHeight jumps while offset lags.
        let portraitReflow = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 2492,
            contentHeight: 4400,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 390,
            containerHeight: 700
        )
        let toPortrait = MainScrollMetrics.evaluateChange(
            previous: landscapeTransient,
            current: portraitReflow,
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: false
        )
        XCTAssertTrue(toPortrait.isLayoutReflow)
        XCTAssertTrue(toPortrait.contentDidChange)
        XCTAssertTrue(toPortrait.nextPinnedToBottom)
        XCTAssertTrue(toPortrait.shouldReanchorToBottom)

        // Keyboard / composer inset change keeps pinned user at bottom.
        let keyboardOpen = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 3312,
            contentHeight: 4000,
            topInset: 0,
            bottomInset: 300,
            containerWidth: 390,
            containerHeight: 700
        )
        let keyboardDecision = MainScrollMetrics.evaluateChange(
            previous: portraitPinned,
            current: keyboardOpen,
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: false
        )
        XCTAssertTrue(keyboardDecision.isLayoutReflow)
        XCTAssertTrue(keyboardDecision.nextPinnedToBottom)
        XCTAssertTrue(keyboardDecision.shouldReanchorToBottom)

        // Rotation while a finger happens to touch the screen does not unpin mid-reflow.
        let reflowDuringTouch = MainScrollMetrics.evaluateChange(
            previous: portraitPinned,
            current: landscapeTransient,
            isPinnedToBottom: true,
            isUserScrolling: true,
            isProgrammaticScrolling: false
        )
        XCTAssertTrue(reflowDuringTouch.nextPinnedToBottom)
        XCTAssertTrue(reflowDuringTouch.shouldReanchorToBottom)
    }

    func testMainScrollRespectsIntentionalUserScrollUpAndScrollCorrection() {
        let atBottom = MainScrollSnapshot(
            nearBottom: true,
            contentOffsetY: 3312,
            contentHeight: 4000,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 390,
            containerHeight: 700
        )

        // Deliberate user scroll up outside a layout reflow unpins immediately.
        let scrolledUp = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 1800,
            contentHeight: 4000,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 390,
            containerHeight: 700
        )
        let userUpDecision = MainScrollMetrics.evaluateChange(
            previous: atBottom,
            current: scrolledUp,
            isPinnedToBottom: true,
            isUserScrolling: true,
            isProgrammaticScrolling: false
        )
        XCTAssertFalse(userUpDecision.isLayoutReflow)
        XCTAssertFalse(userUpDecision.nextPinnedToBottom)
        XCTAssertFalse(userUpDecision.shouldReanchorToBottom)

        // Rotating while intentionally scrolled up never yanks the user back to bottom.
        let rotatedWhileUp = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 1100,
            contentHeight: 2800,
            topInset: 0,
            bottomInset: 12,
            containerWidth: 700,
            containerHeight: 320
        )
        let rotateUnpinned = MainScrollMetrics.evaluateChange(
            previous: scrolledUp,
            current: rotatedWhileUp,
            isPinnedToBottom: false,
            isUserScrolling: false,
            isProgrammaticScrolling: false
        )
        XCTAssertFalse(rotateUnpinned.nextPinnedToBottom)
        XCTAssertFalse(rotateUnpinned.shouldReanchorToBottom)

        // Returning within bottom threshold re-pins auto-follow.
        let backAtBottom = MainScrollMetrics.evaluateChange(
            previous: scrolledUp,
            current: atBottom,
            isPinnedToBottom: false,
            isUserScrolling: true,
            isProgrammaticScrolling: false
        )
        XCTAssertTrue(backAtBottom.nextPinnedToBottom)
        XCTAssertFalse(backAtBottom.shouldReanchorToBottom)

        // Programmatic scroll-to-bottom in flight stays pinned without redundant re-anchor churn.
        let midProgrammatic = MainScrollMetrics.evaluateChange(
            previous: scrolledUp,
            current: MainScrollSnapshot(
                nearBottom: false,
                contentOffsetY: 2600,
                contentHeight: 4000,
                topInset: 0,
                bottomInset: 12,
                containerWidth: 390,
                containerHeight: 700
            ),
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: true
        )
        XCTAssertTrue(midProgrammatic.nextPinnedToBottom)
        XCTAssertFalse(midProgrammatic.shouldReanchorToBottom)

        // Convergence helper corrects BOTH undershoot (stopped short) and overshoot.
        XCTAssertEqual(
            MainScrollMetrics.scrollCorrectionOffsetY(
                contentOffsetY: 5200,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            ),
            7412
        )
        XCTAssertEqual(
            MainScrollMetrics.scrollCorrectionOffsetY(
                contentOffsetY: 7600,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            ),
            7412
        )
        XCTAssertNil(
            MainScrollMetrics.scrollCorrectionOffsetY(
                contentOffsetY: 7411.5,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )

        // Far jumps skip animation to materialize LazyVStack tail immediately; near jumps animate.
        XCTAssertTrue(
            MainScrollMetrics.shouldJumpWithoutAnimation(
                snapshot: MainScrollSnapshot(
                    nearBottom: false,
                    contentOffsetY: 400,
                    contentHeight: 8000,
                    topInset: 0,
                    bottomInset: 12,
                    containerWidth: 390,
                    containerHeight: 600
                ),
                animated: true
            )
        )
        XCTAssertFalse(
            MainScrollMetrics.shouldJumpWithoutAnimation(
                snapshot: MainScrollSnapshot(
                    nearBottom: false,
                    contentOffsetY: 6600,
                    contentHeight: 8000,
                    topInset: 0,
                    bottomInset: 12,
                    containerWidth: 390,
                    containerHeight: 600
                ),
                animated: true
            )
        )
    }

    @MainActor
    func testMainScrollTrackerTransitionsAndGenerationCancellation() {
        let tracker = MainScrollTracker()
        XCTAssertTrue(tracker.isPinnedToBottom)
        XCTAssertTrue(tracker.savedWasAtBottom)

        tracker.beginProgrammaticJumpToEntry()
        XCTAssertFalse(tracker.isPinnedToBottom)
        XCTAssertFalse(tracker.savedWasAtBottom)
        XCTAssertTrue(tracker.isProgrammaticScrolling)
        let jumpGen = tracker.taskGeneration

        tracker.beginProgrammaticScrollToBottom()
        XCTAssertTrue(tracker.isPinnedToBottom)
        XCTAssertTrue(tracker.savedWasAtBottom)
        XCTAssertTrue(tracker.isProgrammaticScrolling)
        XCTAssertNotEqual(tracker.taskGeneration, jumpGen)

        // beginReanchor is non-re-entrant and sets isProgrammaticScrolling so geometry updates cannot loop.
        let reanchorGen = tracker.beginReanchor()
        XCTAssertNotNil(reanchorGen)
        XCTAssertTrue(tracker.isReanchoring)
        XCTAssertTrue(tracker.isProgrammaticScrolling)
        XCTAssertNil(tracker.beginReanchor())

        tracker.cancelTasks()
        XCTAssertFalse(tracker.isReanchoring)
        XCTAssertNotNil(tracker.beginReanchor())
        tracker.cancelTasks()
    }

    func testMainScrollOvershootOnlyAndProxyMaterializationInvariants() {
        // Undershoot must request ScrollViewProxy.scrollTo (never raw UIKit jump forward into blank LazyVStack).
        XCTAssertNil(
            MainScrollMetrics.overshootCorrectionOffsetY(
                contentOffsetY: 5200,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )
        XCTAssertTrue(
            MainScrollMetrics.needsProxyScrollToBottom(
                contentOffsetY: 5200,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )

        // Overshoot past bottom clamps safely without triggering a forward proxy jump.
        XCTAssertEqual(
            MainScrollMetrics.overshootCorrectionOffsetY(
                contentOffsetY: 7600,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            ),
            7412
        )
        XCTAssertFalse(
            MainScrollMetrics.needsProxyScrollToBottom(
                contentOffsetY: 7600,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )

        // Settled within tolerance needs neither correction.
        XCTAssertNil(
            MainScrollMetrics.overshootCorrectionOffsetY(
                contentOffsetY: 7411.5,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )
        XCTAssertFalse(
            MainScrollMetrics.needsProxyScrollToBottom(
                contentOffsetY: 7411.5,
                contentHeight: 8000,
                topInset: 0,
                bottomInset: 12,
                containerHeight: 600
            )
        )
    }

    func testTimelineBuildSurvivesDuplicateEntryAndTopicIDs() {
        let entries = [
            LedgerEntry(seq: 1, id: "dup_e", kind: "message", actor: "human", createdAt: "2026-12-29T10:00:00Z", role: "human", text: "First"),
            LedgerEntry(seq: 2, id: "dup_e", kind: "message", actor: "main", createdAt: "2026-12-29T10:01:00Z", role: "assistant", text: "Second"),
        ]
        let topics = [
            Topic(id: "dup_t", title: "Old", status: "active"),
            Topic(id: "dup_t", title: "New", status: "active"),
        ]
        let items = TimelineItem.build(from: entries, threads: [:], topics: topics, ledgerTags: [:])
        XCTAssertEqual(items.count, 2)
    }

    @MainActor
    func testTimelineItemsObservationFiresAfterCacheHit() {
        let store = PitchforkStore(settings: AppSettings())
        // Prime the cache so the next read hits cachedBaseTimeline without touching `entries`.
        XCTAssertEqual(store.timelineItems.count, 0)

        let invalidated = expectation(description: "timelineItems invalidated after cache hit")
        withObservationTracking {
            _ = store.timelineItems
        } onChange: {
            invalidated.fulfill()
        }

        store.entries = [
            LedgerEntry(seq: 1, id: "obs_1", kind: "message", actor: "main", createdAt: "2026-12-29T10:00:00Z", role: "assistant", text: "Hello")
        ]
        wait(for: [invalidated], timeout: 1.0)
        XCTAssertEqual(store.timelineItems.count, 1)
    }

    @MainActor
    func testMainChatNeverFreezesViewportAfterEmptyFlush() async throws {
        #if canImport(UIKit)
        let suite = "pitchfork.tests.mainchat-viewport.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = true
        let store = PitchforkStore(settings: settings)
        let duoNav = DuoNavigationCoordinator()
        let activeScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first
        let window: UIWindow
        if let activeScene {
            window = UIWindow(windowScene: activeScene)
            window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        } else {
            window = UIWindow(frame: CGRect(x: 0, y: 0, width: 466, height: 678))
        }
        let host = UIHostingController(rootView: MainChatView()
            .environment(store)
            .environment(duoNav)
            .environment(\.palette, .dark)
            .environment(\.shellPosture, .folded))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        func flush() {
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            CATransaction.flush()
        }

        func findMainScrollView(in view: UIView) -> UIScrollView? {
            var best: UIScrollView?
            func walk(_ v: UIView) {
                if let sv = v as? UIScrollView, sv.bounds.height > 120, sv.bounds.width > 200 {
                    if best == nil || sv.bounds.height > best!.bounds.height { best = sv }
                }
                for sub in v.subviews { walk(sub) }
            }
            walk(view)
            return best
        }

        func metrics() -> (contH: CGFloat, offY: CGFloat, distBot: CGFloat, visibleCells: Int, tailGap: CGFloat) {
            flush()
            guard let sv = findMainScrollView(in: host.view) else {
                return (0, 0, .greatestFiniteMagnitude, 0, .greatestFiniteMagnitude)
            }
            let safeTop = sv.contentOffset.y + sv.adjustedContentInset.top
            let safeBottom = sv.contentOffset.y + sv.bounds.height - sv.adjustedContentInset.bottom
            let safeRect = CGRect(x: 0, y: safeTop, width: sv.bounds.width, height: max(0, safeBottom - safeTop))
            var visible = 0
            var maxY: CGFloat = -1
            func walk(_ v: UIView) {
                let r = v.convert(v.bounds, to: sv)
                if v !== sv && r.height > 8 && r.width > 40 && r.height < 1200 {
                    maxY = max(maxY, r.maxY)
                    if r.intersects(safeRect) { visible += 1 }
                }
                for sub in v.subviews { walk(sub) }
            }
            walk(sv)
            let distBot = (sv.contentSize.height + sv.adjustedContentInset.bottom) - (sv.contentOffset.y + sv.bounds.height)
            let tailGap = maxY >= 0 ? max(0, sv.contentSize.height - maxY) : .greatestFiniteMagnitude
            return (sv.contentSize.height, sv.contentOffset.y, distBot, visible, tailGap)
        }

        // Force layout while empty (previously poisoned UIScrollView.contentSize to 29pt via mixed PasteableTextView constraints).
        try await Task.sleep(for: .milliseconds(120))
        _ = metrics()

        store.entries = (1...120).map { i in
            let isHuman = i % 2 == 1
            return LedgerEntry(
                seq: i,
                id: "vp_\(i)",
                kind: "message",
                actor: isHuman ? "human" : "main",
                createdAt: "2026-12-29T10:\(String(format: "%02d", i % 60)):00Z",
                role: isHuman ? "human" : "assistant",
                text: isHuman
                    ? "Question \(i): verify viewport"
                    : "## Update \(i)\n\nReply with `code_\(i)`.\n\n- A\n- B\n\n```swift\nlet n = \(i)\n```"
            )
        }
        store.latestSeq = 120
        try await Task.sleep(for: .milliseconds(450))
        let loaded = metrics()
        XCTAssertGreaterThan(loaded.contH, 4000, "MainChatView scroll content must expand after 0->120 load")
        XCTAssertGreaterThanOrEqual(loaded.visibleCells, 6, "MainChatView must render visible rows without user drag")
        XCTAssertLessThan(loaded.tailGap, 120, "MainChatView must not leave a blank gap below rendered rows")
        XCTAssertLessThanOrEqual(abs(loaded.distBot), 12, "MainChatView must rest cleanly at the bottom without overshoot")

        // Streaming growth + running worker must keep rows visible and pinned to the bottom.
        store.threadsById["w_vp"] = ThreadSummary(
            id: "w_vp", title: "Verify viewport", role: "worker", status: "active",
            interactive: false, createdAt: "2026-12-29T11:36:00Z", updatedAt: "2026-12-29T11:37:00Z"
        )
        store.activeTurns["main"] = ActiveTurn(
            ownerId: "main", provider: "antigravity", model: "neon",
            startedAt: "2026-12-29T11:37:00Z",
            streamingText: "# Streaming\n\nChecking **viewport**.\n\n",
            thinkingText: "", tools: []
        )
        for step in 1...6 {
            store.activeTurns["main"]?.streamingText.append("Line \(step) with `token_\(step)`.\n\n")
            try await Task.sleep(for: .milliseconds(40))
        }
        try await Task.sleep(for: .milliseconds(300))
        let streamed = metrics()
        XCTAssertGreaterThanOrEqual(streamed.contH, loaded.contH, "Streaming turn must not shrink scroll content height")
        XCTAssertGreaterThanOrEqual(streamed.visibleCells, 6)
        XCTAssertLessThan(streamed.tailGap, 120)
        XCTAssertLessThanOrEqual(abs(streamed.distBot), 12)

        // Tab switch return and rotation must preserve visible tail rows.
        store.selectedTab = .library
        try await Task.sleep(for: .milliseconds(100))
        store.selectedTab = .main
        try await Task.sleep(for: .milliseconds(300))
        let tabReturn = metrics()
        XCTAssertGreaterThanOrEqual(tabReturn.visibleCells, 6)
        XCTAssertLessThan(tabReturn.tailGap, 120)

        window.frame = CGRect(x: 0, y: 0, width: 678, height: 466)
        try await Task.sleep(for: .milliseconds(300))
        let landscape = metrics()
        XCTAssertGreaterThanOrEqual(landscape.visibleCells, 4)
        XCTAssertLessThan(landscape.tailGap, 120)

        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        try await Task.sleep(for: .milliseconds(300))
        let portrait = metrics()
        XCTAssertGreaterThanOrEqual(portrait.visibleCells, 6)
        XCTAssertLessThan(portrait.tailGap, 120)
        #endif
    }

    // MARK: - Wiki Proposal Deduplication, Diff Decoding & Topic Grouping

    func testDeduplicateWikiBundleAgainstIndividualProposalsWithCanonicalInbox() {
        let bundle = StatusBoardItem(
            id: "alert:inb_wiki_1",
            section: "needs_you",
            kind: "alert",
            title: "2 wiki changes (domains)",
            subtitle: "Update host notes",
            status: "open",
            createdAt: "2026-12-27T10:00:00Z",
            updatedAt: "2026-12-27T10:00:00Z"
        )
        let propA = StatusBoardItem(
            id: "proposal:prop_1",
            section: "needs_you",
            kind: "proposal",
            title: "/domains/local-llm.md",
            subtitle: "Add new endpoint note",
            status: "pending",
            proposalId: "prop_1",
            createdAt: "2026-12-27T09:59:00Z",
            updatedAt: "2026-12-27T09:59:00Z"
        )
        let propB = StatusBoardItem(
            id: "proposal:prop_2",
            section: "needs_you",
            kind: "proposal",
            title: "/domains/hosts/host-a.md",
            subtitle: "Document port",
            status: "pending",
            proposalId: "prop_2",
            createdAt: "2026-12-27T09:58:00Z",
            updatedAt: "2026-12-27T09:58:00Z"
        )
        let canonical = CanonicalInboxItem(
            id: "inb_wiki_1",
            sourceKind: "wiki",
            sourceId: "wchg_1",
            title: "2 wiki changes (domains)",
            body: "Update host notes",
            payload: [
                "proposalIds": .array([.string("prop_1"), .string("prop_2")]),
                "threadId": .string("thr_1"),
            ]
        )

        let deduped = StatusBoardDeduplicator.deduplicateNeedsYou(
            [bundle, propA, propB],
            canonicalInbox: [canonical]
        )
        XCTAssertEqual(deduped.count, 2)
        XCTAssertEqual(deduped.compactMap(\.proposalId), ["prop_1", "prop_2"])
    }

    func testDeduplicateWikiBundleFallbackByScopeAndKeepsStandalone() {
        let bundle = StatusBoardItem(
            id: "alert:inb_wiki_scope",
            section: "needs_you",
            kind: "alert",
            title: "2 wiki changes (domains)",
            status: "open",
            createdAt: "2026-12-27T10:00:00Z",
            updatedAt: "2026-12-27T10:00:00Z"
        )
        let propA = StatusBoardItem(
            id: "proposal:prop_1",
            section: "needs_you",
            kind: "proposal",
            title: "/domains/alpha.md",
            status: "pending",
            proposalId: "prop_1",
            createdAt: "2026-12-27T09:59:00Z",
            updatedAt: "2026-12-27T09:59:00Z"
        )
        let propADupe = StatusBoardItem(
            id: "proposal:prop_1_dup",
            section: "needs_you",
            kind: "proposal",
            title: "/domains/alpha.md",
            status: "pending",
            proposalId: "prop_1",
            createdAt: "2026-12-27T09:58:00Z",
            updatedAt: "2026-12-27T09:58:00Z"
        )
        let otherAlert = StatusBoardItem(
            id: "alert:inb_other",
            section: "needs_you",
            kind: "alert",
            title: "Check backup status",
            status: "open",
            createdAt: "2026-12-27T09:50:00Z",
            updatedAt: "2026-12-27T09:50:00Z"
        )

        // Without canonical inbox metadata, scope matching still removes the redundant wrapper
        // and duplicate proposalId card, while preserving unrelated alerts.
        let deduped = StatusBoardDeduplicator.deduplicateNeedsYou([bundle, propA, propADupe, otherAlert])
        XCTAssertEqual(deduped.map(\.id), ["proposal:prop_1", "alert:inb_other"])

        // When no individual proposal cards exist, the standalone bundle is preserved so Approve All works.
        let standalone = StatusBoardDeduplicator.deduplicateNeedsYou([bundle])
        XCTAssertEqual(standalone.count, 1)
        XCTAssertEqual(standalone.first?.id, "alert:inb_wiki_scope")
        XCTAssertEqual(StatusBoardDeduplicator.wikiBundleScope(from: "2 wiki changes (domains)"), "domains")
    }

    @MainActor
    func testStoreNeedsYouCountExcludesRedundantWikiBundle() {
        let store = PitchforkStore(settings: AppSettings())
        store.statusBoard = StatusBoardResponse(
            needsYou: [
                StatusBoardItem(id: "alert:w1", section: "needs_you", kind: "alert", title: "2 wiki changes (domains)", status: "open", createdAt: "2026-12-27T10:00:00Z", updatedAt: "2026-12-27T10:00:00Z"),
                StatusBoardItem(id: "proposal:p1", section: "needs_you", kind: "proposal", title: "/domains/a.md", status: "pending", proposalId: "p1", createdAt: "2026-12-27T09:59:00Z", updatedAt: "2026-12-27T09:59:00Z"),
                StatusBoardItem(id: "proposal:p2", section: "needs_you", kind: "proposal", title: "/domains/b.md", status: "pending", proposalId: "p2", createdAt: "2026-12-27T09:58:00Z", updatedAt: "2026-12-27T09:58:00Z"),
            ]
        )
        store.canonicalInbox = [
            CanonicalInboxItem(
                id: "w1",
                sourceKind: "wiki",
                sourceId: "wchg_1",
                title: "2 wiki changes (domains)",
                payload: ["proposalIds": .array([.string("p1"), .string("p2")])]
            )
        ]
        XCTAssertEqual(store.needsYouCount, 2)
        XCTAssertEqual(store.deduplicatedNeedsYou.count, 2)
    }

    func testStatusGroupByTopicIncludesSingleItemTopicsAndGeneralFallback() {
        let topics = [
            Topic(id: "t1", title: "Mobile UI", status: "active", summary: "iOS polish"),
            Topic(id: "t2", title: "Wiki Ops", status: "queued", summary: "Cleanup"),
        ]
        let items = [
            StatusBoardItem(id: "1", section: "needs_you", kind: "proposal", title: "/domains/a.md", status: "pending", topicId: "t1", createdAt: "2026-12-27T10:00:00Z", updatedAt: "2026-12-27T10:00:00Z"),
            StatusBoardItem(id: "2", section: "needs_you", kind: "alert", title: "Loose item", status: "open", createdAt: "2026-12-27T09:59:00Z", updatedAt: "2026-12-27T09:59:00Z"),
            StatusBoardItem(id: "3", section: "needs_you", kind: "worker", title: "Audit", status: "waiting_human", topicId: "t2", topicTitle: "Wiki Ops", createdAt: "2026-12-27T09:58:00Z", updatedAt: "2026-12-27T09:58:00Z"),
        ]

        let grouped = StatusTopicGroup.groupByTopic(items, topics: topics, showHeaders: true)
        XCTAssertEqual(grouped.count, 3)
        XCTAssertTrue(grouped[0].isGrouped)
        XCTAssertEqual(grouped[0].topicTitle, "Mobile UI")
        XCTAssertEqual(grouped[0].items.map(\.id), ["1"])

        XCTAssertTrue(grouped[1].isGrouped)
        XCTAssertEqual(grouped[1].topicTitle, "Wiki Ops")
        XCTAssertEqual(grouped[1].items.map(\.id), ["3"])

        XCTAssertTrue(grouped[2].isUntagged)
        XCTAssertEqual(grouped[2].topicTitle, "General")
        XCTAssertEqual(grouped[2].items.map(\.id), ["2"])

        // When single-topic filter hides headers, items come back flat without headings
        let flat = StatusTopicGroup.groupByTopic([items[0]], topics: topics, showHeaders: false)
        XCTAssertEqual(flat.count, 1)
        XCTAssertFalse(flat[0].isGrouped)
        XCTAssertFalse(flat[0].isUntagged)

        let counts = StatusTopicGroup.countByTopic(needsYou: items, running: [], queued: [], recentlyDone: [])
        XCTAssertEqual(counts["t1"], 1)
        XCTAssertEqual(counts["t2"], 1)
    }

    func testDecodeWikiProposalAndStatusBoardItemWithDiffTextAndProposalIds() throws {
        let proposalJSON = """
        {
          "id": "prop_abc",
          "threadId": "thr_123",
          "path": "/domains/local-llm.md",
          "action": "upsert",
          "diffText": "--- a/local-llm.md\\n+++ b/local-llm.md\\n@@ -1,2 +1,3 @@\\n line1\\n+added line",
          "reason": "Record updated alias",
          "status": "pending",
          "createdAt": "2026-12-27T10:00:00.000Z"
        }
        """.data(using: .utf8)!
        let proposal = try JSONDecoder().decode(WikiProposalRecord.self, from: proposalJSON)
        XCTAssertEqual(proposal.id, "prop_abc")
        XCTAssertEqual(proposal.path, "/domains/local-llm.md")
        XCTAssertTrue(proposal.diffText.contains("+added line"))
        XCTAssertEqual(proposal.reason, "Record updated alias")

        let itemJSON = """
        {
          "id": "alert:inb_1",
          "section": "needs_you",
          "kind": "alert",
          "title": "2 wiki changes (domains)",
          "status": "open",
          "proposalIds": ["prop_1", "prop_2"],
          "inboxId": "inb_1",
          "createdAt": "2026-12-27T10:00:00.000Z",
          "updatedAt": "2026-12-27T10:00:00.000Z"
        }
        """.data(using: .utf8)!
        let item = try JSONDecoder().decode(StatusBoardItem.self, from: itemJSON)
        XCTAssertEqual(item.proposalIds, ["prop_1", "prop_2"])
        XCTAssertEqual(item.inboxId, "inb_1")
        XCTAssertEqual(item.canonicalInboxId, "inb_1")
    }

    // MARK: - APNs Push Registration Payloads & Response Parsing

    func testPushRegistrationPayloadIncludesSandboxAndDeviceMetadata() throws {
        let debugPayload = PushDeviceRegistrationPayload(
            deviceToken: "deadbeef0123",
            bundleId: "com.example.pitchfork",
            sandbox: true,
            name: "Test Phone"
        )
        let debugObj = debugPayload.jsonObject()
        XCTAssertEqual(debugObj["deviceToken"] as? String, "deadbeef0123")
        XCTAssertEqual(debugObj["platform"] as? String, "ios")
        XCTAssertEqual(debugObj["bundleId"] as? String, "com.example.pitchfork")
        XCTAssertEqual(debugObj["sandbox"] as? Bool, true)
        XCTAssertEqual(debugObj["name"] as? String, "Test Phone")

        let releasePayload = PushDeviceRegistrationPayload(
            deviceToken: "cafe4567",
            bundleId: "com.example.pitchfork",
            sandbox: false,
            name: ""
        )
        let releaseObj = releasePayload.jsonObject()
        XCTAssertEqual(releaseObj["sandbox"] as? Bool, false)
        XCTAssertNil(releaseObj["name"])

        // Encodable JSON also preserves the sandbox flag explicitly.
        let encoded = try JSONEncoder().encode(releasePayload)
        let decodedMap = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        XCTAssertEqual(decodedMap?["sandbox"] as? Bool, false)
        XCTAssertEqual(decodedMap?["platform"] as? String, "ios")

        #if DEBUG
        XCTAssertTrue(PushDeviceRegistrationPayload.defaultIsSandbox)
        #else
        XCTAssertFalse(PushDeviceRegistrationPayload.defaultIsSandbox)
        #endif
    }

    func testPushRegistrationResponseParsingConfiguredUnconfiguredAndErrors() {
        let configuredData = #"{"ok":true,"apnsConfigured":true}"#.data(using: .utf8)!
        let configured = PushDeviceResponse.parse(from: configuredData)
        XCTAssertEqual(configured, .registered(apnsConfigured: true, message: nil))
        XCTAssertEqual(
            configured.statusMessage(hostLabel: "daemon.local"),
            "Registered for APNs alerts with daemon.local."
        )

        let unconfiguredData = #"{"ok":true,"apnsConfigured":false}"#.data(using: .utf8)!
        let unconfigured = PushDeviceResponse.parse(from: unconfiguredData)
        XCTAssertEqual(unconfigured, .registered(apnsConfigured: false, message: nil))
        XCTAssertEqual(
            unconfigured.statusMessage(hostLabel: "daemon.local"),
            "Device saved on daemon.local; awaiting APNs key setup."
        )

        let customMsgData = #"{"ok":true,"apnsConfigured":true,"message":"Updated token for phone."}"#.data(using: .utf8)!
        let customMsg = PushDeviceResponse.parse(from: customMsgData)
        XCTAssertEqual(
            customMsg.statusMessage(hostLabel: "daemon.local"),
            "Updated token for phone."
        )

        let rejectedData = #"{"ok":false,"error":"Invalid device token"}"#.data(using: .utf8)!
        let rejected = PushDeviceResponse.parse(from: rejectedData)
        XCTAssertEqual(rejected, .rejected(message: "Invalid device token"))
        XCTAssertEqual(rejected.statusMessage(hostLabel: "daemon.local"), "Invalid device token")

        XCTAssertTrue(
            PushDeviceRegistrationResult.missingRoute
                .statusMessage(hostLabel: "daemon.local")
                .contains("fk notify apns-add")
        )
    }

    func testTestPushResponseParsing() {
        let okData = #"{"ok":true,"message":"Sent test alert to 1 device."}"#.data(using: .utf8)!
        let ok = TestPushResponse.parse(from: okData)
        XCTAssertTrue(ok.ok)
        XCTAssertEqual(ok.message, "Sent test alert to 1 device.")

        let failData = #"{"ok":false,"error":"APNs key not configured"}"#.data(using: .utf8)!
        let fail = TestPushResponse.parse(from: failData)
        XCTAssertFalse(fail.ok)
        XCTAssertEqual(fail.message, "APNs key not configured")
    }

    func testIsAuthorizedPushStatus() {
        XCTAssertTrue(PitchforkStore.isAuthorizedPushStatus(.authorized))
        XCTAssertTrue(PitchforkStore.isAuthorizedPushStatus(.provisional))
        XCTAssertTrue(PitchforkStore.isAuthorizedPushStatus(.ephemeral))
        XCTAssertFalse(PitchforkStore.isAuthorizedPushStatus(.notDetermined))
        XCTAssertFalse(PitchforkStore.isAuthorizedPushStatus(.denied))
    }

    // MARK: - Above-Composer Live Tray

    func testAboveComposerTrayFiltersAndPrioritizesRunningWorkers() {
        let threads = [
            ThreadSummary(
                id: "w_landed",
                title: "Already landed",
                role: "worker",
                status: "landed",
                interactive: false,
                createdAt: "2026-12-27T10:00:00.000Z",
                updatedAt: "2026-12-27T10:20:00.000Z"
            ),
            ThreadSummary(
                id: "b_chat",
                title: "Side branch chat",
                role: "worker",
                status: "active",
                interactive: true,
                createdAt: "2026-12-27T10:01:00.000Z",
                updatedAt: "2026-12-27T10:25:00.000Z"
            ),
            ThreadSummary(
                id: "w_ready",
                title: "Ready for review",
                role: "worker",
                status: "ready_to_land",
                interactive: false,
                createdAt: "2026-12-27T10:02:00.000Z",
                updatedAt: "2026-12-27T10:24:00.000Z"
            ),
            ThreadSummary(
                id: "w_old",
                title: "Indexing ledger archive",
                role: "worker",
                status: "active",
                interactive: false,
                createdAt: "2026-12-27T10:03:00.000Z",
                updatedAt: "2026-12-27T10:09:00.000Z"
            ),
            ThreadSummary(
                id: "w_wait",
                title: "Coordinating sub-workers",
                role: "supervisor",
                status: "waiting_children",
                interactive: false,
                createdAt: "2026-12-27T10:04:00.000Z",
                updatedAt: "2026-12-27T10:15:00.000Z"
            ),
            ThreadSummary(
                id: "w_newest",
                title: "Building above-composer live tray for iOS",
                role: "worker",
                status: "active",
                interactive: false,
                createdAt: "2026-12-27T10:05:00.000Z",
                updatedAt: "2026-12-27T10:22:00.000Z"
            ),
        ]

        let snapshot = AboveComposerTraySnapshot.build(
            threads: threads,
            needsYouCount: 2,
            topics: [],
            activeTopicId: nil
        )

        XCTAssertEqual(snapshot.runningWorkers.map(\.id), ["w_newest", "w_wait", "w_old"])
        XCTAssertEqual(snapshot.inlineWorkers.map(\.id), ["w_newest", "w_wait"])
        XCTAssertEqual(snapshot.overflowWorkerCount, 1)
        XCTAssertTrue(snapshot.hasOverflowWorkers)
        XCTAssertEqual(snapshot.needsYouCount, 2)
        XCTAssertTrue(snapshot.hasNeedsYou)
        XCTAssertNotNil(snapshot.inlineWorkers[0].startDate)
        XCTAssertLessThanOrEqual(
            snapshot.inlineWorkers[0].shortTitle.count,
            AboveComposerTraySnapshot.maxWorkerTitleLength
        )
        XCTAssertTrue(snapshot.inlineWorkers[0].shortTitle.hasSuffix("…"))
    }

    func testAboveComposerTrayNoOverflowForTwoOrFewerWorkers() {
        let two = [
            ThreadSummary(
                id: "w1",
                title: "Worker One",
                status: "active",
                createdAt: "2026-12-27T10:00:00.000Z",
                updatedAt: "2026-12-27T10:05:00.000Z"
            ),
            ThreadSummary(
                id: "w2",
                title: "Worker Two",
                status: "active",
                createdAt: "2026-12-27T10:01:00.000Z",
                updatedAt: "2026-12-27T10:06:00.000Z"
            ),
        ]

        let snapshot = AboveComposerTraySnapshot.build(
            threads: two,
            needsYouCount: -3,
            topics: [],
            activeTopicId: nil
        )

        XCTAssertEqual(snapshot.inlineWorkers.count, 2)
        XCTAssertEqual(snapshot.overflowWorkerCount, 0)
        XCTAssertFalse(snapshot.hasOverflowWorkers)
        XCTAssertEqual(snapshot.needsYouCount, 0)
        XCTAssertFalse(snapshot.hasNeedsYou)
    }

    func testAboveComposerTrayFiltersDoneAndDroppedTopicsAndOrdersOpenTopics() {
        let topics = [
            Topic(id: "t_done", title: "Shipped feature", status: "done"),
            Topic(id: "t_parked", title: "Later idea", status: "parked"),
            Topic(id: "t_active_1", title: "Main chat polish", status: "active"),
            Topic(id: "t_dropped", title: "Abandoned spike", status: "dropped"),
            Topic(id: "t_queued", title: "Next milestone", status: "queued"),
            Topic(id: "t_active_2", title: "Push alerts", status: "active"),
        ]

        let snapshot = AboveComposerTraySnapshot.build(
            threads: [],
            needsYouCount: 0,
            topics: topics,
            activeTopicId: "t_active_2"
        )

        XCTAssertEqual(
            snapshot.openTopics.map(\.id),
            ["t_active_1", "t_active_2", "t_queued", "t_parked"]
        )
        XCTAssertEqual(snapshot.activeTopic?.id, "t_active_2")

        let clearedSnapshot = AboveComposerTraySnapshot.build(
            threads: [],
            needsYouCount: 0,
            topics: topics,
            activeTopicId: nil
        )
        XCTAssertNil(clearedSnapshot.activeTopic)
    }

    @MainActor
    func testPitchforkStoreAboveComposerTrayMemoizesDeduplicatedNeedsYou() {
        let store = PitchforkStore()
        store.topics = [
            Topic(id: "t_active", title: "iOS tray", status: "active"),
            Topic(id: "t_done", title: "Old work", status: "done"),
        ]
        store.threadsById = [
            "w1": ThreadSummary(
                id: "w1",
                title: "Build tray UI",
                status: "active",
                createdAt: "2026-12-27T10:00:00.000Z",
                updatedAt: "2026-12-27T10:10:00.000Z"
            ),
            "w2": ThreadSummary(
                id: "w2",
                title: "Verify Duo layout",
                status: "active",
                createdAt: "2026-12-27T10:01:00.000Z",
                updatedAt: "2026-12-27T10:09:00.000Z"
            ),
            "w3": ThreadSummary(
                id: "w3",
                title: "Upload TestFlight",
                status: "active",
                createdAt: "2026-12-27T10:02:00.000Z",
                updatedAt: "2026-12-27T10:08:00.000Z"
            ),
        ]
        store.proposals = [
            WikiProposalRecord(
                id: "prop_1",
                path: "/projects/pitchfork/mobile.md",
                action: "upsert",
                reason: "Add tray note",
                status: "pending",
                createdAt: "2026-12-27T10:00:00.000Z"
            ),
        ]
        store.statusBoard = StatusBoardResponse(
            needsYou: [
                StatusBoardItem(
                    id: "proposal:prop_1",
                    section: "needs_you",
                    kind: "proposal",
                    title: "Update mobile.md",
                    status: "pending",
                    proposalId: "prop_1",
                    createdAt: "2026-12-27T10:00:00.000Z",
                    updatedAt: "2026-12-27T10:00:00.000Z"
                ),
                StatusBoardItem(
                    id: "alert:inb_1",
                    section: "needs_you",
                    kind: "alert",
                    title: "1 wiki change (projects)",
                    status: "open",
                    proposalIds: ["prop_1"],
                    inboxId: "inb_1",
                    createdAt: "2026-12-27T10:00:00.000Z",
                    updatedAt: "2026-12-27T10:00:00.000Z"
                ),
            ]
        )

        let tray = store.aboveComposerTray
        XCTAssertEqual(tray.runningWorkers.map(\.id), ["w1", "w2", "w3"])
        XCTAssertEqual(tray.overflowWorkerCount, 1)
        XCTAssertEqual(tray.needsYouCount, 1)
        XCTAssertEqual(tray.openTopics.map(\.id), ["t_active"])
        XCTAssertEqual(store.runningThreads.map(\.id), ["w1", "w2", "w3"])
    }

    // MARK: - NextDirective (::next What Next? Card)

    func testNextDirectiveParsesAllFieldsCapsAndDeduplicates() {
        let message = """
        Wrapped up the migration.

        ::next{summary="Migration check" result="All 3 tables moved" reply="Ship it|ship it|Run tests|Review diff|Stage first|Rollback|Explain|Overflow" do="Write summary|Add benchmarks|add benchmarks|Open PR|Update wiki|Check logs|Run lint|Dropped" btw="First note|first note|Second note|Third note|Fourth note" explore="Ignored fallback"}
        """
        let parsed = NextDirective.extract(from: message)
        XCTAssertEqual(parsed.cleanMarkdown, "Wrapped up the migration.")
        guard let directive = parsed.nextDirective else {
            return XCTFail("Expected parsed NextDirective")
        }
        XCTAssertEqual(directive.summary, "Migration check")
        XCTAssertEqual(directive.result, "All 3 tables moved")
        XCTAssertEqual(directive.reply.count, 6)
        XCTAssertEqual(directive.reply, ["Ship it", "Run tests", "Review diff", "Stage first", "Rollback", "Explain"])
        XCTAssertEqual(directive.ask.count, 6)
        XCTAssertEqual(directive.ask, ["Write summary", "Add benchmarks", "Open PR", "Update wiki", "Check logs", "Run lint"])
        XCTAssertEqual(directive.notes.count, 3)
        XCTAssertEqual(directive.notes.map(\.text), ["First note", "Second note", "Third note"])
    }

    func testNextDirectiveExploreFallbackAndBtwActions() {
        let exploreOnly = #"::next{explore="🐛 Cache miss on restart|Check retry timing"}"#
        let parsedExplore = NextDirective.extract(from: exploreOnly)
        XCTAssertEqual(parsedExplore.cleanMarkdown, "")
        guard let exploreDirective = parsedExplore.nextDirective else {
            return XCTFail("Expected explore fallback directive")
        }
        XCTAssertEqual(exploreDirective.notes.count, 2)
        XCTAssertTrue(exploreDirective.notes[0].isBug)
        XCTAssertEqual(exploreDirective.notes[0].actions, [
            NextBtwAction(label: "Fix this", draftText: "Fix this: 🐛 Cache miss on restart")
        ])
        XCTAssertFalse(exploreDirective.notes[1].isBug)
        XCTAssertTrue(exploreDirective.notes[1].actions.isEmpty)
        XCTAssertEqual(exploreDirective.notes[1].defaultDraftText, "Follow up on: Check retry timing")

        let arrowLine = #"::next{btw="Update a -> b mapping -> Update mapping ; Ignore | 🐛 Flaky test -> Quarantine ; Leave alone"}"#
        guard let arrowDirective = NextDirective.parse(in: arrowLine) else {
            return XCTFail("Expected arrow directive")
        }
        XCTAssertEqual(arrowDirective.notes.count, 2)
        XCTAssertEqual(arrowDirective.notes[0].text, "Update a -> b mapping")
        XCTAssertEqual(arrowDirective.notes[0].actions, [
            NextBtwAction(label: "Update mapping", draftText: "Update mapping: Update a -> b mapping"),
            NextBtwAction(label: "Ignore", draftText: "Ignore: Update a -> b mapping"),
        ])
        // Explicit inline actions override the automatic bug Fix this action.
        XCTAssertTrue(arrowDirective.notes[1].isBug)
        XCTAssertEqual(arrowDirective.notes[1].actions.map(\.label), ["Quarantine", "Leave alone"])
    }

    func testNextDirectiveEscapedQuotesBracesAndCodeImmunity() {
        let escaped = #"::next{reply="Say \"ship it\"|Fix {config}" do="Inspect {a: 1}"}"#
        guard let directive = NextDirective.parse(in: escaped) else {
            return XCTFail("Expected escaped quote and brace directive")
        }
        XCTAssertEqual(directive.reply, [#"Say "ship it""#, "Fix {config}"])
        XCTAssertEqual(directive.ask, ["Inspect {a: 1}"])

        let fenced = """
        Example syntax:
        ```markdown
        ::next{reply="Do not parse"}
        ```
        Inline example: `::next{reply="Also ignore"}`
        `::next{reply="Standalone inline ignore"}`
        """
        let fencedParsed = NextDirective.extract(from: fenced)
        XCTAssertNil(fencedParsed.nextDirective)
        XCTAssertEqual(fencedParsed.cleanMarkdown, fenced)

        // Malformed unclosed quote must not parse.
        XCTAssertNil(NextDirective.parse(in: #"::next{reply="Unclosed}"#))
    }

    func testNextDirectiveStreamingStripAndDraftAppend() {
        let streaming = "Working through the diff.\n\n::next{reply=\"Ship it"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: streaming), "Working through the diff.")

        let partialToken = "All green.\n::nex"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: partialToken), "All green.")

        let completedInStream = "Done.\n::next{reply=\"Ship it\"}"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: completedInStream), "Done.")

        let codeFencedStream = "```md\n::next{reply=\"keep"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: codeFencedStream), codeFencedStream)

        // Draft append helper formats cleanly without auto-sending or doubling whitespace.
        XCTAssertEqual(NextDirective.appendDraft("Ship it", to: ""), "Ship it")
        XCTAssertEqual(NextDirective.appendDraft("  Ship it  ", to: "   \n "), "Ship it")
        XCTAssertEqual(NextDirective.appendDraft("Run tests", to: "Looks good."), "Looks good.\nRun tests")
        XCTAssertEqual(NextDirective.appendDraft("Run tests", to: "Note: "), "Note: Run tests")
        XCTAssertEqual(NextDirective.appendDraft("Run tests", to: "Line 1\n"), "Line 1\nRun tests")
        XCTAssertEqual(NextDirective.appendDraft("   ", to: "Keep me"), "Keep me")
    }

    @MainActor
    func testMarkdownRenderCacheCachesNextDirectiveExtraction() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let message = "Ready.\n::next{reply=\"Ship it\" do=\"Add tests\"}"

        let first = cache.parsedNextDocument(for: message)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 0)
        XCTAssertEqual(first.cleanMarkdown, "Ready.")
        XCTAssertEqual(first.nextDirective?.reply, ["Ship it"])

        let second = cache.parsedNextDocument(for: message)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 1)
        XCTAssertEqual(second, first)

        let directiveOnly = cache.nextDirective(for: message)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 2)
        XCTAssertEqual(directiveOnly?.ask, ["Add tests"])

        // Fast path skips caching and parsing when no "::next" token appears.
        let plain = cache.parsedNextDocument(for: "No directive here.")
        XCTAssertEqual(plain.cleanMarkdown, "No directive here.")
        XCTAssertNil(plain.nextDirective)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 2)
    }

    @MainActor
    func testAppSettingsShowWhatNextCardsDefaultsTrueAndPersists() {
        let suiteName = "pitchfork.tests.whatnext.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suiteName) else {
            return XCTFail("Failed to create isolated UserDefaults suite")
        }
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let settings = AppSettings(defaults: defaults)
        XCTAssertTrue(settings.showWhatNextCards)

        settings.showWhatNextCards = false
        let reloaded = AppSettings(defaults: defaults)
        XCTAssertFalse(reloaded.showWhatNextCards)
    }

    // MARK: - Semantic Color Highlighting

    @MainActor
    func testMarkdownGitHubCalloutsVsRegularBlockquote() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        > [!NOTE]
        > Remember to run `pnpm check:repo`.

        > [!TIP] Cache hits avoid re-parsing.

        > [!important]
        > Zero Swift 6 warnings allowed.

        > [!WARNING]
        > Rate limit nearing threshold.

        > [!CAUTION]
        > Deletes local build artifacts.

        > Plain quoted remark
        > with two lines.

        > [!UNKNOWN]
        > Stays a normal blockquote.
        """
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 7)

        let expectedCallouts: [(MarkdownCalloutKind, String)] = [
            (.note, "Remember to run pnpm check:repo."),
            (.tip, "Cache hits avoid re-parsing."),
            (.important, "Zero Swift 6 warnings allowed."),
            (.warning, "Rate limit nearing threshold."),
            (.caution, "Deletes local build artifacts."),
        ]
        for (idx, (expectedKind, expectedText)) in expectedCallouts.enumerated() {
            guard case .callout(let actualKind, _, let attr) = blocks[idx].kind else {
                return XCTFail("Expected callout at index \(idx), got \(blocks[idx].kind)")
            }
            XCTAssertEqual(actualKind, expectedKind)
            XCTAssertEqual(attr.map { String($0.characters) }, expectedText)
        }

        guard case .blockquote(let regularQuote, _) = blocks[5].kind else {
            return XCTFail("Expected regular blockquote at index 5, got \(blocks[5].kind)")
        }
        XCTAssertEqual(regularQuote, "Plain quoted remark\nwith two lines.")

        guard case .blockquote(let unknownMarker, _) = blocks[6].kind else {
            return XCTFail("Expected unknown marker to stay regular blockquote, got \(blocks[6].kind)")
        }
        XCTAssertTrue(unknownMarker.hasPrefix("[!UNKNOWN]"))
    }

    @MainActor
    func testMarkdownTableCellStatusClassification() {
        // Positive statuses
        for value in ["PASS", "UP", "OK", "LIVE", "Migrated", "`PASS`", "**OK**", "PASS (14/14)", "✓ PASS", "Migrated: 3 rows"] {
            XCTAssertEqual(MarkdownRenderCache.classifyTableCellStatus(value), .positive, "Expected .positive for \(value)")
        }
        // Danger statuses
        for value in ["FAIL", "FAILED", "DOWN", "ERROR", "Off", "FAIL: exit 1", "✗ DOWN", "ERROR · timeout"] {
            XCTAssertEqual(MarkdownRenderCache.classifyTableCellStatus(value), .danger, "Expected .danger for \(value)")
        }
        // Warning statuses
        for value in ["WARN", "PENDING", "RATE-LIMITED", "Snoozed", "WARN · slow", "RATE-LIMITED 429", "⚠ PENDING"] {
            XCTAssertEqual(MarkdownRenderCache.classifyTableCellStatus(value), .warning, "Expected .warning for \(value)")
        }
        // Normal prose must NOT be falsely tinted
        for prose in [
            "Pass the token in the Authorization header",
            "Error handling lives in middleware",
            "Off the main thread",
            "Pending user feedback on the layout",
            "Migrated schema files under db/",
            "Active development",
            "42 ms",
            "—",
            "",
        ] {
            XCTAssertNil(MarkdownRenderCache.classifyTableCellStatus(prose), "Expected nil for prose: \(prose)")
        }

        // End-to-end table parsing sets cell statusTone
        let cache = MarkdownRenderCache(countLimit: 100)
        let tableMD = """
        | Check | Status | Notes |
        | --- | --- | --- |
        | Build | PASS | Clean compile |
        | Sync | WARN | Slow retry |
        | Auth | FAIL | Expired token |
        """
        let blocks = cache.blocks(for: tableMD, fontSize: 15, paletteSignature: "dark")
        guard case .table(let table) = blocks.first?.kind else {
            return XCTFail("Expected table block")
        }
        XCTAssertNil(table.headers[1].statusTone)
        XCTAssertEqual(table.rows[0][1].statusTone, .positive)
        XCTAssertEqual(table.rows[1][1].statusTone, .warning)
        XCTAssertEqual(table.rows[2][1].statusTone, .danger)
        XCTAssertNil(table.rows[0][2].statusTone)
        XCTAssertNil(table.rows[1][2].statusTone)
        XCTAssertNil(table.rows[2][2].statusTone)
    }

    @MainActor
    func testMarkdownInlineCodeAndLinkAttributeStyling() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let sample = "Run `pnpm check:repo` and inspect [docs](https://example.com/docs)."

        for (signature, palette) in [("dark", PitchforkPalette.dark), ("light", PitchforkPalette.light)] {
            // Inline code stays neutral so color only draws attention.
            XCTAssertEqual(palette.codeInk, palette.ink)
            if palette.isDark {
                // Dark mode lifts user bubbles and primary prose cleanly above the muted canvas.
                XCTAssertEqual(palette.ink, Color(red: 0.937, green: 0.945, blue: 0.965))
                XCTAssertEqual(palette.userBubble, Color(red: 0.17, green: 0.185, blue: 0.225))
                XCTAssertEqual(palette.userBubbleBorder, Color.white.opacity(0.16))
                XCTAssertEqual(palette.userBubbleInk, Color(red: 0.965, green: 0.973, blue: 0.984))
            } else {
                XCTAssertEqual(palette.userBubble, palette.surface)
                XCTAssertEqual(palette.userBubbleBorder, palette.line)
            }

            let styled = cache.attributedInline(for: sample, fontSize: 15, paletteSignature: signature)
            XCTAssertEqual(String(styled.characters), "Run pnpm check:repo and inspect docs.")

            var sawCode = false
            var sawLink = false
            for run in styled.runs {
                let slice = String(styled[run.range].characters)
                if slice == "pnpm check:repo" {
                    sawCode = true
                    XCTAssertEqual(run.foregroundColor, palette.ink)
                    XCTAssertEqual(run.backgroundColor, palette.codeBg)
                    XCTAssertNotNil(run.font)
                }
                if slice == "docs" {
                    sawLink = true
                    XCTAssertEqual(run.link?.absoluteString, "https://example.com/docs")
                    XCTAssertEqual(run.foregroundColor, palette.link)
                    XCTAssertEqual(run.underlineStyle, .single)
                }
            }
            XCTAssertTrue(sawCode, "Expected styled inline code run for \(signature)")
            XCTAssertTrue(sawLink, "Expected styled link run for \(signature)")
        }
    }

    @MainActor
    func testMarkdownCodeFenceSyntaxHighlightingCached() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        ```swift
        // Build step
        let retries = 3
        let label = "ok"
        ```
        """
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 1)
        XCTAssertNil(blocks[0].attributed)
        guard case .code(let lang, _, let highlighted) = blocks[0].kind, let highlighted else {
            return XCTFail("Expected highlighted code block")
        }
        XCTAssertEqual(lang, "swift")

        var foundComment = false
        var foundKeyword = false
        var foundNumber = false
        var foundString = false
        for run in highlighted.runs {
            let token = String(highlighted[run.range].characters)
            if token == "// Build step" && run.foregroundColor == PitchforkPalette.dark.syntaxComment {
                foundComment = true
            }
            if token == "let" && run.foregroundColor == PitchforkPalette.dark.syntaxKeyword {
                foundKeyword = true
            }
            if token == "3" && run.foregroundColor == PitchforkPalette.dark.syntaxNumber {
                foundNumber = true
            }
            if token == "\"ok\"" && run.foregroundColor == PitchforkPalette.dark.syntaxString {
                foundString = true
            }
        }
        XCTAssertTrue(foundComment)
        XCTAssertTrue(foundKeyword)
        XCTAssertTrue(foundNumber)
        XCTAssertTrue(foundString)
    }

    // MARK: - Rich Chat Primitives (<details>, [!ACTION], diff, ::page)

    @MainActor
    func testMarkdownDetailsDisclosureParsingAndCodeFenceImmunity() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        <details><summary>Build logs</summary>
        Step **one** succeeded.

        ```html
        </details>
        ```

        - Item A
        </details>

        <details><summary>Quick note</summary>Hidden text</details>

        <details>
        Body without explicit summary.
        </details>

        ```html
        <details><summary>Ignored in fence</summary>Nope</details>
        ```

        Unclosed <details> mention stays plain prose.
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 5)

        // Multi-line <details> with inner Markdown and fenced </details> immunity
        guard case .details(let summary1, let body1) = blocks[0].kind else {
            return XCTFail("Expected first block to be .details, got \(blocks[0].kind)")
        }
        XCTAssertEqual(summary1, "Build logs")
        XCTAssertTrue(body1.contains("Step **one** succeeded."))
        XCTAssertTrue(body1.contains("```html\n</details>\n```"))
        XCTAssertTrue(body1.contains("- Item A"))

        // Inner Markdown parses and caches cleanly on demand
        let innerBlocks = cache.blocks(for: body1, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(innerBlocks.count, 3)
        if case .code(let lang, let code, _) = innerBlocks[1].kind {
            XCTAssertEqual(lang, "html")
            XCTAssertEqual(code, "</details>")
        } else {
            XCTFail("Expected fenced code block inside expanded <details>")
        }

        // Single-line <details>
        guard case .details(let summary2, let body2) = blocks[1].kind else {
            return XCTFail("Expected single-line .details")
        }
        XCTAssertEqual(summary2, "Quick note")
        XCTAssertEqual(body2, "Hidden text")

        // Missing <summary> falls back to "Details"
        guard case .details(let summary3, let body3) = blocks[2].kind else {
            return XCTFail("Expected fallback .details")
        }
        XCTAssertEqual(summary3, "Details")
        XCTAssertEqual(body3, "Body without explicit summary.")

        // Fenced <details> stays a code block
        guard case .code(let fencedLang, let fencedText, _) = blocks[3].kind else {
            return XCTFail("Expected fenced HTML code block")
        }
        XCTAssertEqual(fencedLang, "html")
        XCTAssertTrue(fencedText.contains("Ignored in fence"))

        // Bare unclosed <details> stays a paragraph
        guard case .paragraph(let prose, _) = blocks[4].kind else {
            return XCTFail("Expected unclosed <details> mention to remain a paragraph")
        }
        XCTAssertEqual(prose, "Unclosed <details> mention stays plain prose.")
    }

    @MainActor
    func testMarkdownDetailsIgnoresInlineBacktickTagsAndStylesSummary() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        <details>
        <summary>What changed on iOS (`35538f4`) & Desktop (`3741f52`)</summary>

        - **`<details>`**: borderless muted inline toggle when collapsed.
        - Mentioning `</details>` in inline code must not close early.

        </details>
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 1)

        guard case .details(let summary, let body) = blocks[0].kind else {
            return XCTFail("Expected single .details block, got \(blocks[0].kind)")
        }
        XCTAssertEqual(summary, "What changed on iOS (`35538f4`) & Desktop (`3741f52`)")
        XCTAssertTrue(body.contains("- **`<details>`**: borderless muted inline toggle when collapsed."))
        XCTAssertTrue(body.contains("- Mentioning `</details>` in inline code must not close early."))

        let styledSummary = cache.attributedInline(for: summary, fontSize: 13, paletteSignature: "dark")
        XCTAssertEqual(String(styledSummary.characters), "What changed on iOS (35538f4) & Desktop (3741f52)")
        let codeRuns = styledSummary.runs.filter { $0.inlinePresentationIntent?.contains(.code) == true }
        XCTAssertEqual(codeRuns.count, 2)

        // Multi-backtick inline spans and single-line inline `</details>` immunity
        let multiTick = """
        <details>
        <summary>Multi-tick test</summary>

        - Double backtick ``<details>`` and `` `</details>` `` stay inert.

        </details>

        <details><summary>Single line</summary>Inline `</details>` stays inside.</details>
        """
        let multiBlocks = cache.blocks(for: multiTick, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(multiBlocks.count, 2)
        guard case .details(_, let multiBody) = multiBlocks[0].kind else {
            return XCTFail("Expected multi-backtick .details block")
        }
        XCTAssertTrue(multiBody.contains("``<details>``"))
        XCTAssertTrue(multiBody.contains("`` `</details>` ``"))
        guard case .details(let singleSummary, let singleBody) = multiBlocks[1].kind else {
            return XCTFail("Expected single-line .details block")
        }
        XCTAssertEqual(singleSummary, "Single line")
        XCTAssertEqual(singleBody, "Inline `</details>` stays inside.")
    }

    @MainActor
    func testMarkdownActionCalloutParsing() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        > [!ACTION]
        > Approve the **TestFlight** upload before 6 PM.

        > [!action] Confirm staging rollout.
        """
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 2)

        guard case .callout(let kind1, _, let attr1) = blocks[0].kind else {
            return XCTFail("Expected .callout(.action), got \(blocks[0].kind)")
        }
        XCTAssertEqual(kind1, .action)
        XCTAssertEqual(kind1.title, "ACTION")
        XCTAssertEqual(kind1.symbolName, "arrow.right.circle.fill")
        XCTAssertEqual(attr1.map { String($0.characters) }, "Approve the TestFlight upload before 6 PM.")

        guard case .callout(let kind2, let text2, _) = blocks[1].kind else {
            return XCTFail("Expected lowercase [!action] callout")
        }
        XCTAssertEqual(kind2, .action)
        XCTAssertEqual(text2, "Confirm staging rollout.")
    }

    @MainActor
    func testMarkdownDiffLineClassificationAndCaching() {
        XCTAssertTrue(MarkdownRenderCache.isDiffLanguage("diff"))
        XCTAssertTrue(MarkdownRenderCache.isDiffLanguage("PATCH"))
        XCTAssertTrue(MarkdownRenderCache.isDiffLanguage(" diff "))
        XCTAssertFalse(MarkdownRenderCache.isDiffLanguage("swift"))

        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine("+let x = 1"), .addition)
        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine("-let x = 0"), .deletion)
        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine("+++ b/File.swift"), .fileHeader)
        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine("--- a/File.swift"), .fileHeader)
        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine("@@ -10,4 +10,5 @@"), .hunk)
        XCTAssertEqual(MarkdownRenderCache.classifyDiffLine(" let unchanged = true"), .context)

        let cache = MarkdownRenderCache(countLimit: 100)
        let diffText = """
        --- a/App.swift
        +++ b/App.swift
        @@ -1,3 +1,3 @@
         let mode = "safe"
        -let debug = true
        +let debug = false
        """
        let lines1 = cache.diffLines(for: diffText)
        let lines2 = cache.diffLines(for: diffText)
        XCTAssertEqual(lines1, lines2)
        XCTAssertEqual(lines1.map(\.kind), [.fileHeader, .fileHeader, .hunk, .context, .deletion, .addition])
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 1)

        // End-to-end fenced diff block highlighting
        let fenced = "```diff\n\(diffText)\n```"
        let blocks = cache.blocks(for: fenced, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 1)
        guard case .code(let lang, _, let highlighted) = blocks[0].kind, let highlighted else {
            return XCTFail("Expected diff code block")
        }
        XCTAssertEqual(lang, "diff")

        var sawAdd = false
        var sawDel = false
        var sawHunk = false
        for run in highlighted.runs {
            let text = String(highlighted[run.range].characters)
            if text == "+let debug = false" && run.foregroundColor == PitchforkPalette.dark.positive { sawAdd = true }
            if text == "-let debug = true" && run.foregroundColor == PitchforkPalette.dark.danger { sawDel = true }
            if text == "@@ -1,3 +1,3 @@" && run.foregroundColor == PitchforkPalette.dark.accent { sawHunk = true }
        }
        XCTAssertTrue(sawAdd)
        XCTAssertTrue(sawDel)
        XCTAssertTrue(sawHunk)
    }

    @MainActor
    func testMarkdownPageRefParsingEscapesImmunityAndStreamingStrip() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        See the spec below:

        ::page{id="pg_42" title="iOS \\"Duo\\" Spec" subtitle="Draft {v2}"}

        ::page{id="pg_99"}

        Inline `::page{id="ignored"}` stays in prose.

        ```markdown
        ::page{id="fenced_ignored" title="Nope"}
        ```
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 5)

        guard case .pageRef(let id1, let title1, let sub1) = blocks[1].kind else {
            return XCTFail("Expected .pageRef at index 1, got \(blocks[1].kind)")
        }
        XCTAssertEqual(id1, "pg_42")
        XCTAssertEqual(title1, "iOS \"Duo\" Spec")
        XCTAssertEqual(sub1, "Draft {v2}")

        guard case .pageRef(let id2, let title2, let sub2) = blocks[2].kind else {
            return XCTFail("Expected .pageRef at index 2, got \(blocks[2].kind)")
        }
        XCTAssertEqual(id2, "pg_99")
        XCTAssertNil(title2)
        XCTAssertNil(sub2)

        guard case .paragraph(let inlineProse, _) = blocks[3].kind else {
            return XCTFail("Expected inline backtick ::page to stay a paragraph")
        }
        XCTAssertTrue(inlineProse.contains("`::page{id=\"ignored\"}`"))

        guard case .code(let lang, let fencedText, _) = blocks[4].kind else {
            return XCTFail("Expected fenced ::page to stay a code block")
        }
        XCTAssertEqual(lang, "markdown")
        XCTAssertTrue(fencedText.contains("fenced_ignored"))

        // Malformed or missing-id directives return nil
        XCTAssertNil(MarkdownPageRef.parseLine("::page{title=\"No id\"}"))
        XCTAssertNil(MarkdownPageRef.parseLine("::page{id=\"unclosed"))
        XCTAssertNil(MarkdownPageRef.parseLine("Prefix ::page{id=\"pg_1\"}"))

        // Live streaming strips incomplete and completed ::page directives without touching fences
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Updated spec.\n\n::page{id=\"pg_42\" tit"),
            "Updated spec."
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Updated spec.\n::pag"),
            "Updated spec."
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Updated spec.\n::page{id=\"pg_42\" title=\"Spec\"}"),
            "Updated spec."
        )
        let fencedStream = "```md\n::page{id=\"keep\"}\n```"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: fencedStream), fencedStream)
    }

    // MARK: - Quoted-Reply Plain-Text Stripping

    func testQuotedReplyMarkdownPlainTextStripping() {
        let rich = """
        ### Ship Summary
        All 4 **rich** chat primitives are live across *iOS*, __Desktop__, and _TUI_ with `read_file` support.
        See [the spec](https://example.com/spec) and keep snake_case_name intact.
        > [!ACTION] Approve the rollout now.
        ::page{id="pg_42" title="Duo \\"Spec\\"" subtitle="Draft {v2}"}
        <details open>
        <summary>Release notes</summary>
        Verified on Simulator.
        </details>
        ::next{summary="Done" reply="Ship it | Wait"}
        """
        XCTAssertEqual(
            PitchforkMarkdownPlainText.strip(rich),
            "Ship Summary All 4 rich chat primitives are live across iOS, Desktop, and TUI with read_file support. See the spec and keep snake_case_name intact. Approve the rollout now. Release notes Verified on Simulator."
        )

        // Pre-truncated dangling italic marker before ellipsis is stripped cleanly.
        XCTAssertEqual(
            PitchforkMarkdownPlainText.strip("All 4 rich chat formatting primitives are live across *..."),
            "All 4 rich chat formatting primitives are live across ..."
        )
        XCTAssertEqual(
            PitchforkMarkdownPlainText.strip("All 4 rich chat formatting primitives are live across *bold..."),
            "All 4 rich chat formatting primitives are live across bold..."
        )

        // Preview truncates after stripping so closing markers do not leak.
        let longBold = "Hello **important release note** for everyone on the team"
        let preview = PitchforkMarkdownPlainText.preview(for: longBold, maxLength: 24)
        XCTAssertFalse(preview.contains("*"))
        XCTAssertTrue(preview.hasSuffix("…"))
        XCTAssertLessThanOrEqual(preview.count, 24)
    }

    func testTimelineReplyPreviewStripsMarkdown() {
        let entries = [
            LedgerEntry(
                seq: 1,
                id: "e1",
                kind: "message",
                actor: "main",
                createdAt: "2026-12-27T08:00:00Z",
                role: "assistant",
                text: "All 4 **rich** primitives work in `MarkdownCache.swift`.\n::next{summary=\"Done\"}"
            ),
            LedgerEntry(
                seq: 2,
                id: "e2",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-27T08:01:00Z",
                refs: [LedgerRef(target: "e1", relation: "replies_to")],
                role: "human",
                text: "Looks great!",
                quotedText: "All 4 **rich** primitives work in *iOS*."
            ),
        ]
        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items[1].replyPreview, "All 4 rich primitives work in iOS.")
    }

    // MARK: - Friendly Model Display Names

    @MainActor
    func testModelDisplayNameFormattingAndStoreLookup() {
        XCTAssertEqual(ModelDisplayName.format("gemini-4-neon-high"), "Gemini Neon (High)")
        XCTAssertEqual(ModelDisplayName.format("gemini-helium-high"), "Gemini Helium (High)")
        XCTAssertEqual(ModelDisplayName.format("gemini-4-helium-xhigh"), "Gemini Helium (XHigh)")
        XCTAssertEqual(ModelDisplayName.format("llmgw/worker"), "Qwen4 Worker")
        XCTAssertEqual(ModelDisplayName.format("opencode/gpt-5-nano"), "GPT 5 Nano")
        XCTAssertEqual(ModelDisplayName.format("claude-opus-4-high"), "Claude Opus 4 (High)")
        XCTAssertEqual(ModelDisplayName.format("gemini-4-neon-high", catalogLabel: "Gemini Neon (High)"), "Gemini Neon (High)")
        XCTAssertEqual(ModelDisplayName.format("gemini-4-neon-high", catalogLabel: "gemini-4-neon-high"), "Gemini Neon (High)")
        XCTAssertEqual(ModelDisplayName.format(""), "Model")

        let store = PitchforkStore(settings: AppSettings())
        store.settings.selectedProvider = "antigravity"
        store.settings.selectedModel = "gemini-4-neon-high"
        XCTAssertEqual(store.currentModelDisplayName, "Gemini Neon (High)")

        store.modelsByProvider["antigravity"] = [
            ModelInfo(id: "gemini-4-neon-high", label: "Gemini Neon High", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: true)
        ]
        XCTAssertEqual(store.currentModelDisplayName, "Gemini Neon High")
    }

    // MARK: - Needs You Redundant Action Badge Suppression


    // MARK: - Inline ::design & html-embed Previews

    @MainActor
    func testDesignDirectiveParsingClampingImmunityAndStreamingStrip() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        Here is the live design:

        ::design{id="dsn_10" screen="scr_2" title="Checkout \\"v2\\"" subtitle="Flow {draft}" height="420"}

        ::design{id="dsn_min" height="50"}

        ::design{id="dsn_max" height="1200px"}

        ::design{id="dsn_default"}

        Inline `::design{id="ignored_inline"}` stays in prose.

        ```markdown
        ::design{id="ignored_fence" title="Nope"}
        ```
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 7)

        guard case .designEmbed(let d1) = blocks[1].kind else {
            return XCTFail("Expected .designEmbed at index 1, got \(blocks[1].kind)")
        }
        XCTAssertEqual(d1.id, "dsn_10")
        XCTAssertEqual(d1.screen, "scr_2")
        XCTAssertEqual(d1.title, "Checkout \"v2\"")
        XCTAssertEqual(d1.subtitle, "Flow {draft}")
        XCTAssertEqual(d1.height, 420)
        XCTAssertEqual(d1.resolvedHeight(isCompact: true), 420)

        guard case .designEmbed(let dMin) = blocks[2].kind else {
            return XCTFail("Expected .designEmbed at index 2")
        }
        XCTAssertEqual(dMin.height, 160)

        guard case .designEmbed(let dMax) = blocks[3].kind else {
            return XCTFail("Expected .designEmbed at index 3")
        }
        XCTAssertEqual(dMax.height, 640)

        guard case .designEmbed(let dDefault) = blocks[4].kind else {
            return XCTFail("Expected .designEmbed at index 4")
        }
        XCTAssertNil(dDefault.screen)
        XCTAssertNil(dDefault.title)
        XCTAssertNil(dDefault.height)
        XCTAssertEqual(dDefault.resolvedHeight(isCompact: true), 280)
        XCTAssertEqual(dDefault.resolvedHeight(isCompact: false), 340)

        guard case .paragraph(let prose, _) = blocks[5].kind else {
            return XCTFail("Expected inline backtick ::design to stay a paragraph")
        }
        XCTAssertTrue(prose.contains("`::design{id=\"ignored_inline\"}`"))

        guard case .code(let lang, let codeText, _) = blocks[6].kind else {
            return XCTFail("Expected fenced ::design to stay a code block")
        }
        XCTAssertEqual(lang, "markdown")
        XCTAssertTrue(codeText.contains("ignored_fence"))

        // Malformed directives return nil
        XCTAssertNil(DesignDirective.parseLine("::design{title=\"No id\"}"))
        XCTAssertNil(DesignDirective.parseLine("::design{id=\"unclosed"))
        XCTAssertNil(DesignDirective.parseLine("Prefix ::design{id=\"dsn_1\"}"))

        // Streaming partial strip
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Draft ready.\n\n::design{id=\"dsn_1\" tit"),
            "Draft ready."
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Draft ready.\n::design"),
            "Draft ready."
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Draft ready.\n::des"),
            "Draft ready."
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Draft ready.\n::design{id=\"dsn_1\" title=\"Mock\"}"),
            "Draft ready."
        )
        let fencedDesign = "```md\n::design{id=\"keep\"}\n```"
        XCTAssertEqual(NextDirective.stripStreamingTrailingDirective(from: fencedDesign), fencedDesign)
    }

    @MainActor
    func testHTMLEmbedFenceParsingAndStreamingPendingState() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        Live widget:

        ```html-embed
        <div class="box">Hello</div>
        ```

        Alias widget:

        ```html-preview
        <button>Click</button>
        ```
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 4)

        guard case .htmlEmbed(let html1) = blocks[1].kind else {
            return XCTFail("Expected .htmlEmbed for html-embed fence, got \(blocks[1].kind)")
        }
        XCTAssertEqual(html1, "<div class=\"box\">Hello</div>")

        guard case .htmlEmbed(let html2) = blocks[3].kind else {
            return XCTFail("Expected .htmlEmbed for html-preview alias, got \(blocks[3].kind)")
        }
        XCTAssertEqual(html2, "<button>Click</button>")

        // Unclosed fence while streaming renders pending placeholder instead of raw HTML
        let streaming = "Building now:\n\n```html-embed\n<div>partial"
        let streamBlocks = cache.blocks(for: streaming, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(streamBlocks.count, 2)
        guard case .htmlEmbedPending = streamBlocks[1].kind else {
            return XCTFail("Expected .htmlEmbedPending for unclosed html-embed fence, got \(streamBlocks[1].kind)")
        }

        let streamingAlias = "Building alias:\n```HTML-PREVIEW\n<p>half"
        let aliasBlocks = cache.blocks(for: streamingAlias, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(aliasBlocks.count, 2)
        guard case .htmlEmbedPending = aliasBlocks[1].kind else {
            return XCTFail("Expected .htmlEmbedPending for unclosed html-preview fence")
        }

        // Streaming helper strips unclosed html-embed / html-preview only
        let stripped = NextDirective.stripUnclosedHTMLEmbedFence(from: streaming)
        XCTAssertTrue(stripped.isPendingHTMLEmbed)
        XCTAssertEqual(stripped.visibleText, "Building now:")

        let strippedAlias = NextDirective.stripUnclosedHTMLEmbedFence(from: streamingAlias)
        XCTAssertTrue(strippedAlias.isPendingHTMLEmbed)
        XCTAssertEqual(strippedAlias.visibleText, "Building alias:")

        let closed = NextDirective.stripUnclosedHTMLEmbedFence(from: markdown)
        XCTAssertFalse(closed.isPendingHTMLEmbed)
        XCTAssertEqual(closed.visibleText, markdown)

        let swiftFence = "Example:\n```swift\nlet x = 1"
        let swiftResult = NextDirective.stripUnclosedHTMLEmbedFence(from: swiftFence)
        XCTAssertFalse(swiftResult.isPendingHTMLEmbed)
        XCTAssertEqual(swiftResult.visibleText, swiftFence)
    }

    func testSandboxedHTMLEmbedWrapsAndStripsHostileTags() {
        let hostileFragment = """
        <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
        <meta content="default-src *" http-equiv='content-security-policy' />
        <base href="https://evil.example/">
        <div class="card">Safe</div>
        """
        let wrappedFragment = SandboxedHTMLEmbed.wrap(hostileFragment)
        XCTAssertFalse(wrappedFragment.lowercased().contains("evil.example"))
        XCTAssertFalse(wrappedFragment.lowercased().contains("unsafe-eval"))
        XCTAssertFalse(wrappedFragment.lowercased().contains("<base "))
        XCTAssertTrue(wrappedFragment.contains("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"))
        XCTAssertTrue(wrappedFragment.contains("<!doctype html>"))
        XCTAssertTrue(wrappedFragment.contains("#111214"))
        XCTAssertTrue(wrappedFragment.contains("#e6e8ec"))
        XCTAssertTrue(wrappedFragment.contains("-apple-system"))
        XCTAssertTrue(wrappedFragment.contains("box-sizing: border-box"))
        XCTAssertTrue(wrappedFragment.contains("<div class=\"card\">Safe</div>"))

        // Full HTML document preserves structure, strips hostile meta/base, and injects strict CSP inside <head>
        let fullDoc = """
        <!doctype html>
        <html>
        <head>
        <meta HTTP-EQUIV="Content-Security-Policy" content="script-src https://evil.example">
        <base target="_blank" href="https://evil.example">
        <title>Mock</title>
        </head>
        <body><p>Hello</p></body>
        </html>
        """
        let wrappedDoc = SandboxedHTMLEmbed.wrap(fullDoc)
        XCTAssertFalse(wrappedDoc.lowercased().contains("evil.example"))
        XCTAssertFalse(wrappedDoc.lowercased().contains("<base "))
        XCTAssertEqual(
            wrappedDoc.components(separatedBy: "Content-Security-Policy").count - 1,
            1
        )
        XCTAssertTrue(wrappedDoc.contains(SandboxedHTMLEmbed.cspPolicy))
        XCTAssertTrue(wrappedDoc.contains("<title>Mock</title>"))

        // Document without <head> still gets <head> + strict CSP
        let headlessDoc = "<html><body><h1>Hi</h1></body></html>"
        let wrappedHeadless = SandboxedHTMLEmbed.wrap(headlessDoc)
        XCTAssertTrue(wrappedHeadless.contains("<head><meta http-equiv=\"Content-Security-Policy\" content=\"\(SandboxedHTMLEmbed.cspPolicy)\"></head>"))

        // Hash determinism
        XCTAssertEqual(SandboxedHTMLEmbed.contentHash("<div>A</div>"), SandboxedHTMLEmbed.contentHash("<div>A</div>"))
        XCTAssertNotEqual(SandboxedHTMLEmbed.contentHash("<div>A</div>"), SandboxedHTMLEmbed.contentHash("<div>B</div>"))
    }

    func testPlainTextStripHandlesDesignAndHTMLEmbed() {
        let input = """
        Check out this mockup:
        ::design{id="dsn_1" title="Hero Layout" screen="scr_1"}
        And without title:
        ::design{id="dsn_2"}
        Interactive card:
        ```html-embed
        <script>alert(1)</script><div>Secret raw HTML</div>
        ```
        Alias card:
        ```html-preview
        <section>Another raw block</section>
        ```
        """
        let stripped = PitchforkMarkdownPlainText.strip(input)
        XCTAssertEqual(
            stripped,
            "Check out this mockup: Hero Layout And without title: Interactive card: [Interactive preview] Alias card: [Interactive preview]"
        )
        XCTAssertFalse(stripped.contains("alert(1)"))
        XCTAssertFalse(stripped.contains("dsn_2"))

        // Unclosed trailing html-embed fence is also replaced cleanly
        let unclosed = "WIP:\n```html-embed\n<div>streaming raw"
        XCTAssertEqual(PitchforkMarkdownPlainText.strip(unclosed), "WIP: [Interactive preview]")
    }

    @MainActor
    func testStoreCachesDesignScreenHTML() async {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = true
        let html = await store.fetchScreenHTMLOptional(designId: "dsn_demo_arch", screenId: "scr_main")
        XCTAssertEqual(html, DemoFixtures.demoScreenHTML)
        XCTAssertEqual(store.designScreenHTMLCache["dsn_demo_arch::scr_main"], DemoFixtures.demoScreenHTML)
    }

    // MARK: - Phase 3 De-Boxed UI Grokability Redesign

    func testAboveComposerDockSummaryFormattingAndZeroCountHiding() {
        let topics = [
            Topic(
                id: "t_llm",
                title: "Local LLM",
                status: "active",
                threadIds: ["w_llm"],
                updatedAt: "2026-12-27T19:50:00.000Z"
            ),
            Topic(
                id: "t_ui",
                title: "Desktop & iOS",
                status: "active",
                threadIds: ["w_ui"],
                updatedAt: "2026-12-27T19:55:00.000Z"
            ),
            Topic(
                id: "t_done",
                title: "Archived",
                status: "done",
                updatedAt: "2026-12-27T18:00:00.000Z"
            ),
        ]

        let threads = [
            ThreadSummary(
                id: "w_ui",
                title: "Capture UI pack",
                role: "worker",
                status: "active",
                createdAt: "2026-12-27T19:52:00.000Z",
                updatedAt: "2026-12-27T19:55:00.000Z"
            ),
        ]

        let needs = [
            StatusBoardItem(
                id: "n1",
                section: "needs_you",
                kind: "proposal",
                title: "Switch local GPUs to dual engine?",
                status: "pending",
                topicId: "t_llm",
                topicTitle: "Local LLM",
                createdAt: "2026-12-27T19:40:00.000Z",
                updatedAt: "2026-12-27T19:40:00.000Z"
            ),
            StatusBoardItem(
                id: "n2",
                section: "needs_you",
                kind: "proposal",
                title: "Route worker overflow?",
                status: "pending",
                topicId: "t_llm",
                topicTitle: "Local LLM",
                createdAt: "2026-12-27T19:41:00.000Z",
                updatedAt: "2026-12-27T19:41:00.000Z"
            ),
            StatusBoardItem(
                id: "n3",
                section: "needs_you",
                kind: "approval",
                title: "Accept security baseline?",
                status: "waiting_approval",
                topicId: "t_ui",
                topicTitle: "Desktop & iOS",
                createdAt: "2026-12-27T19:42:00.000Z",
                updatedAt: "2026-12-27T19:42:00.000Z"
            ),
        ]

        let running = [
            StatusBoardItem(
                id: "r1",
                section: "running",
                kind: "worker",
                title: "Capture UI pack",
                status: "active",
                topicId: "t_ui",
                topicTitle: "Desktop & iOS",
                createdAt: "2026-12-27T19:52:00.000Z",
                updatedAt: "2026-12-27T19:55:00.000Z"
            ),
        ]

        // Global idle state: dock is completely hidden (`shouldShowDock == false`).
        let idle = AboveComposerTraySnapshot.build(
            threads: [],
            needsYouCount: 0,
            topics: topics,
            activeTopicId: nil
        )
        XCTAssertFalse(idle.dockSummary.shouldShowDock)
        XCTAssertEqual(idle.dockSummary.formattedText, "")
        XCTAssertNil(idle.dockSummary.runningLabel)

        // Global active state: drops duplicate `N need you`, shows only running count.
        let allActive = AboveComposerTraySnapshot.build(
            threads: threads,
            needsYouCount: needs.count,
            topics: topics,
            activeTopicId: nil,
            needsYouItems: needs,
            runningItems: running
        )
        XCTAssertTrue(allActive.dockSummary.shouldShowDock)
        XCTAssertEqual(allActive.dockSummary.formattedText, "1 running")
        XCTAssertEqual(allActive.topicSummaries.map(\.id), ["t_llm", "t_ui"])
        XCTAssertEqual(allActive.topicSummaries[0].needsYouCount, 2)
        XCTAssertEqual(allActive.topicSummaries[0].runningCount, 0)
        XCTAssertEqual(allActive.topicSummaries[1].needsYouCount, 1)
        XCTAssertEqual(allActive.topicSummaries[1].runningCount, 1)

        // Scoped to topic with only needsYou -> shows topic scope without `N need you` or `0 running`.
        let llmScoped = AboveComposerTraySnapshot.build(
            threads: threads,
            needsYouCount: needs.count,
            topics: topics,
            activeTopicId: "t_llm",
            needsYouItems: needs,
            runningItems: running
        )
        XCTAssertTrue(llmScoped.dockSummary.shouldShowDock)
        XCTAssertEqual(llmScoped.dockSummary.prefix, "#")
        XCTAssertEqual(llmScoped.dockSummary.formattedText, "# Local LLM")
        XCTAssertNil(llmScoped.dockSummary.runningLabel)

        // Scoped to topic with running work -> shows topic scope + running count only.
        let uiScoped = AboveComposerTraySnapshot.build(
            threads: threads,
            needsYouCount: needs.count,
            topics: topics,
            activeTopicId: "t_ui",
            needsYouItems: needs,
            runningItems: running
        )
        XCTAssertTrue(uiScoped.dockSummary.shouldShowDock)
        XCTAssertEqual(uiScoped.dockSummary.prefix, "#")
        XCTAssertEqual(uiScoped.dockSummary.formattedText, "# Desktop & iOS  ·  1 running")

        // Relative time label computes cleanly for sheet rows
        let now = PitchforkTime.parse("2026-12-27T20:00:00.000Z")!
        XCTAssertEqual(allActive.topicSummaries[0].relativeTimeLabel(now: now), "10m")
        XCTAssertEqual(allActive.topicSummaries[1].relativeTimeLabel(now: now), "5m")
    }

    func testComposerTopicChipVisibilityAndTopicIdPayload() {
        // When unscoped (`All Topics`), zero chip and zero `To: All` noise
        XCTAssertNil(ComposerTopicChip.label(for: nil))
        XCTAssertEqual(ComposerTopicChip.placeholder(for: nil), "Message Main…")
        XCTAssertFalse(ComposerTopicChip.placeholder(for: nil).contains("To:"))

        let topic = Topic(id: "t_mobile", title: "iOS Redesign", status: "active")
        XCTAssertEqual(ComposerTopicChip.label(for: topic), "# iOS Redesign")
        XCTAssertEqual(ComposerTopicChip.placeholder(for: topic), "Message # iOS Redesign…")

        // FkdClient payload omits topicId when nil or whitespace, includes it when scoped
        let unscopedBody = FkdClient.sendMainMessageBody(text: "Hello")
        XCTAssertNil(unscopedBody["topicId"])
        XCTAssertEqual(unscopedBody["text"] as? String, "Hello")

        let blankBody = FkdClient.sendMainMessageBody(text: "Hello", topicId: "   ")
        XCTAssertNil(blankBody["topicId"])

        let scopedBody = FkdClient.sendMainMessageBody(text: "Ship it", topicId: "  t_mobile  ")
        XCTAssertEqual(scopedBody["topicId"] as? String, "t_mobile")
    }


    // MARK: - Composer Send-While-Streaming & Worker Activity Strips

    func testComposerActionButtonsKeepSendTappableWhileStreaming() {
        // Idle with empty draft: Send visible but disabled, Stop hidden
        let idleEmpty = ComposerActionButtonsState.compute(isStreaming: false, canSend: false)
        XCTAssertFalse(idleEmpty.showStop)
        XCTAssertTrue(idleEmpty.showSend)
        XCTAssertFalse(idleEmpty.sendEnabled)

        // Idle with draft: Send visible and enabled, Stop hidden
        let idleReady = ComposerActionButtonsState.compute(isStreaming: false, canSend: true)
        XCTAssertFalse(idleReady.showStop)
        XCTAssertTrue(idleReady.showSend)
        XCTAssertTrue(idleReady.sendEnabled)

        // Streaming with empty draft: only Stop visible
        let streamingEmpty = ComposerActionButtonsState.compute(isStreaming: true, canSend: false)
        XCTAssertTrue(streamingEmpty.showStop)
        XCTAssertFalse(streamingEmpty.showSend)
        XCTAssertFalse(streamingEmpty.sendEnabled)

        // Streaming with draft and not dictating: BOTH Stop AND tappable Send visible side-by-side
        let streamingWithDraft = ComposerActionButtonsState.compute(isStreaming: true, canSend: true, dictating: false)
        XCTAssertTrue(streamingWithDraft.showStop)
        XCTAssertTrue(streamingWithDraft.showSend)
        XCTAssertTrue(streamingWithDraft.sendEnabled)

        // Streaming while actively sending queued follow-up: Send disabled while in-flight
        let streamingSending = ComposerActionButtonsState.compute(isStreaming: true, canSend: true, dictating: false, isSending: true)
        XCTAssertTrue(streamingSending.showStop)
        XCTAssertTrue(streamingSending.showSend)
        XCTAssertFalse(streamingSending.sendEnabled)

        // Streaming while dictating: hide Send until dictation finishes
        let streamingDictating = ComposerActionButtonsState.compute(isStreaming: true, canSend: true, dictating: true)
        XCTAssertTrue(streamingDictating.showStop)
        XCTAssertFalse(streamingDictating.showSend)
        XCTAssertFalse(streamingDictating.sendEnabled)
    }

    func testWorkerActivityStripCollapsesLandedAndRunningWhileKeepingAttentionVisible() {
        let entries = [
            LedgerEntry(
                seq: 10,
                id: "e10",
                kind: "thread_land",
                actor: "main",
                createdAt: "2026-12-27T20:14:00Z",
                threadId: "thr_10",
                title: "Fix details parser",
                summary: "Merged cleanly and verified on Duo Simulator."
            ),
            LedgerEntry(
                seq: 11,
                id: "e11",
                kind: "thread_fork",
                actor: "main",
                createdAt: "2026-12-27T20:15:00Z",
                threadId: "thr_11",
                title: "Verify Duo tests",
                goal: "Running XCTests."
            ),
            LedgerEntry(
                seq: 12,
                id: "e12",
                kind: "thread_discard",
                actor: "main",
                createdAt: "2026-12-27T20:16:00Z",
                threadId: "thr_12",
                title: "Old layout spike",
                summary: "Abandoned spike."
            ),
            LedgerEntry(
                seq: 13,
                id: "e13",
                kind: "thread_land",
                actor: "main",
                createdAt: "2026-12-27T20:17:00Z",
                threadId: "thr_13",
                title: "   ",
                summary: "   "
            ),
        ]
        let threads: [String: ThreadSummary] = [
            "thr_10": ThreadSummary(
                id: "thr_10",
                parentId: "main",
                rootAncestorId: "main",
                depth: 1,
                forkRef: "seq:9",
                title: "Fix details parser",
                goal: "Parse details cleanly",
                role: "worker",
                status: "landed",
                interactive: false,
                cwd: nil,
                host: "local",
                wikiCommit: "abc",
                wikiPaths: [],
                landSummary: "Merged cleanly and verified on Duo Simulator.",
                createdAt: "2026-12-27T20:10:00Z",
                updatedAt: "2026-12-27T20:14:00Z",
                sealedAt: "2026-12-27T20:14:00Z"
            )
        ]
        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].kind, .activityGroup)
        let workerItems = items[0].activityEntries.map { $0.asWorkerTimelineItem() }
        XCTAssertEqual(workerItems.count, 4)

        let landedState = WorkerActivityStripState.build(item: workerItems[0], liveStatus: .landed)
        XCTAssertEqual(landedState.verb, "Landed")
        XCTAssertEqual(landedState.title, "Fix details parser")
        XCTAssertFalse(landedState.isAttentionState)
        XCTAssertTrue(landedState.startsCollapsed)
        XCTAssertTrue(landedState.hasDetails)
        XCTAssertFalse(WorkerActivityStripState.resolvedExpanded(userOverride: nil, startsCollapsed: landedState.startsCollapsed))
        XCTAssertTrue(WorkerActivityStripState.resolvedExpanded(userOverride: true, startsCollapsed: landedState.startsCollapsed))

        let runningState = WorkerActivityStripState.build(item: workerItems[1], liveStatus: .active)
        XCTAssertEqual(runningState.verb, "Running")
        XCTAssertFalse(runningState.isAttentionState)
        XCTAssertFalse(runningState.isCriticalAttention)
        XCTAssertTrue(runningState.startsCollapsed)
        XCTAssertTrue(runningState.canPeek)

        let waitingState = WorkerActivityStripState.build(item: workerItems[1], liveStatus: .waitingChildren)
        XCTAssertEqual(waitingState.verb, "Waiting")
        XCTAssertFalse(waitingState.isAttentionState)
        XCTAssertTrue(waitingState.startsCollapsed)

        let readyState = WorkerActivityStripState.build(item: workerItems[1], liveStatus: .readyToLand)
        XCTAssertEqual(readyState.verb, "Ready")
        XCTAssertEqual(readyState.statusTag, "Ready")
        XCTAssertTrue(readyState.isAttentionState)
        XCTAssertFalse(readyState.isCriticalAttention)
        XCTAssertTrue(readyState.startsCollapsed)
        XCTAssertFalse(WorkerActivityStripState.resolvedExpanded(userOverride: nil, startsCollapsed: readyState.startsCollapsed))
        XCTAssertTrue(WorkerActivityStripState.resolvedExpanded(userOverride: true, startsCollapsed: readyState.startsCollapsed))

        let discardedState = WorkerActivityStripState.build(item: workerItems[2], liveStatus: .discarded)
        XCTAssertEqual(discardedState.verb, "Discarded")
        XCTAssertFalse(discardedState.isAttentionState)
        XCTAssertTrue(discardedState.startsCollapsed)

        // Failed / waiting approval states collapse to the unified 1-line strip while staying clearly signaled
        let approvalState = WorkerActivityStripState.build(item: workerItems[1], liveStatus: .waitingApproval)
        XCTAssertEqual(approvalState.verb, "Needs you")
        XCTAssertEqual(approvalState.statusTag, "Needs you")
        XCTAssertTrue(approvalState.isAttentionState)
        XCTAssertTrue(approvalState.isCriticalAttention)
        XCTAssertTrue(approvalState.startsCollapsed)
        XCTAssertFalse(WorkerActivityStripState.resolvedExpanded(userOverride: nil, startsCollapsed: approvalState.startsCollapsed))

        let failedState = WorkerActivityStripState.build(item: workerItems[1], liveStatus: .failed)
        XCTAssertEqual(failedState.verb, "Failed")
        XCTAssertTrue(failedState.isAttentionState)
        XCTAssertTrue(failedState.isCriticalAttention)
        XCTAssertTrue(failedState.startsCollapsed)

        // Blank title falls back cleanly to "Worker"
        let untitledState = WorkerActivityStripState.build(item: workerItems[3], liveStatus: .landed)
        XCTAssertEqual(untitledState.title, "Worker")
        XCTAssertFalse(untitledState.hasDetails)
        XCTAssertTrue(untitledState.canPeek)
        XCTAssertTrue(untitledState.canExpand)
    }

    func testWorkerTranscriptPeekBuildsGoalHumanizedToolsAndLatestMessage() {
        let entry = LedgerEntry(
            seq: 20,
            id: "e20",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-27T20:20:00Z",
            threadId: "thr_20",
            title: "Build inline peek",
            goal: "Show live worker transcript peek inside Main chat."
        )
        let thread = ThreadSummary(
            id: "thr_20",
            forkRef: "seq:19",
            title: "Build inline peek",
            goal: "Show live worker transcript peek inside Main chat.",
            role: "worker",
            status: "ready_to_land",
            landSummary: "Fallback land summary.",
            createdAt: "2026-12-27T20:18:00Z",
            updatedAt: "2026-12-27T20:20:00Z"
        )
        let items = TimelineItem.build(from: [entry], threads: ["thr_20": thread], topics: [], ledgerTags: [:])
        let item = items[0]

        var events: [ThreadEvent] = [
            ThreadEvent(seq: 1, ts: "2026-12-27T20:18:01Z", kind: "message", actor: "human", text: thread.goal, callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
        ]
        // 7 tool steps (with a paired call+result sharing c1) -> keeps latest 6 and reports total 7
        events.append(ThreadEvent(seq: 2, ts: "2026-12-27T20:18:02Z", kind: "tool_call", actor: nil, text: nil, callId: "c1", tool: "read_file", ok: nil, summary: nil, output: nil, message: nil))
        events.append(ThreadEvent(seq: 3, ts: "2026-12-27T20:18:03Z", kind: "tool_result", actor: nil, text: nil, callId: "c1", tool: "read_file", ok: true, summary: "{\"threadId\":\"thr_20\",\"title\":\"Read MainChatView.swift\"}", output: nil, message: nil))
        for i in 2...7 {
            let summary = i == 7 ? "thr_99UNKNOWN000000000000000" : "step \(i)"
            events.append(ThreadEvent(seq: 2 + i, ts: "2026-12-27T20:18:0\(i)Z", kind: "tool_result", actor: nil, text: nil, callId: "c\(i)", tool: "edit_file", ok: i != 6, summary: summary, output: nil, message: nil))
        }
        events.append(ThreadEvent(seq: 10, ts: "2026-12-27T20:19:00Z", kind: "message", actor: "assistant", text: "Finished **inline peek** cleanly with zero Steer/Land clutter.", callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil))

        let detail = ThreadDetailResponse(
            threadId: "thr_20",
            thread: thread,
            events: events,
            totalEvents: events.count,
            finalMessage: nil,
            worktree: nil,
            subtree: []
        )

        let index = ToolEntityIndex(threads: ["thr_20": "Build inline peek"])
        let peek = WorkerTranscriptPeekState.build(item: item, thread: thread, detail: detail, entities: index)

        XCTAssertEqual(peek.goal, "Show live worker transcript peek inside Main chat.")
        XCTAssertEqual(peek.totalToolStepCount, 7)
        XCTAssertEqual(peek.toolSteps.count, 6)
        XCTAssertEqual(peek.toolSteps.first?.id, "c2")
        XCTAssertEqual(peek.toolSteps.first?.row.descriptor.label, "Edited")
        XCTAssertEqual(peek.toolSteps.first?.row.subject, "step 2")
        XCTAssertEqual(peek.toolSteps.first(where: { $0.id == "c6" })?.ok, false)
        // Raw ULID in c7 summary is stripped by ToolFormatter
        XCTAssertNil(peek.toolSteps.last?.row.subject)
        XCTAssertNil(peek.toolSteps.last?.row.detail)
        XCTAssertEqual(peek.latestMessage, "Finished inline peek cleanly with zero Steer/Land clutter.")
        XCTAssertFalse(peek.isFallbackSummary)

        // Paired tool_call + tool_result with JSON summary keeps result and humanizes title
        let pairedOnly = ThreadDetailResponse(
            threadId: "thr_20",
            thread: thread,
            events: [events[1], events[2]],
            totalEvents: 2,
            finalMessage: nil,
            worktree: nil,
            subtree: []
        )
        let fallbackPeek = WorkerTranscriptPeekState.build(item: item, thread: thread, detail: pairedOnly, entities: index)
        XCTAssertEqual(fallbackPeek.totalToolStepCount, 1)
        XCTAssertEqual(fallbackPeek.toolSteps.first?.row.descriptor.label, "Read")
        XCTAssertEqual(fallbackPeek.toolSteps.first?.row.subject, "Build inline peek")
        XCTAssertEqual(fallbackPeek.toolSteps.first?.row.detail, "Read MainChatView.swift")
        XCTAssertEqual(fallbackPeek.latestMessage, "Fallback land summary.")
        XCTAssertTrue(fallbackPeek.isFallbackSummary)

        // Duplicate fallback summary equal to goal is suppressed
        let dupPeek = WorkerTranscriptPeekState.build(
            item: item,
            thread: ThreadSummary(id: "thr_20", forkRef: "seq:19", title: "Build inline peek", goal: item.threadGoal ?? "", role: "worker", status: "active", landSummary: item.threadGoal, createdAt: "2026-12-27T20:18:00Z", updatedAt: "2026-12-27T20:20:00Z"),
            detail: nil,
            entities: index
        )
        XCTAssertEqual(dupPeek.goal, "Show live worker transcript peek inside Main chat.")
        XCTAssertNil(dupPeek.latestMessage)
    }

    @MainActor
    func testStoreLazyPeekCacheAndLiveEventAppend() async {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = true
        let thread = ThreadSummary(
            id: "thr_peek_1",
            forkRef: "seq:50",
            title: "Verify live peek",
            goal: "Stream tool steps into expanded strip",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T20:18:00Z",
            updatedAt: "2026-12-27T20:19:00Z"
        )
        store.threadsById[thread.id] = thread

        // Nothing cached before expansion -> live event for unexpanded thread is ignored
        let liveEvent = ThreadEvent(seq: 4, ts: "2026-12-27T20:20:00Z", kind: "tool_result", actor: nil, text: nil, callId: "c_live", tool: "run_command", ok: true, summary: "Ran pnpm check:repo", output: nil, message: nil)
        store.appendLiveThreadEvent(threadId: thread.id, event: liveEvent)
        XCTAssertNil(store.cachedThreadDetail(id: thread.id))

        // Lazy expand populates cache
        let loaded = await store.loadThreadEvents(threadId: thread.id)
        XCTAssertNotNil(loaded)
        XCTAssertEqual(loaded?.events.count, 3)

        // Live event appends and deduplicates once cached
        store.appendLiveThreadEvent(threadId: thread.id, event: liveEvent)
        store.appendLiveThreadEvent(threadId: thread.id, event: liveEvent)
        XCTAssertEqual(store.cachedThreadDetail(id: thread.id)?.events.count, 4)
        XCTAssertEqual(store.cachedThreadDetail(id: thread.id)?.events.last?.callId, "c_live")
    }

    // MARK: - Two-Species Worker Inspector vs Branch Chat

    func testIsInteractiveBranchDistinguishesBranchesFromWorkers() {
        let now = "2026-12-27T20:00:00Z"
        let explicitBranch = ThreadSummary(id: "thr_b1", title: "UX Branch", role: "supervisor", status: "active", interactive: true, createdAt: now, updatedAt: now)
        let originBranch = ThreadSummary(id: "thr_b2", title: "Origin Branch", role: "supervisor", status: "active", interactive: nil, origin: "branch", createdAt: now, updatedAt: now)
        let originInteractive = ThreadSummary(id: "thr_b3", title: "Interactive Fork", role: "worker", status: "active", interactive: nil, origin: "interactive", createdAt: now, updatedAt: now)
        let worker = ThreadSummary(id: "thr_w1", title: "Fix build", role: "worker", status: "active", interactive: false, origin: "main", createdAt: now, updatedAt: now)
        let supervisor = ThreadSummary(id: "thr_s1", title: "Lead mobile", role: "supervisor", status: "ready_to_land", interactive: false, origin: "main", createdAt: now, updatedAt: now)
        let reviewer = ThreadSummary(id: "thr_r1", title: "Review PR", role: "reviewer", status: "landed", interactive: nil, origin: nil, createdAt: now, updatedAt: now)
        let automation = ThreadSummary(id: "thr_a1", title: "Nightly check", role: "worker", status: "active", interactive: false, origin: "automation", createdAt: now, updatedAt: now)

        XCTAssertTrue(explicitBranch.isInteractiveBranch)
        XCTAssertTrue(originBranch.isInteractiveBranch)
        XCTAssertTrue(originInteractive.isInteractiveBranch)
        XCTAssertTrue(explicitBranch.isBranch)
        XCTAssertTrue(originBranch.isBranch)

        XCTAssertFalse(worker.isInteractiveBranch)
        XCTAssertFalse(supervisor.isInteractiveBranch)
        XCTAssertFalse(reviewer.isInteractiveBranch)
        XCTAssertFalse(automation.isInteractiveBranch)
        XCTAssertFalse(worker.isBranch)
    }

    func testWorkerReadOnlyInspectorStateVsBranchState() {
        let now = "2026-12-27T20:00:00Z"

        // Running worker: read-only, Stop visible, Tell Main visible, no composer, no land controls
        let activeWorker = ThreadSummary(id: "thr_w_act", title: "Refactor cache", role: "worker", status: "active", interactive: false, createdAt: now, updatedAt: now)
        let activeWorkerState = ThreadInspectorControlsState.compute(for: activeWorker)
        XCTAssertFalse(activeWorkerState.isInteractiveBranch)
        XCTAssertFalse(activeWorkerState.showsComposer)
        XCTAssertTrue(activeWorkerState.showsStopButton)
        XCTAssertTrue(activeWorkerState.showsTellMain)
        XCTAssertFalse(activeWorkerState.showsLandControls)

        // Ready-to-land worker/supervisor: still read-only, Stop hidden, Tell Main visible, NO land controls
        let readyWorker = ThreadSummary(id: "thr_w_rdy", title: "Ship patch", role: "supervisor", status: "ready_to_land", interactive: false, createdAt: now, updatedAt: now)
        let readyWorkerState = ThreadInspectorControlsState.compute(for: readyWorker)
        XCTAssertFalse(readyWorkerState.isInteractiveBranch)
        XCTAssertFalse(readyWorkerState.showsComposer)
        XCTAssertFalse(readyWorkerState.showsStopButton)
        XCTAssertTrue(readyWorkerState.showsTellMain)
        XCTAssertFalse(readyWorkerState.showsLandControls)

        // Landed reviewer: read-only, Stop hidden, Tell Main visible, no composer, no land controls
        let landedReviewer = ThreadSummary(id: "thr_r_done", title: "Audit diff", role: "reviewer", status: "landed", interactive: false, createdAt: now, updatedAt: now)
        let landedState = ThreadInspectorControlsState.compute(for: landedReviewer)
        XCTAssertFalse(landedState.isInteractiveBranch)
        XCTAssertFalse(landedState.showsComposer)
        XCTAssertFalse(landedState.showsStopButton)
        XCTAssertTrue(landedState.showsTellMain)
        XCTAssertFalse(landedState.showsLandControls)

        // Human-created interactive Branch keeps full chat composer and close/land controls
        let activeBranch = ThreadSummary(id: "thr_b_act", title: "Explore layout", role: "supervisor", status: "active", interactive: true, createdAt: now, updatedAt: now)
        let branchState = ThreadInspectorControlsState.compute(for: activeBranch)
        XCTAssertTrue(branchState.isInteractiveBranch)
        XCTAssertTrue(branchState.showsComposer)
        XCTAssertTrue(branchState.showsStopButton)
        XCTAssertFalse(branchState.showsTellMain)
        XCTAssertFalse(branchState.showsLandControls)

        let readyBranch = ThreadSummary(id: "thr_b_rdy", title: "Explore layout", role: "supervisor", status: "ready_to_land", origin: "branch", createdAt: now, updatedAt: now)
        let readyBranchState = ThreadInspectorControlsState.compute(for: readyBranch)
        XCTAssertTrue(readyBranchState.isInteractiveBranch)
        XCTAssertTrue(readyBranchState.showsComposer)
        XCTAssertFalse(readyBranchState.showsStopButton)
        XCTAssertFalse(readyBranchState.showsTellMain)
        XCTAssertTrue(readyBranchState.showsLandControls)

        // Tell Main draft format preserves trailing space cleanly
        XCTAssertEqual(ThreadInspectorControlsState.tellMainDraft(for: "Refactor cache"), "About worker \"Refactor cache\": ")
        XCTAssertEqual(ThreadInspectorControlsState.tellMainDraft(for: "  "), "About worker \"worker\": ")
        let injection = DraftInjection(text: ThreadInspectorControlsState.tellMainDraft(for: "Refactor cache"), preserveTrailingSpace: true)
        XCTAssertEqual(injection.applied(to: ""), "About worker \"Refactor cache\": ")
        XCTAssertEqual(injection.applied(to: "Quick note"), "Quick note\nAbout worker \"Refactor cache\": ")
    }

    @MainActor
    func testStoreTellMainAndStopThread() async {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = true
        let worker = ThreadSummary(
            id: "thr_stop_1",
            forkRef: "seq:12",
            title: "Runaway build",
            role: "worker",
            status: "active",
            interactive: false,
            createdAt: "2026-12-27T20:00:00Z",
            updatedAt: "2026-12-27T20:01:00Z"
        )
        store.threadsById[worker.id] = worker
        store.selectedThreadId = worker.id
        store.workbenchTab = .thread
        store.selectedTab = .library
        store.activeTopicId = "top_mobile"

        await store.stopThread(id: worker.id)
        XCTAssertEqual(store.threadsById[worker.id]?.typedStatus, .interrupted)

        store.tellMain(aboutWorkerTitle: worker.title)
        XCTAssertNil(store.selectedThreadId)
        XCTAssertEqual(store.workbenchTab, .projects)
        XCTAssertEqual(store.selectedTab, .main)
        XCTAssertNil(store.activeTopicId)
        XCTAssertEqual(store.mainDraftInjection?.text, "About worker \"Runaway build\": ")
        XCTAssertEqual(store.mainDraftInjection?.preserveTrailingSpace, true)
    }

    func testToolFormatterHandlesCallMCPTool() {
        // Never prints raw "Call Mcp Tool"
        let bare = ToolFormatter.humanize("call_mcp_tool")
        XCTAssertEqual(bare.label, "Used tool")
        XCTAssertEqual(bare.category, .tool)
        XCTAssertNotEqual(bare.label, "Call Mcp Tool")

        let prefixed = ToolFormatter.humanize("default_api:call_mcp_tool")
        XCTAssertEqual(prefixed.label, "Used tool")

        // Resolves inner tool name from JSON payload
        let resolvedJSON = ToolFormatter.resolveRow(
            name: "call_mcp_tool",
            label: nil,
            summary: "{\"ServerName\":\"pitchfork_pitchfork\",\"ToolName\":\"wiki_read\",\"title\":\"Mobile Guide\"}"
        )
        XCTAssertEqual(resolvedJSON.descriptor.label, "Read wiki")
        XCTAssertEqual(resolvedJSON.descriptor.category, .wiki)
        XCTAssertEqual(resolvedJSON.subject, "Mobile Guide")

        // Resolves inner tool name from truncated JSON
        let resolvedTruncated = ToolFormatter.resolveRow(
            name: "call_mcp_tool",
            label: nil,
            summary: "{\"toolName\":\"thread_fork\",\"title\":\"Check logs"
        )
        XCTAssertEqual(resolvedTruncated.descriptor.label, "Started worker")
        XCTAssertEqual(resolvedTruncated.descriptor.category, .worker)
        XCTAssertEqual(resolvedTruncated.subject, "Check logs…")

        // Resolves inner tool name from label without echoing raw snake_case tool name
        let resolvedLabel = ToolFormatter.resolveRow(
            name: "call_mcp_tool",
            label: "pages_read",
            summary: nil
        )
        XCTAssertEqual(resolvedLabel.descriptor.label, "Read page")
        XCTAssertEqual(resolvedLabel.descriptor.category, .page)
        XCTAssertNil(resolvedLabel.subject)

        // Falls back cleanly to "Used tool" when no inner tool name is present
        let fallback = ToolFormatter.resolveRow(
            name: "call_mcp_tool",
            label: nil,
            summary: "{\"ok\":true}"
        )
        XCTAssertEqual(fallback.descriptor.label, "Used tool")
        XCTAssertEqual(fallback.descriptor.category, .tool)
        XCTAssertNil(fallback.subject)

        // Summary bucket reads naturally
        XCTAssertEqual(
            ToolFormatter.summarize([
                CompactToolCall(name: "call_mcp_tool", ok: true),
                CompactToolCall(name: "call_mcp_tool", ok: true),
            ]),
            "Used 2 tools"
        )
        XCTAssertEqual(
            ToolFormatter.summarize([
                CompactToolCall(name: "call_mcp_tool", label: "wiki_read", ok: true),
            ]),
            "Read 1 wiki page"
        )
    }

    func testWorkerTranscriptPeekCollapsesInitialSupervisorPromptAndPreservesInteractiveBranch() {
        let longPrompt = (1...80).map { "Instruction line \($0): stay inside apps/mobile/ only." }.joined(separator: "\n")
        let entry = LedgerEntry(
            seq: 30,
            id: "e30",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-27T21:20:00Z",
            threadId: "thr_30",
            title: "Upgrade peek transcript",
            goal: "Auto-scroll peek and collapse initial supervisor prompt."
        )
        let workerThread = ThreadSummary(
            id: "thr_30",
            forkRef: "seq:29",
            title: "Upgrade peek transcript",
            goal: "Auto-scroll peek and collapse initial supervisor prompt.",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T21:18:00Z",
            updatedAt: "2026-12-27T21:20:00Z"
        )
        let items = TimelineItem.build(from: [entry], threads: ["thr_30": workerThread], topics: [], ledgerTags: [:])
        let item = items[0]

        let markdownReply = """
        ## Summary
        Updated **WorkerTranscriptPeekView** with:
        - Auto-scroll tail follow
        - Collapsed assignment prompt
        """

        let workerEvents: [ThreadEvent] = [
            ThreadEvent(seq: 1, ts: "2026-12-27T21:18:01Z", kind: "message", actor: "supervisor", text: longPrompt, callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
            ThreadEvent(seq: 2, ts: "2026-12-27T21:18:02Z", kind: "tool_call", actor: nil, text: nil, callId: "t1", tool: "read_file", ok: nil, summary: nil, output: nil, message: nil),
            ThreadEvent(seq: 3, ts: "2026-12-27T21:18:03Z", kind: "tool_result", actor: nil, text: nil, callId: "t1", tool: "read_file", ok: true, summary: "{\"threadId\":\"thr_30\",\"title\":\"MainChatView.swift\"}", output: nil, message: nil),
            ThreadEvent(seq: 4, ts: "2026-12-27T21:18:04Z", kind: "tool_result", actor: nil, text: nil, callId: "t2", tool: "edit_file", ok: true, summary: "thr_99UNKNOWN000000000000000", output: nil, message: nil),
            ThreadEvent(seq: 5, ts: "2026-12-27T21:18:10Z", kind: "message", actor: "assistant", text: markdownReply, callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
            ThreadEvent(seq: 6, ts: "2026-12-27T21:18:20Z", kind: "message", actor: "supervisor", text: "Also verify folded Duo width.", callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
        ]

        let workerDetail = ThreadDetailResponse(
            threadId: "thr_30",
            thread: workerThread,
            events: workerEvents,
            totalEvents: workerEvents.count,
            finalMessage: nil,
            worktree: nil,
            subtree: []
        )

        let index = ToolEntityIndex(threads: ["thr_30": "Upgrade peek transcript"])
        let split = WorkerTranscriptPeekState.splitInitialAssignmentPrompt(from: workerEvents, isInteractiveBranch: false)
        XCTAssertEqual(split.prompt?.seq, 1)
        XCTAssertEqual(split.remaining.count, 5)
        XCTAssertFalse(split.remaining.contains(where: { $0.seq == 1 }))
        XCTAssertTrue(split.remaining.contains(where: { $0.seq == 6 }))

        let peek = WorkerTranscriptPeekState.build(item: item, thread: workerThread, detail: workerDetail, entities: index)
        XCTAssertEqual(peek.assignmentPrompt, longPrompt)
        XCTAssertEqual(peek.totalToolStepCount, 2)
        XCTAssertEqual(peek.latestMessageMarkdown, markdownReply)
        XCTAssertFalse(peek.latestMessage?.contains("Instruction line 1") ?? false)
        XCTAssertFalse(peek.latestMessageMarkdown?.contains("Instruction line 1") ?? false)

        // Consecutive tool calls grouped, followed by assistant Markdown, followed by steer follow-up.
        XCTAssertEqual(peek.entries.count, 3)
        if case .toolGroup(_, let steps) = peek.entries[0] {
            XCTAssertEqual(steps.count, 2)
            XCTAssertEqual(steps[0].row.descriptor.label, "Read")
            XCTAssertEqual(steps[0].row.subject, "Upgrade peek transcript")
            XCTAssertEqual(steps[0].row.detail, "MainChatView.swift")
            XCTAssertEqual(steps[1].row.descriptor.label, "Edited")
            XCTAssertNil(steps[1].row.subject)
            XCTAssertNil(steps[1].row.detail)
        } else {
            XCTFail("Expected grouped tool steps as first live entry")
        }
        if case .message(_, let md, let isSteer) = peek.entries[1] {
            XCTAssertEqual(md, markdownReply)
            XCTAssertFalse(isSteer)
        } else {
            XCTFail("Expected assistant Markdown message as second live entry")
        }
        if case .message(_, let md, let isSteer) = peek.entries[2] {
            XCTAssertEqual(md, "Also verify folded Duo width.")
            XCTAssertTrue(isSteer)
        } else {
            XCTFail("Expected supervisor follow-up steer message as third live entry")
        }

        // Interactive Branch keeps its human prompt (and any supervisor event) visible normally.
        let branchThread = ThreadSummary(
            id: "thr_branch_30",
            forkRef: "seq:29",
            title: "Explore scroll behavior",
            goal: "Brainstorm scroll options",
            role: "supervisor",
            status: "active",
            interactive: true,
            origin: "branch",
            createdAt: "2026-12-27T21:18:00Z",
            updatedAt: "2026-12-27T21:20:00Z"
        )
        let branchEvents: [ThreadEvent] = [
            ThreadEvent(seq: 1, ts: "2026-12-27T21:18:01Z", kind: "message", actor: "supervisor", text: "Prompt inside interactive branch", callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
        ]
        let branchSplit = WorkerTranscriptPeekState.splitInitialAssignmentPrompt(from: branchEvents, isInteractiveBranch: true)
        XCTAssertNil(branchSplit.prompt)
        XCTAssertEqual(branchSplit.remaining.count, 1)
        let branchPeek = WorkerTranscriptPeekState.build(
            item: item,
            thread: branchThread,
            detail: ThreadDetailResponse(
                threadId: branchThread.id,
                thread: branchThread,
                events: branchEvents,
                totalEvents: 1,
                finalMessage: nil,
                worktree: nil,
                subtree: []
            ),
            entities: index
        )
        XCTAssertNil(branchPeek.assignmentPrompt)

        // Worker with tool call before a supervisor message does not hide the steer message.
        let lateSteerEvents: [ThreadEvent] = [
            ThreadEvent(seq: 1, ts: "2026-12-27T21:18:01Z", kind: "tool_result", actor: nil, text: nil, callId: "c1", tool: "read_file", ok: true, summary: "Read file", output: nil, message: nil),
            ThreadEvent(seq: 2, ts: "2026-12-27T21:18:02Z", kind: "message", actor: "supervisor", text: "Mid-run redirect", callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
        ]
        let lateSteerSplit = WorkerTranscriptPeekState.splitInitialAssignmentPrompt(from: lateSteerEvents, isInteractiveBranch: false)
        XCTAssertNil(lateSteerSplit.prompt)
        XCTAssertEqual(lateSteerSplit.remaining.count, 2)

        // Worker with only an initial supervisor prompt and a goal-equal landSummary stays clean.
        let promptOnlyDetail = ThreadDetailResponse(
            threadId: workerThread.id,
            thread: ThreadSummary(
                id: workerThread.id,
                forkRef: workerThread.forkRef,
                title: workerThread.title,
                goal: workerThread.goal,
                role: workerThread.role,
                status: workerThread.status,
                landSummary: workerThread.goal,
                createdAt: workerThread.createdAt,
                updatedAt: workerThread.updatedAt
            ),
            events: [workerEvents[0]],
            totalEvents: 1,
            finalMessage: nil,
            worktree: nil,
            subtree: []
        )
        let promptOnlyPeek = WorkerTranscriptPeekState.build(item: item, thread: promptOnlyDetail.thread, detail: promptOnlyDetail, entities: index)
        XCTAssertEqual(promptOnlyPeek.assignmentPrompt, longPrompt)
        XCTAssertNil(promptOnlyPeek.latestMessage)
        XCTAssertNil(promptOnlyPeek.latestMessageMarkdown)
        XCTAssertTrue(promptOnlyPeek.entries.isEmpty)

        // Markdown sanitizer rejects bare ULIDs and preserves Markdown syntax.
        XCTAssertNil(WorkerTranscriptPeekState.sanitizedPeekMarkdown("thr_99UNKNOWN000000000000000", maxLength: 200))
        XCTAssertEqual(
            WorkerTranscriptPeekState.sanitizedPeekMarkdown("{\"title\":\"Clean summary\"}", maxLength: 200),
            "Clean summary"
        )
        XCTAssertEqual(
            WorkerTranscriptPeekState.sanitizedPeekMarkdown("Fixed **bold** and `code`", maxLength: 200),
            "Fixed **bold** and `code`"
        )

        // Peek max heights: 360pt compact / 440pt wide.
        XCTAssertEqual(workerPeekMaxHeight(posture: .folded, sizeClass: .compact), 360)
        XCTAssertEqual(workerPeekMaxHeight(posture: .phone, sizeClass: .compact), 360)
        XCTAssertEqual(workerPeekMaxHeight(posture: .book, sizeClass: .compact), 440)
        XCTAssertEqual(workerPeekMaxHeight(posture: .flat, sizeClass: .regular), 440)
        XCTAssertEqual(workerPeekMaxHeight(posture: .vertical, sizeClass: .compact), 440)
        XCTAssertEqual(workerPeekMaxHeight(posture: .phone, sizeClass: .regular), 440)
    }

    func testWorkerStatsSummaryAndSegmentsDecoding() throws {
        // 1. Decode ThreadDetailResponse WITH segments (including omitted endedAt) and optional token fields.
        let jsonWithSegments = """
        {
          "threadId": "thr_STATS1",
          "thread": {
            "id": "thr_STATS1",
            "parentId": "main",
            "rootAncestorId": "main",
            "depth": 1,
            "forkRef": "seq:12",
            "title": "Build stats strip",
            "goal": "Render crisp worker stats",
            "role": "supervisor",
            "status": "landed",
            "interactive": false,
            "host": "local",
            "wikiCommit": "HEAD",
            "wikiPaths": [],
            "createdAt": "2026-12-27T20:00:00.000Z",
            "updatedAt": "2026-12-27T20:05:00.000Z",
            "sealedAt": "2026-12-27T20:04:34.000Z"
          },
          "segments": [
            {
              "id": "seg_1",
              "ownerId": "thr_STATS1",
              "ordinal": 0,
              "provider": "codex",
              "model": "gpt-6.3-astra",
              "host": "local",
              "status": "sealed",
              "startedAt": "2026-12-27T20:00:00.000Z",
              "endedAt": "2026-12-27T20:01:00.000Z"
            },
            {
              "id": "seg_2",
              "ownerId": "thr_STATS1",
              "ordinal": 1,
              "provider": "antigravity",
              "model": "gemini-4-helium-high",
              "host": "local",
              "status": "active",
              "startedAt": "2026-12-27T20:01:00.000Z"
            }
          ],
          "events": [
            { "seq": 1, "ts": "2026-12-27T20:00:02.000Z", "kind": "tool_call", "callId": "c1", "tool": "read_file", "inputTokens": 12000, "outputTokens": 4200 },
            { "seq": 2, "ts": "2026-12-27T20:00:03.000Z", "kind": "tool_result", "callId": "c1", "tool": "read_file", "ok": true, "summary": "Read file" },
            { "seq": 3, "ts": "2026-12-27T20:00:05.000Z", "kind": "tool_call", "callId": "c2", "tool": "edit_file", "totalTokens": 22000 }
          ],
          "subtree": []
        }
        """.data(using: .utf8)!

        let decoded = try JSONDecoder().decode(ThreadDetailResponse.self, from: jsonWithSegments)
        XCTAssertEqual(decoded.segments.count, 2)
        XCTAssertEqual(decoded.segments[0].endedAt, "2026-12-27T20:01:00.000Z")
        XCTAssertNil(decoded.segments[1].endedAt)

        let supervisorThread = try XCTUnwrap(decoded.thread)
        let fullStats = WorkerStatsSummary.build(
            thread: supervisorThread,
            segments: decoded.segments,
            events: decoded.events,
            catalogModels: [:]
        )
        XCTAssertEqual(fullStats.role, "Supervisor")
        XCTAssertEqual(fullStats.model, "Gemini Helium (High)")
        XCTAssertEqual(fullStats.provider, "antigravity")
        XCTAssertEqual(fullStats.duration, "4m 34s")
        XCTAssertEqual(fullStats.durationSeconds, 274)
        XCTAssertEqual(fullStats.toolCount, 2)
        XCTAssertEqual(fullStats.toolCountText, "2 tools")
        XCTAssertEqual(fullStats.totalTokens, 38_200)
        XCTAssertEqual(fullStats.tokenText, "38.2k tok")
        XCTAssertNil(fullStats.host)
        XCTAssertEqual(fullStats.line, "Supervisor · Gemini Helium (High) · antigravity · 4m 34s · 2 tools · 38.2k tok")

        // 2. Decode ThreadDetailResponse WITHOUT segments (backwards compatibility).
        let jsonWithoutSegments = """
        {
          "threadId": "thr_OLD1",
          "events": [],
          "subtree": []
        }
        """.data(using: .utf8)!
        let oldDecoded = try JSONDecoder().decode(ThreadDetailResponse.self, from: jsonWithoutSegments)
        XCTAssertTrue(oldDecoded.segments.isEmpty)

        // 3. Non-local host, single tool, catalog label override, sealed highest ordinal.
        let remoteWorker = ThreadSummary(
            id: "thr_REMOTE",
            title: "Remote worker",
            goal: "Run checks",
            role: "worker",
            status: "landed",
            interactive: false,
            host: "gpu-node-1",
            createdAt: "2026-12-27T20:00:00Z",
            updatedAt: "2026-12-27T20:00:42Z"
        )
        let sealedSegments = [
            SegmentRecord(id: "s0", ownerId: "thr_REMOTE", ordinal: 0, provider: "pi", model: "old-model", host: "gpu-node-1", status: "sealed"),
            SegmentRecord(id: "s1", ownerId: "thr_REMOTE", ordinal: 1, provider: "llmgw", model: "custom-worker-v6", host: "gpu-node-1", status: "sealed"),
        ]
        let singleToolEvents = [
            ThreadEvent(seq: 1, ts: "2026-12-27T20:00:05Z", kind: "tool_call", actor: nil, text: nil, callId: "t1", tool: "run_command", ok: nil, summary: nil, output: nil, message: nil),
        ]
        let catalog: [String: [ModelInfo]] = [
            "llmgw": [ModelInfo(id: "custom-worker-v6", label: "Qwen4 Worker", contextWindow: 155_648, reasoningLevels: nil, isDefault: true)],
        ]
        let remoteStats = WorkerStatsSummary.build(
            thread: remoteWorker,
            segments: sealedSegments,
            events: singleToolEvents,
            catalogModels: catalog
        )
        XCTAssertEqual(remoteStats.line, "Worker · Qwen4 Worker · llmgw · 42s · 1 tool · gpu-node-1")

        // 4. Interactive branch omits role; running thread uses `now` for live duration; usage fallback.
        let branchThread = ThreadSummary(
            id: "thr_BR1",
            title: "Explore idea",
            goal: "",
            role: "worker",
            status: "active",
            interactive: true,
            origin: "branch",
            host: "local",
            createdAt: "2026-12-27T20:00:00Z",
            updatedAt: "2026-12-27T20:00:10Z"
        )
        let now = try XCTUnwrap(PitchforkTime.parse("2026-12-27T20:01:15Z"))
        let branchStats = WorkerStatsSummary.build(
            thread: branchThread,
            segments: [SegmentRecord(id: "sb", ownerId: "thr_BR1", ordinal: 0, provider: "opencode", model: "llmgw/worker", status: "active")],
            events: [],
            catalogModels: [:],
            usage: OwnerUsageSnapshot(inputTokens: 1_500, outputTokens: 500),
            now: now
        )
        XCTAssertNil(branchStats.role)
        XCTAssertEqual(branchStats.duration, "1m 15s")
        XCTAssertEqual(branchStats.tokenText, "2k tok")
        XCTAssertNil(branchStats.toolCountText)
        XCTAssertEqual(branchStats.line, "Qwen4 Worker · opencode · 1m 15s · 2k tok")

        // 5. Collapsed strip includes compact duration for finished workers >= 1s, omits when running or < 1s.
        let finishedItem = TimelineItem(
            key: "f1",
            seq: 1,
            entryId: "e1",
            kind: .threadFork,
            text: "Done",
            at: supervisorThread.createdAt,
            timeLabel: "20:00",
            provider: nil,
            model: nil,
            toolCalls: [],
            traceRef: nil,
            attachmentBlobs: [],
            threadId: supervisorThread.id,
            threadTitle: supervisorThread.title,
            threadGoal: supervisorThread.goal,
            approvalId: nil,
            approvalStatus: nil,
            wikiPaths: [],
            replyToEntryId: nil,
            replyToSeq: nil,
            replyPreview: nil,
            topicId: nil,
            topicTitle: nil,
            showTopicPill: false,
            tag: nil
        )
        let finishedStrip = WorkerActivityStripState.build(item: finishedItem, liveStatus: .landed, thread: supervisorThread)
        XCTAssertEqual(finishedStrip.timeLabel, "4m 34s · 20:00")

        let runningStrip = WorkerActivityStripState.build(item: finishedItem, liveStatus: .active, thread: branchThread)
        XCTAssertEqual(runningStrip.timeLabel, "20:00")

        let instantWorker = ThreadSummary(
            id: "thr_INST",
            title: "Instant",
            role: "worker",
            status: "landed",
            createdAt: "2026-12-27T20:00:00.000Z",
            updatedAt: "2026-12-27T20:00:00.400Z"
        )
        let instantStrip = WorkerActivityStripState.build(item: finishedItem, liveStatus: .landed, thread: instantWorker)
        XCTAssertEqual(instantStrip.timeLabel, "20:00")
        XCTAssertNil(WorkerStatsSummary.build(thread: instantWorker).duration)
    }

    func testDirectChildrenAndCollapsedStripSubWorkerCount() throws {
        let parent = ThreadSummary(
            id: "thr_PARENT",
            parentId: "main",
            title: "Parent supervisor",
            role: "supervisor",
            status: "waiting_children",
            createdAt: "2026-12-27T20:00:00Z",
            updatedAt: "2026-12-27T20:01:00Z"
        )
        let childB = ThreadSummary(
            id: "thr_C_B",
            parentId: "thr_PARENT",
            rootAncestorId: "thr_PARENT",
            depth: 2,
            title: "Second child (tie B)",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T20:00:10Z",
            updatedAt: "2026-12-27T20:00:20Z"
        )
        let childA = ThreadSummary(
            id: "thr_C_A",
            parentId: "thr_PARENT",
            rootAncestorId: "thr_PARENT",
            depth: 2,
            title: "First child (tie A)",
            role: "worker",
            status: "landed",
            createdAt: "2026-12-27T20:00:10Z",
            updatedAt: "2026-12-27T20:00:30Z",
            sealedAt: "2026-12-27T20:00:30Z"
        )
        let childFractional = ThreadSummary(
            id: "thr_C_FRAC",
            parentId: "thr_PARENT",
            rootAncestorId: "thr_PARENT",
            depth: 2,
            title: "Fractional second child",
            role: "worker",
            status: "ready_to_land",
            createdAt: "2026-12-27T20:00:10.250Z",
            updatedAt: "2026-12-27T20:00:15Z"
        )
        let grandchild = ThreadSummary(
            id: "thr_GC",
            parentId: "thr_C_A",
            rootAncestorId: "thr_PARENT",
            depth: 3,
            title: "Grandchild",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T20:00:11Z",
            updatedAt: "2026-12-27T20:00:12Z"
        )
        let unrelated = ThreadSummary(
            id: "thr_OTHER",
            parentId: "main",
            title: "Unrelated sibling",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T20:00:05Z",
            updatedAt: "2026-12-27T20:00:05Z"
        )

        let direct = ThreadSummary.directChildren(
            of: parent.id,
            in: [parent, childFractional, grandchild, childB, unrelated, childA]
        )
        XCTAssertEqual(direct.map(\.id), ["thr_C_A", "thr_C_B", "thr_C_FRAC"])
        XCTAssertTrue(ThreadSummary.directChildren(of: unrelated.id, in: [parent, unrelated]).isEmpty)

        // mergedDirectChildren prefers live threadsById status and includes subtree-only rows.
        let staleChildA = ThreadSummary(
            id: "thr_C_A",
            parentId: "thr_PARENT",
            rootAncestorId: "thr_PARENT",
            depth: 2,
            title: "First child (stale)",
            role: "worker",
            status: "active",
            createdAt: "2026-12-27T20:00:10Z",
            updatedAt: "2026-12-27T20:00:12Z"
        )
        let merged = mergedDirectChildren(
            of: parent.id,
            threadsById: [parent.id: parent, childA.id: childA],
            subtree: [staleChildA, childB, grandchild]
        )
        XCTAssertEqual(merged.map(\.id), ["thr_C_A", "thr_C_B"])
        XCTAssertEqual(merged.first?.typedStatus, .landed)

        // Collapsed strip sub-worker count formatting.
        let makeItem: (String) -> TimelineItem = { timeLabel in
            TimelineItem(
                key: "p1",
                seq: 1,
                entryId: "e1",
                kind: .threadFork,
                text: "Working",
                at: parent.createdAt,
                timeLabel: timeLabel,
                provider: nil,
                model: nil,
                toolCalls: [],
                traceRef: nil,
                attachmentBlobs: [],
                threadId: parent.id,
                threadTitle: parent.title,
                threadGoal: parent.goal,
                approvalId: nil,
                approvalStatus: nil,
                wikiPaths: [],
                replyToEntryId: nil,
                replyToSeq: nil,
                replyPreview: nil,
                topicId: nil,
                topicTitle: nil,
                showTopicPill: false,
                tag: nil
            )
        }

        let finishedParent = ThreadSummary(
            id: parent.id,
            parentId: "main",
            title: parent.title,
            role: "supervisor",
            status: "landed",
            createdAt: "2026-12-27T20:00:00Z",
            updatedAt: "2026-12-27T20:04:34Z",
            sealedAt: "2026-12-27T20:04:34Z"
        )

        let zeroStrip = WorkerActivityStripState.build(item: makeItem("20:00"), liveStatus: .waitingChildren, thread: parent, childCount: 0)
        XCTAssertNil(zeroStrip.subWorkerLabel)
        XCTAssertEqual(zeroStrip.timeLabel, "20:00")

        let oneStrip = WorkerActivityStripState.build(item: makeItem("20:00"), liveStatus: .landed, thread: finishedParent, childCount: 1)
        XCTAssertEqual(oneStrip.subWorkerLabel, "1 sub-worker")
        XCTAssertEqual(oneStrip.timeLabel, "1 sub-worker · 4m 34s · 20:00")

        let manyStrip = WorkerActivityStripState.build(item: makeItem("20:00"), liveStatus: .waitingChildren, thread: parent, childCount: 3)
        XCTAssertEqual(manyStrip.subWorkerLabel, "3 sub-workers")
        XCTAssertEqual(manyStrip.timeLabel, "3 sub-workers · 20:00")

        let bareStrip = WorkerActivityStripState.build(item: makeItem(""), liveStatus: .waitingChildren, thread: parent, childCount: 1)
        XCTAssertEqual(bareStrip.timeLabel, "1 sub-worker")
    }

    // MARK: - Topics Hub, Reverse Lookup & Scope Filtering

    func testTopicAndTopicHubResponseDecoding() throws {
        // Older daemon omits designIds and messageCount.
        let legacyTopicJSON = """
        {
          "id": "top_legacy",
          "title": "Legacy topic",
          "status": "active",
          "summary": "Older payload",
          "threadIds": ["thr_1"],
          "pageIds": ["pg_1"]
        }
        """.data(using: .utf8)!
        let legacyTopic = try JSONDecoder().decode(Topic.self, from: legacyTopicJSON)
        XCTAssertEqual(legacyTopic.designIds, [])
        XCTAssertNil(legacyTopic.messageCount)
        XCTAssertEqual(legacyTopic.pageIds, ["pg_1"])

        // Full Topic Hub payload.
        let hubJSON = """
        {
          "topic": {
            "id": "top_mobile",
            "title": "Mobile Hub",
            "status": "active",
            "summary": "Topics Hub on iOS",
            "nextAction": "Ship TestFlight",
            "ledgerSeq": 42,
            "threadIds": ["thr_1"],
            "pageIds": ["pg_1"],
            "designIds": ["dsn_1"],
            "messageCount": 5
          },
          "pages": [
            {
              "id": "pg_1",
              "relPath": "specs/hub.md",
              "title": "Topics Hub Spec",
              "kind": "spec",
              "status": "active",
              "pinned": true,
              "rev": "r1",
              "createdAt": "2026-12-27T08:00:00Z",
              "updatedAt": "2026-12-27T08:05:00Z",
              "bodyPreview": "Spec preview",
              "openCommentCount": 1,
              "threadId": null
            }
          ],
          "designs": [
            {
              "id": "dsn_1",
              "title": "Topics Hub Mock",
              "status": "active",
              "rev": "d1",
              "updatedAt": "2026-12-27T08:04:00Z",
              "screens": [],
              "openCommentCount": 0,
              "draftCommentCount": 0,
              "elementCount": 4,
              "board": null
            }
          ],
          "threads": [
            {
              "id": "thr_1",
              "parentId": "main",
              "rootAncestorId": "main",
              "depth": 1,
              "forkRef": "seq:42",
              "title": "Build Topics UI",
              "goal": "Implement hub",
              "role": "worker",
              "status": "active",
              "host": "local",
              "wikiCommit": "HEAD",
              "wikiPaths": [],
              "createdAt": "2026-12-27T08:00:00Z",
              "updatedAt": "2026-12-27T08:06:00Z"
            }
          ],
          "messages": [
            {
              "seq": 42,
              "id": "e_42",
              "kind": "message",
              "actor": "human",
              "createdAt": "2026-12-27T08:00:00Z",
              "role": "human",
              "text": "Let's build Topics Hub",
              "attachmentBlobs": ["blob_abc"]
            }
          ],
          "attachments": [
            {
              "blobHash": "blob_abc",
              "seq": 42,
              "ts": "2026-12-27T08:00:00Z"
            }
          ]
        }
        """.data(using: .utf8)!
        let hub = try JSONDecoder().decode(TopicHubResponse.self, from: hubJSON)
        XCTAssertEqual(hub.topic.messageCount, 5)
        XCTAssertEqual(hub.topic.designIds, ["dsn_1"])
        XCTAssertEqual(hub.pages.map(\.id), ["pg_1"])
        XCTAssertEqual(hub.designs.map(\.id), ["dsn_1"])
        XCTAssertEqual(hub.threads.map(\.id), ["thr_1"])
        XCTAssertEqual(hub.messages.map(\.seq), [42])
        XCTAssertEqual(hub.attachments.first?.blobHash, "blob_abc")
        XCTAssertEqual(hub.attachments.first?.messagePreview, "")

        // Minimal hub response defaults omitted arrays.
        let minimalJSON = """
        { "topic": { "id": "top_min", "title": "Minimal" } }
        """.data(using: .utf8)!
        let minimal = try JSONDecoder().decode(TopicHubResponse.self, from: minimalJSON)
        XCTAssertTrue(minimal.pages.isEmpty)
        XCTAssertTrue(minimal.designs.isEmpty)
        XCTAssertTrue(minimal.threads.isEmpty)
        XCTAssertTrue(minimal.messages.isEmpty)
        XCTAssertTrue(minimal.attachments.isEmpty)
    }

    @MainActor
    func testTopicHubLocalFallbackSynthesisAndStoreLoad() async {
        let topicA = Topic(
            id: "top_a",
            title: "Alpha",
            status: "active",
            summary: "Alpha summary",
            threadIds: ["thr_a"],
            pageIds: ["pg_direct"],
            designIds: ["dsn_a"]
        )
        let pageDirect = PageSummary(
            id: "pg_direct", relPath: "a.md", title: "Direct Page", kind: "spec",
            status: "active", pinned: false, rev: "1",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:02:00Z",
            bodyPreview: "", openCommentCount: 0, threadId: nil
        )
        let pageByThread = PageSummary(
            id: "pg_thread", relPath: "b.md", title: "Thread Page", kind: "note",
            status: "active", pinned: false, rev: "1",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:03:00Z",
            bodyPreview: "", openCommentCount: 0, threadId: "thr_a"
        )
        let pageOther = PageSummary(
            id: "pg_other", relPath: "c.md", title: "Other Page", kind: "note",
            status: "active", pinned: false, rev: "1",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:01:00Z",
            bodyPreview: "", openCommentCount: 0, threadId: nil
        )
        let designA = DesignSummary(
            id: "dsn_a", title: "Alpha Mock", status: "active", rev: "1",
            updatedAt: "2026-12-27T08:04:00Z", screens: [],
            openCommentCount: 0, draftCommentCount: 0, elementCount: 2, board: nil
        )
        let designOther = DesignSummary(
            id: "dsn_other", title: "Other Mock", status: "active", rev: "1",
            updatedAt: "2026-12-27T08:01:00Z", screens: [],
            openCommentCount: 0, draftCommentCount: 0, elementCount: 1, board: nil
        )
        let threadA = ThreadSummary(
            id: "thr_a", title: "Worker A", role: "worker", status: "active",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:05:00Z"
        )
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-27T08:00:00Z", role: "human", text: "Alpha **screenshot** attached", attachmentBlobs: ["hash_1"]),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "human", createdAt: "2026-12-27T08:01:00Z", role: "human", text: "Undone tag message"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: "2026-12-27T08:02:00Z", threadId: "thr_a", title: "Worker A"),
        ]
        let tags: [Int: LedgerTag] = [
            1: LedgerTag(ledgerSeq: 1, topicId: "top_a", threadId: nil, routing: "stay_main", confidence: 0.9, reason: nil, source: "human", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:00:01Z"),
            2: LedgerTag(ledgerSeq: 2, topicId: "top_a", threadId: nil, routing: "stay_main", confidence: 0.9, reason: nil, source: "human", undone: true, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:01:01Z"),
        ]

        let synthesized = TopicHubResponse.synthesize(
            topic: topicA,
            pages: [pageDirect, pageByThread, pageOther],
            designs: [designA, designOther],
            threads: [threadA],
            entries: entries,
            ledgerTags: tags
        )
        XCTAssertEqual(synthesized.pages.map(\.id), ["pg_thread", "pg_direct"])
        XCTAssertEqual(synthesized.designs.map(\.id), ["dsn_a"])
        XCTAssertEqual(synthesized.threads.map(\.id), ["thr_a"])
        XCTAssertEqual(synthesized.messages.map(\.seq), [1])
        XCTAssertEqual(synthesized.attachments.count, 1)
        XCTAssertEqual(synthesized.attachments[0].blobHash, "hash_1")
        XCTAssertEqual(synthesized.attachments[0].messagePreview, "Alpha screenshot attached")

        // Store loadTopicHub uses local synthesis in demo mode and caches result.
        let store = PitchforkStore(settings: AppSettings())
        store.activateDemoMode()
        let demoHub = await store.loadTopicHub(id: DemoFixtures.topicMobile.id)
        XCTAssertNotNil(demoHub)
        XCTAssertEqual(demoHub?.topic.id, DemoFixtures.topicMobile.id)
        XCTAssertEqual(demoHub?.pages.map(\.id), ["pg_demo_spec"])
        XCTAssertEqual(demoHub?.designs.map(\.id), ["dsn_demo_arch"])
        XCTAssertNotNil(store.topicHubCache[DemoFixtures.topicMobile.id])
    }

    @MainActor
    func testTopicReverseLookupAndAssetMutation() async {
        let store = PitchforkStore(settings: AppSettings())
        store.activateDemoMode()

        XCTAssertEqual(store.topic(forPageId: "pg_demo_spec")?.id, DemoFixtures.topicMobile.id)
        XCTAssertEqual(store.topic(forPageId: "pg_demo_triage")?.id, DemoFixtures.topicQueue.id)
        XCTAssertNil(store.topic(forPageId: "pg_unknown"))

        XCTAssertEqual(store.topic(forDesignId: "dsn_demo_arch")?.id, DemoFixtures.topicMobile.id)
        XCTAssertNil(store.topic(forDesignId: "dsn_unknown"))

        // Attach & detach page in demo mode.
        _ = await store.attachAssetToTopic(topicId: DemoFixtures.topicQueue.id, kind: .page, assetId: "pg_extra", action: .attach)
        XCTAssertEqual(store.topic(forPageId: "pg_extra")?.id, DemoFixtures.topicQueue.id)

        _ = await store.attachAssetToTopic(topicId: DemoFixtures.topicQueue.id, kind: .page, assetId: "pg_extra", action: .detach)
        XCTAssertNil(store.topic(forPageId: "pg_extra"))
    }

    func testTopicScopedFilteringForPagesDesignsAndTopicsHub() {
        let top1 = Topic(id: "t1", title: "Mobile", status: "active", summary: "iOS client", nextAction: "Verify Simulator", threadIds: ["thr_1"], pageIds: ["p1"], designIds: ["d1"], lastTouchedAt: "2026-12-27T08:10:00Z")
        let top2 = Topic(id: "t2", title: "Backend", status: "queued", summary: "REST endpoints", threadIds: [], pageIds: ["p2"], designIds: [], lastTouchedAt: "2026-12-27T08:05:00Z")
        let top3 = Topic(id: "t3", title: "Benchmarks", status: "parked", summary: "Latency suite", threadIds: [], pageIds: [], designIds: [], lastTouchedAt: "2026-12-27T07:00:00Z")
        let top4 = Topic(id: "t4", title: "Old migration", status: "done", summary: "Finished", threadIds: [], pageIds: [], designIds: [], lastTouchedAt: "2026-12-26T08:00:00Z")
        let top5 = Topic(id: "t5", title: "Dropped idea", status: "dropped", summary: "Skipped", threadIds: [], pageIds: [], designIds: [], lastTouchedAt: "2026-12-25T08:00:00Z")
        let topics = [top1, top2, top3, top4, top5]

        let p1 = PageSummary(id: "p1", relPath: "1.md", title: "iOS Spec", kind: "spec", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "Mobile views", openCommentCount: 0, threadId: nil)
        let p2 = PageSummary(id: "p2", relPath: "2.md", title: "API Spec", kind: "spec", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "Routes", openCommentCount: 0, threadId: nil)
        let p3 = PageSummary(id: "p3", relPath: "3.md", title: "Worker Note", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "Detail", openCommentCount: 0, threadId: "thr_1")
        let pages = [p1, p2, p3]

        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicId: nil, topics: topics).map(\.id), ["p1", "p2", "p3"])
        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicId: "t1", topics: topics).map(\.id), ["p1", "p3"])
        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicId: "t1", topics: topics, query: "worker").map(\.id), ["p3"])

        let d1 = DesignSummary(id: "d1", title: "Mobile Nav", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 3, board: nil)
        let d2 = DesignSummary(id: "d2", title: "Desktop Grid", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 5, board: nil)
        let designs = [d1, d2]

        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicId: nil, topics: topics).map(\.id), ["d1", "d2"])
        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicId: "t1", topics: topics).map(\.id), ["d1"])
        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicId: "t2", topics: topics).map(\.id), [])

        // Status filter pills & search.
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .active).map(\.id), ["t1"])
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .queued).map(\.id), ["t2"])
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .parked).map(\.id), ["t3"])
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .done).map(\.id), ["t4", "t5"])
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .all).map(\.id), ["t1", "t2", "t3", "t4", "t5"])
        XCTAssertEqual(TopicsHubFilter.filter(topics, by: .all, query: "simulator").map(\.id), ["t1"])

        // Quiet counts label formatting.
        XCTAssertEqual(TopicScopeFilter.countsLabel(pages: 10, designs: 1, workers: 12), "10 pages · 1 design · 12 workers")
        XCTAssertEqual(TopicScopeFilter.countsLabel(pages: 1, designs: 0, workers: 1), "1 page · 1 worker")
        XCTAssertEqual(TopicScopeFilter.countsLabel(pages: 0, designs: 0, workers: 0), "")
    }

    @MainActor
    func testRootTabTopicsOrderAndNavigationCoordinator() {
        XCTAssertEqual(RootTab.allCases, [.main, .library, .wiki])
        XCTAssertEqual(RootTab.wiki.title, "Wiki")
        XCTAssertEqual(RootTab.wiki.sfSymbol, "books.vertical")

        let nav = DuoNavigationCoordinator()
        XCTAssertFalse(nav.canGoBack(on: .wiki))
        XCTAssertEqual(nav.pathDepth(for: .wiki), 0)
        XCTAssertTrue(nav.handleTabTap(current: .wiki, tapped: .wiki))
        XCTAssertEqual(nav.mainScrollToBottomToken, 0)

        nav.wikiPath.append(.topicDetail(id: "top_1", title: "Job search"))
        XCTAssertTrue(nav.canGoBack(on: .wiki))
        XCTAssertEqual(nav.pathDepth(for: .wiki), 1)
        XCTAssertFalse(nav.canGoBack(on: .library))

        nav.pushThread("thr_1", on: .wiki)
        nav.pushThread("thr_1", on: .wiki)
        XCTAssertEqual(nav.wikiPath, [
            .topicDetail(id: "top_1", title: "Job search"),
            .thread(id: "thr_1"),
        ])

        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertEqual(nav.wikiPath, [.topicDetail(id: "top_1", title: "Job search")])

        nav.popToRoot(on: .wiki)
        XCTAssertFalse(nav.canGoBack(on: .wiki))
        XCTAssertTrue(nav.wikiPath.isEmpty)
    }

    func testTopicHubRelatedWikiPathsSynthesisAndDecoding() throws {
        let topic = Topic(
            id: "top_jobs",
            title: "Job search",
            status: "active",
            threadIds: ["thr_jobs"],
            pageIds: ["pg_jobs_1", "pg_jobs_2"]
        )
        let page1 = PageSummary(
            id: "pg_jobs_1", relPath: "jobs/notes.md", title: "Notes", kind: "note",
            status: "active", pinned: false, rev: "1",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:02:00Z",
            bodyPreview: "", openCommentCount: 0, threadId: nil,
            wikiPaths: ["/root.md", "/projects/job-search/index.md", "domains/writing-style.md"]
        )
        let page2 = PageSummary(
            id: "pg_jobs_2", relPath: "jobs/resume.md", title: "Resume", kind: "spec",
            status: "active", pinned: false, rev: "1",
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:03:00Z",
            bodyPreview: "", openCommentCount: 0, threadId: nil,
            wikiPaths: ["/projects/job-search/index.md", "  "]
        )
        let thread = ThreadSummary(
            id: "thr_jobs", title: "Score roles", role: "worker", status: "active",
            wikiPaths: ["/root.md", "/domains/writing-style.md", "/skills/linkedin-messages.md"],
            createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:04:00Z"
        )

        // Local synthesis deduplicates, normalizes leading slash, sorts, and drops bare /root.md.
        let synthesized = TopicHubResponse.synthesize(
            topic: topic,
            pages: [page1, page2],
            designs: [],
            threads: [thread],
            entries: [],
            ledgerTags: [:]
        )
        let expectedPaths = [
            "/domains/writing-style.md",
            "/projects/job-search/index.md",
            "/skills/linkedin-messages.md",
        ]
        XCTAssertEqual(synthesized.wikiPaths, expectedPaths)
        XCTAssertEqual(synthesized.relatedWikiPaths, expectedPaths)

        // Keep /root.md when it is the only referenced Wiki path.
        let rootOnly = TopicHubResponse.synthesize(
            topic: topic,
            pages: [],
            designs: [],
            threads: [
                ThreadSummary(
                    id: "thr_jobs", title: "Generic", role: "worker", status: "active",
                    wikiPaths: ["/root.md"],
                    createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T08:04:00Z"
                )
            ],
            entries: [],
            ledgerTags: [:]
        )
        XCTAssertEqual(rootOnly.relatedWikiPaths, ["/root.md"])

        // Server payload with explicit wikiPaths uses them (normalized & /root.md filtered).
        let explicitJSON = """
        {
          "topic": { "id": "top_explicit", "title": "Explicit" },
          "wikiPaths": ["/root.md", "/projects/pitchfork/mobile.md", "/projects/pitchfork/mobile.md"]
        }
        """.data(using: .utf8)!
        let explicitHub = try JSONDecoder().decode(TopicHubResponse.self, from: explicitJSON)
        XCTAssertEqual(explicitHub.relatedWikiPaths, ["/projects/pitchfork/mobile.md"])

        // Server payload omitting wikiPaths falls back to synthesizing from pages & threads.
        let fallbackJSON = """
        {
          "topic": { "id": "top_fallback", "title": "Fallback" },
          "pages": [
            {
              "id": "pg_fb",
              "relPath": "fb.md",
              "title": "FB Page",
              "kind": "note",
              "status": "active",
              "pinned": false,
              "rev": "1",
              "createdAt": "2026-12-27T08:00:00Z",
              "updatedAt": "2026-12-27T08:00:00Z",
              "bodyPreview": "",
              "openCommentCount": 0,
              "threadId": null,
              "wikiPaths": ["/projects/pitchfork/index.md", "/root.md"]
            }
          ],
          "threads": [
            {
              "id": "thr_fb",
              "parentId": "main",
              "rootAncestorId": "main",
              "depth": 1,
              "forkRef": "seq:1",
              "title": "FB Worker",
              "goal": "",
              "role": "worker",
              "status": "active",
              "host": "local",
              "wikiCommit": "HEAD",
              "wikiPaths": ["/domains/design/index.md"],
              "createdAt": "2026-12-27T08:00:00Z",
              "updatedAt": "2026-12-27T08:00:00Z"
            }
          ]
        }
        """.data(using: .utf8)!
        let fallbackHub = try JSONDecoder().decode(TopicHubResponse.self, from: fallbackJSON)
        XCTAssertNil(fallbackHub.wikiPaths)
        XCTAssertEqual(fallbackHub.relatedWikiPaths, [
            "/domains/design/index.md",
            "/projects/pitchfork/index.md",
        ])

        // PageSummary omitting wikiPaths still decodes cleanly to [].
        let legacyPageJSON = """
        {
          "id": "pg_old",
          "relPath": "old.md",
          "title": "Old Page",
          "kind": "note",
          "status": "active",
          "pinned": false,
          "rev": "1",
          "createdAt": "2026-12-27T08:00:00Z",
          "updatedAt": "2026-12-27T08:00:00Z",
          "bodyPreview": "",
          "openCommentCount": 0,
          "threadId": null
        }
        """.data(using: .utf8)!
        let legacyPage = try JSONDecoder().decode(PageSummary.self, from: legacyPageJSON)
        XCTAssertEqual(legacyPage.wikiPaths, [])

        // WikiTreeEntry.resolve uses cached entry when available, or synthesizes a clean title.
        let cached = WikiTreeEntry.resolve(path: "/projects/pitchfork/index.md", in: DemoFixtures.wikiEntries)
        XCTAssertEqual(cached.title, "Pitchfork")
        let fallbackEntry = WikiTreeEntry.resolve(path: "/projects/job-search/index.md", in: DemoFixtures.wikiEntries)
        XCTAssertEqual(fallbackEntry.path, "/projects/job-search/index.md")
        XCTAssertEqual(fallbackEntry.title, "Job Search")
    }

    // MARK: - Concurrent Main Streaming Turns

    @MainActor
    func testConcurrentMainTurnsAccumulateWithoutInterleaving() {
        let store = PitchforkStore(settings: AppSettings())
        XCTAssertFalse(store.isOwnerStreaming("main"))
        XCTAssertTrue(store.activeTurns(for: "main").isEmpty)

        // Start two concurrent Main turns (Turn 2 arrives first in test with later startedAt to verify sorting).
        store.handle(ServerEvent.decode(from: #"{"type":"turn_started","ownerId":"main","turnId":"turn_2","replyToEntryId":"e_2","concurrentFork":true,"provider":"antigravity","model":"gemini-4-neon-high","startedAt":"2026-12-28T10:00:05Z"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"turn_started","ownerId":"main","turnId":"turn_1","replyToEntryId":"e_1","concurrentFork":false,"provider":"antigravity","model":"gemini-4-neon-high","startedAt":"2026-12-28T10:00:01Z"}"#.data(using: .utf8)!))

        // Interleave deltas and thinking chunks across both turns.
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_1","text":"Alpha "}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"delta","ownerId":"main","turnId":"turn_2","text":"Beta "}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"thinking","ownerId":"main","turnId":"turn_1","text":"think-1"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"thinking_delta","ownerId":"main","turnId":"turn_2","text":"think-2"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_1","text":"one."}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_2","text":"two."}"#.data(using: .utf8)!))
        store.flushPendingDeltas()

        XCTAssertTrue(store.isOwnerStreaming("main"))
        let mainTurns = store.activeTurns(for: "main")
        XCTAssertEqual(mainTurns.count, 2)
        XCTAssertEqual(mainTurns.map(\.turnKey), ["turn_1", "turn_2"])

        XCTAssertEqual(mainTurns[0].streamingText, "Alpha one.")
        XCTAssertEqual(mainTurns[0].thinkingText, "think-1")
        XCTAssertEqual(mainTurns[0].replyToEntryId, "e_1")
        XCTAssertEqual(mainTurns[0].concurrentFork, false)

        XCTAssertEqual(mainTurns[1].streamingText, "Beta two.")
        XCTAssertEqual(mainTurns[1].thinkingText, "think-2")
        XCTAssertEqual(mainTurns[1].replyToEntryId, "e_2")
        XCTAssertEqual(mainTurns[1].concurrentFork, true)
    }

    @MainActor
    func testConcurrentMainTurnFinishRemovesOnlyFinishedTurn() {
        let store = PitchforkStore(settings: AppSettings())
        store.handle(ServerEvent.decode(from: #"{"type":"turn_started","ownerId":"main","turnId":"turn_1","replyToEntryId":"e_1","provider":"antigravity","model":"gemini-4-neon-high","startedAt":"2026-12-28T10:00:01Z"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"turn_started","ownerId":"main","turnId":"turn_2","replyToEntryId":"e_2","concurrentFork":true,"provider":"antigravity","model":"gemini-4-neon-high","startedAt":"2026-12-28T10:00:02Z"}"#.data(using: .utf8)!))

        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_1","text":"First reply"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_2","text":"Second reply "}"#.data(using: .utf8)!))

        // Finishing turn_1 flushes deltas and removes ONLY turn_1.
        store.handle(ServerEvent.decode(from: #"{"type":"turn_finished","ownerId":"main","turnId":"turn_1","status":"completed"}"#.data(using: .utf8)!))

        XCTAssertTrue(store.isOwnerStreaming("main"))
        XCTAssertNil(store.activeTurns["turn_1"])
        XCTAssertEqual(store.activeTurns["turn_2"]?.streamingText, "Second reply ")

        // Turn 2 continues streaming cleanly after Turn 1 finishes.
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_2","text":"keeps going."}"#.data(using: .utf8)!))
        store.flushPendingDeltas()
        XCTAssertEqual(store.activeTurns["turn_2"]?.streamingText, "Second reply keeps going.")

        // An assistant ledger entry referencing e_1 must not wipe turn_2.
        let reply1 = LedgerEntry(
            seq: 10,
            id: "e_reply_1",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-28T10:00:03Z",
            refs: [LedgerRef(target: "e_1", relation: "replies_to")],
            role: "assistant",
            text: "First reply"
        )
        store.handle(.ledgerEntry(reply1))
        XCTAssertTrue(store.isOwnerStreaming("main"))
        XCTAssertEqual(store.activeTurns["turn_2"]?.streamingText, "Second reply keeps going.")

        // Finishing turn_2 clears Main streaming state cleanly.
        store.handle(ServerEvent.decode(from: #"{"type":"turn_finished","ownerId":"main","turnId":"turn_2","status":"completed"}"#.data(using: .utf8)!))
        XCTAssertFalse(store.isOwnerStreaming("main"))
        XCTAssertTrue(store.activeTurns(for: "main").isEmpty)
    }

    @MainActor
    func testLegacyTurnEventsWithoutTurnIdFallbackToOwnerId() throws {
        let store = PitchforkStore(settings: AppSettings())
        store.handle(ServerEvent.decode(from: #"{"type":"turn_started","ownerId":"main","provider":"codex","model":"gpt-5","startedAt":"2026-12-28T10:00:00Z"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","text":"Legacy stream"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"tool_call","ownerId":"main","callId":"c1","tool":"read_file"}"#.data(using: .utf8)!))
        store.handle(ServerEvent.decode(from: #"{"type":"tool_result","ownerId":"main","callId":"c1","tool":"read_file","ok":true,"summary":"ok"}"#.data(using: .utf8)!))
        store.flushPendingDeltas()

        XCTAssertTrue(store.isOwnerStreaming("main"))
        let legacyTurn = try XCTUnwrap(store.activeTurns["main"])
        XCTAssertNil(legacyTurn.turnId)
        XCTAssertEqual(legacyTurn.turnKey, "main")
        XCTAssertEqual(legacyTurn.streamingText, "Legacy stream")
        XCTAssertEqual(legacyTurn.tools.first?.status, "success")

        // Blank turnId also falls back to ownerId.
        XCTAssertEqual(ActiveTurn.makeTurnKey(ownerId: "main", turnId: "   "), "main")

        // Older ActiveTurn snapshot without turnId/replyToEntryId/concurrentFork decodes cleanly.
        let legacySnapJSON = #"{"ownerId":"main","provider":"codex","model":"gpt-5","startedAt":"2026-12-28T10:00:00Z","streamingText":"hi","thinkingText":"","tools":[]}"#.data(using: .utf8)!
        let decodedTurn = try JSONDecoder().decode(ActiveTurn.self, from: legacySnapJSON)
        XCTAssertEqual(decodedTurn.turnKey, "main")
        XCTAssertNil(decodedTurn.turnId)
        XCTAssertNil(decodedTurn.replyToEntryId)
        XCTAssertNil(decodedTurn.concurrentFork)

        store.handle(ServerEvent.decode(from: #"{"type":"turn_finished","ownerId":"main","status":"completed"}"#.data(using: .utf8)!))
        XCTAssertFalse(store.isOwnerStreaming("main"))
        XCTAssertNil(store.activeTurns["main"])
    }

    func testSendMainMessageResponseConcurrentForked() throws {
        let json = #"{"action":"concurrent_forked","concurrentForked":true,"turnId":"turn_99"}"#.data(using: .utf8)!
        let decoded = try XCTUnwrap(FkdClient.decodeSendMainMessageResponse(from: json))
        XCTAssertEqual(decoded.action, "concurrent_forked")
        XCTAssertEqual(decoded.concurrentForked, true)
        XCTAssertEqual(decoded.turnId, "turn_99")
        XCTAssertTrue(decoded.isConcurrentForked)
        XCTAssertFalse(decoded.isQueued)

        let queuedJSON = #"{"action":"queued","queued":true,"queueItemId":"q_1"}"#.data(using: .utf8)!
        let queuedDecoded = try XCTUnwrap(FkdClient.decodeSendMainMessageResponse(from: queuedJSON))
        XCTAssertEqual(queuedDecoded.action, "queued")
        XCTAssertFalse(queuedDecoded.isConcurrentForked)
        XCTAssertTrue(queuedDecoded.isQueued)

        let dispatchedJSON = #"{"action":"dispatched"}"#.data(using: .utf8)!
        let dispatchedDecoded = try XCTUnwrap(FkdClient.decodeSendMainMessageResponse(from: dispatchedJSON))
        XCTAssertEqual(dispatchedDecoded.action, "dispatched")
        XCTAssertFalse(dispatchedDecoded.isConcurrentForked)
        XCTAssertFalse(dispatchedDecoded.isQueued)

        let autoForkedJSON = #"{"action":"auto_forked","forkedThreadId":"thr_1"}"#.data(using: .utf8)!
        let autoForkedDecoded = try XCTUnwrap(FkdClient.decodeSendMainMessageResponse(from: autoForkedJSON))
        XCTAssertEqual(autoForkedDecoded.action, "auto_forked")
        XCTAssertEqual(autoForkedDecoded.forkedThreadId, "thr_1")
        XCTAssertFalse(autoForkedDecoded.isConcurrentForked)
        XCTAssertFalse(autoForkedDecoded.isQueued)
    }

    // MARK: - Since You Left Watermark, Earlier Partition & Main Unread Divider

    func testStatusBoardDecodesSinceYouLeftFieldsAndDefaultsWhenOmitted() throws {
        let withWatermark = """
        {
          "needsYou": [],
          "running": [],
          "queued": [],
          "sinceYouLeftAt": "2026-12-28T05:00:00.000Z",
          "sinceYouLeftSeq": 42,
          "sinceYouLeft": [
            {
              "id": "d_new",
              "section": "done",
              "kind": "worker",
              "title": "Landed after away",
              "status": "landed",
              "createdAt": "2026-12-28T05:05:00.000Z",
              "updatedAt": "2026-12-28T05:10:00.000Z"
            }
          ],
          "recentlyDone": [
            {
              "id": "d_new",
              "section": "done",
              "kind": "worker",
              "title": "Landed after away",
              "status": "landed",
              "createdAt": "2026-12-28T05:05:00.000Z",
              "updatedAt": "2026-12-28T05:10:00.000Z"
            },
            {
              "id": "d_old",
              "section": "done",
              "kind": "worker",
              "title": "Landed earlier",
              "status": "landed",
              "createdAt": "2026-12-28T03:00:00.000Z",
              "updatedAt": "2026-12-28T03:10:00.000Z"
            }
          ]
        }
        """.data(using: .utf8)!

        let decoded = try JSONDecoder().decode(StatusBoardResponse.self, from: withWatermark)
        XCTAssertEqual(decoded.sinceYouLeftAt, "2026-12-28T05:00:00.000Z")
        XCTAssertEqual(decoded.sinceYouLeftSeq, 42)
        XCTAssertEqual(decoded.sinceYouLeft?.map(\.id), ["d_new"])
        XCTAssertEqual(decoded.recentlyDone.map(\.id), ["d_new", "d_old"])

        // Older daemon response omitting watermark fields decodes safely with nil defaults.
        let legacyJSON = """
        {
          "needsYou": [],
          "running": [],
          "recentlyDone": [
            {
              "id": "d_old",
              "section": "done",
              "kind": "worker",
              "title": "Older done item",
              "status": "landed",
              "createdAt": "2026-12-28T03:00:00.000Z",
              "updatedAt": "2026-12-28T03:10:00.000Z"
            }
          ]
        }
        """.data(using: .utf8)!

        let legacy = try JSONDecoder().decode(StatusBoardResponse.self, from: legacyJSON)
        XCTAssertNil(legacy.sinceYouLeftAt)
        XCTAssertNil(legacy.sinceYouLeftSeq)
        XCTAssertNil(legacy.sinceYouLeft)
        XCTAssertEqual(legacy.recentlyDone.map(\.id), ["d_old"])
    }

    func testStatusBoardPartitionSplitsSinceYouLeftAndEarlier() {
        let newItem = StatusBoardItem(
            id: "d_new",
            section: "done",
            kind: "worker",
            title: "Fresh landing",
            status: "landed",
            topicId: "t_a",
            topicTitle: "Alpha",
            createdAt: "2026-12-28T05:05:00.000Z",
            updatedAt: "2026-12-28T05:10:00.000Z"
        )
        let exactBoundary = StatusBoardItem(
            id: "d_eq",
            section: "done",
            kind: "worker",
            title: "At watermark",
            status: "landed",
            topicId: "t_b",
            topicTitle: "Beta",
            createdAt: "2026-12-28T04:55:00.000Z",
            updatedAt: "2026-12-28T05:00:00.000Z"
        )
        let olderItem = StatusBoardItem(
            id: "d_old",
            section: "done",
            kind: "worker",
            title: "Earlier landing",
            status: "landed",
            topicId: "t_a",
            topicTitle: "Alpha",
            createdAt: "2026-12-28T03:00:00.000Z",
            updatedAt: "2026-12-28T03:10:00.000Z"
        )
        let allDone = [newItem, exactBoundary, olderItem]

        // 1. Explicit sinceYouLeft array wins when provided.
        let explicit = StatusBoardPartition.split(
            recentlyDone: allDone,
            sinceYouLeft: [newItem],
            sinceYouLeftAt: "2026-12-28T05:00:00.000Z"
        )
        XCTAssertEqual(explicit.sinceYouLeft.map(\.id), ["d_new"])
        XCTAssertEqual(explicit.earlier.map(\.id), ["d_eq", "d_old"])

        // 2. Fallback filters strictly newer than sinceYouLeftAt when explicit array is omitted.
        let fallback = StatusBoardPartition.split(
            recentlyDone: allDone,
            sinceYouLeft: nil,
            sinceYouLeftAt: "2026-12-28T05:00:00.000Z"
        )
        XCTAssertEqual(fallback.sinceYouLeft.map(\.id), ["d_new"])
        XCTAssertEqual(fallback.earlier.map(\.id), ["d_eq", "d_old"])

        // 3. Caught up (nil watermark and nil/empty explicit) puts everything into earlier.
        let caughtUpNil = StatusBoardPartition.split(
            recentlyDone: allDone,
            sinceYouLeft: nil,
            sinceYouLeftAt: nil
        )
        XCTAssertTrue(caughtUpNil.sinceYouLeft.isEmpty)
        XCTAssertEqual(caughtUpNil.earlier.map(\.id), ["d_new", "d_eq", "d_old"])

        let caughtUpEmpty = StatusBoardPartition.split(
            recentlyDone: allDone,
            sinceYouLeft: [],
            sinceYouLeftAt: nil
        )
        XCTAssertTrue(caughtUpEmpty.sinceYouLeft.isEmpty)
        XCTAssertEqual(caughtUpEmpty.earlier.map(\.id), ["d_new", "d_eq", "d_old"])


    }

    func testFirstUnreadEntryIdFindsBoundaryAndHandlesCaughtUp() {
        let entries = [
            LedgerEntry(seq: 10, id: "e_10", kind: "message", actor: "human", createdAt: "2026-12-28T04:50:00Z", role: "human", text: "Before"),
            LedgerEntry(seq: 12, id: "e_12", kind: "message", actor: "main", createdAt: "2026-12-28T04:55:00Z", role: "assistant", text: "At watermark"),
            LedgerEntry(seq: 15, id: "e_15", kind: "message", actor: "main", createdAt: "2026-12-28T05:02:00Z", role: "assistant", text: "First unread"),
            LedgerEntry(seq: 18, id: "e_18", kind: "message", actor: "main", createdAt: "2026-12-28T05:04:00Z", role: "assistant", text: "Second unread"),
        ]
        let timeline = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])

        XCTAssertEqual(firstUnreadEntryId(entries: entries, sinceYouLeftSeq: 12), "e_15")
        XCTAssertEqual(firstUnreadEntryId(entries: timeline, sinceYouLeftSeq: 12), timeline[2].id)
        XCTAssertEqual(firstUnreadEntryId(entries: entries, sinceYouLeftSeq: 11), "e_12")
        XCTAssertNil(firstUnreadEntryId(entries: entries, sinceYouLeftSeq: nil))
        XCTAssertNil(firstUnreadEntryId(entries: entries, sinceYouLeftSeq: 18))
        XCTAssertNil(firstUnreadEntryId(entries: entries, sinceYouLeftSeq: 99))
        XCTAssertNil(firstUnreadEntryId(entries: [LedgerEntry](), sinceYouLeftSeq: 0))
    }

    @MainActor
    func testMarkCaughtUpClearsWatermarkAndMovesItemsToEarlier() {
        let suiteName = "pitchfork.catchup.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let settings = AppSettings(defaults: defaults)
        settings.addServer(name: "Catchup", url: "https://example.invalid:4790")
        let store = PitchforkStore(settings: settings)
        let fresh = StatusBoardItem(
            id: "d_fresh",
            section: "done",
            kind: "worker",
            title: "Fresh",
            status: "landed",
            createdAt: "2026-12-28T05:05:00Z",
            updatedAt: "2026-12-28T05:10:00Z"
        )
        let old = StatusBoardItem(
            id: "d_old",
            section: "done",
            kind: "worker",
            title: "Old",
            status: "landed",
            createdAt: "2026-12-28T03:00:00Z",
            updatedAt: "2026-12-28T03:10:00Z"
        )
        store.latestSeq = 55
        store.statusBoard = StatusBoardResponse(
            recentlyDone: [fresh, old],
            sinceYouLeftAt: "2026-12-28T05:00:00Z",
            sinceYouLeftSeq: 40,
            sinceYouLeft: [fresh]
        )

        let before = StatusBoardPartition.split(store.statusBoard)
        XCTAssertEqual(before.sinceYouLeft.map(\.id), ["d_fresh"])
        XCTAssertEqual(before.earlier.map(\.id), ["d_old"])

        store.markCaughtUp()

        XCTAssertNil(store.statusBoard.sinceYouLeftAt)
        XCTAssertNil(store.statusBoard.sinceYouLeftSeq)
        XCTAssertEqual(store.statusBoard.sinceYouLeft, [])
        XCTAssertEqual(store.settings.lastSeenSeq, 55)

        let after = StatusBoardPartition.split(store.statusBoard)
        XCTAssertTrue(after.sinceYouLeft.isEmpty)
        XCTAssertEqual(after.earlier.map(\.id), ["d_fresh", "d_old"])
    }

    // MARK: - Design Rendering, Nonce CSP Stripping, Round Sorting & Viewport Scaling

    @MainActor
    func testDesignDirectiveParsesEmDashAndMultipleConsecutiveCards() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = """
        Here are the three model redesigns:

        ::design{id="dsn_01MAY67EQCFABXW7BCBYS1ZVGQ" screen="opus-desktop" title="Opus 5.6 — Pitchfork Desktop"}

        ::design{id="dsn_01MAY67EQCFABXW7BCBYS1ZVGQ" screen="opus-mobile" title="Opus 5.6 — Pitchfork Mobile"}

        ::design{id="dsn_01MAY67EQCFABXW7BCBYS1ZVGQ" screen="astra-desktop" title="GPT-6.3-Astra — Pitchfork Desktop"}
        """

        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 4)

        guard case .designEmbed(let d1) = blocks[1].kind,
              case .designEmbed(let d2) = blocks[2].kind,
              case .designEmbed(let d3) = blocks[3].kind else {
            return XCTFail("Expected three consecutive .designEmbed blocks")
        }

        XCTAssertEqual(d1.id, "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ")
        XCTAssertEqual(d1.screen, "opus-desktop")
        XCTAssertEqual(d1.title, "Opus 5.6 — Pitchfork Desktop")

        XCTAssertEqual(d2.screen, "opus-mobile")
        XCTAssertEqual(d2.title, "Opus 5.6 — Pitchfork Mobile")

        XCTAssertEqual(d3.screen, "astra-desktop")
        XCTAssertEqual(d3.title, "GPT-6.3-Astra — Pitchfork Desktop")
    }

    func testSandboxedHTMLEmbedStripsServerNonceCSPAndRewritesViewportMeta() {
        // Simulates fkd wrapping a headless screen (like astra-desktop) with nonce-only CSP
        // and unquoted <meta name=viewport ...> placed outside <head>.
        let astraFromFkd = """
        <!doctype html><html lang=en><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; script-src 'nonce-abc123XYZ==' ; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"></head><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>Pitchfork · desktop</title><body><div id="app">OK</div><script>const literal = '<meta http-equiv="Content-Security-Policy" content="keep-js-string">';</script></body></html>
        """
        let wrappedDesktop = SandboxedHTMLEmbed.wrap(astraFromFkd, viewportWidth: 1440, containerWidth: 393)
        XCTAssertFalse(wrappedDesktop.contains("nonce-abc123XYZ=="))
        XCTAssertTrue(wrappedDesktop.contains("script-src 'unsafe-inline'"))
        XCTAssertTrue(wrappedDesktop.contains("connect-src 'none'"))
        XCTAssertTrue(wrappedDesktop.contains("width=1440, initial-scale=0.2729, minimum-scale=0.1, maximum-scale=3.0, user-scalable=yes"))
        // Old unquoted viewport tag must be replaced (only one viewport meta outside <script>)
        let viewportCount = wrappedDesktop.components(separatedBy: "name=viewport").count - 1
        XCTAssertEqual(viewportCount, 0)
        // Literal inside <script> must stay intact
        XCTAssertTrue(wrappedDesktop.contains("const literal = '<meta http-equiv=\"Content-Security-Policy\" content=\"keep-js-string\">';"))

        // Quoted viewport tag (like opus-desktop / neon-desktop) with viewport-fit=cover
        let opusDoc = """
        <!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-deadbeef';"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Desktop</title></head><body><p>Hi</p></body></html>
        """
        let wrappedOpus = SandboxedHTMLEmbed.wrap(opusDoc, viewportWidth: 1440, containerWidth: 360)
        XCTAssertFalse(wrappedOpus.contains("nonce-deadbeef"))
        XCTAssertFalse(wrappedOpus.contains("viewport-fit=cover"))
        XCTAssertTrue(wrappedOpus.contains("width=1440, initial-scale=0.2500, minimum-scale=0.1, maximum-scale=3.0, user-scalable=yes"))
        XCTAssertEqual(wrappedOpus.components(separatedBy: "name=\"viewport\"").count - 1, 1)

        // Headless raw HTML (before fkd wrapping) still injects synthetic <head> with CSP + scaled viewport
        let rawHeadless = "<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width, initial-scale=1\"><title>Raw</title><body><p>Raw</p></body></html>"
        let wrappedRaw = SandboxedHTMLEmbed.wrap(rawHeadless, viewportWidth: 1440, containerWidth: 393)
        XCTAssertTrue(wrappedRaw.contains("<head><meta http-equiv=\"Content-Security-Policy\""))
        XCTAssertTrue(wrappedRaw.contains("width=1440, initial-scale=0.2729"))
        XCTAssertEqual(wrappedRaw.components(separatedBy: "name=viewport").count - 1, 0)

        // Mobile screen (393px) on 393pt phone stays 1:1
        let wrappedMobile = SandboxedHTMLEmbed.wrap(opusDoc, viewportWidth: 393, containerWidth: 393)
        XCTAssertTrue(wrappedMobile.contains("width=393, initial-scale=1.0000"))

        // Attribute containing literal '>' must not break quote-aware stripping
        let gtAttr = "<html><head><meta http-equiv=\"Content-Security-Policy\" content=\"foo > bar\"></head><body><p>Safe</p></body></html>"
        let wrappedGt = SandboxedHTMLEmbed.wrap(gtAttr)
        XCTAssertFalse(wrappedGt.contains("foo > bar"))
        XCTAssertTrue(wrappedGt.contains("<p>Safe</p>"))
    }

    func testDecodeRealDesignSummaryAndDetailPayloadsAndRoundSorting() throws {
        let detailJSON = """
        {
          "id": "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ",
          "slug": "pitchfork-three-model-redesign",
          "title": "Pitchfork Redesign — Opus 5.6 vs Neon vs Astra 6.3",
          "status": "active",
          "pinned": true,
          "threadId": "main",
          "rootThreadId": "main",
          "wikiPaths": ["/root.md"],
          "rounds": [
            {"round": 1, "title": "Claude Opus 5.6", "createdAt": "2026-12-28T11:39:41.054Z"},
            {"round": 2, "title": "Gemini 4 Neon", "createdAt": "2026-12-28T11:36:06.977Z"},
            {"round": 3, "title": "GPT-6.3-Astra (Codex)", "createdAt": "2026-12-28T11:27:20.914Z"}
          ],
          "screens": [
            {"id": "astra-desktop", "round": 3, "title": "GPT-6.3-Astra — Pitchfork Desktop", "viewport": {"width": 1440, "height": 900, "preset": "desktop"}, "htmlRev": "r3d", "version": 1, "createdAt": "2026-12-28T11:27:20.914Z", "updatedAt": "2026-12-28T11:27:20.914Z"},
            {"id": "astra-mobile", "round": 3, "title": "GPT-6.3-Astra — Pitchfork Mobile", "viewport": {"width": 393, "height": 852, "preset": "mobile"}, "htmlRev": "r3m", "version": 1, "createdAt": "2026-12-28T11:27:20.972Z", "updatedAt": "2026-12-28T11:27:20.972Z"},
            {"id": "neon-desktop", "round": 2, "title": "Gemini 4 Neon — Pitchfork Desktop", "caption": "Dual-plane Braided Rail", "viewport": {"width": 1440, "height": 900, "preset": "desktop"}, "htmlRev": "r2d", "version": 1, "verve": {"lintPassed": true, "warnings": 0}, "createdAt": "2026-12-28T11:36:06.977Z", "updatedAt": "2026-12-28T11:36:06.977Z"},
            {"id": "neon-mobile", "round": 2, "title": "Gemini 4 Neon — Pitchfork Mobile", "viewport": {"width": 393, "height": 852, "preset": "mobile"}, "htmlRev": "r2m", "version": 1, "verve": {"lintPassed": true, "warnings": 0}, "createdAt": "2026-12-28T11:36:07.234Z", "updatedAt": "2026-12-28T11:36:07.234Z"},
            {"id": "opus-desktop", "round": 1, "title": "Opus 5.6 — Pitchfork Desktop", "viewport": {"width": 1440, "height": 900, "preset": "desktop"}, "htmlRev": "r1d", "version": 2, "createdAt": "2026-12-28T11:39:41.054Z", "updatedAt": "2026-12-28T11:39:46.736Z"},
            {"id": "opus-mobile", "round": 1, "title": "Opus 5.6 — Pitchfork Mobile", "viewport": {"width": 393, "height": 852, "preset": "mobile"}, "htmlRev": "r1m", "version": 2, "createdAt": "2026-12-28T11:39:41.314Z", "updatedAt": "2026-12-28T11:39:46.995Z"}
          ],
          "createdAt": "2026-12-28T11:23:02.252Z",
          "updatedAt": "2026-12-28T11:39:46.995Z",
          "rev": "rev_abc",
          "elementCount": 0,
          "openCommentCount": 0,
          "draftCommentCount": 0,
          "board": {"version": 1, "updatedAt": "2026-12-28T11:39:46.995Z", "elements": []},
          "comments": []
        }
        """

        let data = Data(detailJSON.utf8)
        let detail = try JSONDecoder().decode(DesignDetail.self, from: data)
        let summary = try JSONDecoder().decode(DesignSummary.self, from: data)

        XCTAssertEqual(summary.id, "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ")
        XCTAssertEqual(summary.rounds?.count, 3)
        XCTAssertEqual(detail.screens.count, 6)
        XCTAssertEqual(detail.roundTitle(for: 1), "Claude Opus 5.6")
        XCTAssertEqual(detail.roundTitle(for: 2), "Gemini 4 Neon")
        XCTAssertEqual(detail.roundTitle(for: 3), "GPT-6.3-Astra (Codex)")

        // Sorted by round ASC, preserving original order within each round
        XCTAssertEqual(
            detail.sortedScreens.map(\.id),
            ["opus-desktop", "opus-mobile", "neon-desktop", "neon-mobile", "astra-desktop", "astra-mobile"]
        )
        XCTAssertEqual(detail.sortedScreens.first?.compactChipLabel, "R1 · Opus 5.6 Desktop")
        XCTAssertEqual(detail.sortedScreens.last?.compactChipLabel, "R3 · GPT-6.3-Astra Mobile")

        // Empty board + screens auto-selects .screen mode
        XCTAssertEqual(detail.defaultMode(initialScreenId: nil), .screen)
        XCTAssertEqual(detail.defaultScreenId(initialScreenId: nil), "opus-desktop")
        XCTAssertEqual(detail.defaultScreenId(initialScreenId: "neon-mobile"), "neon-mobile")

        // Populated board defaults to .board unless an explicit screenId was passed
        var boardDetail = detail
        boardDetail.board = DesignBoard(elements: [WhiteboardElement(id: "e1", kind: "shape", shape: "rect", x: 0, y: 0, w: 100, h: 60)])
        XCTAssertEqual(boardDetail.defaultMode(initialScreenId: nil), .board)
        XCTAssertEqual(boardDetail.defaultMode(initialScreenId: "opus-mobile"), .screen)

        // Scaled inline card height for 1440x900 desktop inside a 360pt card = 225pt
        XCTAssertEqual(
            MarkdownDesignEmbedCardView.cardPreviewHeight(
                explicitHeight: nil,
                isCompact: true,
                viewport: DesignViewport(width: 1440, height: 900, preset: "desktop"),
                containerWidth: 360
            ),
            225
        )
        // Mobile 393x852 inside 360pt card uses standard compact height (280pt)
        XCTAssertEqual(
            MarkdownDesignEmbedCardView.cardPreviewHeight(
                explicitHeight: nil,
                isCompact: true,
                viewport: DesignViewport(width: 393, height: 852, preset: "mobile"),
                containerWidth: 360
            ),
            280
        )

        // Route carries screenId distinctly
        XCTAssertNotEqual(
            LibraryRoute.designDetail(id: "dsn_1", title: "T", screenId: "opus-desktop"),
            LibraryRoute.designDetail(id: "dsn_1", title: "T", screenId: "opus-mobile")
        )
    }

    // MARK: - Inline Entity Pill Resolution

    func testMarkdownEntityKindURLParsing() {
        let cases: [(String, MarkdownEntityKind, String)] = [
            ("pitchfork-entity://thread/thr_01MAYAXHHZD056G4F1EX9BTA4F", .thread, "thr_01MAYAXHHZD056G4F1EX9BTA4F"),
            ("pitchfork-entity://page/pg_01MAY67EQCFABXW7BCBYS1GYNH", .page, "pg_01MAY67EQCFABXW7BCBYS1GYNH"),
            ("pitchfork-entity://design/dsn_01MAY67EQCFABXW7BCBYS1ZVGQ", .design, "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ"),
            ("pitchfork-entity://topic/top_01MAY67EQCFABXW7BCBYS1WJGS", .topic, "top_01MAY67EQCFABXW7BCBYS1WJGS"),
        ]

        for (raw, expectedKind, expectedId) in cases {
            guard let url = URL(string: raw),
                  let parsed = MarkdownEntityKind.parse(url: url) else {
                XCTFail("Failed to parse entity URL: \(raw)")
                continue
            }
            XCTAssertEqual(parsed.kind, expectedKind)
            XCTAssertEqual(parsed.id, expectedId)
            XCTAssertEqual(expectedKind.url(for: expectedId)?.absoluteString, raw)
        }

        XCTAssertNil(MarkdownEntityKind.parse(url: URL(string: "https://example.com/thread/thr_01MAYAXHHZD056G4F1EX9BTA4F")!))
        XCTAssertNil(MarkdownEntityKind.parse(url: URL(string: "pitchfork-entity://unknown/thr_01MAYAXHHZD056G4F1EX9BTA4F")!))
        XCTAssertNil(MarkdownEntityKind.parse(url: URL(string: "pitchfork-entity://thread/")!))
        XCTAssertNil(MarkdownEntityKind.parse(url: URL(string: "pitchfork-entity://thread/a/b")!))
    }

    @MainActor
    func testMarkdownInlineEntityPillsResolvedAndTruncated() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let threadId = "thr_01MAYAXHHZD056G4F1EX9BTA4F"
        let pageId = "pg_01MAY67EQCFABXW7BCBYS1GYNH"
        let designId = "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ"
        let topicId = "top_01MAY67EQCFABXW7BCBYS1WJGS"
        let longTitle = "Very Long Architecture Specification Document For Inline Pills"

        let lookup = MarkdownEntityLookup(
            threads: [threadId: "Automation: morning-briefing"],
            pages: [pageId: longTitle],
            designs: [designId: "Mobile Pill Mock"],
            topics: [topicId: "Mobile Polish"]
        )

        // Screenshot regression case: backticked thread ID inside parentheses.
        let briefing = "Morning briefing (`\(threadId)`) came back [PASS]"
        for (signature, palette) in [("dark", PitchforkPalette.dark), ("light", PitchforkPalette.light)] {
            let styled = cache.attributedInline(for: briefing, fontSize: 15, paletteSignature: signature, entities: lookup)
            let plain = String(styled.characters)
            XCTAssertFalse(plain.contains(threadId), "Raw thread ID should be replaced in \(signature)")
            XCTAssertTrue(plain.contains("↗ Automation: morning-briefing"), "Missing resolved pill text in \(plain)")

            let threadRun = styled.runs.first { $0.link?.absoluteString == "pitchfork-entity://thread/\(threadId)" }
            XCTAssertNotNil(threadRun, "Expected pitchfork-entity://thread link run")
            XCTAssertEqual(threadRun?.foregroundColor, palette.accent)
            XCTAssertEqual(threadRun?.backgroundColor, palette.accentSoft)
            XCTAssertNotEqual(threadRun?.underlineStyle, .single)
            XCTAssertNotNil(threadRun?.font)
            if let range = threadRun?.range {
                let slice = String(styled[range].characters)
                XCTAssertTrue(slice.hasPrefix("\u{00A0}"))
                XCTAssertTrue(slice.hasSuffix("\u{00A0}"))
            }
        }

        // Bare IDs for all four entity types + title truncation.
        let allFour = "See \(threadId), \(pageId), \(designId), and \(topicId)."
        let styledAll = cache.attributedInline(for: allFour, fontSize: 15, paletteSignature: "dark", entities: lookup)
        let plainAll = String(styledAll.characters)
        for rawId in [threadId, pageId, designId, topicId] {
            XCTAssertFalse(plainAll.contains(rawId), "Raw ID leaked: \(rawId)")
        }

        let links = styledAll.runs.compactMap { $0.link?.absoluteString }
        XCTAssertEqual(links, [
            "pitchfork-entity://thread/\(threadId)",
            "pitchfork-entity://page/\(pageId)",
            "pitchfork-entity://design/\(designId)",
            "pitchfork-entity://topic/\(topicId)",
        ])

        let expectedTruncated = MarkdownEntityLookup.truncateTitle(longTitle, maxLength: 36)
        XCTAssertLessThanOrEqual(expectedTruncated.count, 36)
        XCTAssertTrue(expectedTruncated.hasSuffix("…"))
        XCTAssertTrue(plainAll.contains("◫ \(expectedTruncated)"))
        XCTAssertTrue(plainAll.contains("▦ Mobile Pill Mock"))
        XCTAssertTrue(plainAll.contains("# Mobile Polish"))
    }

    @MainActor
    func testMarkdownInlineEntityPillsUnresolvedFallbacks() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let threadId = "thr_01MAYAXHHZD056G4F1EX9BTA4F"
        let pageId = "pg_01MAY67EQCFABXW7BCBYS1GYNH"
        let designId = "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ"
        let topicId = "top_01MAY67EQCFABXW7BCBYS1WJGS"

        let text = "Refs: `\(threadId)` \(pageId) \(designId) \(topicId)"
        let styled = cache.attributedInline(for: text, fontSize: 15, paletteSignature: "dark", entities: .empty)
        let plain = String(styled.characters)

        XCTAssertTrue(plain.contains("Thread · 01MA…TA4F"), "Got: \(plain)")
        XCTAssertTrue(plain.contains("Page · 01MA…GYNH"), "Got: \(plain)")
        XCTAssertTrue(plain.contains("Design · 01MA…ZVGQ"), "Got: \(plain)")
        XCTAssertTrue(plain.contains("Topic · 01MA…WJGS"), "Got: \(plain)")
        XCTAssertFalse(plain.contains(threadId))
        XCTAssertFalse(plain.contains(pageId))

        let links = styled.runs.compactMap { $0.link?.absoluteString }
        XCTAssertEqual(links, [
            "pitchfork-entity://thread/\(threadId)",
            "pitchfork-entity://page/\(pageId)",
            "pitchfork-entity://design/\(designId)",
            "pitchfork-entity://topic/\(topicId)",
        ])
    }

    @MainActor
    func testMarkdownInlineEntityPillsSkipCodeFencesURLsDirectivesAndCommands() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let threadId = "thr_01MAYAXHHZD056G4F1EX9BTA4F"
        let pageId = "pg_01MAY67EQCFABXW7BCBYS1GYNH"
        let designId = "dsn_01MAY67EQCFABXW7BCBYS1ZVGQ"
        let lookup = MarkdownEntityLookup(
            threads: [threadId: "Resolved Thread"],
            pages: [pageId: "Resolved Page"],
            designs: [designId: "Resolved Design"]
        )

        let doc = """
        Check https://example.com/items/\(threadId) and [docs](https://example.com/\(threadId)) and `fk thread \(threadId)`.

        ```text
        Raw fenced: \(threadId)
        ```

        ::page{id="\(pageId)" title="Spec"}

        ::design{id="\(designId)" title="Mock"}
        """

        let blocks = cache.blocks(for: doc, fontSize: 15, paletteSignature: "dark", entities: lookup)
        XCTAssertEqual(blocks.count, 4)

        // Paragraph keeps bare URL, markdown link target, and multi-token command untouched.
        if case .paragraph(_, let attr?) = blocks[0].kind {
            let plain = String(attr.characters)
            XCTAssertTrue(plain.contains("https://example.com/items/\(threadId)"))
            XCTAssertTrue(plain.contains("fk thread \(threadId)"))
            XCTAssertFalse(plain.contains("Resolved Thread"))
            let entityLinks = attr.runs.compactMap(\.link).filter { $0.scheme == "pitchfork-entity" }
            XCTAssertTrue(entityLinks.isEmpty)
        } else {
            XCTFail("Expected paragraph block first")
        }

        // Fenced code block preserves raw ID verbatim.
        if case .code(_, let codeText, _) = blocks[1].kind {
            XCTAssertEqual(codeText, "Raw fenced: \(threadId)")
        } else {
            XCTFail("Expected code block second")
        }

        // Standalone directives remain pageRef / designEmbed blocks.
        if case .pageRef(let id, _, _) = blocks[2].kind {
            XCTAssertEqual(id, pageId)
        } else {
            XCTFail("Expected pageRef block third")
        }
        if case .designEmbed(let directive) = blocks[3].kind {
            XCTAssertEqual(directive.id, designId)
        } else {
            XCTFail("Expected designEmbed block fourth")
        }
    }

    @MainActor
    func testMarkdownEntityCacheInvalidationIsScoped() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let threadId = "thr_01MAYAXHHZD056G4F1EX9BTA4F"
        let unrelatedId = "thr_01ZZZZZZZZZZZZZZZZZZZZZZZZ"
        let markdown = "Status for (`\(threadId)`)"

        let initial = MarkdownEntityLookup(threads: [threadId: "Initial Title"])
        _ = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark", entities: initial)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 0)

        // Updating an unrelated thread must hit cache without re-parsing.
        let withUnrelated = MarkdownEntityLookup(threads: [
            threadId: "Initial Title",
            unrelatedId: "Unrelated Worker",
        ])
        _ = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark", entities: withUnrelated)
        XCTAssertEqual(cache.parseCount, 1)
        XCTAssertEqual(cache.hitCount, 1)

        // Updating the referenced thread must invalidate cache and render the new title.
        let renamed = MarkdownEntityLookup(threads: [threadId: "Renamed Title"])
        let blocks = cache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark", entities: renamed)
        XCTAssertEqual(cache.parseCount, 2)
        if case .paragraph(_, let attr?) = blocks[0].kind {
            XCTAssertTrue(String(attr.characters).contains("↗ Renamed Title"))
        } else {
            XCTFail("Expected paragraph block")
        }
    }

    // MARK: - Feature 1: Inline Concurrent-Reply Separation

    func testIsInterleavedReplyAndQuotedAnchorForTimelineItems() {
        let entries = [
            LedgerEntry(
                seq: 1,
                id: "e1",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-28T08:00:00Z",
                role: "human",
                text: "Can you audit the iOS composer layout and check tap targets?"
            ),
            LedgerEntry(
                seq: 2,
                id: "e2",
                kind: "message",
                actor: "main",
                createdAt: "2026-12-28T08:00:30Z",
                refs: [LedgerRef(target: "e1", relation: "replies_to")],
                role: "assistant",
                text: "Sequential reply directly below."
            ),
            LedgerEntry(
                seq: 3,
                id: "e3",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-28T08:01:00Z",
                role: "human",
                text: "Also check status card dismiss buttons"
            ),
            LedgerEntry(
                seq: 4,
                id: "e4",
                kind: "message",
                actor: "main",
                createdAt: "2026-12-28T08:01:20Z",
                refs: [LedgerRef(target: "e1", relation: "replies_to")],
                role: "assistant",
                text: "Interleaved concurrent reply back to message 1."
            ),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 4)

        // Human messages and sequential reply are never interleaved.
        XCTAssertFalse(isInterleavedReply(item: items[0], at: 0, in: items))
        XCTAssertFalse(isInterleavedReply(item: items[1], at: 1, in: items))
        XCTAssertFalse(isInterleavedReply(item: items[2], at: 2, in: items))

        // Reply pointing to e1 with e2/e3 in between is interleaved with quoted anchor.
        XCTAssertTrue(isInterleavedReply(item: items[3], at: 3, in: items))
        let anchor = quotedReplyAnchor(for: items[3], entries: entries)
        XCTAssertEqual(anchor?.entryId, "e1")
        XCTAssertEqual(anchor?.seq, 1)
        XCTAssertEqual(anchor?.label, "re: \"Can you audit the iOS composer layout and check tap targets?\"")
        XCTAssertNil(quotedReplyAnchor(for: items[1], entries: entries))
    }

    func testIsInterleavedReplyAndQuotedAnchorForActiveTurns() {
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-28T08:00:00Z", role: "human", text: "First prompt"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "human", createdAt: "2026-12-28T08:00:10Z", role: "human", text: "Second prompt"),
        ]

        let sequentialTurn = ActiveTurn(
            ownerId: "main",
            turnId: "t_seq",
            replyToEntryId: "e2",
            concurrentFork: false,
            provider: "custom",
            model: "neon",
            startedAt: "2026-12-28T08:00:11Z"
        )
        XCTAssertFalse(isInterleavedReply(turn: sequentialTurn, in: entries))

        let concurrentFlagTurn = ActiveTurn(
            ownerId: "main",
            turnId: "t_fork",
            replyToEntryId: "e2",
            concurrentFork: true,
            provider: "custom",
            model: "neon",
            startedAt: "2026-12-28T08:00:12Z"
        )
        XCTAssertTrue(isInterleavedReply(turn: concurrentFlagTurn, in: entries))
        XCTAssertEqual(quotedReplyAnchor(for: concurrentFlagTurn, entries: entries)?.seq, 2)

        let olderTargetTurn = ActiveTurn(
            ownerId: "main",
            turnId: "t_old",
            replyToEntryId: "e1",
            concurrentFork: nil,
            provider: "custom",
            model: "neon",
            startedAt: "2026-12-28T08:00:13Z"
        )
        XCTAssertTrue(isInterleavedReply(turn: olderTargetTurn, in: entries))
        let anchor = quotedReplyAnchor(for: olderTargetTurn, entries: entries)
        XCTAssertEqual(anchor?.entryId, "e1")
        XCTAssertEqual(anchor?.seq, 1)
        XCTAssertEqual(anchor?.snippet, "First prompt")
    }

    // MARK: - Feature 2: Multi-Topic Watch Filter

    @MainActor
    func testMultiTopicWatchFilterAcrossChatStatusPagesAndDesigns() {
        let store = PitchforkStore(settings: AppSettings())
        let topicA = Topic(id: "t_a", title: "Pitchfork Mobile", status: "active", threadIds: ["thr_a"], pageIds: ["pg_a"], designIds: ["dsn_a"])
        let topicB = Topic(id: "t_b", title: "Job search docs", status: "active", threadIds: ["thr_b"], pageIds: ["pg_b"], designIds: ["dsn_b"])
        let topicC = Topic(id: "t_c", title: "Home Server", status: "active", threadIds: ["thr_c"], pageIds: ["pg_c"], designIds: ["dsn_c"])
        store.topics = [topicA, topicB, topicC]

        // 0 topics -> All
        XCTAssertEqual(store.selectedTopicIds, [])
        XCTAssertNil(store.selectedTopicId)
        XCTAssertEqual(store.aboveComposerTray.dockSummary.prefix, "*")
        XCTAssertEqual(store.aboveComposerTray.dockSummary.title, "All")

        // 1 topic -> single-topic zoom keeps selectedTopicId synced
        store.toggleWatchedTopic("t_a")
        XCTAssertEqual(store.selectedTopicIds, ["t_a"])
        XCTAssertEqual(store.selectedTopicId, "t_a")
        XCTAssertEqual(store.aboveComposerTray.dockSummary.prefix, "#")
        XCTAssertEqual(store.aboveComposerTray.dockSummary.title, "Pitchfork Mobile")

        // 2 topics -> selectedTopicId becomes nil so composer never auto-tags the wrong topic
        store.toggleWatchedTopic("t_b")
        XCTAssertEqual(store.selectedTopicIds, ["t_a", "t_b"])
        XCTAssertNil(store.selectedTopicId)
        XCTAssertTrue(store.isMultiTopicScoped)
        XCTAssertEqual(store.aboveComposerTray.dockSummary.prefix, "#")
        XCTAssertEqual(store.aboveComposerTray.dockSummary.title, "Pitchfork Mobile +1")

        // Chat Timeline union filtering
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-28T08:00:00Z", role: "human", text: "Mobile note"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "human", createdAt: "2026-12-28T08:01:00Z", role: "human", text: "Job doc note"),
            LedgerEntry(seq: 3, id: "e3", kind: "message", actor: "human", createdAt: "2026-12-28T08:02:00Z", role: "human", text: "Server note"),
        ]
        let tags: [Int: LedgerTag] = [
            1: LedgerTag(ledgerSeq: 1, topicId: "t_a", threadId: nil, routing: "stay_main", confidence: 1, reason: nil, source: "human", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: ""),
            2: LedgerTag(ledgerSeq: 2, topicId: "t_b", threadId: nil, routing: "stay_main", confidence: 1, reason: nil, source: "human", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: ""),
            3: LedgerTag(ledgerSeq: 3, topicId: "t_c", threadId: nil, routing: "stay_main", confidence: 1, reason: nil, source: "human", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: ""),
        ]
        store.entries = entries
        store.ledgerTags = tags
        XCTAssertEqual(store.timelineItems.map(\.seq), [1, 2])

        // Pages & Designs union filtering
        let pages = [
            PageSummary(id: "pg_a", relPath: "a.md", title: "A", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: nil),
            PageSummary(id: "pg_b", relPath: "b.md", title: "B", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: nil),
            PageSummary(id: "pg_c", relPath: "c.md", title: "C", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: nil),
        ]
        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicIds: [], topics: store.topics).map(\.id), ["pg_a", "pg_b", "pg_c"])
        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicIds: ["t_a"], topics: store.topics).map(\.id), ["pg_a"])
        XCTAssertEqual(TopicScopeFilter.filterPages(pages, topicIds: ["t_a", "t_b"], topics: store.topics).map(\.id), ["pg_a", "pg_b"])

        let designs = [
            DesignSummary(id: "dsn_a", title: "A", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil),
            DesignSummary(id: "dsn_b", title: "B", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil),
            DesignSummary(id: "dsn_c", title: "C", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil),
        ]
        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicIds: [], topics: store.topics).map(\.id), ["dsn_a", "dsn_b", "dsn_c"])
        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicIds: ["t_b"], topics: store.topics).map(\.id), ["dsn_b"])
        XCTAssertEqual(TopicScopeFilter.filterDesigns(designs, topicIds: ["t_a", "t_b"], topics: store.topics).map(\.id), ["dsn_a", "dsn_b"])

        // Toggle off returns to single-topic, clear resets to All
        store.toggleWatchedTopic("t_a")
        XCTAssertEqual(store.selectedTopicIds, ["t_b"])
        XCTAssertEqual(store.selectedTopicId, "t_b")
        store.clearTopicScope()
        XCTAssertEqual(store.selectedTopicIds, [])
        XCTAssertEqual(store.timelineItems.map(\.seq), [1, 2, 3])
    }

    // MARK: - Feature 3: Now / Queue Send Mode Encoding

    func testSendMainMessageEncodesImmediateAndQueueModes() {
        XCTAssertEqual(SendMode.immediate.label, "Now")
        XCTAssertEqual(SendMode.queue.label, "Queue")
        XCTAssertEqual(SendMode.immediate.toggled, .queue)
        XCTAssertEqual(SendMode.queue.toggled, .immediate)

        let defaultBody = FkdClient.sendMainMessageBody(text: "Hello")
        XCTAssertNil(defaultBody["mode"])

        let immediateBody = FkdClient.sendMainMessageBody(text: "Hello", mode: SendMode.immediate.rawValue)
        XCTAssertEqual(immediateBody["mode"] as? String, "immediate")

        let queueBody = FkdClient.sendMainMessageBody(text: "Later", mode: SendMode.queue.rawValue)
        XCTAssertEqual(queueBody["mode"] as? String, "queue")

        let blankModeBody = FkdClient.sendMainMessageBody(text: "Hello", mode: "   ")
        XCTAssertNil(blankModeBody["mode"])
    }

    // MARK: - Feature 4: 1-Tap Dismiss on Needs You Cards

    @MainActor
    func testDismissStatusItemPayloadAndOptimisticRemoval() async {
        let fullPayload = FkdClient.dismissStatusItemBody(
            itemId: "worker:thr_1",
            inboxId: "inb_1",
            approvalId: "apr_1",
            proposalId: "prop_1",
            threadId: "thr_1",
            taskId: "tsk_1"
        )
        XCTAssertEqual(fullPayload["itemId"] as? String, "worker:thr_1")
        XCTAssertEqual(fullPayload["inboxId"] as? String, "inb_1")
        XCTAssertEqual(fullPayload["approvalId"] as? String, "apr_1")
        XCTAssertEqual(fullPayload["proposalId"] as? String, "prop_1")
        XCTAssertEqual(fullPayload["threadId"] as? String, "thr_1")
        XCTAssertEqual(fullPayload["taskId"] as? String, "tsk_1")

        let minimalPayload = FkdClient.dismissStatusItemBody(itemId: "alert:morning", inboxId: "  ")
        XCTAssertEqual(minimalPayload.count, 1)
        XCTAssertEqual(minimalPayload["itemId"] as? String, "alert:morning")

        // Optimistic removal in demo mode clears card from deduplicatedNeedsYou and needsYouCount.
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = true
        let autoItem = StatusBoardItem(
            id: "worker:auto_1",
            section: "needs_you",
            kind: "worker",
            title: "Automation: morning-briefing",
            status: "failed",
            threadId: "thr_auto",
            createdAt: "2026-12-28T07:00:00Z",
            updatedAt: "2026-12-28T07:05:00Z"
        )
        let alertItem = StatusBoardItem(
            id: "alert:check",
            section: "needs_you",
            kind: "alert",
            title: "Disk usage warning",
            status: "pending",
            createdAt: "2026-12-28T07:10:00Z",
            updatedAt: "2026-12-28T07:10:00Z"
        )
        store.statusBoard = StatusBoardResponse(needsYou: [autoItem, alertItem])
        XCTAssertEqual(store.deduplicatedNeedsYou.count, 2)

        let ok = await store.dismissNeedsYouItem(autoItem, canonicalInboxId: nil)
        XCTAssertTrue(ok)
        XCTAssertEqual(store.deduplicatedNeedsYou.map(\.id), ["alert:check"])
        XCTAssertTrue(store.hiddenStatusItemIds.contains("worker:auto_1"))
    }

    // MARK: - Wave 1-3 Tech Debt Fixes

    func testBoundedCacheLRUEvictionCostPredicateAndRemoveAll() {
        var cache = BoundedCache<String, Data>(maxCount: 3, maxCost: 10, costProvider: { $0.count })
        cache.setValue(Data(repeating: 1, count: 4), forKey: "a")
        cache.setValue(Data(repeating: 2, count: 4), forKey: "b")
        XCTAssertEqual(cache.count, 2)
        XCTAssertEqual(cache.totalCost, 8)
        XCTAssertEqual(cache.keys, ["a", "b"])

        // Touching "a" promotes it ahead of "b" so inserting "c" (4 bytes) evicts "b".
        XCTAssertEqual(cache.value(forKey: "a")?.count, 4)
        cache.setValue(Data(repeating: 3, count: 4), forKey: "c")
        XCTAssertNil(cache["b"])
        XCTAssertEqual(cache.keys, ["a", "c"])
        XCTAssertEqual(cache.totalCost, 8)

        // Count cap evicts oldest when under byte cap.
        var countCache = BoundedCache<String, String>(maxCount: 2)
        countCache["dsn_1::s1"] = "one"
        countCache["dsn_1::s2"] = "two"
        countCache["dsn_2::s1"] = "three"
        XCTAssertEqual(countCache.count, 2)
        XCTAssertNil(countCache["dsn_1::s1"])
        XCTAssertEqual(countCache.keys, ["dsn_1::s2", "dsn_2::s1"])

        // Oversized single entry is not stored and clears any prior value for that key.
        cache.setValue(Data(repeating: 9, count: 12), forKey: "a")
        XCTAssertNil(cache["a"])
        XCTAssertEqual(cache.keys, ["c"])
        XCTAssertEqual(cache.totalCost, 4)

        // Predicate eviction removes only matching keys.
        countCache["dsn_1::s3"] = "four"
        let removed = countCache.remove { key, _ in key.hasPrefix("dsn_1::") }
        XCTAssertEqual(removed, 1)
        XCTAssertNil(countCache["dsn_1::s3"])
        XCTAssertNotNil(countCache["dsn_2::s1"])

        // removeAll resets count, keys, and byte cost.
        cache.removeAll()
        XCTAssertTrue(cache.isEmpty)
        XCTAssertEqual(cache.totalCost, 0)
        countCache.removeAll()
        XCTAssertTrue(countCache.isEmpty)
    }

    @MainActor
    func testWikiDesignCacheInvalidationAndClearOfflineCache() async {
        let store = PitchforkStore(settings: AppSettings())
        store.activateDemoMode()

        let rootEntry = WikiTreeEntry(path: "/root.md", title: "Root", summary: "v1", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false)
        let projEntry = WikiTreeEntry(path: "/projects/pitchfork/index.md", title: "Pitchfork", summary: "v1", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true)
        store.wikiEntries = [rootEntry, projEntry]
        store.wikiBodies.removeAll()
        store.wikiBodies.setValue("root v1", forKey: "/root.md")
        store.wikiBodies.setValue("proj v1", forKey: "/projects/pitchfork/index.md")

        // Normal refresh evicts changed/removed entries while preserving unchanged ones.
        let updatedProj = WikiTreeEntry(path: "/projects/pitchfork/index.md", title: "Pitchfork", summary: "v2", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true)
        store.applyWikiTree([rootEntry, updatedProj], forceRefresh: false)
        XCTAssertEqual(store.wikiBodies["/root.md"], "root v1")
        XCTAssertNil(store.wikiBodies["/projects/pitchfork/index.md"])

        // Pull-to-refresh (forceRefresh: true) clears all cached wiki bodies.
        store.applyWikiTree([rootEntry, updatedProj], forceRefresh: true)
        XCTAssertTrue(store.wikiBodies.isEmpty)

        // Design screen HTML invalidation on newer htmlRev and updatedAt.
        let screenV1 = DesignScreen(
            id: "scr_1",
            round: 1,
            title: "Screen 1",
            caption: nil,
            viewport: DesignViewport(width: 390, height: 844, preset: "mobile"),
            version: 1,
            htmlRev: "rev_1",
            position: nil,
            updatedAt: "2026-12-28T08:00:00Z"
        )
        let screenV2 = DesignScreen(
            id: "scr_1",
            round: 1,
            title: "Screen 1",
            caption: nil,
            viewport: DesignViewport(width: 390, height: 844, preset: "mobile"),
            version: 2,
            htmlRev: "rev_2",
            position: nil,
            updatedAt: "2026-12-28T08:05:00Z"
        )
        store.invalidateStaleDesignScreenHTML(designId: "dsn_1", updatedAt: "2026-12-28T08:00:00Z", screens: [screenV1])
        store.designScreenHTMLCache.setValue("<html>v1</html>", forKey: "dsn_1::scr_1")
        XCTAssertEqual(store.designScreenHTMLCache["dsn_1::scr_1"], "<html>v1</html>")

        // Same design updatedAt, newer screen htmlRev -> evicts screen HTML.
        store.invalidateStaleDesignScreenHTML(designId: "dsn_1", updatedAt: "2026-12-28T08:00:00Z", screens: [screenV2])
        XCTAssertNil(store.designScreenHTMLCache["dsn_1::scr_1"])

        // Re-populate and advance design updatedAt -> evicts all cached screens for design.
        store.designScreenHTMLCache.setValue("<html>v2</html>", forKey: "dsn_1::scr_1")
        store.designScreenHTMLCache.setValue("<html>other</html>", forKey: "dsn_2::scr_1")
        store.invalidateStaleDesignScreenHTML(designId: "dsn_1", updatedAt: "2026-12-28T08:10:00Z", screens: [screenV2])
        XCTAssertNil(store.designScreenHTMLCache["dsn_1::scr_1"])
        XCTAssertEqual(store.designScreenHTMLCache["dsn_2::scr_1"], "<html>other</html>")

        // Populate all 5 caches and verify clearOfflineCache clears every one of them.
        store.blobCache.setValue(Data([1, 2, 3]), forKey: "sha_1")
        store.wikiBodies.setValue("cached wiki", forKey: "/root.md")
        store.designScreenHTMLCache.setValue("<html>cached</html>", forKey: "dsn_2::scr_1")
        let dummyThread = DemoFixtures.threads[0]
        store.threadPeekCache.setValue(DemoFixtures.threadDetail(for: dummyThread), forKey: dummyThread.id)
        _ = await store.loadTopicHub(id: DemoFixtures.topicMobile.id)
        store.traceCache[1] = []
        store.decodeErrorCount = 3
        store.consecutiveDecodeErrors = 2
        store.lastDecodeError = "bad frame"

        store.clearOfflineCache()
        XCTAssertTrue(store.blobCache.isEmpty)
        XCTAssertTrue(store.wikiBodies.isEmpty)
        XCTAssertTrue(store.designScreenHTMLCache.isEmpty)
        XCTAssertTrue(store.threadPeekCache.isEmpty)
        XCTAssertTrue(store.topicHubCache.isEmpty)
        XCTAssertTrue(store.traceCache.isEmpty)
        XCTAssertEqual(store.decodeErrorCount, 0)
        XCTAssertEqual(store.consecutiveDecodeErrors, 0)
        XCTAssertNil(store.lastDecodeError)
    }

    @MainActor
    func testFkdStreamClientGenerationTokenRejectsStaleGenerations() {
        let stream = FkdStreamClient()
        let config = FkdClientConfig(baseURL: "http://127.0.0.1:4199", token: "tok_test")
        let client = FkdClient(config: config)

        let initialGen = stream.connectGeneration
        XCTAssertFalse(stream.isCurrentGeneration(initialGen))

        stream.start(client: client)
        let firstGen = stream.connectGeneration
        XCTAssertGreaterThan(firstGen, initialGen)
        XCTAssertTrue(stream.isCurrentGeneration(firstGen))

        // Restarting supersedes the earlier generation immediately.
        stream.start(client: client)
        let secondGen = stream.connectGeneration
        XCTAssertGreaterThan(secondGen, firstGen)
        XCTAssertFalse(stream.isCurrentGeneration(firstGen))
        XCTAssertTrue(stream.isCurrentGeneration(secondGen))

        // Stopping invalidates active generation callbacks.
        stream.stop()
        XCTAssertGreaterThan(stream.connectGeneration, secondGen)
        XCTAssertFalse(stream.isCurrentGeneration(secondGen))
    }

    @MainActor
    func testUnifiedTruncationAndServerEventDecodeDiagnostics() {
        // Unified String.pitchforkTruncated helper
        XCTAssertEqual("  hello   world\nagain  ".pitchforkTruncated(to: 32), "hello world again")
        XCTAssertEqual("short".pitchforkTruncated(to: 10), "short")
        XCTAssertEqual("abcdefghijkl".pitchforkTruncated(to: 6), "abcde…")
        XCTAssertEqual(
            "One two three four five six".pitchforkTruncated(to: 18, wordBoundary: true),
            "One two three…"
        )
        XCTAssertEqual(
            AboveComposerTraySnapshot.truncateLabel("  alpha   beta gamma  ", maxLength: 12),
            MarkdownEntityLookup.truncateTitle("  alpha   beta gamma  ", maxLength: 12)
        )

        // Entity lookup shares MarkdownEntityKind prefix classification.
        let index = ToolEntityIndex(
            threads: ["thr_01TESTTHREAD000000": "Worker A"],
            pages: ["pg_01TESTPAGE00000000": "Spec Doc"],
            designs: ["dsn_01TESTDESIGN00000": "Mobile Flow"],
            topics: ["top_01TESTTOPIC000000": "iOS App"]
        )
        XCTAssertEqual(index.resolve(id: "thr_01TESTTHREAD000000"), .thread(id: "thr_01TESTTHREAD000000", title: "Worker A"))
        XCTAssertEqual(index.resolve(id: "pg_01TESTPAGE00000000"), .page(id: "pg_01TESTPAGE00000000", title: "Spec Doc"))
        XCTAssertEqual(index.resolve(id: "dsn_01TESTDESIGN00000"), .design(id: "dsn_01TESTDESIGN00000", title: "Mobile Flow"))
        XCTAssertEqual(index.resolve(id: "top_01TESTTOPIC000000"), .topic(id: "top_01TESTTOPIC000000", title: "iOS App"))

        // Malformed JSON -> .unknown with non-nil reason
        let badJSON = ServerEvent.decode(from: Data("{broken".utf8))
        guard case .unknown(let badType, let badReason, let badBytes) = badJSON else {
            return XCTFail("Expected .unknown for malformed JSON")
        }
        XCTAssertNil(badType)
        XCTAssertNotNil(badReason)
        XCTAssertEqual(badBytes, 7)

        // Unrecognized future type -> .unknown with nil reason (not counted as decode error)
        let futureEvent = ServerEvent.decode(from: Data(#"{"type":"future_event_v9"}"#.utf8))
        guard case .unknown(let futureType, let futureReason, _) = futureEvent else {
            return XCTFail("Expected .unknown for unrecognized event type")
        }
        XCTAssertEqual(futureType, "future_event_v9")
        XCTAssertNil(futureReason)

        // Known event type with invalid payload -> .unknown with type + reason
        let badPayload = ServerEvent.decode(from: Data(#"{"type":"ledger_entry","entry":{"seq":"wrong"}}"#.utf8))
        guard case .unknown(let payloadType, let payloadReason, _) = badPayload else {
            return XCTFail("Expected .unknown for invalid ledger_entry payload")
        }
        XCTAssertEqual(payloadType, "ledger_entry")
        XCTAssertNotNil(payloadReason)

        // Store tracks decode errors, ignores future unknown types, and resets consecutive counter on valid events.
        let store = PitchforkStore(settings: AppSettings())
        store.handle(futureEvent)
        XCTAssertEqual(store.decodeErrorCount, 0)
        XCTAssertEqual(store.consecutiveDecodeErrors, 0)

        for _ in 0..<4 {
            store.handle(badJSON)
        }
        XCTAssertEqual(store.decodeErrorCount, 4)
        XCTAssertEqual(store.consecutiveDecodeErrors, 4)
        XCTAssertNil(store.toastMessage)

        store.handle(badPayload)
        XCTAssertEqual(store.decodeErrorCount, 5)
        XCTAssertEqual(store.consecutiveDecodeErrors, 5)
        XCTAssertNotNil(store.lastDecodeError)
        XCTAssertEqual(store.toastMessage, "Stream decode errors — check daemon version")

        store.handle(.pagesUpdated)
        XCTAssertEqual(store.consecutiveDecodeErrors, 0)
        XCTAssertEqual(store.decodeErrorCount, 5)
    }

    // MARK: - Agent Feed / Timeline






    // MARK: - Inline ::page / ::design Directives & Closed Topic Resolution

    @MainActor
    func testInlinePageDirectiveInProseRendersClickablePillWithTitle() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let pageId = "pg_01MAYGMDFENZFG17KQD2X9R0X3"
        let topicId = "top_01MAYGBJRGCW1A3C7CNVCM09XK"
        let title = "Blood Kaizen & Ratchet-Diff — Audit & Pitchfork Port"
        let lookup = MarkdownEntityLookup(
            topics: [topicId: "Blood Kaizen Audit"]
        )

        let sentence = "published in ::page{id=\"\(pageId)\" title=\"\(title)\"} (\(topicId) closed as done)"
        let blocks = cache.blocks(for: sentence, fontSize: 15, paletteSignature: "dark", entities: lookup)
        XCTAssertEqual(blocks.count, 1)

        guard case .paragraph(_, let attr?) = blocks[0].kind else {
            return XCTFail("Expected paragraph block")
        }
        let plain = String(attr.characters)
        XCTAssertFalse(plain.contains("::page{"), "Raw ::page{ leaked into rendered paragraph: \(plain)")
        XCTAssertFalse(plain.contains(pageId), "Raw page ID leaked into rendered paragraph: \(plain)")
        XCTAssertFalse(plain.contains(topicId), "Raw topic ID leaked into rendered paragraph: \(plain)")

        let expectedTitle = MarkdownEntityLookup.truncateTitle(title, maxLength: MarkdownEntityLookup.maxTitleLength)
        XCTAssertTrue(plain.contains("◫ \(expectedTitle)"), "Missing document glyph + explicit title in: \(plain)")
        XCTAssertTrue(plain.contains("# Blood Kaizen Audit"), "Missing resolved closed topic pill in: \(plain)")

        let pageRun = attr.runs.first { $0.link?.absoluteString == "pitchfork-entity://page/\(pageId)" }
        XCTAssertNotNil(pageRun, "Expected pitchfork-entity://page link run")
        XCTAssertEqual(pageRun?.foregroundColor, PitchforkPalette.dark.accent)
        XCTAssertEqual(pageRun?.backgroundColor, PitchforkPalette.dark.accentSoft)
        XCTAssertNotEqual(pageRun?.underlineStyle, .single)

        let topicRun = attr.runs.first { $0.link?.absoluteString == "pitchfork-entity://topic/\(topicId)" }
        XCTAssertNotNil(topicRun, "Expected pitchfork-entity://topic link run")

        // Fallback to lookup title when directive omits explicit title, then short ID fallback.
        let noTitleDoc = "See ::page{id=\"\(pageId)\"} now."
        let withLookup = cache.blocks(
            for: noTitleDoc,
            fontSize: 15,
            paletteSignature: "dark",
            entities: MarkdownEntityLookup(pages: [pageId: "Lookup Page"])
        )
        if case .paragraph(_, let a1?) = withLookup[0].kind {
            XCTAssertTrue(String(a1.characters).contains("◫ Lookup Page"))
            XCTAssertNotNil(a1.runs.first { $0.link?.absoluteString == "pitchfork-entity://page/\(pageId)" })
        } else {
            XCTFail("Expected paragraph for lookup fallback")
        }

        let noTitleUnresolved = cache.blocks(for: noTitleDoc, fontSize: 15, paletteSignature: "dark", entities: .empty)
        if case .paragraph(_, let a2?) = noTitleUnresolved[0].kind {
            XCTAssertTrue(String(a2.characters).contains("Page · 01MA…R0X3"))
        } else {
            XCTFail("Expected paragraph for short-ID fallback")
        }

        // Markdown special chars inside explicit title remain literal and intact.
        let special = "Read ::page{id=\"pg_spec\" title=\"my_doc *v2* (draft)\"} carefully."
        let specialBlocks = cache.blocks(for: special, fontSize: 15, paletteSignature: "light")
        if case .paragraph(_, let a3?) = specialBlocks[0].kind {
            let p = String(a3.characters)
            XCTAssertFalse(p.contains("::page{"))
            XCTAssertTrue(p.contains("◫ my_doc *v2* (draft)"), "Got: \(p)")
            XCTAssertNotNil(a3.runs.first { $0.link?.absoluteString == "pitchfork-entity://page/pg_spec" })
        } else {
            XCTFail("Expected paragraph for special title")
        }
    }

    @MainActor
    func testInlineDesignAndStandaloneCardCoexistAcrossContainers() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let doc = """
        # Update for ::page{id="pg_hdr" title="Header Spec"}

        Compare ::design{id="dsn_inline" screen="scr_2" title="Checkout v2"} with the card below:

        - Item with ::page{id="pg_list" title="List Note"} and ::design{id="dsn_list" title="Row Mock"}

        > Quoted ::design{id="dsn_quote" title="Quote Mock"} reference

        | Artifact | Link |
        | --- | --- |
        | Spec | ::page{id="pg_cell" title="Cell Spec"} |

        ::page{id="pg_card" title="Standalone Card"}

        ::design{id="dsn_card" screen="scr_9" title="Standalone Embed"}
        """

        let blocks = cache.blocks(for: doc, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 7)

        if case .heading(_, _, let attr?) = blocks[0].kind {
            XCTAssertTrue(String(attr.characters).contains("◫ Header Spec"))
            XCTAssertNotNil(attr.runs.first { $0.link?.absoluteString == "pitchfork-entity://page/pg_hdr" })
        } else {
            XCTFail("Expected heading block at index 0")
        }

        if case .paragraph(_, let attr?) = blocks[1].kind {
            let plain = String(attr.characters)
            XCTAssertFalse(plain.contains("::design{"))
            XCTAssertTrue(plain.contains("▦ Checkout v2"))
            XCTAssertNotNil(attr.runs.first { $0.link?.absoluteString == "pitchfork-entity://design/dsn_inline" })
        } else {
            XCTFail("Expected paragraph block at index 1")
        }

        if case .list(let items) = blocks[2].kind, let attr = items.first?.attributed {
            let plain = String(attr.characters)
            XCTAssertTrue(plain.contains("◫ List Note"))
            XCTAssertTrue(plain.contains("▦ Row Mock"))
            XCTAssertEqual(
                attr.runs.compactMap { $0.link?.absoluteString },
                ["pitchfork-entity://page/pg_list", "pitchfork-entity://design/dsn_list"]
            )
        } else {
            XCTFail("Expected list block at index 2")
        }

        if case .blockquote(_, let attr?) = blocks[3].kind {
            XCTAssertTrue(String(attr.characters).contains("▦ Quote Mock"))
            XCTAssertNotNil(attr.runs.first { $0.link?.absoluteString == "pitchfork-entity://design/dsn_quote" })
        } else {
            XCTFail("Expected blockquote block at index 3")
        }

        if case .table(let table) = blocks[4].kind, let cellAttr = table.rows.first?.last?.attributed {
            XCTAssertTrue(String(cellAttr.characters).contains("◫ Cell Spec"))
            XCTAssertNotNil(cellAttr.runs.first { $0.link?.absoluteString == "pitchfork-entity://page/pg_cell" })
        } else {
            XCTFail("Expected table block at index 4")
        }

        guard case .pageRef(let cardPageId, let cardPageTitle, _) = blocks[5].kind else {
            return XCTFail("Expected standalone .pageRef card at index 5")
        }
        XCTAssertEqual(cardPageId, "pg_card")
        XCTAssertEqual(cardPageTitle, "Standalone Card")

        guard case .designEmbed(let designCard) = blocks[6].kind else {
            return XCTFail("Expected standalone .designEmbed card at index 6")
        }
        XCTAssertEqual(designCard.id, "dsn_card")
        XCTAssertEqual(designCard.screen, "scr_9")
    }

    @MainActor
    func testInlineDirectivesIgnoreCodeSpansAndFences() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let doc = """
        Syntax example: `::page{id="pg_1"}` and `` `::design{id="dsn_1" title="Nope"}` `` stay literal.

        ```markdown
        Inline ::page{id="pg_fence" title="Fenced"} stays untouched.
        Inline ::design{id="dsn_fence" title="Fenced Design"} stays untouched.
        ```
        """

        let blocks = cache.blocks(for: doc, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 2)

        if case .paragraph(_, let attr?) = blocks[0].kind {
            let plain = String(attr.characters)
            XCTAssertTrue(plain.contains("::page{id=\"pg_1\"}"), "Got: \(plain)")
            XCTAssertTrue(plain.contains("::design{id=\"dsn_1\" title=\"Nope\"}"), "Got: \(plain)")
            XCTAssertTrue(attr.runs.compactMap(\.link).isEmpty)
        } else {
            XCTFail("Expected paragraph block")
        }

        if case .code(_, let codeText, _) = blocks[1].kind {
            XCTAssertTrue(codeText.contains("::page{id=\"pg_fence\" title=\"Fenced\"}"))
            XCTAssertTrue(codeText.contains("::design{id=\"dsn_fence\" title=\"Fenced Design\"}"))
        } else {
            XCTFail("Expected fenced code block")
        }
    }

    func testInlineDirectiveStreamingStripAndPlainText() {
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "published in ::page{id=\"pg_"),
            "published in"
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "see ::design{id=\"dsn_1\" tit"),
            "see"
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "published in ::pag"),
            "published in"
        )
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "completed ::page{id=\"pg_1\" title=\"Spec\"} done"),
            "completed ::page{id=\"pg_1\" title=\"Spec\"} done"
        )
        let backtickedStream = "use `::page{id=\"pg_"
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: backtickedStream),
            backtickedStream
        )

        // Plain-text strip expands inline ::page / ::design titles cleanly.
        let inlineLine = "published in ::page{id=\"pg_1\" title=\"Blood Kaizen Audit\"} and ::design{id=\"dsn_1\" title=\"Hero Mock\"} (done)"
        XCTAssertEqual(
            PitchforkMarkdownPlainText.strip(inlineLine),
            "published in Blood Kaizen Audit and Hero Mock (done)"
        )
        let standalonePageLine = "Intro\n::page{id=\"pg_2\" title=\"Hidden Standalone\"}\nOutro"
        XCTAssertEqual(PitchforkMarkdownPlainText.strip(standalonePageLine), "Intro Outro")
    }

    @MainActor
    func testInlineDirectiveCacheInvalidationWithoutExplicitTitle() {
        let cache = MarkdownRenderCache(countLimit: 100)
        let markdown = "Ref ::page{id=\"pg_short\"}"
        let b1 = cache.blocks(
            for: markdown,
            fontSize: 15,
            paletteSignature: "dark",
            entities: MarkdownEntityLookup(pages: ["pg_short": "Old Title"])
        )
        let b2 = cache.blocks(
            for: markdown,
            fontSize: 15,
            paletteSignature: "dark",
            entities: MarkdownEntityLookup(pages: ["pg_short": "New Title"])
        )
        XCTAssertEqual(cache.parseCount, 2)
        if case .paragraph(_, let a1?) = b1[0].kind, case .paragraph(_, let a2?) = b2[0].kind {
            XCTAssertTrue(String(a1.characters).contains("◫ Old Title"))
            XCTAssertTrue(String(a2.characters).contains("◫ New Title"))
        } else {
            XCTFail("Expected paragraph blocks")
        }
    }

    @MainActor
    func testClosedTopicsAndRecentThreadsResolveInEntityLookup() {
        let doneTopicId = "top_01MAYGBJRGCW1A3C7CNVCM09XK"
        let parkedTopicId = "top_01MAYGBJRGCW1A3C7CNVCM09XL"
        let openTopicId = "top_01MAYGBJRGCW1A3C7CNVCM09XM"
        let landedThreadId = "thr_01MAYAXHHZD056G4F1EX9BTA4F"

        let existing: [Topic] = [
            Topic(id: doneTopicId, title: "Blood Kaizen Audit", status: "done"),
            Topic(id: parkedTopicId, title: "Deferred Idea", status: "parked"),
            Topic(id: openTopicId, title: "Old Open Title", status: "active"),
        ]
        let incomingBoardTopics: [Topic] = [
            Topic(id: openTopicId, title: "Fresh Open Title", status: "active"),
        ]

        let merged = PitchforkStore.mergeTopicsPreservingClosed(incoming: incomingBoardTopics, existing: existing)
        XCTAssertEqual(merged.count, 3)

        let store = PitchforkStore(settings: AppSettings())
        store.topics = merged
        store.statusBoard = StatusBoardResponse(
            recentlyDone: [
                StatusBoardItem(
                    id: "thread:\(landedThreadId)",
                    section: "recently_done",
                    kind: "thread",
                    title: "Landed Worker Summary",
                    status: "landed",
                    topicId: doneTopicId,
                    topicTitle: "Blood Kaizen Audit",
                    threadId: landedThreadId,
                    createdAt: "2026-12-28T09:00:00Z",
                    updatedAt: "2026-12-28T09:05:00Z"
                )
            ]
        )

        let lookup = store.markdownEntityLookup
        XCTAssertEqual(lookup.resolvedTitle(kind: .topic, id: doneTopicId), "Blood Kaizen Audit")
        XCTAssertEqual(lookup.resolvedTitle(kind: .topic, id: parkedTopicId), "Deferred Idea")
        XCTAssertEqual(lookup.resolvedTitle(kind: .topic, id: openTopicId), "Fresh Open Title")
        XCTAssertEqual(lookup.resolvedTitle(kind: .thread, id: landedThreadId), "Landed Worker Summary")
    }

    // MARK: - Feed Read State (Google Reader style)






    // MARK: - Conversational Chat Declutter

    func testPinnedNextChoicesExtractsLatestUnansweredAndClearsOnReply() {
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "main", createdAt: "2026-12-28T10:00:00Z", role: "assistant", text: "Pick one.\n::next{reply=\"Option A|Option B\"}"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "human", createdAt: "2026-12-28T10:01:00Z", role: "human", text: "Option A"),
            LedgerEntry(seq: 3, id: "e3", kind: "message", actor: "main", createdAt: "2026-12-28T10:02:00Z", role: "assistant", text: "Approve deploy?\n::next{reply=\"Ship it|Hold\" do=\"Run smoke check\" btw=\"Kept compact pill -> Expand full bar\"}"),
            LedgerEntry(seq: 4, id: "e4", kind: "message", actor: "main", createdAt: "2026-12-28T10:03:00Z", role: "assistant", text: "Background worker finished cleanly."),
        ]
        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])

        // Latest unanswered decision survives a subsequent prose-only assistant update.
        let pinned = PinnedNextChoices.active(in: items)
        XCTAssertEqual(pinned?.sourceEntryId, "e3")
        XCTAssertEqual(pinned?.sourceSeq, 3)
        XCTAssertEqual(pinned?.reply, ["Ship it", "Hold"])
        XCTAssertEqual(pinned?.ask, ["Run smoke check"])
        XCTAssertEqual(PinnedNextChoices.latestUnansweredBtwEntryId(in: items), "e3")

        // Dismissing the active decision clears the slot rather than reviving e1.
        XCTAssertNil(PinnedNextChoices.active(in: items, dismissedEntryIds: ["e3"]))

        // A newer decision supersedes e3.
        let withNewer = items + TimelineItem.build(from: [
            LedgerEntry(seq: 5, id: "e5", kind: "message", actor: "main", createdAt: "2026-12-28T10:04:00Z", role: "assistant", text: "Confirm tag?\n::next{reply=\"Yes|No\"}")
        ], threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(PinnedNextChoices.active(in: withNewer)?.sourceEntryId, "e5")
        XCTAssertEqual(PinnedNextChoices.active(in: withNewer)?.reply, ["Yes", "No"])

        // Once the user replies, pinned choices and btw notes clear completely.
        let answered = withNewer + TimelineItem.build(from: [
            LedgerEntry(seq: 6, id: "e6", kind: "message", actor: "human", createdAt: "2026-12-28T10:05:00Z", role: "human", text: "Yes")
        ], threads: [:], topics: [], ledgerTags: [:])
        XCTAssertNil(PinnedNextChoices.active(in: answered))
        XCTAssertNil(PinnedNextChoices.latestUnansweredBtwEntryId(in: answered))
    }

    func testTimelineMergesForkAndLandIntoSingleWorkerEntryPerThreadId() {
        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "human", createdAt: "2026-12-28T10:20:00Z", role: "human", text: "Fix button size"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_fork", actor: "main", createdAt: "2026-12-28T10:21:00Z", threadId: "thr_fix", title: "Enlarge Feed buttons", goal: "Make tap targets 44pt"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: "2026-12-28T10:21:30Z", threadId: "thr_drop", title: "Old spike", goal: "Try alternate layout"),
            LedgerEntry(seq: 4, id: "e4", kind: "thread_land", actor: "main", createdAt: "2026-12-28T10:25:00Z", threadId: "thr_fix", summary: "Merged and verified."),
            LedgerEntry(seq: 5, id: "e5", kind: "thread_discard", actor: "main", createdAt: "2026-12-28T10:26:00Z", threadId: "thr_drop", reason: "No longer needed."),
            LedgerEntry(seq: 6, id: "e6", kind: "thread_land", actor: "main", createdAt: "2026-12-28T10:27:00Z", threadId: "thr_orphan", summary: "Fork was outside window."),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        // 1 user + 1 activityGroup containing merged fix + merged drop + standalone orphan land.
        XCTAssertEqual(items.count, 2)
        XCTAssertEqual(items[0].seq, 1)
        XCTAssertEqual(items[1].kind, .activityGroup)
        let grouped = items[1].activityEntries
        XCTAssertEqual(grouped.count, 3)
        XCTAssertEqual(grouped.map(\.seq), [2, 3, 6])

        let fix = grouped[0]
        XCTAssertEqual(fix.workerEventKind, .threadLand)
        XCTAssertEqual(fix.threadId, "thr_fix")
        XCTAssertEqual(fix.title, "Enlarge Feed buttons")
        XCTAssertEqual(fix.threadGoal, "Make tap targets 44pt")
        XCTAssertEqual(fix.detail, "Merged and verified.")
        XCTAssertEqual(fix.at, "2026-12-28T10:25:00Z")

        let drop = grouped[1]
        XCTAssertEqual(drop.workerEventKind, .threadDiscard)
        XCTAssertEqual(drop.threadId, "thr_drop")
        XCTAssertEqual(drop.title, "Old spike")
        XCTAssertEqual(drop.detail, "No longer needed.")

        // Orphan land whose fork is outside the loaded window is preserved.
        XCTAssertEqual(grouped[2].workerEventKind, .threadLand)
        XCTAssertEqual(grouped[2].threadId, "thr_orphan")
    }

    func testSettledToolTombstoneRowsAreHidden() {
        let entry = LedgerEntry(
            seq: 10,
            id: "e10",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-28T10:30:00Z",
            role: "assistant",
            text: "Done.",
            toolCalls: [CompactToolCall(name: "thread_land", label: "Landed", ok: true, durationMs: 120)],
            traceRef: "trace_10"
        )
        let items = TimelineItem.build(from: [entry], threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 1)
        XCTAssertFalse(ChatTimelineDeclutter.shouldShowToolTombstone(for: items[0]))
    }

    func testAboveComposerTrayHidesWhenIdleAndExcludesReadyToLandAndTasksFromRunningCount() {
        let boardRunning = [
            StatusBoardItem(
                id: "thread:thr_ready",
                section: "running",
                kind: "worker",
                title: "Awaiting supervisor land",
                status: "ready_to_land",
                threadId: "thr_ready",
                createdAt: "2026-12-28T10:00:00.000Z",
                updatedAt: "2026-12-28T10:05:00.000Z"
            ),
            StatusBoardItem(
                id: "task:tsk_1",
                section: "running",
                kind: "task",
                title: "Backlog task",
                status: "in_progress",
                taskId: "tsk_1",
                createdAt: "2026-12-28T09:00:00.000Z",
                updatedAt: "2026-12-28T09:30:00.000Z"
            ),
        ]
        let threads = [
            ThreadSummary(
                id: "thr_ready",
                title: "Awaiting supervisor land",
                role: "worker",
                status: "ready_to_land",
                interactive: false,
                createdAt: "2026-12-28T10:00:00.000Z",
                updatedAt: "2026-12-28T10:05:00.000Z"
            ),
        ]

        let snapshot = AboveComposerTraySnapshot.build(
            threads: threads,
            needsYouCount: 2,
            topics: [],
            activeTopicId: nil,
            runningItems: boardRunning
        )
        XCTAssertEqual(snapshot.scopedRunningCount, 0)
        XCTAssertNil(snapshot.dockSummary.runningLabel)
        XCTAssertFalse(snapshot.dockSummary.shouldShowDock)
        XCTAssertFalse(snapshot.dockSummary.formattedText.contains("need you"))

        // Even a stale `active` board item is suppressed if threadsById already marks it landed.
        let staleBoard = [
            StatusBoardItem(
                id: "thread:thr_done",
                section: "running",
                kind: "worker",
                title: "Already landed",
                status: "active",
                threadId: "thr_done",
                createdAt: "2026-12-28T10:00:00.000Z",
                updatedAt: "2026-12-28T10:05:00.000Z"
            ),
        ]
        let settledThreads = [
            ThreadSummary(
                id: "thr_done",
                title: "Already landed",
                role: "worker",
                status: "landed",
                interactive: false,
                createdAt: "2026-12-28T10:00:00.000Z",
                updatedAt: "2026-12-28T10:10:00.000Z"
            ),
        ]
        let staleSnapshot = AboveComposerTraySnapshot.build(
            threads: settledThreads,
            needsYouCount: 0,
            topics: [],
            runningItems: staleBoard
        )
        XCTAssertEqual(staleSnapshot.scopedRunningCount, 0)
        XCTAssertFalse(staleSnapshot.dockSummary.shouldShowDock)
    }

    func testChatTimeSeparatorShowsOnlyOnRealGaps() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        XCTAssertTrue(ChatTimelineDeclutter.shouldShowTimeSeparator(previousAt: nil, currentAt: "2026-12-28T10:00:00Z", calendar: cal))
        XCTAssertFalse(ChatTimelineDeclutter.shouldShowTimeSeparator(previousAt: "2026-12-28T10:00:00Z", currentAt: "2026-12-28T10:05:00Z", calendar: cal))
        XCTAssertTrue(ChatTimelineDeclutter.shouldShowTimeSeparator(previousAt: "2026-12-28T10:00:00Z", currentAt: "2026-12-28T10:16:00Z", calendar: cal))
        XCTAssertTrue(ChatTimelineDeclutter.shouldShowTimeSeparator(previousAt: "2026-12-27T23:55:00Z", currentAt: "2026-12-28T00:02:00Z", calendar: cal))
    }

    @MainActor
    func testDuplicateKeysDoNotTrapAcrossHardenedLookups() async {
        // 1. TimelineItem.filterByTopics with duplicate entryId
        let items = [
            TimelineItem(
                key: "e-1",
                seq: 1,
                entryId: "ent_dup",
                kind: .user,
                text: "Old",
                at: "2026-12-29T10:00:00Z",
                timeLabel: "10:00",
                provider: nil,
                model: nil,
                toolCalls: [],
                traceRef: nil,
                attachmentBlobs: [],
                threadId: nil,
                threadTitle: nil,
                threadGoal: nil,
                approvalId: nil,
                approvalStatus: nil,
                wikiPaths: [],
                replyToEntryId: nil,
                replyToSeq: nil,
                replyPreview: nil,
                topicId: "top_1",
                topicTitle: "Topic 1",
                showTopicPill: false,
                tag: nil
            ),
            TimelineItem(
                key: "e-2",
                seq: 2,
                entryId: "ent_dup",
                kind: .assistant,
                text: "Latest",
                at: "2026-12-29T10:01:00Z",
                timeLabel: "10:01",
                provider: nil,
                model: nil,
                toolCalls: [],
                traceRef: nil,
                attachmentBlobs: [],
                threadId: nil,
                threadTitle: nil,
                threadGoal: nil,
                approvalId: nil,
                approvalStatus: nil,
                wikiPaths: [],
                replyToEntryId: "ent_dup",
                replyToSeq: 1,
                replyPreview: nil,
                topicId: "top_1",
                topicTitle: "Topic 1",
                showTopicPill: false,
                tag: nil
            ),
        ]
        let filtered = TimelineItem.filterByTopics(items, topicIds: ["top_1"])
        XCTAssertEqual(filtered.count, 2)

        // 2. Duplicate topic IDs in StatusTopicGroup
        let dupTopics = [
            Topic(id: "top_1", title: "Old Title", status: "active", updatedAt: "2026-12-29T10:00:00Z"),
            Topic(id: "top_1", title: "New Title", status: "active", updatedAt: "2026-12-29T10:01:00Z"),
        ]
        let statusItems = [
            StatusBoardItem(
                id: "item:1",
                section: "needsYou",
                kind: "worker",
                title: "Check",
                status: "waiting_approval",
                topicId: "top_1",
                createdAt: "2026-12-29T10:00:00Z",
                updatedAt: "2026-12-29T10:00:00Z"
            ),
        ]
        let groups = StatusTopicGroup.groupByTopic(statusItems, topics: dupTopics, showHeaders: true)
        XCTAssertEqual(groups.first?.topicTitle, "New Title")


        // 3. Duplicate thread IDs in AboveComposerTraySnapshot.build
        let dupThreads = [
            ThreadSummary(id: "thr_dup", title: "Old", role: "worker", status: "active", interactive: false, createdAt: "2026-12-29T10:00:00Z", updatedAt: "2026-12-29T10:00:00Z"),
            ThreadSummary(id: "thr_dup", title: "Landed", role: "worker", status: "landed", interactive: false, createdAt: "2026-12-29T10:00:00Z", updatedAt: "2026-12-29T10:02:00Z"),
        ]
        let boardRunning = [
            StatusBoardItem(
                id: "thread:thr_dup",
                section: "running",
                kind: "worker",
                title: "Old",
                status: "active",
                threadId: "thr_dup",
                createdAt: "2026-12-29T10:00:00Z",
                updatedAt: "2026-12-29T10:00:00Z"
            ),
        ]
        let tray = AboveComposerTraySnapshot.build(threads: dupThreads, needsYouCount: 0, topics: dupTopics, runningItems: boardRunning)
        XCTAssertEqual(tray.scopedRunningCount, 0)

        // 4. Duplicate wiki paths in applyWikiTree and duplicate queued IDs in reorderQueue
        let suite = "pitchfork.tests.dupkeys.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        store.activateDemoMode()
        store.wikiEntries = [
            WikiTreeEntry(path: "/dup.md", title: "Old", summary: "", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
            WikiTreeEntry(path: "/dup.md", title: "Older", summary: "", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        ]
        store.applyWikiTree([
            WikiTreeEntry(path: "/dup.md", title: "New", summary: "", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
            WikiTreeEntry(path: "/dup.md", title: "Newest", summary: "", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        ])
        XCTAssertEqual(store.wikiEntries.count, 2)

        store.queuedMain = [
            QueuedMessageItem(id: "q_dup", text: "First", createdAt: "2026-12-29T10:00:00Z"),
            QueuedMessageItem(id: "q_dup", text: "Second", createdAt: "2026-12-29T10:01:00Z"),
        ]
        await store.reorderQueue(orderedIds: ["q_dup"])
        XCTAssertEqual(store.queuedMain.count, 1)
        XCTAssertEqual(store.queuedMain.first?.text, "Second")
    }

    func testReflectionFormatterFormatsTargetsAndStripsDanglingNoteRefs() {
        let json = """
        {"outcome":"recommendations","summary":"One wiki diff proposed. Autonomy unchanged; see note 2.","recommendations":[{"target":"/domains/design/anti-slop.md","action":"patch Rules","draft_rules":["- Keep Inbox items readable."],"why":"Repeated correction.","sources":["ledger:ent_01TEST"]},{"note":"Autonomy upgrade not recommended","target":"none","action":"noop","why":"Single session.","sources":[]}],"skipped":["#12 routine check"]}
        """
        let md = ReflectionFormatter.formatMarkdown(json)
        XCTAssertNotNil(md)
        XCTAssertTrue(md!.contains("/domains/design/anti-slop.md"))
        XCTAssertTrue(md!.contains("Keep Inbox items readable."))
        XCTAssertTrue(md!.contains("Autonomy upgrade not recommended"))
        XCTAssertTrue(md!.contains("Skipped"))
        XCTAssertFalse(md!.contains("{\"outcome\":"))

        let summary = ReflectionFormatter.formatSummary(json)
        XCTAssertNotNil(summary)
        XCTAssertFalse(summary!.localizedCaseInsensitiveContains("see note 2"))

        XCTAssertNil(ReflectionFormatter.formatMarkdown("Regular assistant message."))
        XCTAssertEqual(ReflectionFormatter.formatMarkdown("{\"outcome\":\"noop\"}"), "No wiki updates needed.")
    }

    @MainActor
    func testVisualDirectiveRenderingPlainTextAndStreamingScrub() {
        let hashA = "sha256:" + String(repeating: "a", count: 64)
        let hashB = "sha256:" + String(repeating: "b", count: 64)
        let hashC = "sha256:" + String(repeating: "c", count: 64)

        let compareLine = #"::visual{before="\#(hashA)" after="\#(hashB)" beforeLabel="Old" afterLabel="New" title="Theme {v2}" caption="Raised contrast"}"#
        let parsedCompare = VisualDirective.parseLine(compareLine)
        XCTAssertEqual(parsedCompare?.mode, .compare)
        XCTAssertEqual(parsedCompare?.title, "Theme {v2}")
        XCTAssertEqual(parsedCompare?.beforeLabel, "Old")
        XCTAssertEqual(parsedCompare?.afterLabel, "New")
        XCTAssertEqual(parsedCompare?.displayText, "Visual: Theme {v2} (Old / New)")
        XCTAssertEqual(VisualDirectiveSummary.parseLine(compareLine)?.displayText, "Visual: Theme {v2} (Old / New)")

        // Gallery mode with labels and 1-item promotion to single
        let galleryLine = #"::visual{blobs="\#(hashA)|\#(hashB)|\#(hashC)" labels="Dark|Light|Portrait" title="Sweep" alt="Fallback alt"}"#
        let parsedGallery = VisualDirective.parseLine(galleryLine)
        XCTAssertEqual(parsedGallery?.mode, .gallery)
        XCTAssertEqual(parsedGallery?.items.count, 3)
        XCTAssertEqual(parsedGallery?.items.map(\.displayLabel), ["Dark", "Light", "Portrait"])
        XCTAssertEqual(parsedGallery?.alt, "Fallback alt")

        let singleBlobGallery = #"::visual{blobs="\#(hashA)" labels="Only"}"#
        let promotedSingle = VisualDirective.parseLine(singleBlobGallery)
        XCTAssertEqual(promotedSingle?.mode, .single)
        XCTAssertEqual(promotedSingle?.blob, hashA)
        XCTAssertEqual(promotedSingle?.label, "Only")

        // Strict ASCII-byte sha256 validation rejects short, non-hex, and multi-scalar emoji digits (e.g. 1️⃣)
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="sha256:1234"}"#))
        XCTAssertNil(VisualDirective.parseLine(#"::visual{before="\#(hashA)" after="sha256:nothex"}"#))
        let keycapHash = "sha256:" + String(repeating: "a", count: 63) + "1\u{FE0F}\u{20E3}"
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(keycapHash)"}"#))
        let upperHash = "sha256:" + String(repeating: "A", count: 64)
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(upperHash)"}"#))

        // MarkdownCache now emits native .visualEmbed block without leaking raw directive or hash in plain text
        let blocks = MarkdownRenderCache.shared.blocks(for: compareLine, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 1)
        guard case .visualEmbed(let blockDirective) = blocks[0].kind else {
            return XCTFail("Expected .visualEmbed block, got \(blocks[0].kind)")
        }
        XCTAssertEqual(blockDirective.mode, .compare)
        XCTAssertEqual(blockDirective.caption, "Raised contrast")
        XCTAssertEqual(blockDirective.displayText, "Visual: Theme {v2} (Old / New)")
        let plainBlock = PitchforkMarkdownPlainText.strip(compareLine)
        XCTAssertTrue(plainBlock.contains("Visual: Theme {v2} (Old / New)"))
        XCTAssertFalse(plainBlock.contains("::visual{"))
        XCTAssertFalse(plainBlock.contains("sha256:"))

        let inlineMd = #"See ::visual{blob="\#(hashA)" title="Header \"fix\""} now."#
        let extracted = InlineDirectives.extract(from: inlineMd)
        XCTAssertTrue(extracted.hasDirectives)
        let plain = InlineDirectives.stripForPlainText(inlineMd)
        XCTAssertTrue(plain.contains("Visual: Header \"fix\""))
        XCTAssertFalse(plain.contains("sha256:"))

        // Streaming scrubs incomplete trailing ::visual{... and bare ::visual without touching completed prose.
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Ready.\n::visual{blob=\"sha256:abc"),
            "Ready."
        )
        XCTAssertEqual(
            InlineDirectives.stripIncompleteTrailing(from: "Look ::visual{title=\"unclosed"),
            "Look"
        )
        XCTAssertEqual(
            InlineDirectives.stripIncompleteTrailing(from: "Look `::visual{title=\"code"),
            "Look `::visual{title=\"code"
        )
    }

    @MainActor
    func testVisualPinHelpersAndComposerPillsParity() {
        let hashA = "sha256:" + String(repeating: "a", count: 64)
        let res1 = VisualPinHelpers.addPin(to: [], blobHash: hashA, xPct: 120, yPct: -5, note: "Top right edge", viewLabel: "After", id: "p1")
        XCTAssertEqual(res1.created.xPct, 100)
        XCTAssertEqual(res1.created.yPct, 0)
        let res2 = VisualPinHelpers.addPin(to: res1.pins, blobHash: hashA, xPct: 50, yPct: 50, note: "Center spot", viewLabel: "Before", id: "p2")
        XCTAssertEqual(res2.pins.count, 2)
        let updated = VisualPinHelpers.updateNote(in: res2.pins, pinId: "p1", note: "Updated note")
        XCTAssertEqual(updated[0].note, "Updated note")
        let removed = VisualPinHelpers.removePin(from: updated, pinId: "p1")
        XCTAssertEqual(removed.count, 1)
        XCTAssertEqual(removed[0].index, 1)

        let pills = VisualPinHelpers.buildComposerPills(from: removed, visualTitle: "Chat clutter pass", entryId: "e_3113", seq: 3113)
        XCTAssertEqual(pills.count, 1)
        XCTAssertTrue(pills[0].isVisualPin)
        XCTAssertEqual(pills[0].snippet, "Pin #1 · Before: Center spot (50%, 50% center, Chat clutter pass)")

        // Aspect-fitted rect maps image strictly inside container (letterboxed height)
        let fit = VisualPinHelpers.aspectFittedRect(imageSize: CGSize(width: 200, height: 100), in: CGSize(width: 400, height: 400))
        XCTAssertEqual(fit.width, 400, accuracy: 0.01)
        XCTAssertEqual(fit.height, 200, accuracy: 0.01)
        XCTAssertEqual(fit.minY, 100, accuracy: 0.01)

        // Emoji parser respects max 8 items & empty disables
        let defaults = EmojiReactionParser.parse(EmojiReactionParser.defaultItems)
        XCTAssertEqual(defaults.count, 4)
        XCTAssertEqual(defaults[0].emoji, "👍")
        XCTAssertEqual(defaults[0].label, "Agree")
        XCTAssertTrue(EmojiReactionParser.parse("   ").isEmpty)
        XCTAssertEqual(EmojiReactionParser.parse("1,2,3,4,5,6,7,8,9,10").count, 8)

        // Legacy persisted showReactionsInUserBar key loads cleanly without crashing
        let suiteName = "pitchfork.test.legacy-reactions.\(UUID().uuidString)"
        if let legacyDefaults = UserDefaults(suiteName: suiteName) {
            legacyDefaults.set(false, forKey: "pitchfork.showReactionsInUserBar")
            legacyDefaults.set(false, forKey: "pitchfork.showReactionsInSelectionMenu")
            let loaded = AppSettings(defaults: legacyDefaults)
            XCTAssertTrue(loaded.showReactionsInAssistantBar)
            XCTAssertFalse(loaded.showReactionsInSelectionMenu)
            legacyDefaults.removePersistentDomain(forName: suiteName)
        }

        // Multi-pill serialization & cross-entry replyToEntryId rule
        let pQuote = ComposerPillData(kind: .quote, entryId: "e_1", seq: 10, snippet: "Hello world")
        let pEmoji = ComposerPillData(kind: .emoji, entryId: "e_2", seq: 12, emoji: "🔥", label: "Ship it")
        let pEmojiInline = ComposerPillData(kind: .emoji, entryId: "e_1", seq: 10, snippet: "Nice fix", emoji: "👍", label: "Agree")

        XCTAssertEqual(ComposerPillSerialization.resolveSingleReplyEntryId(pills: [pQuote, pEmojiInline]), "e_1")
        XCTAssertNil(ComposerPillSerialization.resolveSingleReplyEntryId(pills: [pQuote, pEmoji]))

        let serialized = ComposerPillSerialization.serialize(pills: [pQuote, pEmoji, pEmojiInline], text: "Looks ready.")
        XCTAssertEqual(serialized, "> [#10] Hello world\n\n[Re: #12] 🔥 Ship it\n\n> [#10] Nice fix\n👍 Agree\n\nLooks ready.")

        let parsed = ComposerPillSerialization.parseUserMessageParts(serialized)
        XCTAssertEqual(parsed.count, 4)
        guard case .quote(_, let qSeq, let qSnip, nil) = parsed[0],
              case .reaction(_, let rSeq, let rText) = parsed[1],
              case .quote(_, let qiSeq, let qiSnip, let qiEmoji) = parsed[2],
              case .text(_, let tBody) = parsed[3] else {
            return XCTFail("Unexpected parsed parts: \(parsed)")
        }
        XCTAssertEqual(qSeq, 10)
        XCTAssertEqual(qSnip, "Hello world")
        XCTAssertEqual(rSeq, 12)
        XCTAssertEqual(rText, "🔥 Ship it")
        XCTAssertEqual(qiSeq, 10)
        XCTAssertEqual(qiSnip, "Nice fix")
        XCTAssertEqual(qiEmoji, "👍 Agree")
        XCTAssertEqual(tBody, "Looks ready.")

        // Fenced code blocks never parse into interactive pills
        let fenced = "```md\n> [#99] Not a quote\n[Re: #99] 👍\n```"
        XCTAssertFalse(ComposerPillSerialization.hasInlineSerializedQuotes(fenced))

        // Unified displayItems exposes Before then After for side-by-side 2-up gallery & lightbox rendering
        if let compareDir = VisualDirective.parseLine(#"::visual{before="\#(hashA)" after="\#(hashA)" beforeLabel="Old" afterLabel="New"}"#) {
            XCTAssertEqual(compareDir.displayItems.map(\.displayLabel), ["Old", "New"])
        } else {
            XCTFail("Expected compare directive to parse")
        }

        // Failed-send recovery preserves typed text, whitespace-only edits, and pills in flight
        XCTAssertEqual(PitchforkStore.mergeRestoredDraftText(failed: "Failed msg", current: ""), "Failed msg")
        XCTAssertEqual(PitchforkStore.mergeRestoredDraftText(failed: "Failed msg", current: "New draft"), "Failed msg\n\nNew draft")
        XCTAssertEqual(PitchforkStore.mergeRestoredDraftText(failed: "Failed msg", current: "   "), "Failed msg\n\n   ")
        let failedPill = ComposerPillData(id: "p_fail", kind: .quote, entryId: "e_1", seq: 1, snippet: "Old quote")
        let newPill = ComposerPillData(id: "p_new", kind: .emoji, entryId: "e_2", seq: 2, emoji: "👍", label: "Agree")
        let mergedPills = PitchforkStore.mergeRestoredPills(failed: [failedPill], current: [newPill])
        XCTAssertEqual(mergedPills.map(\.id), ["p_fail", "p_new"])
        let dedupedPills = PitchforkStore.mergeRestoredPills(failed: [failedPill], current: [failedPill, newPill])
        XCTAssertEqual(dedupedPills.map(\.id), ["p_fail", "p_new"])
    }

    func testCompareDirectiveUnifiedDisplayItemsAndPerBlobPins() {
        let hashA = "sha256:" + String(repeating: "a", count: 64)
        let hashB = "sha256:" + String(repeating: "b", count: 64)

        guard let directive = VisualDirective.parseLine(
            #"::visual{before="\#(hashA)" after="\#(hashB)" beforeLabel="Old" afterLabel="New" title="Clutter pass"}"#
        ) else {
            return XCTFail("Expected compare directive to parse")
        }
        XCTAssertEqual(directive.mode, .compare)
        XCTAssertEqual(directive.displayItems.count, 2)
        XCTAssertEqual(directive.displayItems[0].blob, hashA)
        XCTAssertEqual(directive.displayItems[0].displayLabel, "Old")
        XCTAssertEqual(directive.displayItems[1].blob, hashB)
        XCTAssertEqual(directive.displayItems[1].displayLabel, "New")

        // Pins remain cleanly scoped to their individual blob hash (Before vs After).
        let p1 = VisualPinHelpers.addPin(to: [], blobHash: hashA, xPct: 20, yPct: 30, note: "Before note", viewLabel: "Old", id: "pb")
        let p2 = VisualPinHelpers.addPin(to: p1.pins, blobHash: hashB, xPct: 75, yPct: 60, note: "After note", viewLabel: "New", id: "pa")
        XCTAssertEqual(p2.pins.filter { $0.blobHash == hashA }.map(\.id), ["pb"])
        XCTAssertEqual(p2.pins.filter { $0.blobHash == hashB }.map(\.id), ["pa"])

        let afterRemove = VisualPinHelpers.removePin(from: p2.pins, pinId: "pb")
        XCTAssertEqual(afterRemove.count, 1)
        XCTAssertEqual(afterRemove[0].blobHash, hashB)
        XCTAssertEqual(afterRemove[0].index, 1)
        XCTAssertEqual(afterRemove[0].viewLabel, "New")

        // Header badge is omitted on compare and 2-image galleries, kept on 3+ galleries and explicit single labels.
        XCTAssertNil(directive.modeBadgeText)
        let twoUpGallery = VisualDirective.parseLine(#"::visual{blobs="\#(hashA)|\#(hashB)" labels="Dark|Light"}"#)
        XCTAssertNil(twoUpGallery?.modeBadgeText)
        let hashC = "sha256:" + String(repeating: "c", count: 64)
        let threeUpGallery = VisualDirective.parseLine(#"::visual{blobs="\#(hashA)|\#(hashB)|\#(hashC)"}"#)
        XCTAssertEqual(threeUpGallery?.modeBadgeText, "3 views")
        let singleLabeled = VisualDirective.parseLine(#"::visual{blob="\#(hashA)" label="Ledger"}"#)
        XCTAssertEqual(singleLabeled?.modeBadgeText, "Ledger")

        // Pin drops are strictly blocked when media is empty, unloaded, or failed.
        XCTAssertFalse(VisualPinHelpers.canDropPin(blobHash: "", isMediaLoaded: true, failedHashes: []))
        XCTAssertFalse(VisualPinHelpers.canDropPin(blobHash: hashA, isMediaLoaded: false, failedHashes: []))
        XCTAssertFalse(VisualPinHelpers.canDropPin(blobHash: hashA, isMediaLoaded: true, failedHashes: [hashA]))
        XCTAssertTrue(VisualPinHelpers.canDropPin(blobHash: hashA, isMediaLoaded: true, failedHashes: [hashB]))
    }

    @MainActor
    func testSendMessageFailureReturnsFalseAndRestoresPills() async {
        let suiteName = "pf.test.sendfail.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        let pill = ComposerPillData(id: "p_retry", kind: .quote, entryId: "e_10", seq: 10, snippet: "Retry this")
        store.addComposerPill(pill)

        let succeeded = await store.sendMessage(text: "Hello", attachments: [])
        XCTAssertFalse(succeeded)
        XCTAssertEqual(store.composerPills.map(\.id), ["p_retry"])
    }

    func testMonologueHiddenInMainTimelineAndTaggedByProvenance() {
        let now = "2026-12-31T19:00:00Z"
        let threads: [String: ThreadSummary] = [
            "thr_mono": ThreadSummary(
                id: "thr_mono",
                title: "Internal monologue",
                role: "supervisor",
                status: "landed",
                interactive: false,
                origin: "monologue",
                createdAt: now,
                updatedAt: now
            ),
            "thr_job": ThreadSummary(
                id: "thr_job",
                title: "Morning sweep",
                role: "worker",
                status: "ready_to_land",
                interactive: false,
                origin: "monologue_job",
                createdAt: now,
                updatedAt: now
            ),
            "thr_user": ThreadSummary(
                id: "thr_user",
                title: "Fix paste",
                role: "worker",
                status: "landed",
                interactive: false,
                origin: "supervisor",
                createdAt: now,
                updatedAt: now
            ),
        ]
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", createdAt: now, origin: "monologue", threadId: "thr_mono", title: "Internal monologue"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_fork", createdAt: now, origin: "monologue_job", threadId: "thr_job", title: "Morning sweep"),
            LedgerEntry(seq: 3, id: "e3", kind: "wiki_commit", actor: "thr_mono", createdAt: now, paths: ["/monologue/notes.md"], sourceEntries: ["extension:monologue"]),
            LedgerEntry(seq: 4, id: "e4", kind: "wiki_commit", actor: "main", createdAt: now, paths: ["/projects/pitchfork/mobile.md"]),
            LedgerEntry(seq: 5, id: "e5", kind: "thread_fork", createdAt: now, origin: "supervisor", threadId: "thr_user", title: "Fix paste"),
            LedgerEntry(seq: 6, id: "e6", kind: "message", actor: "monologue", createdAt: now, role: "assistant", text: "Pitchfork — all green.", visibility: "quiet", quiet: true, topicId: "top_pf"),
            LedgerEntry(seq: 7, id: "e7", kind: "approval", actor: "thr_mono", createdAt: now, threadId: "main", summary: "Drop flag?", approvalId: "apr_1", source: "ask_human", status: "requested"),
        ]

        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        let groups = items.filter { $0.kind == .activityGroup }
        XCTAssertEqual(groups.count, 1)
        let groupEntries = groups[0].activityEntries
        XCTAssertEqual(groupEntries.count, 5)
        XCTAssertEqual(groupEntries.filter { $0.kind == .monologueWake }.count, 1)
        XCTAssertEqual(groupEntries.filter { $0.isMonologue }.count, 3)
        XCTAssertEqual(groupEntries.filter { $0.kind == .worker }.map(\.threadId), ["thr_user"])
        XCTAssertEqual(groupEntries.filter { $0.kind == .wikiCommit }.map(\.wikiPaths), [["/projects/pitchfork/mobile.md"]])
        XCTAssertTrue(items.contains { $0.kind == .quietUpdate })
        XCTAssertTrue(items.contains { $0.kind == .approval })

        let monoIds = MonologueProvenance.monologueThreadIds(threads: threads, entries: entries)
        XCTAssertEqual(monoIds, Set(["thr_mono", "thr_job"]))
        XCTAssertTrue(MonologueProvenance.isMonologueWikiCommit(entries[2], monologueThreadIds: monoIds, strict: true))
        XCTAssertFalse(MonologueProvenance.isMonologueWikiCommit(entries[3], monologueThreadIds: monoIds, strict: false))

        // Regression: explicit non-monologue origin or non-exact title must NEVER be misclassified as monologue.
        let editorThreads: [String: ThreadSummary] = [
            "thr_editor": ThreadSummary(id: "thr_editor", title: "Internal monologue editor", role: "worker", status: "landed", interactive: false, origin: "supervisor", createdAt: now, updatedAt: now),
            "thr_exact_human": ThreadSummary(id: "thr_exact_human", title: "Internal monologue", role: "worker", status: "landed", interactive: false, origin: "supervisor", createdAt: now, updatedAt: now),
        ]
        let editorEntries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "x1", kind: "thread_fork", createdAt: now, origin: nil, threadId: "thr_editor", title: "Internal monologue editor"),
            LedgerEntry(seq: 2, id: "x2", kind: "thread_fork", createdAt: now, origin: nil, threadId: "thr_exact_human", title: "Internal monologue"),
        ]
        XCTAssertTrue(MonologueProvenance.monologueThreadIds(threads: editorThreads, entries: editorEntries).isEmpty)
        let editorItems = TimelineItem.build(from: editorEntries, threads: editorThreads, topics: [], ledgerTags: [:])
        XCTAssertEqual(editorItems.count, 1)
        XCTAssertEqual(editorItems[0].activityEntries.filter { $0.isMonologue }.count, 0)
        XCTAssertEqual(editorItems[0].activityEntries.filter { $0.kind == .worker }.count, 2)

        let reverseThreads: [String: ThreadSummary] = [
            "thr_rev_sup": ThreadSummary(id: "thr_rev_sup", title: "Internal monologue", role: "worker", status: "landed", interactive: false, origin: nil, createdAt: now, updatedAt: now),
        ]
        let reverseEntries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "r1", kind: "thread_fork", createdAt: now, origin: "supervisor", threadId: "thr_rev_sup", title: "Internal monologue"),
            LedgerEntry(seq: 2, id: "r2", kind: "thread_land", createdAt: now, threadId: "thr_rev_sup", summary: "Done."),
        ]
        XCTAssertTrue(MonologueProvenance.monologueThreadIds(threads: reverseThreads, entries: reverseEntries).isEmpty)
        let reverseItems = TimelineItem.build(from: reverseEntries, threads: reverseThreads, topics: [], ledgerTags: [:])
        XCTAssertEqual(reverseItems.count, 1)
        XCTAssertEqual(reverseItems[0].activityEntries.filter { $0.isMonologue }.count, 0)
        XCTAssertEqual(reverseItems[0].activityEntries.filter { $0.workerEventKind == .threadLand }.count, 1)
        XCTAssertEqual(reverseItems[0].activityEntries.first?.threadId, "thr_rev_sup")
    }

    // MARK: - Project-Filtered Live Streaming Turn Scoping (Desktop 0f831a94 parity)

    @MainActor
    func testActiveTurnTopicIdsDecodingAndBackwardCompatibility() throws {
        // turn_started WS event with topicIds (including whitespace/duplicates)
        let wsJSON = #"{"type":"turn_started","ownerId":"main","turnId":"turn_a","replyToEntryId":"e_1","concurrentFork":true,"topicIds":[" top_a ","","top_b","top_a"],"provider":"antigravity","model":"studio","startedAt":"2026-12-31T10:00:00Z"}"#.data(using: .utf8)!
        let event = ServerEvent.decode(from: wsJSON)
        guard case .turnStarted(let ownerId, _, _, _, let turnId, let replyTo, let fork, let topicIds) = event else {
            return XCTFail("Expected .turnStarted, got \(event)")
        }
        XCTAssertEqual(ownerId, "main")
        XCTAssertEqual(turnId, "turn_a")
        XCTAssertEqual(replyTo, "e_1")
        XCTAssertEqual(fork, true)
        XCTAssertEqual(topicIds, ["top_a", "top_b"])

        let store = PitchforkStore(settings: AppSettings())
        store.handle(event)
        XCTAssertEqual(store.activeTurns["turn_a"]?.topicIds, ["top_a", "top_b"])

        // Legacy turn_started without topicIds decodes cleanly as nil.
        let legacyWS = #"{"type":"turn_started","ownerId":"main","turnId":"turn_legacy","provider":"codex","startedAt":"2026-12-31T10:01:00Z"}"#.data(using: .utf8)!
        store.handle(ServerEvent.decode(from: legacyWS))
        XCTAssertNil(store.activeTurns["turn_legacy"]?.topicIds)

        // StatusSnapshot ActiveTurn with topicIds
        let snapJSON = #"{"ownerId":"main","turnId":"turn_snap","topicIds":["top_s","  ","top_s"],"provider":"antigravity","startedAt":"2026-12-31T10:02:00Z","streamingText":"hi","thinkingText":"","tools":[]}"#.data(using: .utf8)!
        let decodedSnapTurn = try JSONDecoder().decode(ActiveTurn.self, from: snapJSON)
        XCTAssertEqual(decodedSnapTurn.topicIds, ["top_s"])

        // Explicit null topicIds decodes as nil
        let nullSnapJSON = #"{"ownerId":"main","turnId":"turn_null","topicIds":null,"provider":"antigravity","startedAt":"2026-12-31T10:02:00Z","streamingText":"","thinkingText":"","tools":[]}"#.data(using: .utf8)!
        let decodedNullTurn = try JSONDecoder().decode(ActiveTurn.self, from: nullSnapJSON)
        XCTAssertNil(decodedNullTurn.topicIds)

        // Omitted topicIds decodes as nil (backward compatibility)
        let omittedSnapJSON = #"{"ownerId":"main","turnId":"turn_old","provider":"antigravity","startedAt":"2026-12-31T10:02:00Z","streamingText":"","thinkingText":"","tools":[]}"#.data(using: .utf8)!
        let decodedOldTurn = try JSONDecoder().decode(ActiveTurn.self, from: omittedSnapJSON)
        XCTAssertNil(decodedOldTurn.topicIds)

        // Text deltas preserve turn.topicIds
        store.handle(ServerEvent.decode(from: #"{"type":"text_delta","ownerId":"main","turnId":"turn_a","text":"Streaming text"}"#.data(using: .utf8)!))
        store.flushPendingDeltas()
        XCTAssertEqual(store.activeTurns["turn_a"]?.topicIds, ["top_a", "top_b"])
        XCTAssertEqual(store.activeTurns["turn_a"]?.streamingText, "Streaming text")
    }

    func testLiveTurnTopicFilterPrecedenceAndNoToolInference() {
        let now = "2026-12-31T10:00:00Z"
        let msgWithDirectTopic = LedgerEntry(
            seq: 10,
            id: "e_msg_10",
            kind: "message",
            actor: "human",
            createdAt: now,
            role: "human",
            text: "Check mobile",
            topicId: "top_entry"
        )
        let nonMessageWithTopic = LedgerEntry(
            seq: 11,
            id: "e_sys_11",
            kind: "thread_land",
            actor: "main",
            createdAt: now,
            topicId: "top_entry"
        )

        // 1. Active ledgerTag overrides both entry.topicId and turn.topicIds.
        let turnTagged = ActiveTurn(
            ownerId: "main",
            turnId: "t1",
            replyToEntryId: "e_msg_10",
            topicIds: ["top_turn"],
            provider: "p",
            startedAt: now
        )
        let overrideTag = LedgerTag(
            ledgerSeq: 10,
            topicId: "top_tag",
            threadId: nil,
            routing: "stay_main",
            confidence: 0.99,
            reason: "retag",
            source: "human",
            undone: false,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: now
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnTagged, entries: [msgWithDirectTopic], ledgerTags: [10: overrideTag]),
            ["top_tag"]
        )

        // 2a. Explicit undone tag returns [] immediately (NEVER falls back to stale entry.topicId or turn.topicIds).
        let undoneTag = LedgerTag(
            ledgerSeq: 10,
            topicId: "top_tag",
            threadId: nil,
            routing: "stay_main",
            confidence: 0.99,
            reason: "undo",
            source: "human",
            undone: true,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: now
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnTagged, entries: [msgWithDirectTopic], ledgerTags: [10: undoneTag]),
            []
        )

        // 2b. Explicit empty/whitespace/nil tag.topicId also returns [] immediately (no fallback).
        let emptyTag = LedgerTag(
            ledgerSeq: 10,
            topicId: "   ",
            threadId: nil,
            routing: "stay_main",
            confidence: 0.99,
            reason: "clear",
            source: "human",
            undone: false,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: now
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnTagged, entries: [msgWithDirectTopic], ledgerTags: [10: emptyTag]),
            []
        )

        // 3. Direct entry.topicId on message entry wins over turn.topicIds when no tag exists.
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnTagged, entries: [msgWithDirectTopic], ledgerTags: [:]),
            ["top_entry"]
        )

        // Non-message entry ignores entry.topicId and falls through to turn.topicIds.
        let turnOnNonMessage = ActiveTurn(
            ownerId: "main",
            turnId: "t2",
            replyToEntryId: "e_sys_11",
            topicIds: ["top_turn"],
            provider: "p",
            startedAt: now
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnOnNonMessage, entries: [nonMessageWithTopic], ledgerTags: [:]),
            ["top_turn"]
        )

        // 4. Missing entry falls back to server-emitted turn.topicIds.
        let turnMissingEntry = ActiveTurn(
            ownerId: "main",
            turnId: "t3",
            replyToEntryId: "e_missing",
            topicIds: ["top_a", " top_b ", "top_a"],
            provider: "p",
            startedAt: now
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: turnMissingEntry, entries: [], ledgerTags: [:]),
            ["top_a", "top_b"]
        )

        // 5. Tool-call names/summaries NEVER infer project attribution.
        let untaggedToolTurn = ActiveTurn(
            ownerId: "main",
            turnId: "t4",
            replyToEntryId: nil,
            topicIds: nil,
            provider: "p",
            startedAt: now,
            tools: [ActiveTurnTool(callId: "c1", tool: "read_file", status: "pending", summary: "top_a/projects/top_a.md")]
        )
        XCTAssertEqual(
            LiveTurnTopicFilter.resolveTopicIds(for: untaggedToolTurn, entries: [], ledgerTags: [:]),
            []
        )
    }

    @MainActor
    func testFilteredMainVisibleTurnsRetaggingAndUntagging() {
        let now = "2026-12-31T10:00:00Z"
        let store = PitchforkStore(settings: AppSettings())
        store.entries = [
            LedgerEntry(seq: 1, id: "e_a", kind: "message", actor: "human", createdAt: now, role: "human", text: "A", topicId: "top_a"),
            LedgerEntry(seq: 2, id: "e_b", kind: "message", actor: "human", createdAt: now, role: "human", text: "B", topicId: "top_b"),
        ]
        store.activeTurns = [
            "turn_a": ActiveTurn(ownerId: "main", turnId: "turn_a", replyToEntryId: "e_a", topicIds: ["top_a"], provider: "p", startedAt: "2026-12-31T10:00:01Z"),
            "turn_b": ActiveTurn(ownerId: "main", turnId: "turn_b", replyToEntryId: "e_b", topicIds: ["top_b"], provider: "p", startedAt: "2026-12-31T10:00:02Z"),
            "turn_bg": ActiveTurn(ownerId: "main", turnId: "turn_bg", replyToEntryId: nil, topicIds: nil, provider: "p", startedAt: "2026-12-31T10:00:03Z"),
        ]

        // Unfiltered Main shows all active turns and unscoped interrupt payload.
        store.selectedTopicIds = []
        XCTAssertEqual(store.visibleMainActiveTurns.map(\.turnId), ["turn_a", "turn_b", "turn_bg"])
        XCTAssertTrue(store.hasVisibleMainActiveTurns)
        XCTAssertNil(store.visibleMainInterruptTurnIds())

        // Filtered Project A hides Project B and untagged background wakeups.
        store.selectedTopicIds = ["top_a"]
        XCTAssertEqual(store.visibleMainActiveTurns.map(\.turnId), ["turn_a"])
        XCTAssertTrue(store.hasVisibleMainActiveTurns)
        XCTAssertEqual(store.visibleMainInterruptTurnIds(), ["turn_a"])

        // Filtered Project C (no active turn) shows calm empty state & resting Send button.
        store.selectedTopicIds = ["top_c"]
        XCTAssertTrue(store.visibleMainActiveTurns.isEmpty)
        XCTAssertFalse(store.hasVisibleMainActiveTurns)
        XCTAssertEqual(store.visibleMainInterruptTurnIds(), [])
        let restingButtons = ComposerActionButtonsState.compute(isStreaming: store.hasVisibleMainActiveTurns, canSend: true)
        XCTAssertFalse(restingButtons.showStop)
        XCTAssertTrue(restingButtons.showSend)

        // Multi-project filter shows union of matching turns.
        store.selectedTopicIds = ["top_a", "top_b"]
        XCTAssertEqual(store.visibleMainActiveTurns.map(\.turnId), ["turn_a", "turn_b"])
        XCTAssertEqual(store.visibleMainInterruptTurnIds(), ["turn_a", "turn_b"])

        // Mid-stream ledger_tagged retagging switches visibility immediately.
        store.selectedTopicIds = ["top_c"]
        XCTAssertTrue(store.visibleMainActiveTurns.isEmpty)
        store.handle(.ledgerTagged(LedgerTag(
            ledgerSeq: 1,
            topicId: "top_c",
            threadId: nil,
            routing: "stay_main",
            confidence: 1.0,
            reason: "human_retag",
            source: "human",
            undone: false,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: now
        )))
        XCTAssertEqual(store.visibleMainActiveTurns.map(\.turnId), ["turn_a"])
        XCTAssertTrue(store.hasVisibleMainActiveTurns)

        // Explicit untagging (undone: true) immediately hides turn_a even on top_a without falling back to stale entry/turn topicIds.
        store.handle(.ledgerTagged(LedgerTag(
            ledgerSeq: 1,
            topicId: "top_a",
            threadId: nil,
            routing: "stay_main",
            confidence: 1.0,
            reason: "undo",
            source: "human",
            undone: true,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: now
        )))
        store.selectedTopicIds = ["top_a"]
        XCTAssertTrue(store.visibleMainActiveTurns.isEmpty)
        XCTAssertFalse(store.hasVisibleMainActiveTurns)
        XCTAssertEqual(store.visibleMainInterruptTurnIds(), [])
    }

    @MainActor
    func testComposerStopScopingInterruptPayloadAndDemoTargeting() async {
        // Wire payload formatting matches server parseOptionalTurnIds contract.
        let scopedBody = FkdClient.interruptRequestBody(ownerId: "main", turnIds: ["turn_1", " turn_2 ", "", "turn_1"])
        XCTAssertEqual(scopedBody["turnIds"] as? [String], ["turn_1", "turn_2"])

        let unscopedBody = FkdClient.interruptRequestBody(ownerId: "main", turnIds: nil)
        XCTAssertTrue(unscopedBody.isEmpty)

        let threadBody = FkdClient.interruptRequestBody(ownerId: "thr_worker", turnIds: ["turn_1"])
        XCTAssertTrue(threadBody.isEmpty)

        // Legacy visible turn without turnId falls back to nil (unscoped) so it can still be stopped.
        let legacyTurn = ActiveTurn(ownerId: "main", turnId: nil, topicIds: ["top_a"], provider: "p", startedAt: "2026-12-31T10:00:00Z")
        XCTAssertNil(LiveTurnTopicFilter.interruptTurnIds(visibleTurns: [legacyTurn], hasTopicFilter: true))

        // Demo mode targeted interrupt stops only visible Project turns and keeps hidden turns running.
        let settings = AppSettings()
        settings.demoMode = true
        let store = PitchforkStore(settings: settings)
        store.activeTurns = [
            "turn_a": ActiveTurn(ownerId: "main", turnId: "turn_a", topicIds: ["top_a"], provider: "demo", startedAt: "2026-12-31T10:00:01Z"),
            "turn_b": ActiveTurn(ownerId: "main", turnId: "turn_b", topicIds: ["top_b"], provider: "demo", startedAt: "2026-12-31T10:00:02Z"),
        ]
        // Filtered to empty Project: interruptVisibleMain is a no-op.
        store.selectedTopicIds = ["top_empty"]
        await store.interruptVisibleMain()
        XCTAssertEqual(store.activeTurns.count, 2)

        // Filtered to top_a: stops ONLY turn_a, leaving turn_b running.
        store.selectedTopicIds = ["top_a"]
        await store.interruptVisibleMain()
        XCTAssertNil(store.activeTurns["turn_a"])
        XCTAssertNotNil(store.activeTurns["turn_b"])

        // Unfiltered Main: stops remaining Main turn.
        store.selectedTopicIds = []
        await store.interruptVisibleMain()
        XCTAssertTrue(store.activeTurns.isEmpty)
    }
}
