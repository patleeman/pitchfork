import AVFoundation
import Foundation

// MARK: - Strict Magic-Byte Media Sniffer (Backend visual-store.ts Parity)

/// Strictly validates magic bytes for raster proof images, MP4/WebM motion clips,
/// and M4A/MP3/WAV/OGG/WebM audio clips matching `packages/cli/src/visual-store.ts`.
public enum MediaBlobSniffer: Sendable {
    private static let mp4ImageBrands: Set<String> = [
        "heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis",
    ]
    private static let mp4VideoBrands: Set<String> = [
        "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
        "avc1", "mp41", "mp42", "mp71", "hvc1", "hev1",
        "av01", "vp09", "qt  ", "MSNV", "dash", "cmfc", "f4v ",
    ]
    private static let mp4AudioBrands: Set<String> = [
        "M4A ", "M4B ", "M4P ", "mp4a", "f4a ", "f4b ",
    ]

    private static let oggOpusHead: [UInt8] = Array("OpusHead".utf8)
    private static let oggVorbisHead: [UInt8] = [0x01, 0x76, 0x6F, 0x72, 0x62, 0x69, 0x73]
    private static let oggFlacHead: [UInt8] = [0x7F, 0x46, 0x4C, 0x41, 0x43]
    private static let oggSpeexHead: [UInt8] = Array("Speex   ".utf8)

