import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Rich, completely generic demo dataset so every screen works instantaneously in Simulator
/// or on first run before connecting to a live fkd daemon.
public enum DemoFixtures: Sendable {
    public static let composerScreenshotBlobHash = "sha256:demo0composer0screenshot0000000000000000000000000000000000000001"
    public static let composerAltScreenshotBlobHash = "sha256:demo0composer0screenshot0000000000000000000000000000000000000002"

    public static var attachmentBlobs: [String: Data] {
        #if canImport(UIKit)
        var out: [String: Data] = [:]
        if let png = makeDemoComposerScreenshotPNG() {
            out[composerScreenshotBlobHash] = png
        }
        if let alt = makeDemoLightComposerScreenshotPNG() {
            out[composerAltScreenshotBlobHash] = alt
        }
        return out
        #else
        return [:]
        #endif
    }

    #if canImport(UIKit)
    private static func makeDemoComposerScreenshotPNG() -> Data? {
        let size = CGSize(width: 640, height: 420)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.pngData { ctx in
            let cg = ctx.cgContext
            // Clean dark studio canvas
            let bgTop = UIColor(red: 0.11, green: 0.12, blue: 0.15, alpha: 1.0)
            let bgBottom = UIColor(red: 0.075, green: 0.082, blue: 0.105, alpha: 1.0)
            if let gradient = CGGradient(
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: [bgTop.cgColor, bgBottom.cgColor] as CFArray,
                locations: [0.0, 1.0]
            ) {
                cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            } else {
                bgTop.setFill()
                cg.fill(CGRect(origin: .zero, size: size))
            }

            // Subtle viewport frame
            let frameRect = CGRect(x: 34, y: 28, width: 572, height: 364)
            let framePath = UIBezierPath(roundedRect: frameRect, cornerRadius: 20)
            UIColor(red: 0.14, green: 0.155, blue: 0.19, alpha: 1.0).setFill()
            framePath.fill()
            UIColor(white: 1.0, alpha: 0.10).setStroke()
            framePath.lineWidth = 1.5
            framePath.stroke()

            // Header bar inside wireframe
            UIColor(white: 1.0, alpha: 0.12).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 54, width: 120, height: 10), cornerRadius: 5).fill()
            UIColor(red: 0.35, green: 0.65, blue: 0.98, alpha: 0.85).setFill()
            UIBezierPath(ovalIn: CGRect(x: 562, y: 52, width: 14, height: 14)).fill()

