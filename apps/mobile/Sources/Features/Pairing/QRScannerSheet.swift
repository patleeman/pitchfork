import SwiftUI
#if canImport(AVFoundation)
import AVFoundation
#endif
#if canImport(UIKit)
import UIKit
#endif

/// Native AVFoundation QR code scanner sheet for pairing Pitchfork Mobile with `fkd`.
public struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    private let onScan: (PairingPayload) -> Void

    @State private var status: ScannerStatus = .checking
    @State private var invalidHint: String?
    @State private var clipboardError: String?
    @State private var hasScanned = false
    @State private var lastInvalidText: String?
    @State private var lastInvalidAt: Date = .distantPast
    @State private var clearHintTask: Task<Void, Never>?

    public init(onScan: @escaping (PairingPayload) -> Void) {
        self.onScan = onScan
    }

    public var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            #if canImport(UIKit) && canImport(AVFoundation)
            switch status {
            case .checking:
                ProgressView()
                    .tint(.white)

            case .authorized:
                ZStack {
                    QRCameraPreviewRepresentable(
                        isActive: !hasScanned && scenePhase == .active,
                        onCodeDetected: handleDetectedCode,
                        onUnavailable: { message in
                            status = .unavailable(message)
                        }
                    )
                    .ignoresSafeArea()

                    ViewfinderOverlay(invalidHint: invalidHint)
                        .allowsHitTesting(false)

                    chromeOverlay
                }

            case .denied:
                fallbackView(
                    symbol: "camera.fill",
                    title: "Camera Access Needed",
                    message: "Allow camera access in Settings to scan your Pitchfork pairing QR code, or paste a pairing link below.",
                    showSettingsButton: true
                )

            case .restricted:
                fallbackView(
                    symbol: "lock.fill",
                    title: "Camera Restricted",
                    message: "Camera access is restricted on this device. Paste a pitchfork://pair link from your clipboard instead.",
                    showSettingsButton: false
                )

            case .unavailable(let message):
                fallbackView(
                    symbol: "qrcode.viewfinder",
                    title: "Camera Unavailable",
                    message: message,
                    showSettingsButton: false
                )
            }
            #else
            fallbackView(
                symbol: "qrcode.viewfinder",
                title: "Camera Unavailable",
                message: "QR scanning requires an iOS camera. Paste a pitchfork://pair link from your clipboard instead.",
                showSettingsButton: false
            )
            #endif
        }
        .preferredColorScheme(.dark)
        .task {
            await resolveCameraAccess()
        }
        .onDisappear {
            clearHintTask?.cancel()
        }
    }

    // MARK: - Overlay Chrome

    private var chromeOverlay: some View {
        VStack(spacing: 0) {
            HStack {
                Button {
                    dismiss()
                } label: {
                    Text("Cancel")
                        .font(.body.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.black.opacity(0.55), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Cancel QR scanner")

                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)

            Spacer()

            VStack(spacing: 8) {
                if let invalidHint {
                    Text(invalidHint)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(palette.danger.opacity(0.9), in: Capsule())
                        .transition(.opacity.combined(with: .scale(scale: 0.96)))
                }

                Text("Point at the QR code in Pitchfork Desktop or `fk pair`")
                    .font(.subheadline.weight(.medium))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
            }
            .padding(.horizontal, 24)
            .padding(.bottom, 28)
            .animation(.easeInOut(duration: 0.2), value: invalidHint)
        }
    }

    private func fallbackView(
        symbol: String,
        title: LocalizedStringKey,
        message: String,
        showSettingsButton: Bool
    ) -> some View {
        VStack(spacing: 0) {
            HStack {
                Button("Cancel") {
                    dismiss()
                }
                .font(.body.weight(.medium))
                .foregroundStyle(.white)
                Spacer()
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)

            Spacer()

            VStack(spacing: 16) {
                Image(systemName: symbol)
                    .font(.system(size: 40, weight: .light))
                    .foregroundStyle(palette.accent)

                Text(title)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(.white)

                Text(message)
                    .font(.subheadline)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.white.opacity(0.76))
                    .frame(maxWidth: 320)

                if let clipboardError {
                    Text(clipboardError)
                        .font(.caption)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(palette.danger)
                        .frame(maxWidth: 320)
                }

                VStack(spacing: 10) {
                    if showSettingsButton {
                        #if canImport(UIKit)
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                openURL(url)
                            }
                        } label: {
                            Label("Open Settings", systemImage: "gearshape")
                                .font(.body.weight(.semibold))
                                .frame(maxWidth: 260)
                                .padding(.vertical, 12)
                                .background(palette.accent, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                                .foregroundStyle(.white)
                        }
                        .buttonStyle(.plain)
                        #endif
                    }

                    #if canImport(UIKit)
                    Button {
                        pasteFromClipboard()
                    } label: {
                        Label("Paste Pairing Link", systemImage: "doc.on.clipboard")
                            .font(.body.weight(.medium))
                            .frame(maxWidth: 260)
                            .padding(.vertical, 12)
                            .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                            .foregroundStyle(.white)
                    }
                    .buttonStyle(.plain)
                    #endif
                }
                .padding(.top, 6)
            }
            .padding(24)

            Spacer()
        }
    }

    // MARK: - Access & Detection

    private func resolveCameraAccess() async {
        #if targetEnvironment(simulator)
        status = .unavailable("No camera is available in the Simulator. Copy a pitchfork://pair link from Pitchfork Desktop or fk pair and paste it below.")
        #elseif canImport(AVFoundation)
        guard AVCaptureDevice.default(for: .video) != nil else {
            status = .unavailable("No camera is available on this device. Paste a pitchfork://pair link from your clipboard instead.")
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            status = .authorized
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            status = granted ? .authorized : .denied
        case .denied:
            status = .denied
        case .restricted:
            status = .restricted
        @unknown default:
            status = .denied
        }
        #else
        status = .unavailable("Camera scanning is unavailable on this platform.")
        #endif
    }

    private func handleDetectedCode(_ raw: String) {
        guard !hasScanned else { return }
        if let payload = PairingURI.parse(raw) {
            hasScanned = true
            clearHintTask?.cancel()
            invalidHint = nil
            #if canImport(UIKit)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            #endif
            onScan(payload)
            dismiss()
            return
        }

        let now = Date()
        if raw == lastInvalidText && now.timeIntervalSince(lastInvalidAt) < 1.5 {
            return
        }
        lastInvalidText = raw
        lastInvalidAt = now
        invalidHint = "Not a Pitchfork pairing QR code"
        clearHintTask?.cancel()
        clearHintTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2.2))
            guard !Task.isCancelled else { return }
            invalidHint = nil
        }
    }

    #if canImport(UIKit)
    private func pasteFromClipboard() {
        clipboardError = nil
        guard let raw = UIPasteboard.general.string,
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            clipboardError = "Clipboard is empty. Copy a pitchfork://pair link or server URL first."
            return
        }
        guard let payload = PairingURI.parse(raw) else {
            clipboardError = "Clipboard doesn't contain a valid pitchfork://pair link or HTTP(S) URL."
            return
        }
        hasScanned = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        onScan(payload)
        dismiss()
    }
    #endif
}