    public static func detectVisualMimeType(_ data: Data) -> String? {
        let bytes = [UInt8](data.prefix(4096))
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A {
            return "image/png"
        }
        if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "image/jpeg"
        }
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            return "image/webp"
        }
        if let brands = readIsoBmffFtypBrands(bytes) {
            if brands.contains(where: { mp4ImageBrands.contains($0) }) { return nil }
            let major = brands[0]
            if mp4AudioBrands.contains(major) { return nil }
            if mp4VideoBrands.contains(major) { return "video/mp4" }
            if brands.dropFirst().contains(where: { mp4VideoBrands.contains($0) }) { return "video/mp4" }
            return nil
        }
        if isWebmEbml(bytes) {
            return "video/webm"
        }
        return nil
    }

    public static func detectAudioMimeType(_ data: Data) -> String? {
        let bytes = [UInt8](data.prefix(4096))
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x41, bytes[10] == 0x56, bytes[11] == 0x45 {
            return "audio/wav"
        }
        if isOggAudioStream(bytes) {
            return "audio/ogg"
        }
        if let brands = readIsoBmffFtypBrands(bytes) {
            if brands.contains(where: { mp4ImageBrands.contains($0) }) { return nil }
            let major = brands[0]
            if mp4AudioBrands.contains(major) { return "audio/mp4" }
            if brands.dropFirst().contains(where: { mp4AudioBrands.contains($0) }) { return "audio/mp4" }
            return nil
        }
        if isMpegAudioHeader(data) {
            return "audio/mpeg"
        }
        if isWebmEbml(bytes) {
            return "audio/webm"
        }
        return nil
    }

    /// Sniffs magic bytes FIRST when `data` is available so spoofed HTTP headers (e.g. a HEIC
    /// image served as `video/mp4`) never bypass container validation.
    public static func resolveVideoMime(contentType: String?, data: Data?) -> String? {
        if let data {
            guard let sniffed = detectVisualMimeType(data), sniffed.hasPrefix("video/") else {
                return nil
            }
            return sniffed
        }
        if let norm = normalizedContentType(contentType), norm.hasPrefix("video/") {
            return norm
        }
        return nil
    }

    /// Sniffs magic bytes FIRST when `data` is available so spoofed HTTP headers never bypass
    /// container validation.
    public static func resolveAudioMime(contentType: String?, data: Data?) -> String? {
        if let data {
            guard let sniffed = detectAudioMimeType(data), sniffed.hasPrefix("audio/") else {
                return nil
            }
            return sniffed
        }
        if let norm = normalizedContentType(contentType), norm.hasPrefix("audio/") {
            return norm
        }
        return nil
    }

    public static func normalizedContentType(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let base = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: true).first
        let trimmed = base?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return trimmed.isEmpty ? nil : trimmed
    }

    public static func isVideoMime(_ mime: String?) -> Bool {
        normalizedContentType(mime)?.hasPrefix("video/") == true
    }

    public static func isWebmMime(_ mime: String?) -> Bool {
        guard let norm = normalizedContentType(mime) else { return false }
        return norm == "video/webm" || norm == "audio/webm"
    }

    /// Returns whether `AVPlayer` natively supports this container/MIME on iOS.
    public static func isNativelyPlayableOnIOS(mimeType: String?) -> Bool {
        guard let norm = normalizedContentType(mimeType) else { return false }
        switch norm {
        case "video/mp4", "video/quicktime", "audio/mp4", "audio/m4a", "audio/x-m4a",
             "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/wave", "audio/aac":
            return true
        case "video/webm", "audio/webm", "audio/ogg":
            return false
        default:
            return false
        }
    }

    public static func fileExtension(forMime mimeType: String?) -> String {
        switch normalizedContentType(mimeType) {
        case "video/mp4": return "mp4"
        case "video/quicktime": return "mov"
        case "video/webm": return "webm"
        case "audio/mp4", "audio/m4a", "audio/x-m4a": return "m4a"
        case "audio/mpeg", "audio/mp3": return "mp3"
        case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
        case "audio/aac": return "aac"
        case "audio/ogg": return "ogg"
        case "audio/webm": return "webm"
        default: return "bin"
        }
    }

    // MARK: - Container Helpers

    private static func asciiString(_ bytes: [UInt8], start: Int, length: Int) -> String? {
        guard start >= 0, length >= 0, start + length <= bytes.count else { return nil }
        return String(bytes: bytes[start..<(start + length)], encoding: .ascii)
    }

    private static func readIsoBmffFtypBrands(_ bytes: [UInt8]) -> [String]? {
        guard bytes.count >= 16,
              bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 else {
            return nil
        }
        let boxSize = (Int(bytes[0]) << 24) | (Int(bytes[1]) << 16) | (Int(bytes[2]) << 8) | Int(bytes[3])
        guard boxSize >= 16, boxSize <= min(bytes.count, 4096),
              let major = asciiString(bytes, start: 8, length: 4) else {
            return nil
        }
        var brands: [String] = [major]
        let limit = min(boxSize, 128)
        var off = 16
        while off + 4 <= limit {
            if let brand = asciiString(bytes, start: off, length: 4) {
                brands.append(brand)
            }
            off += 4
        }
        return brands
    }

    private static func readEbmlVint(_ bytes: [UInt8], offset: Int, stripMarker: Bool) -> (value: Int, nextOffset: Int)? {
        guard offset < bytes.count else { return nil }
        let first = bytes[offset]
        if first == 0 { return nil }

        var len = 1
        var mask: UInt8 = 0x80
        while len <= 8 && (first & mask) == 0 {
            len += 1
            mask >>= 1
        }
        guard len <= 8, offset + len <= bytes.count else { return nil }

        var value = Int(stripMarker ? (first & (mask - 1)) : first)
        for i in 1..<len {
            let (shifted, overflow) = value.multipliedReportingOverflow(by: 256)
            guard !overflow else { return nil }
            let (sum, addOverflow) = shifted.addingReportingOverflow(Int(bytes[offset + i]))
            guard !addOverflow else { return nil }
            value = sum
        }
        return (value, offset + len)
    }

    private static func isWebmEbml(_ bytes: [UInt8]) -> Bool {
        guard bytes.count >= 16,
              bytes[0] == 0x1A, bytes[1] == 0x45, bytes[2] == 0xDF, bytes[3] == 0xA3,
              let headerSize = readEbmlVint(bytes, offset: 4, stripMarker: true),
              headerSize.value > 0, headerSize.value <= 4096 else {
            return false
        }
        let headerEnd = headerSize.nextOffset + headerSize.value
        guard headerEnd <= bytes.count else { return false }

        var off = headerSize.nextOffset
        while off < headerEnd {
            guard let elemId = readEbmlVint(bytes, offset: off, stripMarker: false),
                  let elemSize = readEbmlVint(bytes, offset: elemId.nextOffset, stripMarker: true) else {
                return false
            }
            let bodyStart = elemSize.nextOffset
            let bodyEnd = bodyStart + elemSize.value
            guard bodyEnd <= headerEnd else { return false }
            if elemId.value == 0x4282 {
                // Trim ONLY trailing NUL bytes (matching visual-store.ts `.replace(/\0+$/, "")`),
                // rejecting values like `"webm\0junk"`.
                var end = bodyEnd
                while end > bodyStart && bytes[end - 1] == 0 {
                    end -= 1
                }
                let docType = String(bytes: bytes[bodyStart..<end], encoding: .ascii)
                return docType == "webm"
            }
            off = bodyEnd
        }
        return false
    }

    private static func isMpegFrameSync(_ data: Data, offset: Int) -> Bool {
        guard offset >= 0, offset + 4 <= data.count else { return false }
        let start = data.index(data.startIndex, offsetBy: offset)
        let b0 = data[start]
        let b1 = data[data.index(start, offsetBy: 1)]
        let b2 = data[data.index(start, offsetBy: 2)]
        let syncOk = b0 == 0xFF && (b1 & 0xE0) == 0xE0
        let versionOk = ((b1 >> 3) & 0x03) != 0x01
        let layerOk = ((b1 >> 1) & 0x03) != 0x00
        let bitrateOk = ((b2 >> 4) & 0x0F) != 0x0F
        let sampleRateOk = ((b2 >> 2) & 0x03) != 0x03
        return syncOk && versionOk && layerOk && bitrateOk && sampleRateOk
    }

    private static func isMpegAudioHeader(_ data: Data) -> Bool {
        guard data.count >= 4 else { return false }
        let start = data.startIndex
        if data.count >= 10,
           data[start] == 0x49,
           data[data.index(start, offsetBy: 1)] == 0x44,
           data[data.index(start, offsetBy: 2)] == 0x33 {
            let b3 = data[data.index(start, offsetBy: 3)]
            let b4 = data[data.index(start, offsetBy: 4)]
            let b5 = data[data.index(start, offsetBy: 5)]
            let b6 = data[data.index(start, offsetBy: 6)]
            let b7 = data[data.index(start, offsetBy: 7)]
            let b8 = data[data.index(start, offsetBy: 8)]
            let b9 = data[data.index(start, offsetBy: 9)]
            guard b3 < 0xFF, b4 < 0xFF, b6 < 0x80, b7 < 0x80, b8 < 0x80, b9 < 0x80 else {
                return false
            }
            let tagSize = (Int(b6 & 0x7F) << 21)
                | (Int(b7 & 0x7F) << 14)
                | (Int(b8 & 0x7F) << 7)
                | Int(b9 & 0x7F)
            let hasFooter = (b5 & 0x10) != 0
            let frameOffset = 10 + tagSize + (hasFooter ? 10 : 0)
            return isMpegFrameSync(data, offset: frameOffset)
        }
        return isMpegFrameSync(data, offset: 0)
    }

    private static func isOggAudioStream(_ bytes: [UInt8]) -> Bool {
        guard bytes.count >= 28,
              bytes[0] == 0x4F, bytes[1] == 0x67, bytes[2] == 0x67, bytes[3] == 0x53,
              bytes[4] == 0x00 else {
            return false
        }
        let pageSegments = Int(bytes[26])
        let payloadStart = 27 + pageSegments
        guard payloadStart < bytes.count else { return false }
        var packetLen = 0
        for i in 0..<pageSegments {
            let lace = Int(bytes[27 + i])
            packetLen += lace
            if lace < 255 { break }
        }
        guard packetLen >= 5, payloadStart + packetLen <= bytes.count else { return false }
        let packet = Array(bytes[payloadStart..<(payloadStart + packetLen)])
        return packet.starts(with: oggOpusHead)
            || packet.starts(with: oggVorbisHead)
            || packet.starts(with: oggFlacHead)
            || packet.starts(with: oggSpeexHead)
    }
}

