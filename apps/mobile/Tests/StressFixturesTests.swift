#if DEBUG || targetEnvironment(simulator)
import XCTest
@testable import PitchforkMobile

final class StressFixturesTests: XCTestCase {
    @MainActor
    func testSyntheticBlobsAreValidPNGsWithSha256Hashes() {
        let hashes = [
            StressFixtures.BlobHashes.attachSingle,
            StressFixtures.BlobHashes.attachMulti1,
            StressFixtures.BlobHashes.attachMulti2,
            StressFixtures.BlobHashes.attachMulti3,
            StressFixtures.BlobHashes.attachOnly,
            StressFixtures.BlobHashes.visualBefore,
            StressFixtures.BlobHashes.visualAfter,
        ]
        for hash in hashes {
            XCTAssertTrue(hash.hasPrefix("sha256:"))
            XCTAssertEqual(hash.count, 71)
            guard let data = StressFixtures.syntheticBlobs[hash] else {
                XCTFail("Missing synthetic PNG for \(hash)")
                continue
            }
            let magic = Array(data.prefix(8))
            XCTAssertEqual(magic, [137, 80, 78, 71, 13, 10, 26, 10])
            XCTAssertGreaterThan(data.count, 1000)
            #if canImport(UIKit)
            let decoded = AttachmentImageCache.shared.decodeAndCache(data: data, forKey: hash)
            XCTAssertNotNil(decoded, "Expected valid UIImage decode for \(hash)")
            #endif
        }
    }

    func testStressSnapshotCoversLivedInStates() {
        let snap = StressFixtures.snapshot()
        let seqs = snap.ledger.entries.map(\.seq)
        XCTAssertEqual(Set(seqs).count, seqs.count)

        let monoRows = snap.ledger.entries.filter {
            $0.kind == "message" && $0.quiet == true && ($0.text ?? "").contains("Internal monologue")
        }
        XCTAssertGreaterThanOrEqual(monoRows.count, 5)

        let withAttachments = snap.ledger.entries.filter { !($0.attachmentBlobs ?? []).isEmpty }
        XCTAssertGreaterThanOrEqual(withAttachments.count, 3)
        XCTAssertTrue(withAttachments.contains { ($0.attachmentBlobs?.count ?? 0) >= 3 })
        XCTAssertTrue(withAttachments.contains { ($0.text ?? "").isEmpty })

        let topics = snap.statusBoard?.topics ?? []
        XCTAssertGreaterThanOrEqual(topics.filter { $0.status == "active" }.count, 6)
        XCTAssertTrue(topics.contains { $0.status == "parked" })
        XCTAssertTrue(topics.contains { $0.status == "done" })
        XCTAssertTrue(topics.contains { $0.status == "dropped" })

        let hasTwoUpGallery = snap.ledger.entries.contains { entry in
            guard let text = entry.text else { return false }
            return text.split(separator: "\n").contains { line in
                guard let directive = VisualDirective.parseLine(String(line)) else { return false }
                return directive.mode == .gallery && directive.items.count == 2
            }
        }
        XCTAssertTrue(hasTwoUpGallery, "Expected StressFixtures to include a 2-up ::visual gallery covering galleryImagePairTile.")
    }
}
#endif
