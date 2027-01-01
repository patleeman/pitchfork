import Foundation
import os

// MARK: - Streaming Server Event

public enum ServerEvent: Sendable {
    case turnStarted(
        ownerId: String,
        provider: String,
        model: String?,
        startedAt: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil,
        topicIds: [String]? = nil
    )
    case turnFinished(
        ownerId: String,
        status: String,
        error: String?,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    )
    case ledgerEntry(LedgerEntry)
    case outputReset(ownerId: String, turnId: String? = nil)
    case textDelta(
        ownerId: String,
        text: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    )
    case thinkingDelta(
        ownerId: String,
        text: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    )
    case toolCall(
        ownerId: String,
        callId: String,
        tool: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    )
    case toolResult(
        ownerId: String,
        callId: String,
        tool: String,
        ok: Bool,
        summary: String,
        output: String?,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    )
    case contextWindow(ownerId: String, usedTokens: Int, maxTokens: Int)
    case usage(ownerId: String)
    case threadUpdated(ThreadSummary)
    case threadEvent(threadId: String, event: ThreadEvent)
    case approvalCreated(ApprovalItem)
    case approvalResolved(ApprovalItem)
    case attentionCreated(item: AttentionItem, counts: AttentionCounts?)
    case attentionUpdated(item: AttentionItem, counts: AttentionCounts?)
    case attentionResolved(item: AttentionItem, counts: AttentionCounts?)
    case wikiProposalCreated(WikiProposalRecord)
    case wikiProposalResolved(WikiProposalRecord)
    case queueUpdated(ownerId: String, items: [QueuedMessageItem])
    case ledgerTagged(LedgerTag)
    case ledgerSummaryUpdated(LedgerItemSummary)
    case pagesUpdated
    case designsUpdated
    case statusBoardUpdated
    case extensionUpdated(extensionId: String)
    /// Unrecognized event type (`reason == nil`) or malformed/schema-drifted frame (`reason != nil`).
    case unknown(eventType: String?, reason: String?, byteCount: Int)

    private static let logger = Logger(subsystem: "pitchfork.mobile", category: "ws")