private enum ScannerStatus: Equatable {
    case checking
    case authorized
    case denied
    case restricted
    case unavailable(String)
}

// MARK: - Viewfinder Overlay

private struct ViewfinderOverlay: View {
    let invalidHint: String?

    var body: some View {
        GeometryReader { geo in
            let side = min(max(min(geo.size.width, geo.size.height) * 0.62, 180), 280)
            let frame = CGRect(
                x: (geo.size.width - side) / 2,
                y: (geo.size.height - side) / 2,
                width: side,
                height: side
            )
            let cornerRadius: CGFloat = 20

            ZStack {
                ViewfinderCutoutShape(cutout: frame, cornerRadius: cornerRadius)
                    .fill(Color.black.opacity(0.48), style: FillStyle(eoFill: true))
                    .ignoresSafeArea()

                ViewfinderBracketsShape(rect: frame, cornerLength: 28, cornerRadius: cornerRadius)
                    .stroke(
                        invalidHint == nil ? Color.white : Color.red.opacity(0.9),
                        style: StrokeStyle(lineWidth: 3.5, lineCap: .round, lineJoin: .round)
                    )
                    .animation(.easeInOut(duration: 0.2), value: invalidHint != nil)
            }
        }
    }
}

private struct ViewfinderCutoutShape: Shape {
    let cutout: CGRect
    let cornerRadius: CGFloat

