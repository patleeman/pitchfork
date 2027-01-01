#if DEBUG || targetEnvironment(simulator)
import AVFoundation
import CoreVideo
import Foundation

/// Deterministic, 100% portable lived-in visual QA stress dataset for Pitchfork Mobile.
/// Strictly compiled out of Release device builds. Activate via launch argument `-qaStress`
/// (or `--stress` / `fixture=stress`) or environment variable `PITCHFORK_QA_STRESS=1`.
public enum StressFixtures: Sendable {
    public static var isRequested: Bool {
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-qaStress") || args.contains("--stress") || args.contains("fixture=stress") {
            return true
        }
        return ProcessInfo.processInfo.environment["PITCHFORK_QA_STRESS"] == "1"
    }

    public static func hash(_ digit: Character) -> String {
        "sha256:" + String(repeating: digit, count: 64)
    }

    public enum BlobHashes {
        public static let attachSingle = StressFixtures.hash("1")
        public static let attachMulti1 = StressFixtures.hash("2")
        public static let attachMulti2 = StressFixtures.hash("3")
        public static let attachMulti3 = StressFixtures.hash("4")
        public static let attachOnly = StressFixtures.hash("5")
        public static let visualBefore = StressFixtures.hash("a")
        public static let visualAfter = StressFixtures.hash("b")
        public static let motionClip = StressFixtures.hash("c")
        public static let motionPoster = StressFixtures.hash("d")
        public static let audioNote = StressFixtures.hash("e")
    }

    // MARK: - Zero-Dependency Deterministic PNG Generator

    private static let crcTable: [UInt32] = {
        (0..<256).map { idx in
            var c = UInt32(idx)
            for _ in 0..<8 {
                c = (c & 1) != 0 ? (0xEDB8_8320 ^ (c >> 1)) : (c >> 1)
            }
            return c
        }
    }()

    private static func crc32(_ data: Data) -> UInt32 {
        var c: UInt32 = 0xFFFF_FFFF
        for byte in data {
            c = crcTable[Int((c ^ UInt32(byte)) & 0xFF)] ^ (c >> 8)
        }
        return c ^ 0xFFFF_FFFF
    }

    private static func adler32(_ data: Data) -> UInt32 {
        var a: UInt32 = 1
        var b: UInt32 = 0
        let mod: UInt32 = 65521
        for byte in data {
            a = (a + UInt32(byte)) % mod
            b = (b + a) % mod
        }
        return (b << 16) | a
    }

    private static func appendU32BE(_ value: UInt32, to data: inout Data) {
        data.append(UInt8((value >> 24) & 0xFF))
        data.append(UInt8((value >> 16) & 0xFF))
        data.append(UInt8((value >> 8) & 0xFF))
        data.append(UInt8(value & 0xFF))
    }

    private static func pngChunk(type: String, payload: Data) -> Data {
        var out = Data()
        appendU32BE(UInt32(payload.count), to: &out)
        let typeData = Data(type.utf8)
        out.append(typeData)
        out.append(payload)
        var crcInput = Data()
        crcInput.append(typeData)
        crcInput.append(payload)
        appendU32BE(crc32(crcInput), to: &out)
        return out
    }

    private static func zlibStore(_ raw: Data) -> Data {
        let maxBlock = 65535
        var out = Data([0x78, 0x01])
        if raw.isEmpty {
            out.append(contentsOf: [0x01, 0x00, 0x00, 0xFF, 0xFF])
        } else {
            var offset = 0
            while offset < raw.count {
                let end = min(raw.count, offset + maxBlock)
                let len = end - offset
                let isFinal: UInt8 = end >= raw.count ? 1 : 0
                let nlen = ~UInt16(len)
                out.append(isFinal)
                out.append(UInt8(len & 0xFF))
                out.append(UInt8((len >> 8) & 0xFF))
                out.append(UInt8(nlen & 0xFF))
                out.append(UInt8((nlen >> 8) & 0xFF))
                out.append(raw[offset..<end])
                offset = end
            }
        }
        appendU32BE(adler32(raw), to: &out)
        return out
    }

    public static func encodeSyntheticPNG(
        width: Int,
        height: Int,
        paint: (inout [UInt8], Int, Int) -> Void
    ) -> Data {
        var rgba = [UInt8](repeating: 255, count: width * height * 4)
        paint(&rgba, width, height)

        let stride = width * 4 + 1
        var raw = Data(count: stride * height)
        raw.withUnsafeMutableBytes { dst in
            let ptr = dst.bindMemory(to: UInt8.self)
            for y in 0..<height {
                ptr[y * stride] = 0
                let rowStart = y * width * 4
                for i in 0..<(width * 4) {
                    ptr[y * stride + 1 + i] = rgba[rowStart + i]
                }
            }
        }

        var ihdr = Data()
        appendU32BE(UInt32(width), to: &ihdr)
        appendU32BE(UInt32(height), to: &ihdr)
        ihdr.append(contentsOf: [8, 6, 0, 0, 0])

        var out = Data([137, 80, 78, 71, 13, 10, 26, 10])
        out.append(pngChunk(type: "IHDR", payload: ihdr))
        out.append(pngChunk(type: "IDAT", payload: zlibStore(raw)))
        out.append(pngChunk(type: "IEND", payload: Data()))
        return out
    }

    private static func fillRect(
        _ rgba: inout [UInt8],
        w: Int,
        h: Int,
        x: Int,
        y: Int,
        rw: Int,
        rh: Int,
        rgb: (UInt8, UInt8, UInt8)
    ) {
        let x0 = max(0, x)
        let y0 = max(0, y)
        let x1 = min(w, x + rw)
        let y1 = min(h, y + rh)
        guard x0 < x1, y0 < y1 else { return }
        for py in y0..<y1 {
            for px in x0..<x1 {
                let idx = (py * w + px) * 4
                rgba[idx] = rgb.0
                rgba[idx + 1] = rgb.1
                rgba[idx + 2] = rgb.2
                rgba[idx + 3] = 255
            }
        }
    }

    private static func paintUI(
        _ rgba: inout [UInt8],
        w: Int,
        h: Int,
        bg: (UInt8, UInt8, UInt8),
        card: (UInt8, UInt8, UInt8),
        accent: (UInt8, UInt8, UInt8),
        ink: (UInt8, UInt8, UInt8),
        muted: (UInt8, UInt8, UInt8),
        noisy: Bool
    ) {
        fillRect(&rgba, w: w, h: h, x: 0, y: 0, rw: w, rh: h, rgb: bg)
        fillRect(&rgba, w: w, h: h, x: 0, y: 0, rw: w, rh: 24, rgb: card)
        fillRect(&rgba, w: w, h: h, x: 14, y: 8, rw: 70, rh: 7, rgb: ink)
        fillRect(&rgba, w: w, h: h, x: w - 66, y: 6, rw: 52, rh: 11, rgb: accent)
        let count = noisy ? 5 : 3
        for i in 0..<count {
            let ry = 36 + i * (noisy ? 26 : 42)
            if i % 2 == 1 {
                fillRect(&rgba, w: w, h: h, x: 14, y: ry, rw: w - 28, rh: noisy ? 18 : 28, rgb: card)
                fillRect(&rgba, w: w, h: h, x: 24, y: ry + 6, rw: Int(Double(w) * 0.58), rh: 5, rgb: ink)
            } else {
                fillRect(&rgba, w: w, h: h, x: 14, y: ry, rw: Int(Double(w) * 0.72), rh: 5, rgb: ink)
                fillRect(&rgba, w: w, h: h, x: 14, y: ry + 9, rw: Int(Double(w) * 0.48), rh: 5, rgb: muted)
            }
        }
        fillRect(&rgba, w: w, h: h, x: 14, y: h - 30, rw: w - 28, rh: 20, rgb: card)
        fillRect(&rgba, w: w, h: h, x: w - 34, y: h - 25, rw: 12, rh: 10, rgb: accent)
    }

    private static func paintLandscape(
        _ rgba: inout [UInt8],
        w: Int,
        h: Int,
        top: (Double, Double, Double),
        bottom: (Double, Double, Double),
        ground: (Double, Double, Double),
        accent: (UInt8, UInt8, UInt8)
    ) {
        let split = Int(Double(h) * 0.62)
        for y in 0..<h {
            let t = y < split
                ? Double(y) / Double(max(1, split))
                : Double(y - split) / Double(max(1, h - split))
            let c0 = y < split ? top : ground
            let c1 = y < split ? bottom : (18.0, 22.0, 28.0)
            let r = UInt8(max(0, min(255, c0.0 + (c1.0 - c0.0) * t)))
            let g = UInt8(max(0, min(255, c0.1 + (c1.1 - c0.1) * t)))
            let b = UInt8(max(0, min(255, c0.2 + (c1.2 - c0.2) * t)))
            for x in 0..<w {
                let idx = (y * w + x) * 4
                rgba[idx] = r
                rgba[idx + 1] = g
                rgba[idx + 2] = b
                rgba[idx + 3] = 255
            }
        }
        let cx = Int(Double(w) * 0.68)
        let cy = Int(Double(h) * 0.34)
        let rad = Int(Double(min(w, h)) * 0.13)
        for y in max(0, cy - rad)...min(h - 1, cy + rad) {
            for x in max(0, cx - rad)...min(w - 1, cx + rad) {
                if (x - cx) * (x - cx) + (y - cy) * (y - cy) <= rad * rad {
                    let idx = (y * w + x) * 4
                    rgba[idx] = accent.0
                    rgba[idx + 1] = accent.1
                    rgba[idx + 2] = accent.2
                    rgba[idx + 3] = 255
                }
            }
        }
    }

    public static let syntheticBlobs: [String: Data] = [
        BlobHashes.attachSingle: encodeSyntheticPNG(width: 240, height: 150) { rgba, w, h in
            paintUI(&rgba, w: w, h: h, bg: (22, 24, 29), card: (38, 42, 50), accent: (125, 168, 240), ink: (226, 230, 236), muted: (116, 124, 136), noisy: true)
        },
        BlobHashes.attachMulti1: encodeSyntheticPNG(width: 240, height: 150) { rgba, w, h in
            paintLandscape(&rgba, w: w, h: h, top: (28, 48, 76), bottom: (128, 160, 194), ground: (38, 52, 66), accent: (242, 192, 120))
        },
        BlobHashes.attachMulti2: encodeSyntheticPNG(width: 240, height: 150) { rgba, w, h in
            paintUI(&rgba, w: w, h: h, bg: (248, 249, 252), card: (234, 237, 244), accent: (68, 110, 184), ink: (42, 46, 54), muted: (146, 154, 168), noisy: false)
        },
        BlobHashes.attachMulti3: encodeSyntheticPNG(width: 150, height: 220) { rgba, w, h in
            paintLandscape(&rgba, w: w, h: h, top: (22, 44, 52), bottom: (66, 118, 128), ground: (24, 34, 38), accent: (138, 214, 192))
        },
        BlobHashes.attachOnly: encodeSyntheticPNG(width: 240, height: 150) { rgba, w, h in
            paintLandscape(&rgba, w: w, h: h, top: (48, 34, 68), bottom: (152, 102, 132), ground: (36, 28, 44), accent: (244, 178, 122))
        },
        BlobHashes.visualBefore: encodeSyntheticPNG(width: 260, height: 160) { rgba, w, h in
            paintUI(&rgba, w: w, h: h, bg: (28, 28, 32), card: (58, 42, 42), accent: (224, 132, 92), ink: (218, 220, 226), muted: (116, 118, 126), noisy: true)
        },
        BlobHashes.visualAfter: encodeSyntheticPNG(width: 260, height: 160) { rgba, w, h in
            paintUI(&rgba, w: w, h: h, bg: (22, 24, 28), card: (34, 38, 45), accent: (120, 168, 236), ink: (232, 236, 242), muted: (124, 132, 144), noisy: false)
        },
        BlobHashes.motionPoster: encodeSyntheticPNG(width: 320, height: 200) { rgba, w, h in
            paintMotionFrame(&rgba, w: w, h: h, progress: 0.25)
        },
        BlobHashes.audioNote: encodeSyntheticWAV(durationSeconds: 4.0, sampleRate: 8000),
    ]

    public static let syntheticMimeTypes: [String: String] = [
        BlobHashes.attachSingle: "image/png",
        BlobHashes.attachMulti1: "image/png",
        BlobHashes.attachMulti2: "image/png",
        BlobHashes.attachMulti3: "image/png",
        BlobHashes.attachOnly: "image/png",
        BlobHashes.visualBefore: "image/png",
        BlobHashes.visualAfter: "image/png",
        BlobHashes.motionPoster: "image/png",
        BlobHashes.audioNote: "audio/wav",
        BlobHashes.motionClip: "video/mp4",
    ]

    private static let cachedMotionClipData: Data? = {
        encodeSyntheticMP4(width: 320, height: 200, fps: 12, durationSeconds: 2.5)
    }()

    /// Returns all synthetic blobs including the lazily synthesized H.264 MP4 clip
    /// (generated in-memory/temp via AVAssetWriter with zero binary bloat in Git).
    public static func allSyntheticBlobs() -> [String: Data] {
        var out = syntheticBlobs
        if let mp4 = cachedMotionClipData {
            out[BlobHashes.motionClip] = mp4
        }
        return out
    }

    private static func paintMotionFrame(
        _ rgba: inout [UInt8],
        w: Int,
        h: Int,
        progress: Double
    ) {
        let p = max(0, min(1, progress))
        let eased = p * p * (3 - 2 * p)
        // Calm Studio Dark canvas with subtle elevated card sliding cleanly across
        fillRect(&rgba, w: w, h: h, x: 0, y: 0, rw: w, rh: h, rgb: (20, 22, 26))
        // Subtle top chrome hairline
        fillRect(&rgba, w: w, h: h, x: 18, y: 16, rw: w - 36, rh: 1, rgb: (52, 56, 64))
        fillRect(&rgba, w: w, h: h, x: 18, y: 26, rw: 96, rh: 6, rgb: (218, 222, 228))
        fillRect(&rgba, w: w, h: h, x: w - 70, y: 24, rw: 52, rh: 10, rgb: (60, 68, 82))

        // Main card sliding into alignment beside simulated right rail
        let railW = 46
        fillRect(&rgba, w: w, h: h, x: w - railW - 14, y: 48, rw: railW, rh: h - 72, rgb: (30, 33, 39))
        fillRect(&rgba, w: w, h: h, x: w - railW - 6, y: 66, rw: railW - 16, rh: 6, rgb: (132, 140, 152))
        fillRect(&rgba, w: w, h: h, x: w - railW - 6, y: 84, rw: railW - 16, rh: 16, rgb: (78, 92, 114))
        fillRect(&rgba, w: w, h: h, x: w - railW - 6, y: 112, rw: railW - 16, rh: 6, rgb: (116, 124, 136))

        let startX = 18
        let targetX = 18 + Int(eased * 18)
        let cardW = w - railW - 64
        fillRect(&rgba, w: w, h: h, x: targetX, y: 52, rw: cardW, rh: 104, rgb: (32, 36, 42))
        fillRect(&rgba, w: w, h: h, x: targetX + 14, y: 68, rw: cardW - 56, rh: 8, rgb: (224, 228, 234))
        fillRect(&rgba, w: w, h: h, x: targetX + 14, y: 86, rw: cardW - 28, rh: 5, rgb: (138, 146, 158))
        fillRect(&rgba, w: w, h: h, x: targetX + 14, y: 98, rw: cardW - 44, rh: 5, rgb: (122, 130, 142))
        fillRect(&rgba, w: w, h: h, x: targetX + 14, y: 118, rw: 58, rh: 18, rgb: (116, 162, 232))

        // Quiet bottom progress indicator
        fillRect(&rgba, w: w, h: h, x: startX, y: h - 18, rw: w - 36, rh: 2, rgb: (48, 52, 60))
        fillRect(&rgba, w: w, h: h, x: startX, y: h - 18, rw: Int(Double(w - 36) * p), rh: 2, rgb: (212, 216, 222))
    }

    public static func encodeSyntheticWAV(durationSeconds: Double = 4.0, sampleRate: Int = 8000) -> Data {
        let frames = max(1, Int(durationSeconds * Double(sampleRate)))
        let numChannels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = UInt32(sampleRate * Int(numChannels) * Int(bitsPerSample / 8))
        let blockAlign = numChannels * (bitsPerSample / 8)
        let dataSize = UInt32(frames * Int(blockAlign))

        var out = Data()
        out.reserveCapacity(44 + Int(dataSize))
        out.append(contentsOf: Array("RIFF".utf8))
        var riffSize = (36 + dataSize).littleEndian
        out.append(Data(bytes: &riffSize, count: 4))
        out.append(contentsOf: Array("WAVEfmt ".utf8))
        var fmtSize = UInt32(16).littleEndian
        out.append(Data(bytes: &fmtSize, count: 4))
        var audioFormat = UInt16(1).littleEndian
        out.append(Data(bytes: &audioFormat, count: 2))
        var chLE = numChannels.littleEndian
        out.append(Data(bytes: &chLE, count: 2))
        var srLE = UInt32(sampleRate).littleEndian
        out.append(Data(bytes: &srLE, count: 4))
        var brLE = byteRate.littleEndian
        out.append(Data(bytes: &brLE, count: 4))
        var baLE = blockAlign.littleEndian
        out.append(Data(bytes: &baLE, count: 2))
        var bpsLE = bitsPerSample.littleEndian
        out.append(Data(bytes: &bpsLE, count: 2))
        out.append(contentsOf: Array("data".utf8))
        var dsLE = dataSize.littleEndian
        out.append(Data(bytes: &dsLE, count: 4))

        // Gentle soft harmonic chime fading smoothly to silence
        let twoPi = 2.0 * Double.pi
        for i in 0..<frames {
            let t = Double(i) / Double(sampleRate)
            let env = min(1.0, t * 25.0) * exp(-t * 1.1)
            let sampleVal = (sin(twoPi * 440.0 * t) * 0.6 + sin(twoPi * 660.0 * t) * 0.25) * env * 0.25
            var s = Int16(max(-32767, min(32767, sampleVal * 32767.0))).littleEndian
            out.append(Data(bytes: &s, count: 2))
        }
        return out
    }

    public static func encodeSyntheticMP4(
        width: Int = 320,
        height: Int = 200,
        fps: Int = 12,
        durationSeconds: Double = 2.5
    ) -> Data? {
        final class ResultBox: @unchecked Sendable {
            var data: Data?
        }
        let box = ResultBox()
        let done = DispatchSemaphore(value: 0)

        DispatchQueue.global(qos: .userInitiated).async {
            defer { done.signal() }
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("pf-stress-\(UUID().uuidString).mp4")
            defer { try? FileManager.default.removeItem(at: tempURL) }

            guard let writer = try? AVAssetWriter(outputURL: tempURL, fileType: .mp4) else {
                return
            }
            let outputSettings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
            ]
            let input = AVAssetWriterInput(mediaType: .video, outputSettings: outputSettings)
            input.expectsMediaDataInRealTime = false
            let sourceAttrs: [String: Any] = [
                kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: height,
            ]
            let adaptor = AVAssetWriterInputPixelBufferAdaptor(
                assetWriterInput: input,
                sourcePixelBufferAttributes: sourceAttrs
            )
            guard writer.canAdd(input) else { return }
            writer.add(input)
            guard writer.startWriting() else { return }
            writer.startSession(atSourceTime: .zero)

            let totalFrames = max(2, Int(Double(fps) * durationSeconds))
            var rgba = [UInt8](repeating: 255, count: width * height * 4)
            for frameIdx in 0..<totalFrames {
                while !input.isReadyForMoreMediaData {
                    Thread.sleep(forTimeInterval: 0.002)
                }
                let progress = Double(frameIdx) / Double(max(1, totalFrames - 1))
                paintMotionFrame(&rgba, w: width, h: height, progress: progress)

                var pixelBufferOut: CVPixelBuffer?
                guard let pool = adaptor.pixelBufferPool else { break }
                CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixelBufferOut)
                guard let pb = pixelBufferOut else { break }
                CVPixelBufferLockBaseAddress(pb, [])
                if let base = CVPixelBufferGetBaseAddress(pb) {
                    let bytesPerRow = CVPixelBufferGetBytesPerRow(pb)
                    let dst = base.assumingMemoryBound(to: UInt8.self)
                    for y in 0..<height {
                        let srcRow = y * width * 4
                        let dstRow = y * bytesPerRow
                        for x in 0..<width {
                            let si = srcRow + x * 4
                            let di = dstRow + x * 4
                            // RGBA -> BGRA
                            dst[di] = rgba[si + 2]
                            dst[di + 1] = rgba[si + 1]
                            dst[di + 2] = rgba[si]
                            dst[di + 3] = 255
                        }
                    }
                }
                CVPixelBufferUnlockBaseAddress(pb, [])
                let pts = CMTime(value: CMTimeValue(frameIdx), timescale: CMTimeScale(fps))
                adaptor.append(pb, withPresentationTime: pts)
            }

            input.markAsFinished()
            let finishSem = DispatchSemaphore(value: 0)
            writer.finishWriting { finishSem.signal() }
            _ = finishSem.wait(timeout: .now() + 8)
            if writer.status == .completed {
                box.data = try? Data(contentsOf: tempURL)
            }
        }

        _ = done.wait(timeout: .now() + 10)
        return box.data
    }

    // MARK: - Curated Projects (Long names, quiet dots, active + older states)

    public static let topics: [Topic] = [
        Topic(
            id: "top_stress_design",
            title: "Design Discipline & Visual QA Loop",
            status: "active",
            priority: 4,
            summary: "Lived-in stress fixtures, posture captures, and pixel-level taste reviews before landing UI changes.",
            nextAction: "Review folded & book captures",
            ledgerSeq: 3100,
            threadIds: ["thr_stress_typo", "thr_stress_mono", "thr_stress_contrast"],
            pageIds: ["pg_demo_spec"],
            designIds: ["dsn_demo_arch"],
            messageCount: 9,
            unreadQuietCount: 2,
            updatedAt: "2026-12-31T14:15:00.000Z",
            lastTouchedAt: "2026-12-31T14:15:00.000Z",
            ownershipMode: TopicOwnershipMode.pairing.rawValue,
            delegationState: TopicDelegationState.moving.rawValue,
            standingBar: "Require rendered dark/light visual QA on every UI change.",
            checkIntervalMinutes: 180
        ),
        Topic(
            id: "top_stress_mobile",
            title: "Mobile Companion Ergonomics",
            status: "active",
            priority: 3,
            summary: "Folded 466x678 right-rail ergonomics, unfolded book split, and attachment grid wrapping.",
            nextAction: "Verify multi-image wrap",
            ledgerSeq: 3114,
            threadIds: ["thr_stress_attach"],
            pageIds: [],
            designIds: [],
            messageCount: 5,
            unreadQuietCount: 1,
            updatedAt: "2026-12-31T14:10:00.000Z",
            lastTouchedAt: "2026-12-31T14:10:00.000Z",
            ownershipMode: TopicOwnershipMode.delegated.rawValue,
            delegationState: TopicDelegationState.moving.rawValue,
            standingBar: "Keep folded right rail below y=164 and never double-pad trailing safe area.",
            checkIntervalMinutes: 240
        ),
        Topic(
            id: "top_stress_perf",
            title: "Long-Session Scroll & Memory Budgets",
            status: "active",
            priority: 2,
            summary: "Profile transcript scroll stability and thumbnail decoding under long daily sessions.",
            nextAction: "Healthy, next check in 12h",
            ledgerSeq: 3109,
            threadIds: ["thr_stress_rail"],
            pageIds: [],
            designIds: [],
            messageCount: 2,
            unreadQuietCount: 1,
            updatedAt: "2026-12-31T13:50:00.000Z",
            lastTouchedAt: "2026-12-31T13:50:00.000Z",
            ownershipMode: TopicOwnershipMode.delegated.rawValue,
            delegationState: TopicDelegationState.healthy.rawValue,
            standingBar: "Keep composer typing responsive while images load.",
            checkIntervalMinutes: 720
        ),
        Topic(
            id: "top_stress_docs",
            title: "Field Manual & Wiki Hygiene",
            status: "active",
            priority: 1,
            summary: "Auto-condensing repeated taste guidelines and pruning stale placeholders.",
            nextAction: "Waiting on your call",
            ledgerSeq: 3105,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 1,
            unreadQuietCount: 0,
            updatedAt: "2026-12-31T13:10:00.000Z",
            lastTouchedAt: "2026-12-31T13:10:00.000Z",
            ownershipMode: TopicOwnershipMode.delegated.rawValue,
            delegationState: TopicDelegationState.waitingOnYou.rawValue
        ),
        Topic(
            id: "top_stress_tokens",
            title: "Color Token Contrast Sweep",
            status: "active",
            priority: 0,
            summary: "Checking subtle muted labels across dark and light palettes.",
            nextAction: "Needs retry",
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-31T11:20:00.000Z",
            lastTouchedAt: "2026-12-31T11:20:00.000Z",
            ownershipMode: TopicOwnershipMode.delegated.rawValue,
            delegationState: TopicDelegationState.stalled.rawValue
        ),
        Topic(
            id: "top_stress_sync",
            title: "Daemon Sync",
            status: "active",
            priority: 0,
            summary: "Periodic snapshot and reconnect checks.",
            nextAction: "Healthy",
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-31T10:00:00.000Z",
            lastTouchedAt: "2026-12-31T10:00:00.000Z",
            ownershipMode: TopicOwnershipMode.delegated.rawValue,
            delegationState: TopicDelegationState.healthy.rawValue
        ),
        Topic(
            id: "top_stress_queue",
            title: "Smart Queue",
            status: "active",
            priority: 0,
            summary: "Batching quick follow-ups without interrupting running turns.",
            nextAction: "Monitoring",
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-31T09:30:00.000Z",
            lastTouchedAt: "2026-12-31T09:30:00.000Z",
            ownershipMode: TopicOwnershipMode.pairing.rawValue,
            delegationState: TopicDelegationState.healthy.rawValue
        ),
        Topic(
            id: "top_stress_old_1",
            title: "Legacy Tab Bar Prototype",
            status: "parked",
            priority: -1,
            summary: "Replaced by frosted Duo right rail.",
            nextAction: nil,
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-28T12:00:00.000Z",
            lastTouchedAt: "2026-12-28T12:00:00.000Z"
        ),
        Topic(
            id: "top_stress_old_2",
            title: "QR Pairing Onboarding",
            status: "done",
            priority: 0,
            summary: "Shipped camera QR scanner and deep-link pairing.",
            nextAction: nil,
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-26T16:00:00.000Z",
            lastTouchedAt: "2026-12-26T16:00:00.000Z"
        ),
        Topic(
            id: "top_stress_old_3",
            title: "Boxed Reply Exploration",
            status: "dropped",
            priority: 0,
            summary: "Dropped so assistant prose stays visually distinct from worker cards.",
            nextAction: nil,
            ledgerSeq: nil,
            threadIds: [],
            pageIds: [],
            designIds: [],
            messageCount: 0,
            unreadQuietCount: 0,
            updatedAt: "2026-12-24T08:00:00.000Z",
            lastTouchedAt: "2026-12-24T08:00:00.000Z"
        ),
    ]

    // MARK: - Workers & Branches

    public static let threads: [ThreadSummary] = [
        ThreadSummary(
            id: "thr_stress_typo",
            forkRef: "seq:3104",
            title: "Typography rhythm & measure audit",
            goal: "Verify unboxed replies stay readable beside worker strips in folded and book postures.",
            role: "supervisor",
            status: "active",
            interactive: true,
            host: "build-node",
            wikiPaths: ["/projects/pitchfork/mobile.md"],
            createdAt: "2026-12-31T13:15:00.000Z",
            updatedAt: "2026-12-31T14:15:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_mono",
            forkRef: "seq:3108",
            title: "Monologue noise suppression pass",
            goal: "Hide periodic internal monologue rows from default Chat while preserving them in Ledger.",
            role: "worker",
            status: "ready_to_land",
            interactive: false,
            host: "build-node",
            wikiPaths: ["/projects/pitchfork/index.md"],
            landSummary: "Moved 6 noisy monologue strips strictly to Ledger and Project quiet updates.",
            createdAt: "2026-12-31T13:20:00.000Z",
            updatedAt: "2026-12-31T14:14:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_attach",
            forkRef: "seq:3111",
            title: "attachment-grid-reflow",
            goal: "Ensure single, 3-image, and image-only user bubbles keep crisp spacing at 466x678.",
            role: "worker",
            status: "active",
            interactive: false,
            host: "build-node",
            wikiPaths: ["/projects/pitchfork/mobile.md"],
            createdAt: "2026-12-31T13:45:00.000Z",
            updatedAt: "2026-12-31T14:16:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_contrast",
            forkRef: "seq:3101",
            title: "Contrast sweep (dark & light)",
            goal: "Verify secondary text meets WCAG 4.5:1 on both dark and light surfaces.",
            role: "worker",
            status: "landed",
            interactive: false,
            host: "build-node",
            landSummary: "All primary and muted tokens exceed 4.9:1 contrast.",
            createdAt: "2026-12-31T12:00:00.000Z",
            updatedAt: "2026-12-31T12:40:00.000Z",
            sealedAt: "2026-12-31T12:40:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_rail",
            forkRef: "seq:3102",
            title: "Right-rail landscape clamp",
            goal: "Confirm frosted right rail stays below y=164 without overlapping Back or 3-tab pill.",
            role: "worker",
            status: "landed",
            interactive: false,
            host: "build-node",
            landSummary: "Clamped action pill cleanly inside safe bounds across folded heights.",
            createdAt: "2026-12-31T12:20:00.000Z",
            updatedAt: "2026-12-31T12:55:00.000Z",
            sealedAt: "2026-12-31T12:55:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_rev_1",
            forkRef: "seq:3118",
            title: "Taste & code review (pass 1)",
            goal: "Audit single-photo spacing, rail clearance, and dark/light contrast.",
            role: "reviewer",
            status: "discarded",
            interactive: false,
            host: "build-node",
            landSummary: "Discarded: flagged 2pt right-rail crowding on single-photo bubbles; sent back for fix.",
            createdAt: "2026-12-31T14:16:00.000Z",
            updatedAt: "2026-12-31T14:17:30.000Z",
            sealedAt: "2026-12-31T14:17:30.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_rev_2",
            forkRef: "seq:3120",
            title: "Taste & code review (pass 2)",
            goal: "Re-verify folded right-rail gutter and light/dark contrast after spacing fix.",
            role: "reviewer",
            status: "landed",
            interactive: false,
            host: "build-node",
            landSummary: "Passed: 12pt trailing gutter holds across folded and book postures in both themes.",
            createdAt: "2026-12-31T14:18:00.000Z",
            updatedAt: "2026-12-31T14:19:30.000Z",
            sealedAt: "2026-12-31T14:19:30.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_mono_wake",
            forkRef: "seq:3122",
            title: "Internal monologue",
            goal: "Periodic housekeeping sweep across active projects.",
            role: "worker",
            status: "landed",
            interactive: false,
            origin: "monologue",
            host: "build-node",
            landSummary: "Checked active workers and pruned stale cooldowns.",
            createdAt: "2026-12-31T14:20:00.000Z",
            updatedAt: "2026-12-31T14:20:20.000Z",
            sealedAt: "2026-12-31T14:20:20.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_mono_job",
            forkRef: "seq:3123",
            title: "Wiki link health check",
            goal: "Verify cross-links in design and mobile wiki pages.",
            role: "worker",
            status: "landed",
            interactive: false,
            origin: "monologue_job",
            host: "build-node",
            landSummary: "All 14 links resolved cleanly.",
            createdAt: "2026-12-31T14:20:25.000Z",
            updatedAt: "2026-12-31T14:20:50.000Z",
            sealedAt: "2026-12-31T14:20:50.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_drawer_ready",
            forkRef: "seq:3125",
            title: "Activity drawer polish",
            goal: "Align collapsed and expanded rows onto one borderless hairline grid.",
            role: "worker",
            status: "ready_to_land",
            interactive: false,
            host: "build-node",
            landSummary: "Removed all boxed activity chrome and unified consecutive rows.",
            createdAt: "2026-12-31T14:21:00.000Z",
            updatedAt: "2026-12-31T14:21:45.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_drawer_landed",
            forkRef: "seq:3126",
            title: "Voice dictation trim",
            goal: "Remove trailing whitespace before composer insert.",
            role: "worker",
            status: "landed",
            interactive: false,
            host: "build-node",
            landSummary: "Trimmed cleanly with unit tests green.",
            createdAt: "2026-12-31T14:21:10.000Z",
            updatedAt: "2026-12-31T14:22:00.000Z",
            sealedAt: "2026-12-31T14:22:00.000Z"
        ),
        ThreadSummary(
            id: "thr_stress_drawer_discarded",
            forkRef: "seq:3127",
            title: "Boxed status card spike",
            goal: "Evaluate tinted rectangles around operational rows.",
            role: "worker",
            status: "discarded",
            interactive: false,
            host: "build-node",
            landSummary: "Discarded: bordered boxes competed with conversation prose.",
            createdAt: "2026-12-31T14:21:20.000Z",
            updatedAt: "2026-12-31T14:22:10.000Z",
            sealedAt: "2026-12-31T14:22:10.000Z"
        ),
    ]

    // MARK: - Lived-In Ledger (Monologue flood, long replies, interleaved workers, attachments)

    public static let ledgerEntries: [LedgerEntry] = [
        LedgerEntry(
            seq: 3100,
            id: "e_s_3100",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T12:50:00.000Z",
            role: "human",
            text: "Let's test a real lived-in mobile session—noisy monologue strips, long answers next to worker cards, photo attachments, and folded right-rail clearance."
        ),
        LedgerEntry(
            seq: 3101,
            id: "e_s_3101",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T12:52:00.000Z",
            threadId: "thr_stress_contrast",
            title: "Contrast sweep (dark & light)",
            goal: "Verify secondary text meets WCAG 4.5:1 on both dark and light surfaces.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3102,
            id: "e_s_3102",
            kind: "thread_land",
            actor: "main",
            createdAt: "2026-12-31T12:58:00.000Z",
            threadId: "thr_stress_contrast",
            summary: "All primary and muted tokens exceed 4.9:1 contrast.",
            landedBy: "main"
        ),
        LedgerEntry(
            seq: 3103,
            id: "e_s_3103_mono1",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T13:02:00.000Z",
            role: "assistant",
            text: "Internal monologue — [chief-of-staff] Checked 4 active threads and daemon health; zero stuck approvals.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_design"
        ),
        LedgerEntry(
            seq: 3104,
            id: "e_s_3104",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T13:06:00.000Z",
            threadId: "thr_stress_typo",
            title: "Typography rhythm & measure audit",
            goal: "Verify unboxed replies stay readable beside worker strips in folded and book postures.",
            threadRole: "supervisor",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3105,
            id: "e_s_3105_mono2",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T13:10:00.000Z",
            role: "assistant",
            text: "Internal monologue — [wiki-distill] Consolidated duplicate design notes and pruned two expired cooldowns.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_docs"
        ),
        LedgerEntry(
            seq: 3106,
            id: "e_s_3106",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T13:15:00.000Z",
            refs: [LedgerRef(target: "e_s_3100", relation: "replies_to")],
            role: "assistant",
            text: """
            Tiny 3-message demos hide the clutter that hurts readability on a real afternoon.

            On folded iPhone Duo (`466×678`), five back-to-back background check strips push the actual conversation completely off screen. Keeping routine checks strictly in Ledger and Project quiet dots restores immediate clarity without dropping history.

            ```diff
            - const renderMonologueInChat = true;
            + const renderMonologueInChat = false;
            + const renderMonologueInLedger = true;
            ```
            """,
            provider: "demo",
            model: "studio-preview",
            toolCalls: [
                CompactToolCall(name: "read_file", summary: "MainChatView.swift", ok: true, durationMs: 180),
                CompactToolCall(name: "read_file", summary: "QuietUpdateAndLedgerViews.swift", ok: true, durationMs: 210),
            ]
        ),
        LedgerEntry(
            seq: 3107,
            id: "e_s_3107_mono3",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T13:20:00.000Z",
            role: "assistant",
            text: "Internal monologue — [repo-scouting] Scanned 3 active repositories; zero failing CI runs.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_perf"
        ),
        LedgerEntry(
            seq: 3108,
            id: "e_s_3108",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T13:24:00.000Z",
            threadId: "thr_stress_mono",
            title: "Monologue noise suppression pass",
            goal: "Hide periodic internal monologue rows from default Chat while preserving them in Ledger.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3109,
            id: "e_s_3109_mono4",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T13:32:00.000Z",
            role: "assistant",
            text: "Internal monologue — [design-walk] Captured dark and light snapshots; flagged noisy subtitle density.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_design"
        ),
        LedgerEntry(
            seq: 3110,
            id: "e_s_3110",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T13:40:00.000Z",
            role: "human",
            text: "Here is yesterday's crowded screenshot—status rows ate the top half of the screen.",
            attachmentBlobs: [BlobHashes.attachSingle]
        ),
        LedgerEntry(
            seq: 3111,
            id: "e_s_3111",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T13:45:00.000Z",
            threadId: "thr_stress_attach",
            title: "attachment-grid-reflow",
            goal: "Ensure single, 3-image, and image-only user bubbles keep crisp spacing at 466x678.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3112,
            id: "e_s_3112_mono5",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T13:52:00.000Z",
            role: "assistant",
            text: "Internal monologue — [post-ship-loop] Verified simulator builds green across dark and light modes.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_mobile"
        ),
        LedgerEntry(
            seq: 3113,
            id: "e_s_3113",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T13:58:00.000Z",
            refs: [LedgerRef(target: "e_s_3110", relation: "replies_to")],
            role: "assistant",
            text: """
            Confirmed on your attached screenshot—moving routine checks out of Chat immediately restores space for actual answers and worker actions.

            ::visual{before="\(BlobHashes.visualBefore)" after="\(BlobHashes.visualAfter)" beforeLabel="Before" afterLabel="After" title="Chat clutter pass"}
            """,
            quotedText: "status rows ate the top half of the screen",
            provider: "demo",
            model: "studio-preview"
        ),
        LedgerEntry(
            seq: 3114,
            id: "e_s_3114",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T14:04:00.000Z",
            role: "human",
            text: "Check how these three photos wrap in folded and unfolded book posture.",
            attachmentBlobs: [BlobHashes.attachMulti1, BlobHashes.attachMulti2, BlobHashes.attachMulti3]
        ),
        LedgerEntry(
            seq: 3115,
            id: "e_s_3115",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T14:07:00.000Z",
            role: "human",
            text: "",
            attachmentBlobs: [BlobHashes.attachOnly]
        ),
        LedgerEntry(
            seq: 3116,
            id: "e_s_3116_mono6",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T14:11:00.000Z",
            role: "assistant",
            text: "Internal monologue — [chief-of-staff] All background checks clean; quiet hours start in 8h.",
            visibility: "quiet",
            quiet: true,
            topicId: "top_stress_design"
        ),
        LedgerEntry(
            seq: 3117,
            id: "e_s_3117",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T14:15:00.000Z",
            refs: [LedgerRef(target: "e_s_3114", relation: "replies_to")],
            role: "assistant",
            text: """
            Multi-image bubbles wrap cleanly beside the `~12pt` frosted right-rail gutter without crowding text. Image-only bubbles stay compact with symmetric corner padding.

            ::visual{blobs="\(BlobHashes.attachMulti1)|\(BlobHashes.attachMulti2)|\(BlobHashes.attachMulti3)" labels="Folded Dark|Folded Light|Portrait" title="Posture sweep" caption="Verified trailing gutter across three postures."}

            What should we review next?

            ::next{reply="Push TestFlight build|Fix jump-to-latest first|Ship quiet Chat"}
            """,
            provider: "demo",
            model: "studio-preview"
        ),
        LedgerEntry(
            seq: 3118,
            id: "e_s_3118",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:16:00.000Z",
            role: "reviewer",
            threadId: "thr_stress_rev_1",
            title: "Taste & code review (pass 1)",
            goal: "Audit single-photo spacing, rail clearance, and dark/light contrast.",
            threadRole: "reviewer",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3119,
            id: "e_s_3119",
            kind: "thread_discard",
            actor: "main",
            createdAt: "2026-12-31T14:17:30.000Z",
            threadId: "thr_stress_rev_1",
            reason: "Flagged 2pt right-rail crowding on single-photo bubbles; sent back for fix.",
            discardedBy: "main"
        ),
        LedgerEntry(
            seq: 3120,
            id: "e_s_3120",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:18:00.000Z",
            role: "reviewer",
            threadId: "thr_stress_rev_2",
            title: "Taste & code review (pass 2)",
            goal: "Re-verify folded right-rail gutter and light/dark contrast after spacing fix.",
            threadRole: "reviewer",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3121,
            id: "e_s_3121",
            kind: "thread_land",
            actor: "main",
            createdAt: "2026-12-31T14:19:30.000Z",
            threadId: "thr_stress_rev_2",
            summary: "Passed: 12pt trailing gutter holds across folded and book postures in both themes.",
            landedBy: "main"
        ),
        LedgerEntry(
            seq: 3122,
            id: "e_s_3122",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:20:00.000Z",
            origin: "monologue",
            threadId: "thr_stress_mono_wake",
            title: "Internal monologue",
            goal: "Periodic housekeeping sweep across active projects."
        ),
        LedgerEntry(
            seq: 3123,
            id: "e_s_3123",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:20:25.000Z",
            origin: "monologue_job",
            threadId: "thr_stress_mono_job",
            title: "Wiki link health check",
            goal: "Verify cross-links in design and mobile wiki pages."
        ),
        LedgerEntry(
            seq: 3124,
            id: "e_s_3124",
            kind: "wiki_commit",
            actor: "thr_stress_mono_wake",
            createdAt: "2026-12-31T14:20:55.000Z",
            paths: ["/monologue/notes.md"],
            sourceEntries: ["extension:monologue"]
        ),
        LedgerEntry(
            seq: 3125,
            id: "e_s_3125",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:21:00.000Z",
            threadId: "thr_stress_drawer_ready",
            title: "Activity drawer polish",
            goal: "Align collapsed and expanded rows onto one borderless hairline grid.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3126,
            id: "e_s_3126",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:21:10.000Z",
            threadId: "thr_stress_drawer_landed",
            title: "Voice dictation trim",
            goal: "Remove trailing whitespace before composer insert.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3127,
            id: "e_s_3127",
            kind: "thread_fork",
            actor: "main",
            createdAt: "2026-12-31T14:21:20.000Z",
            threadId: "thr_stress_drawer_discarded",
            title: "Boxed status card spike",
            goal: "Evaluate tinted rectangles around operational rows.",
            threadRole: "worker",
            host: "build-node"
        ),
        LedgerEntry(
            seq: 3128,
            id: "e_s_3128",
            kind: "thread_land",
            actor: "main",
            createdAt: "2026-12-31T14:22:00.000Z",
            threadId: "thr_stress_drawer_landed",
            summary: "Trimmed cleanly with unit tests green.",
            landedBy: "main"
        ),
        LedgerEntry(
            seq: 3129,
            id: "e_s_3129",
            kind: "thread_discard",
            actor: "main",
            createdAt: "2026-12-31T14:22:10.000Z",
            threadId: "thr_stress_drawer_discarded",
            reason: "Bordered boxes competed with conversation prose.",
            discardedBy: "main"
        ),
        LedgerEntry(
            seq: 3130,
            id: "e_s_3130",
            kind: "wiki_commit",
            actor: "main",
            createdAt: "2026-12-31T14:22:25.000Z",
            paths: ["/projects/pitchfork/mobile.md"]
        ),
        LedgerEntry(
            seq: 3131,
            id: "e_s_3131",
            kind: "wiki_commit",
            actor: "main",
            createdAt: "2026-12-31T14:22:40.000Z",
            paths: ["/domains/design/visual-craft.md"]
        ),
        LedgerEntry(
            seq: 3132,
            id: "e_s_3132",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T14:23:00.000Z",
            role: "assistant",
            text: "Operational events now collapse into one quiet, borderless drawer between turns—tap it anytime to inspect workers, wiki edits, and Monologue runs.",
            provider: "demo",
            model: "studio-preview"
        ),
        LedgerEntry(
            seq: 3133,
            id: "e_s_3133",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T14:23:30.000Z",
            role: "assistant",
            text: """
            Here is the motion clip and voice recap from the folded Duo pass:

            ::visual{blob="\(BlobHashes.motionClip)" poster="\(BlobHashes.motionPoster)" title="Rail transition clip" caption="Short H.264 clip captured on folded Duo."}

            ::audio{blob="\(BlobHashes.audioNote)" title="Review voice note" caption="Quick recap" duration="0:04" transcript="Folded right-rail gutter looks clean in both themes. Frame pins lock straight to the rendered video rect without hitting letterbox bars."}
            """,
            provider: "demo",
            model: "studio-preview"
        ),
        LedgerEntry(
            seq: 3134,
            id: "e_s_3134",
            kind: "message",
            actor: "main",
            createdAt: "2026-12-31T14:24:00.000Z",
            role: "assistant",
            text: """
            Two-up desktop captures should stay strictly inside the folded column next to the right rail:

            ::visual{blobs="\(BlobHashes.visualBefore)|\(BlobHashes.visualAfter)" labels="Before|After" title="2-up desktop gallery" caption="Regression check for 16:10 side-by-side tiles inside folded Duo."}
            """,
            provider: "demo",
            model: "studio-preview"
        ),
    ]

    public static let ledgerTags: [String: LedgerTag] = [
        "3100": LedgerTag(ledgerSeq: 3100, topicId: "top_stress_design", threadId: nil, routing: "stay_main", confidence: 0.96, reason: "Visual QA stress dataset", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T12:50:05.000Z"),
        "3103": LedgerTag(ledgerSeq: 3103, topicId: "top_stress_design", threadId: nil, routing: "stay_main", confidence: 0.94, reason: "monologue:chief-of-staff", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T13:02:05.000Z"),
        "3105": LedgerTag(ledgerSeq: 3105, topicId: "top_stress_docs", threadId: nil, routing: "stay_main", confidence: 0.93, reason: "monologue:wiki-distill", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T13:10:05.000Z"),
        "3107": LedgerTag(ledgerSeq: 3107, topicId: "top_stress_perf", threadId: nil, routing: "stay_main", confidence: 0.93, reason: "monologue:repo-scouting", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T13:20:05.000Z"),
        "3109": LedgerTag(ledgerSeq: 3109, topicId: "top_stress_design", threadId: nil, routing: "stay_main", confidence: 0.94, reason: "monologue:design-walk", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T13:32:05.000Z"),
        "3112": LedgerTag(ledgerSeq: 3112, topicId: "top_stress_mobile", threadId: nil, routing: "stay_main", confidence: 0.94, reason: "monologue:post-ship-loop", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T13:52:05.000Z"),
        "3114": LedgerTag(ledgerSeq: 3114, topicId: "top_stress_mobile", threadId: nil, routing: "stay_main", confidence: 0.95, reason: "Multi-image attachment check", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T14:04:05.000Z"),
        "3116": LedgerTag(ledgerSeq: 3116, topicId: "top_stress_design", threadId: nil, routing: "stay_main", confidence: 0.95, reason: "monologue:chief-of-staff", source: "decision", undone: false, shadowRouting: nil, shadowForkTitle: nil, updatedAt: "2026-12-31T14:11:05.000Z"),
    ]

    public static let ledgerSummaries: [String: LedgerItemSummary] = {
        func makeHash(kind: String, title: String? = nil, goal: String? = nil, outcome: String? = nil, status: String? = nil, role: String? = nil, body: String? = nil) -> String {
            LedgerSummaryHelpers.computeSourceHash(.init(key: "", kind: kind, title: title, goal: goal, outcome: outcome, status: status, role: role, body: body))
        }
        var out: [String: LedgerItemSummary] = [:]
        if let thr = threads.first(where: { $0.id == "thr_stress_typo" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Typography rhythm & measure audit",
                summary: "Audited unboxed reply spacing beside worker strips.",
                bullets: [
                    "Compared unboxed assistant prose against worker strips in folded and book views.",
                    "Checked line measure stays below 72 characters on wide split panes.",
                    "Linked the mobile spec and navigation map directly to this thread.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T14:15:00.000Z"
            )
        }
        if let thr = threads.first(where: { $0.id == "thr_stress_mono" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Monologue noise suppression pass",
                summary: "Moved routine monologue checks out of Chat.",
                bullets: [
                    "Moved 6 recurring monologue strips out of the main chat feed.",
                    "Preserved every check cleanly inside Ledger and project quiet updates.",
                    "Ready to land once you approve the default preference.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T14:14:00.000Z"
            )
        }
        if let thr = threads.first(where: { $0.id == "thr_stress_attach" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Attachment grid reflow",
                summary: "Checking multi-image bubble wrapping at 466pt wide.",
                bullets: [
                    "Tested single, 3-image, and image-only user bubbles on folded widths.",
                    "Kept trailing spacing clear of the frosted right rail.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T14:16:00.000Z"
            )
        }
        if let thr = threads.first(where: { $0.id == "thr_stress_contrast" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Contrast sweep across dark and light",
                summary: "Verified secondary labels pass WCAG AA contrast.",
                bullets: [
                    "Replaced low-contrast muted labels on ledger headers and timestamps.",
                    "Measured primary and secondary text at 4.9:1 or higher in both themes.",
                    "Landed cleanly with zero visual regressions.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T12:40:00.000Z"
            )
        }
        // Legacy v1 cached summary intentionally omitting `bullets` to exercise fallback extraction live.
        if let thr = threads.first(where: { $0.id == "thr_stress_rail" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Right-rail landscape clamp",
                summary: "Clamped action pill cleanly inside safe bounds.",
                bullets: nil,
                recap: "Clamped the frosted action pill below the status cluster across folded heights. Back and tab controls stay reachable without overlap.",
                source: "llm",
                model: "legacy-v1",
                updatedAt: "2026-12-31T12:55:00.000Z"
            )
        }
        if let thr = threads.first(where: { $0.id == "thr_stress_rev_1" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Taste & code review (pass 1)",
                summary: "Flagged 2pt right-rail crowding on single-photo bubbles.",
                bullets: [
                    "Measured trailing gutter at 10pt on single-photo bubbles in folded dark mode.",
                    "Requested 2pt extra margin so images clear the frosted rail cleanly.",
                    "Discarded after sending concrete feedback back to the author.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T14:17:30.000Z"
            )
        }
        if let thr = threads.first(where: { $0.id == "thr_stress_rev_2" }) {
            out["thr:\(thr.id)"] = LedgerItemSummary(
                key: "thr:\(thr.id)",
                kind: "thread",
                sourceHash: makeHash(kind: "thread", title: thr.title, goal: thr.goal, outcome: thr.landSummary, status: thr.status, role: thr.role),
                headline: "Taste & code review (pass 2)",
                summary: "Passed dark and light checks across folded and book postures.",
                bullets: [
                    "Confirmed 12pt trailing gutter holds on single, multi, and image-only bubbles.",
                    "Verified light and dark contrast stays at 4.9:1 or higher.",
                    "Approved cleanly with zero remaining blockers.",
                ],
                source: "llm",
                model: "studio-preview",
                updatedAt: "2026-12-31T14:19:30.000Z"
            )
        }
        return out
    }()

    public static let approvals: [ApprovalItem] = [
        ApprovalItem(
            id: "apr_stress_quiet",
            threadId: "thr_stress_mono",
            source: "ask_human",
            status: "pending",
            request: [
                "kind": .string("user_question"),
                "question": .string("Hide periodic Internal Monologue rows in Chat by default?"),
                "options": .array([.string("Yes, Ledger only"), .string("Keep in Chat")]),
                "detail": .string("Ledger and Project quiet updates continue preserving every run."),
                "blocking": .bool(false),
            ],
            decision: nil,
            createdAt: "2026-12-31T14:09:00.000Z",
            resolvedAt: nil
        ),
    ]

    public static let attentionItems: [AttentionItem] = [
        AttentionItem(
            id: "att_stress_decision",
            kind: .decision,
            source: "ask_human",
            threadKey: "main",
            topicId: "top_stress_design",
            anchorEntrySeq: 3117,
            title: "Hide periodic Monologue rows in Chat?",
            body: "Ledger and Project quiet updates continue preserving every run.",
            options: [
                AttentionOption(id: "ledger_only", label: "Ledger only", style: .primary),
                AttentionOption(id: "keep_in_chat", label: "Keep in Chat"),
            ],
            blocking: false,
            urgent: false,
            status: .open,
            legacyRef: "apr_stress_quiet",
            createdAt: "2026-12-31T14:09:00.000Z",
            updatedAt: "2026-12-31T14:09:00.000Z"
        ),
        AttentionItem(
            id: "att_stress_approval",
            kind: .approval,
            source: "ask_human",
            threadKey: "main",
            topicId: "top_stress_mobile",
            title: "Approve ATS local-networking update?",
            body: "Replaces blanket NSAllowsArbitraryLoads with local/LAN policy.",
            blocking: true,
            urgent: true,
            status: .open,
            createdAt: "2026-12-31T14:10:00.000Z",
            updatedAt: "2026-12-31T14:10:00.000Z"
        ),
        AttentionItem(
            id: "att_stress_secret",
            kind: .secret,
            source: "ask_human",
            threadKey: "main",
            topicId: "top_stress_mobile",
            title: "Enter webhook signing secret",
            body: "Stored directly in vault (0600). Value never enters chat or logs.",
            secretMeta: AttentionSecretMeta(name: "WEBHOOK_SIGNING_SECRET", envFile: ".env.local", injectThreads: false),
            blocking: false,
            urgent: false,
            status: .open,
            createdAt: "2026-12-31T14:11:00.000Z",
            updatedAt: "2026-12-31T14:11:00.000Z"
        ),
        AttentionItem(
            id: "att_stress_notice",
            kind: .notice,
            source: "monologue",
            threadKey: "main",
            topicId: "top_stress_design",
            title: "Visual QA sweep paused after 2 retries",
            body: "Simulator boot timed out during automated pass.",
            action: AttentionAction(label: "Resume", kind: .resumeMonologue, target: "visual_qa"),
            blocking: false,
            urgent: false,
            status: .open,
            createdAt: "2026-12-31T14:12:00.000Z",
            updatedAt: "2026-12-31T14:12:00.000Z"
        ),
    ]

    public static let canonicalInbox: [CanonicalInboxItem] = [
        CanonicalInboxItem(
            id: "inb_stress_quiet",
            sourceKind: "ask_human",
            sourceId: "apr_stress_quiet",
            priority: 10,
            title: "Hide periodic Monologue rows in Chat?",
            body: "Moving routine checks to Ledger cuts ~340pt of vertical clutter on folded screens.",
            payload: ["diff": .string("- showMonologueInChat: true\n+ showMonologueInChat: false")],
            status: "open",
            createdAt: "2026-12-31T14:09:00.000Z",
            updatedAt: "2026-12-31T14:09:00.000Z",
            replyTier: InboxReplyTier.needsReply.rawValue,
            topicId: "top_stress_design"
        ),
    ]

    public static let queuedMessages: [QueuedMessageItem] = [
        QueuedMessageItem(
            id: "q_stress_1",
            text: "Re-check image-only bubble margins on dark and light book posture.",
            createdAt: "2026-12-31T14:12:00.000Z",
            triageDecision: QueuedTriageDecision(
                action: "sequence",
                reason: "Follow-up polish on Mobile Companion Ergonomics",
                confidence: 0.91,
                topicId: "top_stress_mobile",
                topicTitle: "Mobile Companion Ergonomics"
            )
        ),
    ]

    public static let statusBoard = StatusBoardResponse(
        needsYou: [
            StatusBoardItem(
                id: "need_stress_1",
                section: "needs_you",
                kind: "approval",
                title: "Hide Monologue in Chat?",
                subtitle: "Move routine background strips strictly to Ledger.",
                status: "waiting_human",
                topicId: "top_stress_design",
                topicTitle: "Design Discipline & Visual QA Loop",
                threadId: "thr_stress_mono",
                approvalId: "apr_stress_quiet",
                createdAt: "2026-12-31T14:09:00.000Z",
                updatedAt: "2026-12-31T14:09:00.000Z"
            ),
        ],
        running: [
            StatusBoardItem(
                id: "run_stress_1",
                section: "running",
                kind: "worker",
                title: "attachment-grid-reflow",
                subtitle: "Multi-image wrapping & spacing",
                status: "active",
                phase: .building,
                currentAction: "Checking 3-image bubble width at 466pt",
                topicId: "top_stress_mobile",
                topicTitle: "Mobile Companion Ergonomics",
                threadId: "thr_stress_attach",
                ledgerSeq: 3111,
                createdAt: "2026-12-31T13:45:00.000Z",
                updatedAt: "2026-12-31T14:16:00.000Z"
            ),
            StatusBoardItem(
                id: "run_stress_2",
                section: "running",
                kind: "branch",
                title: "Typography rhythm & measure audit",
                subtitle: "Interactive supervisor branch",
                status: "active",
                phase: .testing,
                currentAction: "Comparing unboxed replies against worker cards",
                topicId: "top_stress_design",
                topicTitle: "Design Discipline & Visual QA Loop",
                threadId: "thr_stress_typo",
                ledgerSeq: 3104,
                createdAt: "2026-12-31T13:06:00.000Z",
                updatedAt: "2026-12-31T14:15:00.000Z"
            ),
        ],
        queued: [
            StatusBoardItem(
                id: "q_stress_item",
                section: "queued",
                kind: "task",
                title: "Re-check image-only margins in book split",
                subtitle: "Queued · Sequenced",
                status: "queued",
                topicId: "top_stress_mobile",
                topicTitle: "Mobile Companion Ergonomics",
                createdAt: "2026-12-31T14:12:00.000Z",
                updatedAt: "2026-12-31T14:12:00.000Z"
            ),
        ],
        recentlyDone: [
            StatusBoardItem(
                id: "done_stress_1",
                section: "done",
                kind: "worker",
                title: "Contrast sweep (dark & light)",
                subtitle: "Landed · 4.9:1+ contrast verified",
                status: "landed",
                topicId: "top_stress_design",
                topicTitle: "Design Discipline & Visual QA Loop",
                threadId: "thr_stress_contrast",
                ledgerSeq: 3102,
                createdAt: "2026-12-31T12:00:00.000Z",
                updatedAt: "2026-12-31T12:40:00.000Z"
            ),
        ],
        topics: topics,
        ledgerTags: ledgerTags,
        triageMode: "tag_only"
    )

    public static let wikiEntries: [WikiTreeEntry] = [
        WikiTreeEntry(path: "/root.md", title: "Operating Root", summary: "Universal operating contract, taxonomy, and rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        WikiTreeEntry(path: "/monologue/notes.md", title: "Monologue Notes", summary: "Short notes, cooldowns, and open questions between runs.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/monologue/roster.md", title: "Monologue Roster", summary: "Standing playbook queue maintained by internal monologue.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/doctrine.md", title: "Doctrine", summary: "Standing mental models for engineering craft and simplicity.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/writing-style.md", title: "Writing Style", summary: "Clear, direct, concrete Simple English rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: false),
        WikiTreeEntry(path: "/domains/local-llm.md", title: "Local LLM Routing", summary: "Multi-host gateway routing and fallback configuration.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design/index.md", title: "Design Domain", summary: "Shared product and visual design craft rules.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
        WikiTreeEntry(path: "/domains/design/anti-slop.md", title: "Anti-AI-Slop Catalog", summary: "Hard bans, clichés, and necessity tests for rendered UI.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design/harness-taste.md", title: "Harness Taste", summary: "Empirical laws for visual critique loops and gating.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design/visual-craft.md", title: "Visual Craft & Copy", summary: "Tonal ladders, contrast, typography, and motion rules.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design-ref/adversarial-loops.md", title: "Adversarial Loops", summary: "Controlled critique ablations and judge gating results.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design-ref/copywriting.md", title: "Copywriting", summary: "Direct microcopy, headings, and documentation clarity.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/design-ref/genre-playbooks.md", title: "Genre Playbooks", summary: "Surface blueprints for apps, docs, settings, and mobile.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/hosts.md", title: "Hosts", summary: "Build toolchains and preview server conventions.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/hosts/node-a.md", title: "Compute Server", summary: "Primary Linux workspace and multi-GPU runner.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/domains/hosts/node-b.md", title: "Storage NAS", summary: "Home server for media, backups, and self-hosted tools.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/projects/pitchfork/index.md", title: "Pitchfork", summary: "Continuous trunk agent, autonomous workers, ledger, and Wiki.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
        WikiTreeEntry(path: "/projects/pitchfork/desktop.md", title: "Pitchfork Desktop", summary: "Five-concept shell and Workbench parity guidelines.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/projects/pitchfork/mobile.md", title: "Pitchfork Mobile", summary: "Native SwiftUI iOS architecture and Duo ergonomics.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: true),
        WikiTreeEntry(path: "/projects/demo-gateway/index.md", title: "Demo Gateway", summary: "Single-file index folder kept as a flat leaf row.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/projects/bench-suite/index.md", title: "Bench Suite", summary: "Reproducible evaluation harness and scoring rules.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/skills/design.md", title: "Design Skill", summary: "Iterative visual verification workflow.", approvalPolicy: "supervisor-auto", involvement: "check-in", hasVerification: true),
        WikiTreeEntry(path: "/skills/swarm.md", title: "Swarm Runbook", summary: "Fan out parallel workers on independent slices.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/skills/wiki-maintenance.md", title: "Wiki Maintenance", summary: "Playbook for autonomous updates, splitting, and culling.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
        WikiTreeEntry(path: "/skills/deep/a/b/nested-note.md", title: "Deep Nested Note", summary: "Multi-level subfolder stress fixture.", approvalPolicy: "supervisor-auto", involvement: "hands-off", hasVerification: false),
    ]

    public static let wikiCullBatches: [WikiCullBatch] = [
        WikiCullBatch(
            id: "cull_stress_1",
            status: .pendingReview,
            summary: "2 nested wiki entries need cleanup review.",
            proposals: [
                WikiCullProposal(
                    path: "/domains/design-ref/copywriting.md",
                    action: "trim",
                    reason: "Condense repeated microcopy examples into Design Domain."
                ),
                WikiCullProposal(
                    path: "/skills/design.md",
                    action: "trim",
                    reason: "Overlaps native skill instructions; keep only local rules."
                )
            ],
            threadId: "thr_stress_cull",
            createdAt: "2026-12-31T13:00:00.000Z"
        )
    ]

    public static func snapshot() -> SnapshotResponse {
        SnapshotResponse(
            status: StatusSnapshot(
                latestSeq: 3134,
                wikiCommit: "stress9c2",
                defaultProvider: "antigravity",
                activeMainSegment: SegmentRecord(
                    id: "seg_stress_1",
                    ownerId: "main",
                    ordinal: 1,
                    provider: "antigravity",
                    model: "studio-preview",
                    host: "build-node",
                    cwd: nil,
                    status: "active",
                    startedAt: "2026-12-31T12:45:00.000Z"
                ),
                activeThreads: threads.filter { $0.typedStatus.isActive },
                activeTurns: [],
                usage: [
                    "main": OwnerUsageSnapshot(
                        segmentId: "seg_stress_1",
                        contextTokens: 214_600,
                        maxTokens: 1_000_000,
                        inputTokens: 172_400,
                        outputTokens: 42_200,
                        updatedAt: "2026-12-31T14:15:00.000Z"
                    )
                ],
                pendingApprovalsCount: approvals.count,
                pendingWikiProposalsCount: 0
            ),
            settings: [
                "triage": .object(["mode": .string("tag_only"), "provider": .string("custom"), "model": .string("decision-default")]),
            ],
            ledger: SnapshotLedger(entries: ledgerEntries, latestSeq: 3134),
            threads: threads,
            approvals: approvals,
            proposals: [],
            wiki: SnapshotWiki(wikiCommit: "stress9c2", entries: wikiEntries),
            queuedMessages: ["main": queuedMessages],
            statusBoard: statusBoard,
            ledgerTags: ledgerTags,
            ledgerSummaries: ledgerSummaries,
            usage: [
                "main": OwnerUsageSnapshot(
                    segmentId: "seg_stress_1",
                    contextTokens: 214_600,
                    maxTokens: 1_000_000,
                    inputTokens: 172_400,
                    outputTokens: 42_200,
                    updatedAt: "2026-12-31T14:15:00.000Z"
                )
            ]
        )
    }
}
#endif