    private static func cleanOptional(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func decodeFailure(
        type: String?,
        byteCount: Int,
        error: Error
    ) -> ServerEvent {
        let reason = String(describing: error)
        logger.warning("WS event decode failed type=\(type ?? "<none>", privacy: .public) bytes=\(byteCount) error=\(reason, privacy: .public)")
        return .unknown(eventType: type, reason: reason, byteCount: byteCount)
    }

    public static func decode(from data: Data) -> ServerEvent {
        let decoder = JSONDecoder()
        let byteCount = data.count
        let envelope: [String: JSONValue]
        do {
            envelope = try decoder.decode([String: JSONValue].self, from: data)
        } catch {
            return decodeFailure(type: nil, byteCount: byteCount, error: error)
        }
        guard let type = envelope["type"]?.stringValue, !type.isEmpty else {
            let reason = "Missing string 'type' field"
            logger.warning("WS event missing type field bytes=\(byteCount)")
            return .unknown(eventType: nil, reason: reason, byteCount: byteCount)
        }

        let turnId = cleanOptional(envelope["turnId"]?.stringValue)
        let replyToEntryId = cleanOptional(envelope["replyToEntryId"]?.stringValue)
        let concurrentFork = envelope["concurrentFork"]?.boolValue
        let topicIds = ActiveTurn.normalizeTopicIds(
            envelope["topicIds"]?.arrayValue?.compactMap(\.stringValue)
        )

        switch type {
        case "turn_started":
            return .turnStarted(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                provider: envelope["provider"]?.stringValue ?? "",
                model: envelope["model"]?.stringValue,
                startedAt: envelope["startedAt"]?.stringValue ?? PitchforkTime.isoString(),
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork,
                topicIds: topicIds
            )
        case "turn_finished":
            return .turnFinished(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                status: envelope["status"]?.stringValue ?? "completed",
                error: envelope["error"]?.stringValue,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case "ledger_entry":
            struct Wrap: Decodable { let entry: LedgerEntry }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .ledgerEntry(w.entry)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "output_reset":
            return .outputReset(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                turnId: turnId
            )
        case "text_delta", "delta":
            return .textDelta(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                text: envelope["text"]?.stringValue ?? "",
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case "thinking_delta", "thinking":
            return .thinkingDelta(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                text: envelope["text"]?.stringValue ?? "",
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case "tool_call", "tool_use":
            return .toolCall(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                callId: envelope["callId"]?.stringValue ?? UUID().uuidString,
                tool: envelope["tool"]?.stringValue ?? "tool",
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case "tool_result":
            return .toolResult(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                callId: envelope["callId"]?.stringValue ?? "",
                tool: envelope["tool"]?.stringValue ?? "tool",
                ok: envelope["ok"]?.boolValue ?? true,
                summary: envelope["summary"]?.stringValue ?? "",
                output: envelope["output"]?.stringValue,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case "context_window":
            let rawMax = envelope["maxTokens"]?.doubleValue.map { Int($0) } ?? 0
            let rawUsed = envelope["usedTokens"]?.doubleValue ?? envelope["contextTokens"]?.doubleValue ?? 0
            return .contextWindow(
                ownerId: envelope["ownerId"]?.stringValue ?? "main",
                usedTokens: max(0, Int(rawUsed)),
                maxTokens: rawMax > 0 ? rawMax : 0
            )
        case "usage":
            return .usage(ownerId: envelope["ownerId"]?.stringValue ?? "main")
        case "thread_updated":
            struct Wrap: Decodable { let thread: ThreadSummary }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .threadUpdated(w.thread)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "thread_event":
            struct Wrap: Decodable { let threadId: String; let event: ThreadEvent }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .threadEvent(threadId: w.threadId, event: w.event)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "approval_created":
            struct Wrap: Decodable { let approval: ApprovalItem }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .approvalCreated(w.approval)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "approval_resolved":
            struct Wrap: Decodable { let approval: ApprovalItem }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .approvalResolved(w.approval)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "attention_created", "attention_updated", "attention_resolved":
            struct Wrap: Decodable { let item: AttentionItem; let counts: AttentionCounts? }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                switch type {
                case "attention_created":
                    return .attentionCreated(item: w.item, counts: w.counts)
                case "attention_updated":
                    return .attentionUpdated(item: w.item, counts: w.counts)
                default:
                    return .attentionResolved(item: w.item, counts: w.counts)
                }
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "wiki_proposal_created":
            struct Wrap: Decodable { let proposal: WikiProposalRecord }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .wikiProposalCreated(w.proposal)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "wiki_proposal_resolved":
            struct Wrap: Decodable { let proposal: WikiProposalRecord }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .wikiProposalResolved(w.proposal)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "queue_updated":
            struct Wrap: Decodable { let ownerId: String; let items: [QueuedMessageItem] }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .queueUpdated(ownerId: w.ownerId, items: w.items)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "ledger_tagged":
            struct Wrap: Decodable { let tag: LedgerTag }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .ledgerTagged(w.tag)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "ledger_summary_updated":
            struct Wrap: Decodable { let summary: LedgerItemSummary }
            do {
                let w = try decoder.decode(Wrap.self, from: data)
                return .ledgerSummaryUpdated(w.summary)
            } catch {
                return decodeFailure(type: type, byteCount: byteCount, error: error)
            }
        case "pages_updated":
            return .pagesUpdated
        case "designs_updated":
            return .designsUpdated
        case "status_board_updated":
            return .statusBoardUpdated
        case "extension_updated":
            let extId = cleanOptional(envelope["extensionId"]?.stringValue) ?? ""
            return .extensionUpdated(extensionId: extId)
        default:
            logger.debug("WS unrecognized event type=\(type, privacy: .public) bytes=\(byteCount)")
            return .unknown(eventType: type, reason: nil, byteCount: byteCount)
        }
    }
}
