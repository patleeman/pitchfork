import Foundation
import XCTest
@testable import PitchforkMobile

final class WikiCullApprovalTests: XCTestCase {

    func testActionCopyDistinguishesDeleteFromTrimAndMerge() {
        let mixed = WikiCullActionCopy.make(for: [
            WikiCullProposal(path: "/projects/example-stub/index.md", action: "delete", reason: "Unused stub"),
            WikiCullProposal(path: "/skills/example-skill.md", action: "trim", reason: "Overlap"),
            WikiCullProposal(path: "/domains/example.md", action: "merge", reason: "Duplicate", targetPath: "/root.md"),
        ])
        XCTAssertTrue(mixed.isDestructive)
        XCTAssertEqual(mixed.deleteCount, 1)
        XCTAssertEqual(mixed.followUpCount, 2)
        XCTAssertEqual(mixed.primaryLabel, "Apply deletions (1)")
        XCTAssertEqual(mixed.confirmLabel, "Confirm delete (1)")
        XCTAssertTrue(mixed.helperNote.contains("2 trim/merge suggestions"))

        let trimOnly = WikiCullActionCopy.make(for: [
            WikiCullProposal(path: "/skills/example-skill.md", action: "trim", reason: "Overlap"),
        ])
        XCTAssertFalse(trimOnly.isDestructive)
        XCTAssertEqual(trimOnly.primaryLabel, "Mark reviewed")
        XCTAssertTrue(trimOnly.helperNote.contains("No automatic deletions"))

        let promoteOnly = WikiCullActionCopy.make(for: [
            WikiCullProposal(path: "/projects/a/notes.md", action: "promote", reason: "General rule", targetPath: "/domains/doctrine.md"),
        ])
        XCTAssertFalse(promoteOnly.isDestructive)
        XCTAssertEqual(promoteOnly.primaryLabel, "Mark reviewed")
        XCTAssertTrue(promoteOnly.helperNote.contains("1 promote suggestion needs manual follow-up"))

        let withPromote = WikiCullActionCopy.make(for: [
            WikiCullProposal(path: "/projects/example-stub/index.md", action: "delete", reason: "Unused stub"),
            WikiCullProposal(path: "/skills/example-skill.md", action: "trim", reason: "Overlap"),
            WikiCullProposal(path: "/projects/a/notes.md", action: "promote", reason: "General rule", targetPath: "/root.md"),
        ])
        XCTAssertTrue(withPromote.isDestructive)
        XCTAssertEqual(withPromote.primaryLabel, "Apply deletions (1)")
        XCTAssertTrue(withPromote.helperNote.contains("2 trim/merge/promote suggestions"))
    }

    func testMatcherStrictlyLinksAskHumanCullApprovalsAndSanitizesReasons() {
        let batchId = "cull_01MB4ZZRFDGXJY5W5G6FTK94H8"
        let batch = WikiCullBatch(
            id: batchId,
            status: .pendingReview,
            summary: "1 unused stub and 1 overlapping skill found.",
            proposals: [
                WikiCullProposal(path: "/projects/example-stub/index.md", action: "delete", reason: "Zero hits (\(batchId))"),
                WikiCullProposal(path: "/skills/example-skill.md", action: "trim", reason: "Overlaps native skill"),
            ]
        )

        // Provider approval mentioning a cull ID MUST NOT link or trigger cull UI.
        let providerApproval = ApprovalItem(
            id: "apr_provider",
            threadId: "main",
            source: "provider",
            status: "pending",
            request: [
                "kind": .string("approval"),
                "title": .string("Run check on \(batchId)"),
                "command": .string("echo \(batchId)"),
            ],
            decision: nil,
            createdAt: "2026-12-31T00:00:00.000Z",
            resolvedAt: nil
        )
        XCTAssertNil(providerApproval.rawCullBatchId)
        XCTAssertFalse(providerApproval.isWikiCullReview)
        XCTAssertNil(WikiCullApprovalMatcher.resolve(approval: providerApproval, batches: [batch]))

        // Arbitrary user question mentioning a cull ID mid-sentence MUST NOT link.
        let midSentenceQuestion = ApprovalItem(
            id: "apr_mid",
            threadId: "main",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Should I mention \(batchId) in the notes?"),
                "blocking": .bool(false),
            ],
            decision: nil,
            createdAt: "2026-12-31T00:00:00.000Z",
            resolvedAt: nil
        )
        XCTAssertNil(midSentenceQuestion.rawCullBatchId)
        XCTAssertNil(WikiCullApprovalMatcher.resolve(approval: midSentenceQuestion, batches: [batch]))

