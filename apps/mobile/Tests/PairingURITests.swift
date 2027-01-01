import XCTest
@testable import PitchforkMobile

final class PairingURITests: XCTestCase {

    // MARK: - pitchfork://pair Parsing

    func testParsesFullPairingURIWithPercentEncodingAndTrailingSlash() {
        let raw = "pitchfork://pair?url=https%3A%2F%2Fyour-host.ts.net%3A4790%2F&name=Studio%20Host&token=tok_abc%2B1%3D"
        let payload = PairingURI.parse(raw)
        XCTAssertEqual(
            payload,
            PairingPayload(
                url: "https://your-host.ts.net:4790",
                token: "tok_abc+1=",
                hostName: "Studio Host"
            )
        )
        XCTAssertEqual(payload?.displayName, "Studio Host")
    }

    func testParsesPairingURIWithoutOptionalTokenOrName() {
        let raw = "pitchfork://pair?url=http%3A%2F%2F100.64.0.10%3A4790"
        let payload = PairingURI.parse(raw)
        XCTAssertEqual(
            payload,
            PairingPayload(
                url: "http://100.64.0.10:4790",
                token: nil,
                hostName: nil
            )
        )
        XCTAssertEqual(payload?.displayName, "100.64.0.10:4790")
    }

    func testParsesPairingURITreatsEmptyOptionalParamsAsNil() {
        let raw = "pitchfork://pair?url=http%3A%2F%2Fhost.example%3A4790%2F%2F%2F&name=%20%20&token="
        let payload = PairingURI.parse(raw)
        XCTAssertEqual(
            payload,
            PairingPayload(
                url: "http://host.example:4790",
                token: nil,
                hostName: nil
            )
        )
    }

    func testParsesPairingURIIsCaseInsensitiveForSchemeAndHost() {
        let raw = "PITCHFORK://PAIR/?url=HTTPS%3A%2F%2Fhost.example%2F&token=secret"
        let payload = PairingURI.parse(raw)
        XCTAssertEqual(
            payload,
            PairingPayload(
                url: "https://host.example",
                token: "secret",
                hostName: nil
            )
        )
        XCTAssertEqual(payload?.displayName, "host.example")
    }

    func testParsesPairingURIPreservesSubpathWhileTrimmingTrailingSlash() {
        let raw = "pitchfork://pair?url=https%3A%2F%2Fhost.example%2Ffkd%2F"
        XCTAssertEqual(
            PairingURI.parse(raw),
            PairingPayload(
                url: "https://host.example/fkd",
                token: nil,
                hostName: nil
            )
        )
    }

    // MARK: - Plain HTTP(S) Fallback

    func testParsesPlainHTTPAndHTTPSServerURLs() {
        XCTAssertEqual(
            PairingURI.parse("http://your-host.ts.net:4790/"),
            PairingPayload(url: "http://your-host.ts.net:4790", token: nil, hostName: nil)
        )
        XCTAssertEqual(
            PairingURI.parse("  https://host.example:8443///  "),
            PairingPayload(url: "https://host.example:8443", token: nil, hostName: nil)
        )
        XCTAssertEqual(
            PairingURI.parse("http://[::1]:4790/"),
            PairingPayload(url: "http://[::1]:4790", token: nil, hostName: nil)
        )
    }

    // MARK: - Invalid Inputs Rejected

    func testRejectsInvalidSchemesMissingHostAndGarbage() {
        let invalid = [
            "",
            "   \n\t  ",
            "not a url",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "ftp://host.example/resource",
            "ws://host.example:4790",
            "http://",
            "https://",
            "http://:4790",
            "pitchfork://pair",
            "pitchfork://pair?name=OnlyName&token=abc",
            "pitchfork://pair?url=",
            "pitchfork://pair?url=   ",
            "pitchfork://pair?url=javascript%3Aalert(1)",
            "pitchfork://pair?url=file%3A%2F%2F%2Ftmp%2Ffile",
            "pitchfork://pair?url=http%3A%2F%2F",
            "pitchfork://pair?url=https%3A%2F%2F",
            "pitchfork://pair?url=not-a-url",
            "pitchfork://other?url=https%3A%2F%2Fhost.example",
            "pitchfork://pair/extra?url=https%3A%2F%2Fhost.example",
            "http://host.example:4790 with spaces",
        ]
        for input in invalid {
            XCTAssertNil(PairingURI.parse(input), "Expected nil for input: \(input)")
        }
    }

    // MARK: - Clipboard Detection Helper

    func testLooksLikePairingLink() {
        XCTAssertTrue(PairingURI.looksLikePairingLink("pitchfork://pair?url=https%3A%2F%2Fhost.example"))
        XCTAssertTrue(PairingURI.looksLikePairingLink("  PITCHFORK://PAIR?url=http%3A%2F%2Fhost.example  "))
        XCTAssertFalse(PairingURI.looksLikePairingLink("https://host.example:4790"))
        XCTAssertFalse(PairingURI.looksLikePairingLink("pitchfork://other"))
        XCTAssertFalse(PairingURI.looksLikePairingLink(nil))
    }
}