            // Simulated assistant lines
            UIColor(white: 1.0, alpha: 0.16).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 98, width: 320, height: 12), cornerRadius: 6).fill()
            UIColor(white: 1.0, alpha: 0.10).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 122, width: 254, height: 12), cornerRadius: 6).fill()

            // Simulated user bubble
            let userRect = CGRect(x: 342, y: 164, width: 234, height: 48)
            UIColor(red: 0.21, green: 0.235, blue: 0.295, alpha: 1.0).setFill()
            UIBezierPath(roundedRect: userRect, cornerRadius: 14).fill()
            UIColor(white: 1.0, alpha: 0.28).setFill()
            UIBezierPath(roundedRect: CGRect(x: 364, y: 182, width: 160, height: 11), cornerRadius: 5.5).fill()

            // Composer jump annotation bar
            let composerRect = CGRect(x: 56, y: 274, width: 528, height: 92)
            let composerPath = UIBezierPath(roundedRect: composerRect, cornerRadius: 18)
            UIColor(red: 0.10, green: 0.115, blue: 0.145, alpha: 1.0).setFill()
            composerPath.fill()
            UIColor(red: 0.96, green: 0.64, blue: 0.24, alpha: 0.85).setStroke()
            composerPath.lineWidth = 2.0
            cg.saveGState()
            cg.setLineDash(phase: 0, lengths: [7, 5])
            composerPath.stroke()
            cg.restoreGState()

            // Inset thumbnail chip inside composer wireframe
            let chipRect = CGRect(x: 78, y: 294, width: 64, height: 52)
            UIColor(red: 0.25, green: 0.42, blue: 0.68, alpha: 0.72).setFill()
            UIBezierPath(roundedRect: chipRect, cornerRadius: 10).fill()
            UIColor(white: 1.0, alpha: 0.7).setFill()
            UIBezierPath(ovalIn: CGRect(x: 92, y: 306, width: 11, height: 11)).fill()
            let mountain = UIBezierPath()
            mountain.move(to: CGPoint(x: 84, y: 340))
            mountain.addLine(to: CGPoint(x: 104, y: 320))
            mountain.addLine(to: CGPoint(x: 118, y: 332))
            mountain.addLine(to: CGPoint(x: 128, y: 323))
            mountain.addLine(to: CGPoint(x: 136, y: 340))
            mountain.close()
            UIColor(white: 1.0, alpha: 0.5).setFill()
            mountain.fill()

            // Text line & offset callout in wireframe
            UIColor(white: 1.0, alpha: 0.22).setFill()
            UIBezierPath(roundedRect: CGRect(x: 162, y: 314, width: 210, height: 12), cornerRadius: 6).fill()
            let badgeText = "inset +18pt" as NSString
            let attrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.monospacedSystemFont(ofSize: 16, weight: .semibold),
                .foregroundColor: UIColor(red: 0.98, green: 0.72, blue: 0.34, alpha: 1.0),
            ]
            badgeText.draw(at: CGPoint(x: 452, y: 244), withAttributes: attrs)
        }
    }

    private static func makeDemoLightComposerScreenshotPNG() -> Data? {
        let size = CGSize(width: 640, height: 420)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        return renderer.pngData { ctx in
            let cg = ctx.cgContext
            let bgTop = UIColor(red: 0.96, green: 0.97, blue: 0.985, alpha: 1.0)
            let bgBottom = UIColor(red: 0.91, green: 0.925, blue: 0.95, alpha: 1.0)
            if let gradient = CGGradient(
                colorsSpace: CGColorSpaceCreateDeviceRGB(),
                colors: [bgTop.cgColor, bgBottom.cgColor] as CFArray,
                locations: [0.0, 1.0]
            ) {
                cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            } else {
                bgTop.setFill()
                cg.fill(CGRect(origin: .zero, size: size))
            }

            let frameRect = CGRect(x: 34, y: 28, width: 572, height: 364)
            let framePath = UIBezierPath(roundedRect: frameRect, cornerRadius: 20)
            UIColor.white.setFill()
            framePath.fill()
            UIColor(white: 0.0, alpha: 0.09).setStroke()
            framePath.lineWidth = 1.5
            framePath.stroke()

            UIColor(white: 0.0, alpha: 0.14).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 54, width: 140, height: 10), cornerRadius: 5).fill()
            UIColor(red: 0.20, green: 0.72, blue: 0.48, alpha: 0.9).setFill()
            UIBezierPath(ovalIn: CGRect(x: 562, y: 52, width: 14, height: 14)).fill()

            UIColor(white: 0.0, alpha: 0.12).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 98, width: 290, height: 12), cornerRadius: 6).fill()
            UIColor(white: 0.0, alpha: 0.08).setFill()
            UIBezierPath(roundedRect: CGRect(x: 62, y: 122, width: 230, height: 12), cornerRadius: 6).fill()

            let userRect = CGRect(x: 342, y: 164, width: 234, height: 48)
            UIColor(red: 0.94, green: 0.95, blue: 0.97, alpha: 1.0).setFill()
            UIBezierPath(roundedRect: userRect, cornerRadius: 14).fill()
            UIColor(white: 0.0, alpha: 0.18).setFill()
            UIBezierPath(roundedRect: CGRect(x: 364, y: 182, width: 160, height: 11), cornerRadius: 5.5).fill()

            let composerRect = CGRect(x: 56, y: 274, width: 528, height: 92)
            let composerPath = UIBezierPath(roundedRect: composerRect, cornerRadius: 18)
            UIColor(red: 0.96, green: 0.97, blue: 0.98, alpha: 1.0).setFill()
            composerPath.fill()
            UIColor(red: 0.16, green: 0.65, blue: 0.42, alpha: 0.85).setStroke()
            composerPath.lineWidth = 2.0
            composerPath.stroke()

            let chipRect = CGRect(x: 78, y: 294, width: 64, height: 52)
            UIColor(red: 0.22, green: 0.56, blue: 0.44, alpha: 0.78).setFill()
            UIBezierPath(roundedRect: chipRect, cornerRadius: 10).fill()
            UIColor(white: 1.0, alpha: 0.85).setFill()
            UIBezierPath(ovalIn: CGRect(x: 92, y: 306, width: 11, height: 11)).fill()
            let mountain = UIBezierPath()
            mountain.move(to: CGPoint(x: 84, y: 340))
            mountain.addLine(to: CGPoint(x: 104, y: 320))
            mountain.addLine(to: CGPoint(x: 118, y: 332))
            mountain.addLine(to: CGPoint(x: 128, y: 323))
            mountain.addLine(to: CGPoint(x: 136, y: 340))
            mountain.close()
            UIColor(white: 1.0, alpha: 0.65).setFill()
            mountain.fill()

            UIColor(white: 0.0, alpha: 0.18).setFill()
            UIBezierPath(roundedRect: CGRect(x: 162, y: 314, width: 210, height: 12), cornerRadius: 6).fill()
            let badgeText = "fixed 0pt" as NSString
            let attrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.monospacedSystemFont(ofSize: 16, weight: .semibold),
                .foregroundColor: UIColor(red: 0.12, green: 0.55, blue: 0.35, alpha: 1.0),
            ]
            badgeText.draw(at: CGPoint(x: 472, y: 244), withAttributes: attrs)
        }
    }
    #endif

    public static let topicMobile = Topic(
        id: "top_mobile",
        title: "Pitchfork",
        status: "active",
        priority: 2,
        summary: "Native SwiftUI companion app with five-concept IA and iPhone Duo ergonomics.",
        nextAction: "Verify Xcode build and tests",
        ledgerSeq: 101,
        threadIds: ["thr_demo_canvas", "thr_demo_apns"],
        pageIds: ["pg_demo_spec"],
        designIds: ["dsn_demo_arch"],
        messageCount: 3,
        unreadQuietCount: 1,
        updatedAt: "2026-12-30T14:06:00.000Z",
        lastTouchedAt: "2026-12-30T14:06:00.000Z",
        ownershipMode: TopicOwnershipMode.delegated.rawValue,
        delegationState: TopicDelegationState.moving.rawValue,
        standingBar: "Keep Pitchfork clean, catch stalled workers, and ship iOS parity.",
        checkIntervalMinutes: 180
    )

    public static let topicQueue = Topic(
        id: "top_queue",
        title: "Local LLM",
        status: "active",
        priority: 1,
        summary: "Long-context throughput replay across dual inference cards.",
        nextAction: "Compare cache latency results",
        ledgerSeq: 104,
        threadIds: ["thr_demo_queue"],
        pageIds: ["pg_demo_triage"],
        designIds: [],
        messageCount: 2,
        unreadQuietCount: 0,
        updatedAt: "2026-12-30T14:02:00.000Z",
        lastTouchedAt: "2026-12-30T14:02:00.000Z",
        ownershipMode: TopicOwnershipMode.delegated.rawValue,
        delegationState: TopicDelegationState.moving.rawValue,
        standingBar: "Benchmarking long-context throughput under new routing defaults.",
        checkIntervalMinutes: 720
    )

    public static let topicReleaseOps = Topic(
        id: "top_release",
        title: "Job search",
        status: "active",
        priority: 0,
        summary: "Inbound role triage and tailored reply drafts waiting on approval.",
        nextAction: "Confirm interview slots",
        ledgerSeq: 105,
        threadIds: [],
        pageIds: [],
        designIds: [],
        messageCount: 1,
        unreadQuietCount: 0,
        updatedAt: "2026-12-30T13:30:00.000Z",
        lastTouchedAt: "2026-12-30T13:30:00.000Z",
        ownershipMode: TopicOwnershipMode.pairing.rawValue,
        delegationState: TopicDelegationState.waitingOnYou.rawValue,
        standingBar: "Waiting on your call before sending the draft reply."
    )

    public static let topicMaintenance = Topic(
        id: "top_docs",
        title: "Docs",
        status: "active",
        priority: 0,
        summary: "Nightly editor and card export health checks.",
        nextAction: nil,
        ledgerSeq: 106,
        threadIds: [],
        pageIds: [],
        designIds: [],
        messageCount: 1,
        unreadQuietCount: 1,
        updatedAt: "2026-12-30T12:10:00.000Z",
        lastTouchedAt: "2026-12-30T12:10:00.000Z",
        ownershipMode: TopicOwnershipMode.delegated.rawValue,
        delegationState: TopicDelegationState.healthy.rawValue,
        standingBar: "Run nightly editor and card export checks.",
        checkIntervalMinutes: 720
    )

    public static let topicDigest = Topic(
        id: "top_digest",
        title: "Weekly digest",
        status: "parked",
        priority: -1,
        summary: "Put aside after three quiet weeks.",
        nextAction: nil,
        ledgerSeq: 107,
        threadIds: [],
        pageIds: [],
        designIds: [],
        messageCount: 1,
        unreadQuietCount: 0,
        updatedAt: "2026-12-30T11:00:00.000Z",
        lastTouchedAt: "2026-12-30T11:00:00.000Z",
        ownershipMode: TopicOwnershipMode.pairing.rawValue,
        delegationState: TopicDelegationState.stalled.rawValue,
        standingBar: nil
    )

    public static let topics: [Topic] = [topicMobile, topicQueue, topicReleaseOps, topicMaintenance, topicDigest]

    public static let threads: [ThreadSummary] = [
        ThreadSummary(
            id: "thr_demo_canvas",
            forkRef: "seq:101",
            title: "Native whiteboard zoom",
            goal: "Build pinch-to-zoom and sticky note pin drops using SwiftUI Canvas.",
            role: "worker",
            status: "active",
            interactive: false,
            host: "demo-host",
            wikiPaths: ["/projects/pitchfork/desktop.md"],
            createdAt: "2026-12-27T07:45:00.000Z",
            updatedAt: "2026-12-27T08:06:00.000Z"
        ),
        ThreadSummary(
            id: "thr_demo_apns",
            forkRef: "seq:102",
            title: "Push deep-link router",
            goal: "Route APNs notification taps straight to approvals and worker sheets.",
            role: "worker",
            status: "ready_to_land",
            interactive: false,
            host: "demo-host",
            wikiPaths: ["/projects/pitchfork/index.md"],
            landSummary: "Added UNNotificationCategory actions and cold-start route queue.",
            createdAt: "2026-12-27T07:32:00.000Z",
            updatedAt: "2026-12-27T08:04:00.000Z"
        ),
        ThreadSummary(
            id: "thr_demo_queue",
            forkRef: "seq:104",
            title: "Smart Queue UX branch",
            goal: "Explore compact swipe actions for grouping queued follow-ups on iPhone.",
            role: "supervisor",
            status: "active",
            interactive: true,
            host: "demo-host",
            wikiPaths: ["/projects/pitchfork/index.md"],
            createdAt: "2026-12-27T07:50:00.000Z",
            updatedAt: "2026-12-27T08:05:00.000Z"
        ),
        ThreadSummary(
            id: "thr_demo_done_1",
            forkRef: "seq:98",
            title: "Humanized tool tombstones",
            goal: "Port tool-format.ts rules to Swift with SF Symbol categories.",
            role: "worker",
            status: "landed",
            interactive: false,
            host: "demo-host",
            landSummary: "Ported prefix stripping, duration formatting, and run summaries.",
            createdAt: "2026-12-27T06:40:00.000Z",
            updatedAt: "2026-12-27T07:10:00.000Z",
            sealedAt: "2026-12-27T07:10:00.000Z"
        ),
    ]

    public static let approvals: [ApprovalItem] = [
        ApprovalItem(
            id: "apr_demo_1",
            threadId: "thr_demo_apns",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Should background APNs alerts stay time-sensitive for approvals only?"),
                "options": .array([.string("Approvals only"), .string("Approvals and worker completions")]),
                "detail": .string("Workers already batch into the Status tab badge when quiet."),
                "blocking": .bool(false),
            ],
            decision: nil,
            createdAt: "2026-12-27T08:02:00.000Z",
            resolvedAt: nil
        ),
        ApprovalItem(
            id: "apr_demo_cull",
            threadId: "main",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Wiki cull audit ready: 2 proposals (1 to delete, 1 to trim/merge)."),
                "detail": .string("1 unused placeholder and 1 overlapping skill summary need review."),
                "blocking": .bool(false),
                "metadata": .object([
                    "kind": .string("wiki_cull_review"),
                    "cullBatchId": .string("cull_demo_1"),
                    "summary": .string("1 unused placeholder and 1 overlapping skill summary need review."),
                    "proposals": .array([
                        .object([
                            "path": .string("/projects/example-stub/index.md"),
                            "action": .string("delete"),
                            "reason": .string("Uninspected placeholder with zero reads, mounts, or hints."),
                        ]),
                        .object([
                            "path": .string("/skills/design.md"),
                            "action": .string("trim"),
                            "reason": .string("Overlaps native skill instructions; keep only local rules."),
                        ]),
                    ]),
                ]),
            ],
            decision: nil,
            createdAt: "2026-12-30T13:01:00.000Z",
            resolvedAt: nil
        ),
    ]

    public static let ledgerEntries: [LedgerEntry] = [
        LedgerEntry(
            seq: 100,
            id: "e_100",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-27T07:40:00.000Z",
            role: "human",
            text: "Let's shape the Pitchfork iOS app around Main chat first, with a fast Status tab and a Library hub for Pages and Whiteboards."
        ),
        LedgerEntry(
            seq: 101,
            id: "e_101",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-27T07:41:12.000Z",
            refs: [LedgerRef(target: "e_100", relation: "replies_to")],
            role: "assistant",
            text: "Agreed — keeping iOS single-trunk makes it far faster one-handed than shrinking the desktop Workbench.\n\n- **Main** opens instantly with thumb-zone dictation, photos, and the Smart Queue tray.\n- **Status** surfaces `Needs you`, Topic-grouped `Running` workers with 4-stage phases, and `Queued` items.\n- **Library** houses Pages, native SwiftUI `Canvas` Whiteboards, Wiki, Ledger, and Settings.",
            provider: "demo",
            model: "studio-preview",
            toolCalls: [
                CompactToolCall(name: "read_file", summary: "packages/cli/src/server.ts", ok: true, durationMs: 420),
                CompactToolCall(name: "read_file", summary: "apps/desktop/src/lib/types.ts", ok: true, durationMs: 290),
                CompactToolCall(name: "mcp_pitchfork_pitchfork_thread_fork", summary: "Native whiteboard zoom", ok: true, durationMs: 1120),
            ]
        ),
        LedgerEntry(
            seq: 102,
            id: "e_102",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-27T07:45:00.000Z",
            threadId: "thr_demo_canvas",
            title: "Native whiteboard zoom",
            goal: "Build pinch-to-zoom and sticky note pin drops using SwiftUI Canvas.",
            threadRole: "worker",
            host: "demo-host"
        ),
        LedgerEntry(
            seq: 103,
            id: "e_103",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-27T07:52:00.000Z",
            refs: [LedgerRef(target: "e_100", relation: "replies_to")],
            role: "assistant",
            text: "I also checked `packages/cli/src/extensions/apns.ts` — direct HTTP/2 APNs is already wired in `fkd`. On iOS, we store the device token locally and gracefully show the `fk notify apns-add` command until a REST enrollment shortcut is mounted.",
            provider: "demo",
            model: "studio-preview",
            toolCalls: [
                CompactToolCall(name: "read_file", summary: "packages/cli/src/extensions/apns.ts", ok: true, durationMs: 240),
                CompactToolCall(name: "run_command", summary: "grep push routes", ok: true, durationMs: 180),
            ]
        ),
        LedgerEntry(
            seq: 104,
            id: "e_104",
            kind: "thread_land",
            actor: "main",
            createdAt: "2026-12-27T07:58:00.000Z",
            threadId: "thr_demo_done_1",
            summary: "Ported tool-format.ts rules to Swift with SF Symbol categories.",
            landedBy: "main"
        ),
        LedgerEntry(
            seq: 105,
            id: "e_105",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-30T13:55:00.000Z",
            role: "assistant",
            text: "Morning check — all editor exports green, no stalled workers.\nLast export completed in 420ms.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_docs"
        ),
        LedgerEntry(
            seq: 106,
            id: "e_106",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-27T08:04:00.000Z",
            role: "human",
            text: "Score the Northstar intro email."
        ),
        LedgerEntry(
            seq: 107,
            id: "e_107",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-27T08:04:30.000Z",
            refs: [LedgerRef(target: "e_106", relation: "replies_to")],
            role: "assistant",
            text: "Scope fits and comp clears your floor. Draft reply is waiting in Inbox."
        ),
        LedgerEntry(
            seq: 108,
            id: "e_108",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-27T08:09:00.000Z",
            role: "human",
            text: "Check why the composer jumps on screenshot paste.",
            attachmentBlobs: [composerScreenshotBlobHash]
        ),
        LedgerEntry(
            seq: 109,
            id: "e_109",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-27T08:10:00.000Z",
            refs: [LedgerRef(target: "e_108", relation: "replies_to")],
            role: "assistant",
            text: "Fixed the inset resize timing in an isolated worktree. Ready to ship once you approve in Inbox."
        ),
    ]

    public static let ledgerTags: [String: LedgerTag] = [
        "100": LedgerTag(ledgerSeq: 100, topicId: "top_mobile", threadId: nil, routing: "stay_main", confidence: 0.94, reason: "iOS architecture", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T07:40:05.000Z"),
        "101": LedgerTag(ledgerSeq: 101, topicId: "top_mobile", threadId: nil, routing: "stay_main", confidence: 0.96, reason: "iOS architecture", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T07:41:14.000Z"),
        "103": LedgerTag(ledgerSeq: 103, topicId: "top_mobile", threadId: "thr_demo_apns", routing: "auto_fork", confidence: 0.88, reason: "APNs deep links", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T07:52:05.000Z"),
        "105": LedgerTag(ledgerSeq: 105, topicId: "top_queue", threadId: nil, routing: "stay_main", confidence: 0.92, reason: "LLM benchmark", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:02:05.000Z"),
        "106": LedgerTag(ledgerSeq: 106, topicId: "top_release", threadId: nil, routing: "stay_main", confidence: 0.95, reason: "Job search", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:04:05.000Z"),
        "107": LedgerTag(ledgerSeq: 107, topicId: "top_release", threadId: nil, routing: "stay_main", confidence: 0.95, reason: "Job search", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:04:35.000Z"),
        "108": LedgerTag(ledgerSeq: 108, topicId: "top_mobile", threadId: nil, routing: "stay_main", confidence: 0.97, reason: "Composer fix", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:09:05.000Z"),
        "109": LedgerTag(ledgerSeq: 109, topicId: "top_mobile", threadId: nil, routing: "stay_main", confidence: 0.97, reason: "Composer fix", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-27T08:10:05.000Z"),
    ]

    public static let attentionItems: [AttentionItem] = [
        AttentionItem(
            id: "att_demo_decision_1",
            kind: .decision,
            source: "ask_directive",
            threadKey: "main",
            topicId: "top_mobile",
            anchorEntryId: "e_109",
            anchorEntrySeq: 109,
            title: "Ship composer fix to TestFlight now?",
            body: "Insets hold steady at 0pt across folded and unfolded postures.",
            options: [
                AttentionOption(id: "ship_now", label: "Ship now", style: .primary),
                AttentionOption(id: "hold", label: "Hold for batch"),
            ],
            blocking: false,
            urgent: false,
            status: .open,
            createdAt: "2026-12-30T13:52:00.000Z",
            updatedAt: "2026-12-30T13:52:00.000Z"
        ),
        AttentionItem(
            id: "att_demo_approval_1",
            kind: .approval,
            source: "ask_human",
            threadKey: "thr_demo_apns",
            threadId: "thr_demo_apns",
            topicId: "top_mobile",
            anchorEntryId: "e_103",
            anchorEntrySeq: 103,
            title: "Allow push key rotation on daemon?",
            body: "Updates APNs signing config for mobile alerts only.",
            blocking: true,
            urgent: true,
            status: .open,
            legacyRef: "apr_demo_1",
            createdAt: "2026-12-30T13:55:00.000Z",
            updatedAt: "2026-12-30T13:55:00.000Z"
        ),
        AttentionItem(
            id: "att_demo_secret_1",
            kind: .secret,
            source: "ask_human",
            threadKey: "main",
            topicId: "top_release",
            anchorEntryId: "e_107",
            anchorEntrySeq: 107,
            title: "Provide API token for release checks",
            body: "Saved directly to the daemon vault (0600); never enters chat or logs.",
            secretMeta: AttentionSecretMeta(name: "RELEASE_API_TOKEN", envFile: ".env.local", injectThreads: false),
            blocking: false,
            urgent: false,
            status: .open,
            createdAt: "2026-12-30T13:58:00.000Z",
            updatedAt: "2026-12-30T13:58:00.000Z"
        ),
        AttentionItem(
            id: "att_demo_notice_1",
            kind: .notice,
            source: "monologue",
            threadKey: "main",
            topicId: "top_queue",
            title: "Nightly benchmark loop paused after 2 retries",
            body: "GPU memory headroom dropped below threshold on host.",
            action: AttentionAction(label: "Resume", kind: .resumeMonologue, target: "bench_loop"),
            blocking: false,
            urgent: false,
            status: .open,
            createdAt: "2026-12-30T13:59:00.000Z",
            updatedAt: "2026-12-30T13:59:00.000Z"
        ),
    ]

    public static let canonicalInbox: [CanonicalInboxItem] = [
        CanonicalInboxItem(
            id: "inb_demo_sign",
            sourceKind: "approval",
            sourceId: "apr_demo_sign",
            priority: 10,
            title: "Ship mobile build with refreshed key?",
            body: "Signing key refreshed cleanly. Diff touches release signing configuration only. Costly external upload — default is hold until you tap Approve.",
            payload: ["diff": .string("- TEAM_REF = OLD_REF\n+ TEAM_REF = $(TEAM_ID)")],
            status: "open",
            createdAt: "2026-12-30T13:55:00.000Z",
            updatedAt: "2026-12-30T13:55:00.000Z",
            replyTier: InboxReplyTier.needsReply.rawValue,
            topicId: "top_mobile"
        ),
        CanonicalInboxItem(
            id: "inb_demo_intro",
            sourceKind: "ask_human",
            sourceId: "q_demo_intro",
            priority: 20,
            title: "Reply to Northstar intro?",
            body: "Hiring lead asked for two slots next week. Comp band clears your floor. Sending waits on your explicit reply.",
            payload: ["diff": .string("- includeAvailability: false\n+ includeAvailability: true")],
            status: "open",
            createdAt: "2026-12-30T13:20:00.000Z",
            updatedAt: "2026-12-30T13:20:00.000Z",
            replyTier: InboxReplyTier.needsReply.rawValue,
            topicId: "top_release"
        ),
        CanonicalInboxItem(
            id: "inb_demo_digest",
            sourceKind: "ask_human",
            sourceId: "q_demo_digest",
            priority: 30,
            title: "Pause old weekly digest script?",
            body: "Zero opens in three weeks. Pausing rolls highlights into Updates & Briefs instead.",
            payload: ["diff": .string("- weeklyDigest: true\n+ weeklyDigest: false")],
            status: "open",
            createdAt: "2026-12-30T11:05:00.000Z",
            updatedAt: "2026-12-30T11:05:00.000Z",
            replyTier: InboxReplyTier.needsReply.rawValue,
            topicId: "top_digest"
        ),
    ]

    public static let queuedMessages: [QueuedMessageItem] = [
        QueuedMessageItem(
            id: "q_demo_1",
            text: "Add pull-to-refresh on Status and make sure running elapsed timers tick smoothly.",
            createdAt: "2026-12-27T08:03:00.000Z",
            groupId: "grp_polish",
            triageDecision: QueuedTriageDecision(action: "sequence", reason: "Follow-up polish on Pitchfork", confidence: 0.86, topicId: "top_mobile", topicTitle: "Pitchfork")
        ),
        QueuedMessageItem(
            id: "q_demo_2",
            text: "Double-check VoiceOver labels on the composer icon buttons.",
            createdAt: "2026-12-27T08:03:30.000Z",
            groupId: "grp_polish"
        ),
        QueuedMessageItem(
            id: "q_demo_3",
            text: "Audit offline snapshot cache size limits and add a manual clear button in Settings.",
            createdAt: "2026-12-27T08:04:10.000Z",
            triageDecision: QueuedTriageDecision(action: "would_fork", reason: "Independent storage task", confidence: 0.91, topicId: "top_mobile", topicTitle: "Pitchfork")
        ),
    ]

    public static let statusBoard = StatusBoardResponse(
        needsYou: [
            StatusBoardItem(
                id: "need_apr_1",
                section: "needs_you",
                kind: "approval",
                title: "APNs interruption level",
                subtitle: "Time-sensitive for approvals only, or also worker completions?",
                status: "waiting_human",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                threadId: "thr_demo_apns",
                approvalId: "apr_demo_1",
                createdAt: "2026-12-27T08:02:00.000Z",
                updatedAt: "2026-12-27T08:02:00.000Z"
            ),
            StatusBoardItem(
                id: "need_land_1",
                section: "needs_you",
                kind: "worker",
                title: "Push deep-link router",
                subtitle: "Ready to land · UNNotificationCategory actions added",
                status: "ready_to_land",
                phase: .wrappingUp,
                currentAction: "Waiting for supervisor review",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                threadId: "thr_demo_apns",
                ledgerSeq: 103,
                createdAt: "2026-12-27T07:32:00.000Z",
                updatedAt: "2026-12-27T08:04:00.000Z"
            ),
        ],
        running: [
            StatusBoardItem(
                id: "run_1",
                section: "running",
                kind: "worker",
                title: "Native whiteboard zoom",
                subtitle: "SwiftUI Canvas gestures",
                status: "active",
                phase: .building,
                currentAction: "Wiring magnification and sticky pin drop",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                threadId: "thr_demo_canvas",
                ledgerSeq: 102,
                createdAt: "2026-12-27T07:45:00.000Z",
                updatedAt: "2026-12-27T08:06:00.000Z"
            ),
            StatusBoardItem(
                id: "run_2",
                section: "running",
                kind: "branch",
                title: "Smart Queue UX branch",
                subtitle: "Interactive branch",
                status: "active",
                phase: .testing,
                currentAction: "Comparing batch ungroup gestures",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                threadId: "thr_demo_queue",
                ledgerSeq: 104,
                createdAt: "2026-12-27T07:50:00.000Z",
                updatedAt: "2026-12-27T08:05:00.000Z"
            ),
        ],
        queued: [
            StatusBoardItem(
                id: "q_item_1",
                section: "queued",
                kind: "task",
                title: "Add pull-to-refresh on Status",
                subtitle: "Grouped · Sequenced",
                status: "queued",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                createdAt: "2026-12-27T08:03:00.000Z",
                updatedAt: "2026-12-27T08:03:00.000Z"
            ),
        ],
        recentlyDone: [
            StatusBoardItem(
                id: "done_1",
                section: "done",
                kind: "worker",
                title: "Humanized tool tombstones",
                subtitle: "Landed · ToolFormatter port",
                status: "landed",
                topicId: "top_mobile",
                topicTitle: "Pitchfork",
                threadId: "thr_demo_done_1",
                ledgerSeq: 104,
                createdAt: "2026-12-27T06:40:00.000Z",
                updatedAt: "2026-12-27T07:10:00.000Z"
            ),
        ],
        topics: topics,
        ledgerTags: ledgerTags,
        triageMode: "tag_only"
    )

    public static let installedSkills: [InstalledSkill] = [
        InstalledSkill(slug: "swarm", title: "Swarm", summary: "Fan out parallel workers on independent slices", source: "global"),
        InstalledSkill(slug: "design", title: "Design", summary: "Render, critique, and refine UI visuals", source: "global"),
        InstalledSkill(slug: "wiki-maintenance", title: "Wiki Maintenance", summary: "Propose, split, lint, and cull wiki pages", source: "global"),
    ]

    public static let wikiUsageByPath: [String: WikiUsageStats] = [
        "/root.md": WikiUsageStats(path: "/root.md", reads: 12, mounts: 24, hints: 4, lastUsedAt: "2026-12-30T14:00:00.000Z", lastKind: "mount"),
        "/projects/pitchfork/index.md": WikiUsageStats(path: "/projects/pitchfork/index.md", reads: 8, mounts: 14, hints: 6, lastUsedAt: "2026-12-30T13:45:00.000Z", lastKind: "read"),
        "/projects/pitchfork/desktop.md": WikiUsageStats(path: "/projects/pitchfork/desktop.md", reads: 4, mounts: 6, hints: 3, lastUsedAt: "2026-12-30T12:20:00.000Z", lastKind: "hint"),
        "/skills/design.md": WikiUsageStats(path: "/skills/design.md", reads: 0, mounts: 0, hints: 0),
    ]

    public static let wikiCullBatches: [WikiCullBatch] = [
        WikiCullBatch(
            id: "cull_demo_1",
            status: .pendingReview,
            summary: "1 unused placeholder and 1 overlapping skill summary need review.",
            proposals: [
                WikiCullProposal(
                    path: "/projects/example-stub/index.md",
                    action: "delete",
                    reason: "Uninspected placeholder with zero reads, mounts, or hints."
                ),
                WikiCullProposal(
                    path: "/skills/design.md",
                    action: "trim",
                    reason: "Overlaps native skill instructions; keep only local rules."
                )
            ],
            threadId: "thr_demo_cull",
            createdAt: "2026-12-30T13:00:00.000Z"
        )
    ]

    public static let pages: [PageDetail] = [
        PageDetail(
            id: "pg_demo_spec",
            relPath: "specs/pitchfork-ios-mobile-app-spec.md",
            title: "Pitchfork iOS Mobile App Spec",
            kind: "spec",
            status: "active",
            pinned: true,
            rev: "demo-rev-1",
            createdAt: "2026-12-27T07:30:00.000Z",
            updatedAt: "2026-12-27T08:05:00.000Z",
            body: """
            # Pitchfork iOS Mobile App Spec

            Mobile is a **single-trunk pocket companion** to `fkd`.

            | Surface | Role |
            | --- | --- |
            | Main | Continuous transcript, dictation, Smart Queue |
            | Status | Needs you, Topic-grouped Running, Queued, Done |
            | Library | Pages, Whiteboards, Wiki, Ledger, Settings |

            ## Principles
            - Keep navigation thumb-reachable with native iOS sheets.
            - Humanize tool calls into crisp single-line tombstones.
            - Store credentials only in the iOS Keychain.
            """,
            comments: [
                PageComment(
                    id: "pc_1",
                    pageId: "pg_demo_spec",
                    body: "Keep the Whiteboard pin drop single-tap when Comment mode is active.",
                    quote: "Pages, Whiteboards, Wiki, Ledger, Settings",
                    sectionHeading: "Pitchfork iOS Mobile App Spec",
                    author: "human",
                    state: "draft",
                    status: "draft",
                    createdAt: "2026-12-27T08:01:00.000Z"
                )
            ],
            threadId: nil
        ),
        PageDetail(
            id: "pg_demo_triage",
            relPath: "notes/smart-queue-triage.md",
            title: "Smart Queue Triage Rules",
            kind: "note",
            status: "active",
            pinned: false,
            rev: "demo-rev-2",
            createdAt: "2026-12-27T06:50:00.000Z",
            updatedAt: "2026-12-27T07:12:00.000Z",
            body: """
            # Smart Queue Triage Rules

            Messages sent while Main is busy enter the docked Smart Queue tray.

            - **Sequenced:** Related follow-ups wait and batch cleanly.
            - **Would fork:** Independent topics offer a 1-tap `Fork now` chip.
            - **Auto-forked:** When enabled, spawns a worker and keeps Main thin.
            """,
            comments: [],
            threadId: "thr_demo_queue"
        ),
    ]

    public static let designs: [DesignDetail] = [
        DesignDetail(
            id: "dsn_demo_arch",
            title: "Mobile Navigation Map",
            status: "active",
            rev: "demo-design-1",
            updatedAt: "2026-12-27T08:04:00.000Z",
            screens: [
                DesignScreen(
                    id: "scr_main",
                    round: 1,
                    title: "Main Chat Preview",
                    caption: "Compact thumb-zone composer mockup",
                    viewport: DesignViewport(width: 390, height: 844, preset: "mobile"),
                    version: 1,
                    htmlRev: "v1",
                    position: DesignPoint(x: 40, y: 40),
                    updatedAt: "2026-12-27T08:00:00.000Z"
                )
            ],
            comments: [
                DesignComment(
                    id: "dc_1",
                    designId: "dsn_demo_arch",
                    screenId: "scr_main",
                    body: "Great contrast on the charcoal card chrome.",
                    pin: 1,
                    state: "open",
                    anchor: DesignPoint(x: 200, y: 120),
                    createdAt: "2026-12-27T07:59:00.000Z"
                )
            ],
            board: DesignBoard(
                version: 1,
                updatedAt: "2026-12-27T08:04:00.000Z",
                updatedBy: "human",
                elements: [
                    WhiteboardElement(id: "el_1", kind: "shape", shape: "round", x: 60, y: 80, w: 180, h: 90, label: "Main Trunk", color: "#7DA8F0"),
                    WhiteboardElement(id: "el_2", kind: "shape", shape: "round", x: 310, y: 80, w: 180, h: 90, label: "Status Board", color: "#59BB88"),
                    WhiteboardElement(id: "el_3", kind: "shape", shape: "round", x: 560, y: 80, w: 180, h: 90, label: "Library Hub", color: "#E5A94D"),
                    WhiteboardElement(id: "el_4", kind: "arrow", x1: 240, y1: 125, x2: 310, y2: 125, label: "badge", color: "#9BA3B0"),
                    WhiteboardElement(id: "el_5", kind: "arrow", x1: 490, y1: 125, x2: 560, y2: 125, color: "#9BA3B0"),
                    WhiteboardElement(id: "el_6", kind: "shape", shape: "sticky", x: 180, y: 240, w: 200, h: 110, label: "Tap any worker card to open ThreadDetailSheet", color: "#E5A94D"),
                    WhiteboardElement(id: "el_7", kind: "text", x: 60, y: 28, w: 320, text: "Pitchfork Mobile Information Architecture", fontSize: 18),
                    WhiteboardElement(
                        id: "el_8",
                        kind: "draw",
                        color: "#7DA8F0",
                        width: 2.5,
                        points: [[60, 195], [150, 210], [260, 200], [360, 215], [480, 202]]
                    ),
                ]
            )
        )
    ]

    public static let wikiEntries: [WikiTreeEntry] = [
        WikiTreeEntry(path: "/root.md", title: "Operating Root", summary: "Universal operating contract, taxonomy, and rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        WikiTreeEntry(path: "/domains/design/index.md", title: "Design Domain", summary: "Shared product and visual design craft rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
        WikiTreeEntry(path: "/domains/writing-style.md", title: "Writing Style", summary: "Clear, direct, concrete Simple English rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        WikiTreeEntry(path: "/projects/pitchfork/index.md", title: "Pitchfork", summary: "Continuous trunk agent, autonomous workers, immutable ledger, and Wiki.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
        WikiTreeEntry(path: "/projects/pitchfork/desktop.md", title: "Desktop & Mobile", summary: "Thin client architecture and Workbench parity guidelines.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        WikiTreeEntry(path: "/skills/design.md", title: "Design Skill", summary: "Iterative visual verification workflow.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
    ]

    public static let wikiBodies: [String: String] = [
        "/root.md": "# Operating Root\n\nPitchfork runs one continuous trunk agent backed by an immutable ledger, recursive threads, and a Git-backed Wiki.",
        "/projects/pitchfork/index.md": "# Pitchfork\n\nUse canonical terms everywhere: **Main**, **Branch**, **Worker**, **Task**, and **Topic**.",
        "/projects/pitchfork/desktop.md": "# Desktop & Mobile\n\nKeep clients thin over `fkd`. Mobile stays single-trunk with thumb-first navigation.",
        "/domains/design/index.md": "# Design Domain\n\nStay conventional in mechanics and distinctive in voice. Protect useful operational density.",
        "/domains/writing-style.md": "# Writing Style\n\nWrite short, direct, active sentences with concrete facts.",
        "/skills/design.md": "# Design Skill\n\nInspect rendered pixels, never judge taste from source code alone.",
    ]

    public static let providers: [ProviderInfo] = [
        ProviderInfo(id: "antigravity", enabled: true, defaultModel: "studio-default", loginCommand: nil, capabilities: ProviderCapabilities(steerMode: "steer", reasoningLevels: ["low", "medium", "high"]), health: ProviderHealth(status: "ok", version: "1.0", message: "Connected", authenticated: true)),
        ProviderInfo(id: "codex", enabled: true, defaultModel: "codex-default", loginCommand: nil, capabilities: ProviderCapabilities(steerMode: "steer", reasoningLevels: ["low", "medium", "high"]), health: ProviderHealth(status: "ok", version: "1.0", message: "Connected", authenticated: true)),
        ProviderInfo(id: "opencode", enabled: false, defaultModel: nil, loginCommand: nil, capabilities: ProviderCapabilities(steerMode: "queue", reasoningLevels: ["medium"]), health: ProviderHealth(status: "idle", version: nil, message: "Disabled", authenticated: false)),
    ]

    public static let demoScreenHTML = """
    <!doctype html>
    <html><head><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      body { font-family: -apple-system, sans-serif; background: #111214; color: #EDEEF1; padding: 20px; margin: 0; }
      .card { background: #1E1F23; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; padding: 14px; margin-bottom: 12px; }
      .pill { display: inline-block; font-size: 11px; padding: 3px 8px; border-radius: 999px; background: rgba(125,168,240,.16); color: #7DA8F0; }
      h2 { font-size: 16px; margin: 8px 0 6px; }
      p { font-size: 13px; color: #B0B4BC; line-height: 1.45; margin: 0; }
    </style></head>
    <body>
      <span class="pill">Preview Screen · v1</span>
      <h2>Main Chat Mobile Frame</h2>
      <div class="card"><p>Single-trunk transcript rendered in a sandboxed WKWebView with zero bearer tokens in frame URLs.</p></div>
      <div class="card"><p>Smart Queue tray docks directly above the thumb-zone composer.</p></div>
    </body></html>
    """

    public static func snapshot() -> SnapshotResponse {
        SnapshotResponse(
            status: StatusSnapshot(
                latestSeq: 104,
                wikiCommit: "demo9a4c",
                defaultProvider: "antigravity",
                activeMainSegment: SegmentRecord(
                    id: "seg_demo_1",
                    ownerId: "main",
                    ordinal: 1,
                    provider: "antigravity",
                    model: "studio-preview",
                    host: "demo-host",
                    cwd: nil,
                    status: "active",
                    startedAt: "2026-12-27T07:35:00.000Z"
                ),
                activeThreads: threads.filter { $0.typedStatus.isActive },
                activeTurns: [],
                usage: [
                    "main": OwnerUsageSnapshot(
                        segmentId: "seg_demo_1",
                        contextTokens: 84_200,
                        maxTokens: 1_000_000,
                        inputTokens: 64_100,
                        outputTokens: 20_100,
                        updatedAt: "2026-12-27T08:05:00.000Z"
                    )
                ],
                pendingApprovalsCount: approvals.count,
                pendingWikiProposalsCount: 0
            ),
            settings: [
                "triage": .object(["mode": .string("tag_only"), "provider": .string("custom"), "model": .string("decision-default")]),
            ],
            ledger: SnapshotLedger(entries: ledgerEntries, latestSeq: 104),
            threads: threads,
            approvals: approvals,
            proposals: [],
            wiki: SnapshotWiki(wikiCommit: "demo9a4c", entries: wikiEntries),
            queuedMessages: ["main": queuedMessages],
            statusBoard: statusBoard,
            ledgerTags: ledgerTags,
            usage: [
                "main": OwnerUsageSnapshot(
                    segmentId: "seg_demo_1",
                    contextTokens: 84_200,
                    maxTokens: 1_000_000,
                    inputTokens: 64_100,
                    outputTokens: 20_100,
                    updatedAt: "2026-12-27T08:05:00.000Z"
                )
            ]
        )
    }

    public static func threadDetail(for thread: ThreadSummary) -> ThreadDetailResponse {
        ThreadDetailResponse(
            threadId: thread.id,
            thread: thread,
            events: [
                ThreadEvent(seq: 1, ts: thread.createdAt, kind: "message", actor: "human", text: thread.goal, callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
                ThreadEvent(seq: 2, ts: thread.updatedAt, kind: "tool_result", actor: nil, text: nil, callId: "c1", tool: "read_file", ok: true, summary: "Inspected core layout files", output: nil, message: nil),
                ThreadEvent(seq: 3, ts: thread.updatedAt, kind: "message", actor: "assistant", text: thread.landSummary ?? "Working through the implementation cleanly.", callId: nil, tool: nil, ok: nil, summary: nil, output: nil, message: nil),
            ],
            totalEvents: 3,
            finalMessage: thread.landSummary.map { ThreadDetailResponse.FinalMessage(text: $0, truncated: false) },
            worktree: ThreadWorktreeInfo(
                path: "worktrees/\(thread.id)",
                headSha: "abc1234",
                dirty: false,
                aheadOfBase: 2,
                diffStat: "3 files changed, 184 insertions(+)",
                changedFiles: ["apps/mobile/Sources/Core/Models.swift"]
            ),
            subtree: []
        )
    }

    // MARK: - Extension System v2 Demo Fixtures

    public static let extensionsList: [ExtensionManifest] = [
        ExtensionManifest(
            id: "tasks",
            name: "Tasks & Smart Queue",
            version: "0.1.0",
            description: "Message queueing, batching, and triage.",
            source: "builtin",
            loaded: true,
            enabled: true,
            approved: true,
            status: "loaded"
        ),
        ExtensionManifest(
            id: "pages",
            name: "Pages",
            version: "0.1.0",
            description: "Markdown specs, plans, and inline review comments.",
            source: "builtin",
            loaded: true,
            enabled: true,
            approved: true,
            status: "loaded"
        ),
        ExtensionManifest(
            id: "ops-status",
            name: "Ops Status",
            version: "1.4.0",
            description: "Live service health, restart actions, and scheduled probes.",
            views: [
                ExtensionViewDescriptor(id: "overview", title: "Service Health", description: "Checks, latency, and quick actions.", kind: "list_detail"),
                ExtensionViewDescriptor(id: "metrics", title: "SLA Summary", description: "Key uptime and error metrics.", kind: "kv"),
            ],
            commands: [
                ExtensionCommandDescriptor(name: "ops", description: "Open Ops Status overview"),
            ],
            approvedHash: "sha256:9f4b2c8a1e7d3f6012ab34cd56ef789012ab34cd",
            manifestHash: "sha256:9f4b2c8a1e7d3f6012ab34cd56ef789012ab34cd",
            configSchema: .object([
                "type": .string("object"),
                "required": .array([.string("environment")]),
                "properties": .object([
                    "environment": .object([
                        "type": .string("string"),
                        "title": .string("Environment"),
                        "enum": .array([.string("production"), .string("staging"), .string("local")]),
                        "default": .string("production"),
                    ]),
                    "pollIntervalSec": .object([
                        "type": .string("integer"),
                        "title": .string("Poll Interval (seconds)"),
                        "minimum": .number(10),
                        "maximum": .number(3600),
                        "default": .number(60),
                    ]),
                    "alertOnDegraded": .object([
                        "type": .string("boolean"),
                        "title": .string("Notify when degraded"),
                        "default": .bool(true),
                    ]),
                    "webhookToken": .object([
                        "type": .string("string"),
                        "title": .string("Webhook Token"),
                        "format": .string("password"),
                        "description": .string("Stored securely outside settings.json."),
                    ]),
                ]),
            ]),
            source: "user",
            loaded: true,
            enabled: true,
            approved: true,
            capabilities: ["ui:slots", "routes:private", "settings:own"],
            approvedCapabilities: ["ui:slots", "routes:private", "settings:own"],
            status: "loaded"
        ),
        ExtensionManifest(
            id: "metrics-panel",
            name: "Metrics Panel",
            version: "0.9.0",
            description: "Sandboxed latency panel with native fallback view.",
            views: [
                ExtensionViewDescriptor(id: "fallback", title: "Latency Table", description: "Declarative fallback view.", kind: "table"),
            ],
            panels: [
                ExtensionWebPanelDescriptor(
                    id: "live",
                    title: "Live Metrics",
                    description: "Bridged via pf-panel-rpc/v1 with connect-src 'none'.",
                    asset: "panel.html",
                    fallbackViewId: "fallback"
                ),
            ],
            approvedHash: "sha256:1a2b3c4d5e6f78901234567890abcdef12345678",
            manifestHash: "sha256:7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e",
            hookHealth: ExtensionHookHealth(
                owner: "metrics-panel",
                failures: 5,
                consecutiveFailures: 5,
                tripped: true,
                lastError: "turn.after_finish timed out after 5000ms",
                lastHook: "turn.after_finish"
            ),
            source: "user",
            loaded: true,
            enabled: true,
            approved: false,
            capabilities: ["ui:web-panel", "routes:private", "network:outbound", "hooks:runtime"],
            approvedCapabilities: ["ui:web-panel", "routes:private"],
            escalatedCapabilities: ["network:outbound", "hooks:runtime"],
            status: "escalation",
            loadError: "Escalation paused — requests network:outbound, hooks:runtime"
        ),
        ExtensionManifest(
            id: "custom-widget",
            name: "Timeline Widget",
            version: "2.0.0",
            description: "Trusted Desktop React directive renderer with Mobile fallback.",
            views: [
                ExtensionViewDescriptor(id: "summary", title: "Widget Summary", description: "Native view for Mobile and Terminal.", kind: "kv"),
            ],
            source: "user",
            loaded: true,
            enabled: true,
            approved: true,
            capabilities: ["ui:frontend", "ui:slots"],
            approvedCapabilities: ["ui:frontend", "ui:slots"],
            status: "loaded"
        ),
    ]

    public static func extensionSettingsValues(extId: String) -> [String: JSONValue] {
        if extId == "ops-status" {
            return [
                "environment": .string("staging"),
                "pollIntervalSec": .number(45),
                "alertOnDegraded": .bool(true),
            ]
        }
        return [:]
    }

    public static func extensionViewPayload(extId: String, viewId: String) -> ExtensionViewPayload {
        if extId == "metrics-panel" || viewId == "fallback" {
            return ExtensionViewPayload(
                kind: "table",
                title: "Latency Summary",
                summary: "Fallback declarative view while the Tier-B panel is unavailable or paused.",
                columns: ["Route", "p50", "p95", "Errors"],
                rows: [
                    ["/api/v1/status", "12 ms", "28 ms", "0.0%"],
                    ["/api/v1/main/message", "184 ms", "410 ms", "0.2%"],
                    ["/ext/ops-status/health", "9 ms", "19 ms", "0.0%"],
                ]
            )
        }
        if viewId == "metrics" || viewId == "summary" {
            return ExtensionViewPayload(
                kind: "kv",
                title: extId == "custom-widget" ? "Widget Summary" : "SLA Summary",
                summary: extId == "custom-widget"
                    ? "Desktop-only UI extension showing its declarative fallback on Mobile."
                    : "Rolling 24-hour service health metrics.",
                entries: [
                    ExtensionKvEntry(key: "Uptime", value: "99.98%"),
                    ExtensionKvEntry(key: "Median latency", value: "14 ms"),
                    ExtensionKvEntry(key: "Healthy checks", value: "3 / 4"),
                    ExtensionKvEntry(key: "Last probe", value: "12s ago"),
                ]
            )
        }
        return ExtensionViewPayload(
            kind: "list_detail",
            title: "Service Health",
            summary: "3 checks configured · updated 12s ago",
            items: [
                ExtensionViewItem(
                    id: "api-gateway",
                    label: "API Gateway",
                    badge: "Healthy",
                    description: "12 ms median · 99.99% uptime",
                    detailMarkdown: "Responding on loopback health probe with valid TLS cert (expires in 68 days).",
                    actions: [
                        ExtensionViewActionDef(
                            id: "restart",
                            label: "Restart",
                            key: "r",
                            style: "danger",
                            confirm: "Restart API Gateway? Active requests may briefly pause."
                        ),
                        ExtensionViewActionDef(
                            id: "run_probe",
                            label: "Run probe…",
                            key: "p",
                            style: "primary",
                            fields: [
                                ExtensionActionFieldDef(
                                    name: "region",
                                    label: "Probe region",
                                    kind: "select",
                                    required: true,
                                    options: ["us-east", "us-west", "eu-central"],
                                    allowCustom: true
                                ),
                                ExtensionActionFieldDef(
                                    name: "timeoutSec",
                                    label: "Timeout (seconds)",
                                    kind: "number",
                                    required: true,
                                    defaultValue: .number(15)
                                ),
                                ExtensionActionFieldDef(
                                    name: "verbose",
                                    label: "Include trace headers",
                                    kind: "boolean",
                                    defaultValue: .bool(false)
                                ),
                            ]
                        ),
                    ]
                ),
                ExtensionViewItem(
                    id: "queue-worker",
                    label: "Queue Worker",
                    badge: "Degraded",
                    description: "184 ms p95 · 2 retries pending",
                    detailMarkdown: "Last batch finished with transient timeout warnings. Retry backlog is draining.",
                    actions: [
                        ExtensionViewActionDef(id: "drain", label: "Flush queue", style: "default"),
                    ]
                ),
                ExtensionViewItem(
                    id: "artifact-store",
                    label: "Artifact Store",
                    badge: "Healthy",
                    description: "9 ms median · 42% disk free"
                ),
            ],
            globalActions: [
                ExtensionViewActionDef(id: "refresh_all", label: "Probe all", style: "primary"),
            ]
        )
    }

    public static func extensionPanelHTML(extId: String, panelId: String) -> String {
        """
        <!doctype html>
        <html lang="en">
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Live Metrics</title>
        <style>
          body {
            margin: 0;
            padding: 16px;
            background: var(--orbit-bg, #111214);
            color: var(--orbit-text, #e6e8ec);
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
          }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 14px; }
          .card {
            background: var(--orbit-surface, #1a1b1f);
            border: 1px solid var(--orbit-border, #2c2f36);
            border-radius: 10px;
            padding: 12px;
          }
          .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--orbit-muted, #9aa0ab); margin-bottom: 4px; }
          .value { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }
          .bars-wrap { display: flex; align-items: stretch; gap: 8px; padding-top: 10px; }
          .y-axis { display: flex; flex-direction: column; justify-content: space-between; font-size: 10px; color: var(--orbit-muted, #9aa0ab); font-variant-numeric: tabular-nums; padding-bottom: 2px; }
          .bars { flex: 1; display: flex; align-items: flex-end; gap: 6px; height: 96px; }
          .bar { flex: 1; border-radius: 4px 4px 2px 2px; background: var(--orbit-accent, #6aa2ff); opacity: 0.85; }
          .row { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; gap: 8px; }
          .btn {
            border: 1px solid var(--orbit-border, #2c2f36);
            background: var(--orbit-surface, #1a1b1f);
            color: var(--orbit-text, #e6e8ec);
            border-radius: 8px;
            padding: 9px 14px;
            font-size: 13px;
            font-weight: 600;
          }
          .note { font-size: 12px; color: var(--orbit-muted, #9aa0ab); line-height: 1.4; }
        </style>
        </head>
        <body>
          <div class="grid">
            <div class="card"><div class="label">Requests / min</div><div class="value" id="rpm">1,284</div></div>
            <div class="card"><div class="label">p95 Latency</div><div class="value" id="p95">28 ms</div></div>
            <div class="card"><div class="label">Error Rate</div><div class="value">0.08%</div></div>
            <div class="card"><div class="label">Active Checks</div><div class="value">3 / 3</div></div>
          </div>
          <div class="card">
            <div class="label">Latency Window (ms, last 12 intervals)</div>
            <div class="bars-wrap">
              <div class="y-axis"><span>50</span><span>25</span><span>0</span></div>
              <div class="bars">
                <div class="bar" style="height:36%"></div>
                <div class="bar" style="height:52%"></div>
                <div class="bar" style="height:44%"></div>
                <div class="bar" style="height:68%"></div>
                <div class="bar" style="height:41%"></div>
                <div class="bar" style="height:32%"></div>
                <div class="bar" style="height:48%"></div>
                <div class="bar" style="height:74%"></div>
                <div class="bar" style="height:58%"></div>
                <div class="bar" style="height:43%"></div>
                <div class="bar" style="height:39%"></div>
                <div class="bar" style="height:46%"></div>
              </div>
            </div>
          </div>
          <div class="row">
            <button class="btn" id="pingBtn" type="button">Check Route Health</button>
            <div class="note" id="status">Last check OK</div>
          </div>
          <script>
            if (window.pitchfork) {
              document.getElementById('pingBtn').onclick = function() {
                window.pitchfork.route.fetch('GET', '/health').then(function(r) {
                  document.getElementById('status').textContent = 'Route OK (HTTP ' + r.status + ')';
                }).catch(function(e) {
                  document.getElementById('status').textContent = e.message;
                });
              };
            }
          </script>
        </body>
        </html>
        """
    }
}