        // Valid legacy exact prefix matches and strips raw IDs from summary & reason.
        let legacy = ApprovalItem(
            id: "apr_legacy",
            threadId: "main",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Wiki cull audit ready for review (\(batchId)): 1 unused stub and 1 overlapping skill found. (2 proposal(s)). Review and apply or dismiss before any file is deleted."),
                "blocking": .bool(false),
            ],
            decision: nil,
            createdAt: "2026-12-31T00:00:00.000Z",
            resolvedAt: nil
        )
        XCTAssertFalse(legacy.isBlocking)
        XCTAssertTrue(legacy.isWikiCullReview)
        XCTAssertEqual(legacy.rawCullBatchId, batchId)

        let resolvedLegacy = WikiCullApprovalMatcher.resolve(approval: legacy, batches: [batch])
        XCTAssertNotNil(resolvedLegacy)
        XCTAssertEqual(resolvedLegacy?.batchId, batchId)
        XCTAssertEqual(resolvedLegacy?.proposals.count, 2)
        XCTAssertTrue(resolvedLegacy?.hasLiveBatch == true)
        XCTAssertFalse(resolvedLegacy?.summary.contains(batchId) ?? true)
        XCTAssertFalse(resolvedLegacy?.proposals.first?.reason.contains(batchId) ?? true)

        // Embedded proposals enforce parity with backend path validation:
        // reject missing promote target, normalized self-target promote/merge, traversal, empty target,
        // and /root.md as delete/merge/promote source while allowing /root.md as promote target or trim path.
        let embeddedPromote = ApprovalItem(
            id: "apr_embedded_promote",
            threadId: "main",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Wiki cull audit ready: proposals."),
                "blocking": .bool(false),
                "metadata": .object([
                    "kind": .string("wiki_cull_review"),
                    "cullBatchId": .string("cull_01PROMOTEMISS1234"),
                    "summary": .string("Promote recurring rule."),
                    "proposals": .array([
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("promote"),
                            "reason": .string("Missing target"),
                        ]),
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("promote"),
                            "targetPath": .string("projects/a/notes.md"),
                            "reason": .string("Normalized self-target promote"),
                        ]),
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("merge"),
                            "targetPath": .string("/projects/a/notes.md"),
                            "reason": .string("Self-target merge"),
                        ]),
                        .object([
                            "path": .string("/root.md"),
                            "action": .string("promote"),
                            "targetPath": .string("/domains/doctrine.md"),
                            "reason": .string("Root cannot be promote source"),
                        ]),
                        .object([
                            "path": .string("/root.md"),
                            "action": .string("merge"),
                            "targetPath": .string("/domains/doctrine.md"),
                            "reason": .string("Root cannot be merge source"),
                        ]),
                        .object([
                            "path": .string("/root.md"),
                            "action": .string("delete"),
                            "reason": .string("Root cannot be deleted"),
                        ]),
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("promote"),
                            "targetPath": .string("/../escape.md"),
                            "reason": .string("Traversal target"),
                        ]),
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("trim"),
                            "targetPath": .string("/root.md"),
                            "reason": .string("Root disallowed as trim target"),
                        ]),
                        .object([
                            "path": .string("/projects/a/notes.md"),
                            "action": .string("trim"),
                            "targetPath": .string("   "),
                            "reason": .string("Empty target"),
                        ]),
                        .object([
                            "path": .string("/projects/b/notes.md"),
                            "action": .string("promote"),
                            "targetPath": .string("domains/doctrine.md"),
                            "reason": .string("General rule"),
                        ]),
                        .object([
                            "path": .string("projects/c/notes.md"),
                            "action": .string("promote"),
                            "targetPath": .string("/root.md"),
                            "reason": .string("Promote to root"),
                        ]),
                        .object([
                            "path": .string("/root.md"),
                            "action": .string("trim"),
                            "reason": .string("Trim root"),
                        ]),
                    ]),
                ]),
            ],
            decision: nil,
            createdAt: "2026-12-31T00:00:00.000Z",
            resolvedAt: nil
        )
        let resolvedPromote = WikiCullApprovalMatcher.resolve(approval: embeddedPromote, batches: [])
        XCTAssertEqual(resolvedPromote?.proposals.count, 3)
        XCTAssertEqual(resolvedPromote?.proposals[0].path, "/projects/b/notes.md")
        XCTAssertEqual(resolvedPromote?.proposals[0].action, "promote")
        XCTAssertEqual(resolvedPromote?.proposals[0].targetPath, "/domains/doctrine.md")
        XCTAssertEqual(resolvedPromote?.proposals[1].path, "/projects/c/notes.md")
        XCTAssertEqual(resolvedPromote?.proposals[1].action, "promote")
        XCTAssertEqual(resolvedPromote?.proposals[1].targetPath, "/root.md")
        XCTAssertEqual(resolvedPromote?.proposals[2].path, "/root.md")
        XCTAssertEqual(resolvedPromote?.proposals[2].action, "trim")

        // When live batch is unavailable, hasLiveBatch MUST be false (never allow blind Apply).
        let embedded = ApprovalItem(
            id: "apr_embedded",
            threadId: "main",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Wiki cull audit ready: 1 proposal (1 to trim/merge)."),
                "blocking": .bool(false),
                "metadata": .object([
                    "kind": .string("wiki_cull_review"),
                    "cullBatchId": .string("cull_01EMBEDDED123456"),
                    "summary": .string("Keep only local rules."),
                    "proposals": .array([
                        .object([
                            "path": .string("/skills/example-skill.md"),
                            "action": .string("trim"),
                            "reason": .string("Overlaps native skill (cull_01EMBEDDED123456)"),
                        ])
                    ]),
                ]),
            ],
            decision: nil,
            createdAt: "2026-12-31T00:00:00.000Z",
            resolvedAt: nil
        )
        let resolvedEmbedded = WikiCullApprovalMatcher.resolve(approval: embedded, batches: [])
        XCTAssertEqual(resolvedEmbedded?.proposals.count, 1)
        XCTAssertEqual(resolvedEmbedded?.hasLiveBatch, false)
        XCTAssertFalse(resolvedEmbedded?.proposals.first?.reason.contains("cull_01EMBEDDED123456") ?? true)
    }

    func testEmptyReplyDisablesSendAndFallbackEntryWorks() {
        XCTAssertFalse(WikiCullApprovalMatcher.canSendReply(""))
        XCTAssertFalse(WikiCullApprovalMatcher.canSendReply("   \n\t  "))
        XCTAssertTrue(WikiCullApprovalMatcher.canSendReply("Apply this"))

        let fallback = WikiDisplayHelpers.fallbackEntry(for: "projects/example-stub/index.md")
        XCTAssertEqual(fallback.path, "/projects/example-stub/index.md")
        XCTAssertFalse(fallback.title.isEmpty)
    }

    @MainActor
    func testStoreApplyDismissClearsLinkedCullApprovalsAndLeavesProviderApprovalsAlone() async {
        let store = PitchforkStore()
        store.settings.demoMode = true
        let batchId = "cull_01DEMOSYNC123456"
        store.wikiCullBatches = [
            WikiCullBatch(
                id: batchId,
                status: .pendingReview,
                summary: "Test batch",
                proposals: [
                    WikiCullProposal(path: "/projects/example-stub/index.md", action: "delete", reason: "Unused")
                ]
            )
        ]
        store.approvals = [
            ApprovalItem(
                id: "apr_sync_1",
                threadId: "main",
                source: "ask_human",
                status: "pending",
                request: [
                    "kind": .string("user_question"),
                    "question": .string("Wiki cull audit ready: 1 proposal."),
                    "blocking": .bool(false),
                    "metadata": .object([
                        "kind": .string("wiki_cull_review"),
                        "cullBatchId": .string(batchId),
                    ]),
                ],
                decision: nil,
                createdAt: "2026-12-31T00:00:00.000Z",
                resolvedAt: nil
            ),
            ApprovalItem(
                id: "apr_provider_mention",
                threadId: "main",
                source: "provider",
                status: "pending",
                request: [
                    "kind": .string("approval"),
                    "title": .string("Unrelated provider approval \(batchId)"),
                ],
                decision: nil,
                createdAt: "2026-12-31T00:00:00.000Z",
                resolvedAt: nil
            ),
            ApprovalItem(
                id: "apr_q_nonblocking",
                threadId: "main",
                source: "ask_human",
                status: "pending",
                request: [
                    "kind": .string("user_question"),
                    "question": .string("Keep notifications quiet?"),
                    "blocking": .bool(false),
                ],
                decision: nil,
                createdAt: "2026-12-31T00:00:00.000Z",
                resolvedAt: nil
            ),
        ]

        let dismissedBatch = await store.dismissWikiCullBatch(id: batchId)
        XCTAssertTrue(dismissedBatch)
        XCTAssertEqual(store.wikiCullBatches.first?.status, .rejected)
        XCTAssertFalse(store.approvals.contains(where: { $0.id == "apr_sync_1" }))
        XCTAssertTrue(store.approvals.contains(where: { $0.id == "apr_provider_mention" }), "Provider approvals must never be auto-resolved by wiki cull")

        let nonBlocking = store.approvals.first(where: { $0.id == "apr_q_nonblocking" })!
        await store.dismissApproval(nonBlocking)
        XCTAssertFalse(store.approvals.contains(where: { $0.id == "apr_q_nonblocking" }))
    }
}