// MARK: - Secure Bounded Local Media Temp Cache

/// Stores authenticated media blob bytes in a bounded, SHA-256-keyed temporary directory
/// so `AVPlayer` can scrub, loop, and frame-seek cleanly without ever putting auth tokens in URLs.
public final class MediaTempFileCache: @unchecked Sendable {
    public static let shared = MediaTempFileCache()

    public static let defaultMaxFiles = 16
    public static let defaultMaxBytes = 64 * 1024 * 1024

    private let lock = NSLock()
    private let rootURL: URL
    private let maxFiles: Int
    private let maxBytes: Int
    private var entries: [String: (url: URL, size: Int, lastAccess: Date)] = [:]
    private var didScanDisk = false

    public init(
        directoryURL: URL? = nil,
        maxFiles: Int = MediaTempFileCache.defaultMaxFiles,
        maxBytes: Int = MediaTempFileCache.defaultMaxBytes
    ) {
        self.rootURL = directoryURL ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("pitchfork-media-cache", isDirectory: true)
        self.maxFiles = max(1, maxFiles)
        self.maxBytes = max(1, maxBytes)
    }

    /// Writes `data` atomically to a safe `<hex64>.<ext>` file if not already cached.
    /// Rejects non-canonical hashes and payloads exceeding `maxBytes` so the cache never violates its ceiling.
    public func fileURL(forHash hash: String, data: Data, mimeType: String?) -> URL? {
        guard AudioDirective.isValidBlobHash(hash) else { return nil }
        let hex = String(hash.dropFirst(7))
        let ext = MediaBlobSniffer.fileExtension(forMime: mimeType)
        let key = "\(hex).\(ext)"

        lock.lock()
        defer { lock.unlock() }
        scanExistingFilesIfNeededLocked()

        let fm = FileManager.default
        guard data.count <= maxBytes else {
            return nil
        }

        if let existing = entries[key], fm.fileExists(atPath: existing.url.path) {
            entries[key] = (existing.url, existing.size, Date())
            evictIfNeededLocked(preserving: key)
            return existing.url
        }

        do {
            try fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
            let dest = rootURL.appendingPathComponent(key, isDirectory: false)
            if !fm.fileExists(atPath: dest.path) {
                try data.write(to: dest, options: [.atomic])
                #if os(iOS)
                try? fm.setAttributes(
                    [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                    ofItemAtPath: dest.path
                )
                #endif
            }
            let diskSize = (try? fm.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.intValue ?? data.count
            guard diskSize <= maxBytes else {
                try? fm.removeItem(at: dest)
                entries.removeValue(forKey: key)
                return nil
            }
            entries[key] = (dest, diskSize, Date())
            evictIfNeededLocked(preserving: key)
            return dest
        } catch {
            return nil
        }
    }

    public func removeAll() {
        lock.lock()
        defer { lock.unlock() }
        entries.removeAll()
        didScanDisk = false
        try? FileManager.default.removeItem(at: rootURL)
    }

    public var cachedFileCount: Int {
        lock.lock()
        defer { lock.unlock() }
        scanExistingFilesIfNeededLocked()
        return entries.count
    }

    public var cachedTotalBytes: Int {
        lock.lock()
        defer { lock.unlock() }
        scanExistingFilesIfNeededLocked()
        return entries.values.reduce(0) { $0 + $1.size }
    }

    private func scanExistingFilesIfNeededLocked() {
        guard !didScanDisk else { return }
        didScanDisk = true
        let fm = FileManager.default
        guard let urls = try? fm.contentsOfDirectory(
            at: rootURL,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        for url in urls {
            guard let vals = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]),
                  vals.isRegularFile == true else {
                continue
            }
            let size = max(0, vals.fileSize ?? 0)
            let mtime = vals.contentModificationDate ?? .distantPast
            entries[url.lastPathComponent] = (url, size, mtime)
        }
        evictIfNeededLocked(preserving: nil)
    }

    private func evictIfNeededLocked(preserving keepKey: String?) {
        let fm = FileManager.default
        var totalBytes = entries.values.reduce(0) { $0 + $1.size }
        guard entries.count > maxFiles || totalBytes > maxBytes else { return }

        let sortedKeys = entries
            .filter { $0.key != keepKey }
            .sorted { $0.value.lastAccess < $1.value.lastAccess }
            .map(\.key)

        for key in sortedKeys {
            if entries.count <= maxFiles && totalBytes <= maxBytes {
                break
            }
            if let item = entries.removeValue(forKey: key) {
                totalBytes -= item.size
                try? fm.removeItem(at: item.url)
            }
        }
    }
}

// MARK: - Single-Active Playback Coordinator

/// Ensures at most one inline audio/video player emits sound at a time and cleans up cleanly
/// when cards disappear or lightboxes open.
@MainActor
public final class ActiveMediaCoordinator {
    public static let shared = ActiveMediaCoordinator()