    func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRect(rect)
        path.addRoundedRect(in: cutout, cornerSize: CGSize(width: cornerRadius, height: cornerRadius))
        return path
    }
}

private struct ViewfinderBracketsShape: Shape {
    let rect: CGRect
    let cornerLength: CGFloat
    let cornerRadius: CGFloat

    func path(in _: CGRect) -> Path {
        var p = Path()
        let r = cornerRadius
        let l = cornerLength

        // Top-left
        p.move(to: CGPoint(x: rect.minX, y: rect.minY + l))
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
        p.addArc(center: CGPoint(x: rect.minX + r, y: rect.minY + r), radius: r, startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
        p.addLine(to: CGPoint(x: rect.minX + l, y: rect.minY))

        // Top-right
        p.move(to: CGPoint(x: rect.maxX - l, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
        p.addArc(center: CGPoint(x: rect.maxX - r, y: rect.minY + r), radius: r, startAngle: .degrees(270), endAngle: .degrees(0), clockwise: false)
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.minY + l))

        // Bottom-right
        p.move(to: CGPoint(x: rect.maxX, y: rect.maxY - l))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        p.addArc(center: CGPoint(x: rect.maxX - r, y: rect.maxY - r), radius: r, startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        p.addLine(to: CGPoint(x: rect.maxX - l, y: rect.maxY))

        // Bottom-left
        p.move(to: CGPoint(x: rect.minX + l, y: rect.maxY))
        p.addLine(to: CGPoint(x: rect.minX + r, y: rect.maxY))
        p.addArc(center: CGPoint(x: rect.minX + r, y: rect.maxY - r), radius: r, startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
        p.addLine(to: CGPoint(x: rect.minX, y: rect.maxY - l))

        return p
    }
}

// MARK: - AVFoundation Camera Preview

#if canImport(UIKit) && canImport(AVFoundation)
private struct QRCameraPreviewRepresentable: UIViewControllerRepresentable {
    let isActive: Bool
    let onCodeDetected: @MainActor (String) -> Void
    let onUnavailable: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        let controller = QRCameraViewController()
        controller.onCodeDetected = onCodeDetected
        controller.onUnavailable = onUnavailable
        return controller
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {
        uiViewController.onCodeDetected = onCodeDetected
        uiViewController.onUnavailable = onUnavailable
        uiViewController.setScanningActive(isActive)
    }

    static func dismantleUIViewController(_ uiViewController: QRCameraViewController, coordinator: ()) {
        uiViewController.teardown()
    }
}

/// Manages `AVCaptureSession` configuration and lifecycle off the main actor.
private final class QRScannerSessionController: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "pitchfork.qrscanner.session")
    private let metadataQueue = DispatchQueue(label: "pitchfork.qrscanner.metadata")
    private let onCodeDetected: @Sendable (String) -> Void
    private let onUnavailable: @Sendable (String) -> Void

    // Confined strictly to `sessionQueue`.
    private var isConfigured = false
    private var shouldBeRunning = false

    init(
        onCodeDetected: @escaping @Sendable (String) -> Void,
        onUnavailable: @escaping @Sendable (String) -> Void
    ) {
        self.onCodeDetected = onCodeDetected
        self.onUnavailable = onUnavailable
        super.init()
    }

    deinit {
        if session.isRunning {
            session.stopRunning()
        }
    }

    func configureAndStart(deviceID: String) {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.shouldBeRunning = true
            if !self.isConfigured {
                guard self.configureOnSessionQueue(deviceID: deviceID) else { return }
            }
            if self.shouldBeRunning && !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func setRunning(_ running: Bool) {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.shouldBeRunning = running
            guard self.isConfigured else { return }
            if running && !self.session.isRunning {
                self.session.startRunning()
            } else if !running && self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    private func configureOnSessionQueue(deviceID: String) -> Bool {
        session.beginConfiguration()
        defer { session.commitConfiguration() }

        if session.canSetSessionPreset(.high) {
            session.sessionPreset = .high
        }

        guard let device = AVCaptureDevice(uniqueID: deviceID) else {
            onUnavailable("No camera is available on this device.")
            return false
        }

        do {
            let input = try AVCaptureDeviceInput(device: device)
            guard session.canAddInput(input) else {
                onUnavailable("Could not attach the camera input.")
                return false
            }
            session.addInput(input)
        } catch {
            onUnavailable("Camera error: \(error.localizedDescription)")
            return false
        }

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            onUnavailable("Could not configure QR code detection.")
            return false
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: metadataQueue)

        guard output.availableMetadataObjectTypes.contains(.qr) else {
            onUnavailable("QR code scanning is unavailable on this camera.")
            return false
        }
        output.metadataObjectTypes = [.qr]
        isConfigured = true
        return true
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              readable.type == .qr,
              let value = readable.stringValue,
              !value.isEmpty
        else {
            return
        }
        onCodeDetected(value)
    }
}

@MainActor
private final class QRCameraViewController: UIViewController {
    var onCodeDetected: (@MainActor (String) -> Void)?
    var onUnavailable: (@MainActor (String) -> Void)?

    private var sessionController: QRScannerSessionController?
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
    private var rotationObservation: NSKeyValueObservation?
    private var wantsActive = true
    private var tornDown = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        guard let device = AVCaptureDevice.default(for: .video) else {
            onUnavailable?("No camera is available on this device.")
            return
        }

        let controller = QRScannerSessionController(
            onCodeDetected: { [weak self] code in
                Task { @MainActor [weak self] in
                    self?.onCodeDetected?(code)
                }
            },
            onUnavailable: { [weak self] message in
                Task { @MainActor [weak self] in
                    self?.onUnavailable?(message)
                }
            }
        )
        sessionController = controller

        let layer = AVCaptureVideoPreviewLayer(session: controller.session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.insertSublayer(layer, at: 0)
        previewLayer = layer

        let coordinator = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: layer)
        rotationCoordinator = coordinator
        applyRotationAngle(coordinator.videoRotationAngleForHorizonLevelPreview)
        rotationObservation = coordinator.observe(
            \.videoRotationAngleForHorizonLevelPreview,
            options: [.new]
        ) { [weak self] _, change in
            guard let angle = change.newValue else { return }
            Task { @MainActor [weak self] in
                self?.applyRotationAngle(angle)
            }
        }

        if wantsActive {
            controller.configureAndStart(deviceID: device.uniqueID)
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard !tornDown, wantsActive else { return }
        sessionController?.setRunning(true)
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionController?.setRunning(false)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updatePreviewFrameAndRotation()
    }

    override func viewWillTransition(
        to size: CGSize,
        with coordinator: any UIViewControllerTransitionCoordinator
    ) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.updatePreviewFrameAndRotation()
        }, completion: { [weak self] _ in
            self?.updatePreviewFrameAndRotation()
        })
    }

    func setScanningActive(_ active: Bool) {
        wantsActive = active
        guard !tornDown else { return }
        sessionController?.setRunning(active)
    }

    func teardown() {
        guard !tornDown else { return }
        tornDown = true
        rotationObservation?.invalidate()
        rotationObservation = nil
        rotationCoordinator = nil
        sessionController?.setRunning(false)
        previewLayer?.removeFromSuperlayer()
        previewLayer = nil
    }

    private func updatePreviewFrameAndRotation() {
        guard let previewLayer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        previewLayer.frame = view.bounds
        CATransaction.commit()
        if let angle = rotationCoordinator?.videoRotationAngleForHorizonLevelPreview {
            applyRotationAngle(angle)
        }
    }

    private func applyRotationAngle(_ angle: CGFloat) {
        guard let connection = previewLayer?.connection,
              connection.isVideoRotationAngleSupported(angle)
        else { return }
        connection.videoRotationAngle = angle
    }
}
#endif
