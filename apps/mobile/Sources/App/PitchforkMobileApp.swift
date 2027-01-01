import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

@main
struct PitchforkMobileApp: App {
    #if canImport(UIKit)
    @UIApplicationDelegateAdaptor(PitchforkAppDelegate.self) private var appDelegate
    #endif
    @State private var store = PitchforkStore()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var systemScheme

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .environment(\.palette, resolvedPalette)
                .preferredColorScheme(store.settings.themeMode.preferredColorScheme)
                .task {
                    #if canImport(UIKit)
                    appDelegate.store = store
                    configureNotificationCategories()
                    #endif
                    await store.bootstrap()
                }
                .onChange(of: scenePhase) { _, newPhase in
                    switch newPhase {
                    case .active:
                        store.handleSceneActive()
                    case .inactive:
                        store.handleSceneInactive()
                    case .background:
                        store.handleSceneBackground()
                    @unknown default:
                        break
                    }
                }
                .onOpenURL { url in
                    handleOpenURL(url)
                }
        }
    }

    private func handleOpenURL(_ url: URL) {
        if let payload = PairingURI.parse(url.absoluteString) {
            PitchforkHaptics.success()
            Task {
                await store.pair(with: payload)
            }
        } else if url.scheme?.lowercased() == "pitchfork" {
            store.showToast("Invalid pairing link")
        }
    }

    private var resolvedPalette: PitchforkPalette {
        switch store.settings.themeMode {
        case .studioDark: return .dark
        case .studioLight: return .light
        case .system: return PitchforkPalette.forScheme(systemScheme)
        }
    }

    private func configureNotificationCategories() {
        let allowAction = UNNotificationAction(identifier: "APPROVE_ALLOW", title: "Approve", options: [])
        let denyAction = UNNotificationAction(identifier: "APPROVE_DENY", title: "Deny", options: [.destructive])
        let category = UNNotificationCategory(
            identifier: "PITCHFORK_APPROVAL",
            actions: [allowAction, denyAction],
            intentIdentifiers: [],
            options: []
        )
        UNUserNotificationCenter.current().setNotificationCategories([category])
    }
}

#if canImport(UIKit)
@MainActor
final class PitchforkAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var store: PitchforkStore?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor [weak self] in
            await self?.store?.registerAPNsToken(hex)
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor [weak self] in
            self?.store?.pushRegistrationNote = "APNs unavailable: \(error.localizedDescription)"
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .badge]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        let threadId = userInfo["threadId"] as? String
        let approvalId = userInfo["approvalId"] as? String
        let actionId = response.actionIdentifier

        await MainActor.run { [weak self] in
            guard let store = self?.store else { return }
            if let approvalId, actionId == "APPROVE_ALLOW" || actionId == "APPROVE_DENY" {
                if let apr = store.approvals.first(where: { $0.id == approvalId }) {
                    let decision = actionId == "APPROVE_ALLOW" ? "allow" : "deny"
                    Task { await store.resolveApproval(apr, decision: decision) }
                    return
                }
            }
            if let threadId, !threadId.isEmpty {
                store.selectedThreadId = threadId
            } else {
                store.selectedTab = .main
            }
        }
    }
}
#endif