    private var pauseHandlers: [UUID: () -> Void] = [:]
    private var activeId: UUID?
    public private(set) var isAudioSessionActive = false

    public init() {}

    public func register(id: UUID, pauseHandler: @escaping () -> Void) {
        pauseHandlers[id] = pauseHandler
    }

    public func unregister(id: UUID) {
        pauseHandlers.removeValue(forKey: id)
        if activeId == id {
            activeId = nil
            deactivateAudioSessionIfNeeded()
        }
    }

    /// Marks `id` as the active audible player and pauses any other active player.
    public func claimActive(id: UUID, activateAudioSession: Bool = true) {
        if let prev = activeId, prev != id, let pausePrev = pauseHandlers[prev] {
            pausePrev()
        }
        activeId = id
        if activateAudioSession {
            #if os(iOS)
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
            try? AVAudioSession.sharedInstance().setActive(true)
            #endif
            isAudioSessionActive = true
        }
    }

    public func resignActive(id: UUID) {
        if activeId == id {
            activeId = nil
            deactivateAudioSessionIfNeeded()
        }
    }

    public func pauseAll(except exemptId: UUID? = nil) {
        for (id, handler) in pauseHandlers where id != exemptId {
            handler()
        }
        if exemptId == nil {
            activeId = nil
            deactivateAudioSessionIfNeeded()
        }
    }

    private func deactivateAudioSessionIfNeeded() {
        guard isAudioSessionActive else { return }
        isAudioSessionActive = false
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        #endif
    }

    public var currentActiveId: UUID? { activeId }
}
