//! Native desktop notifications backed by `tauri-plugin-notification` with
//! direct `UNUserNotificationCenter` permission, delivery confirmation, and
//! click-to-focus handling on bundled macOS `.app` builds.
//!
//! All commands enforce main-webview-only access, sanitize and cap text lengths,
//! share an atomic once-per-session permission request guard, and focus the main
//! window when the user clicks a notification.
//!
//! Direct plugin commands `plugin:notification|notify` and
//! `plugin:notification|request_permission` are intentionally omitted from
//! `capabilities/default.json` so frontend callers go through these validated
//! commands (`notification:allow-is-permission-granted` remains enabled solely
//! for the plugin's `init-iife.js` startup check).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_notification::PermissionState;

const MAX_TITLE_CHARS: usize = 160;
const MAX_BODY_CHARS: usize = 500;
const MAX_TAG_CHARS: usize = 128;

static PERMISSION_REQUESTED_ONCE: AtomicBool = AtomicBool::new(false);
static NEXT_UNTAGGED_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotificationResult {
    pub sent: bool,
    pub permission: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PreparedNotification {
    title: String,
    body: String,
    tag: Option<String>,
    id: Option<i32>,
    request_identifier: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum DeliveryFailure {
    Denied,
    Unsupported,
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    if max_chars == 1 {
        return "…".to_string();
    }
    let mut out: String = text.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

fn sanitize_text(raw: &str, max_chars: usize, preserve_newlines: bool) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut pending_space = false;
    let mut consecutive_newlines: usize = 0;

    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                let _ = chars.next();
            }
            if preserve_newlines {
                if !cleaned.is_empty() && consecutive_newlines < 2 {
                    cleaned.push('\n');
                    consecutive_newlines += 1;
                }
                pending_space = false;
            } else if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch == '\n' {
            if preserve_newlines {
                if !cleaned.is_empty() && consecutive_newlines < 2 {
                    cleaned.push('\n');
                    consecutive_newlines += 1;
                }
                pending_space = false;
            } else if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch == '\t' || ch == ' ' || ch.is_whitespace() {
            if !cleaned.is_empty() && consecutive_newlines == 0 {
                pending_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if pending_space {
            cleaned.push(' ');
            pending_space = false;
        }
        cleaned.push(ch);
        consecutive_newlines = 0;
    }

    let trimmed = cleaned.trim();
    truncate_chars(trimmed, max_chars)
}

fn sanitize_tag(raw: Option<&str>) -> Option<String> {
    let cleaned = sanitize_text(raw?, MAX_TAG_CHARS, false);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Deterministic non-negative FNV-1a 32-bit identifier for a notification tag.
fn deterministic_notification_id(tag: &str) -> i32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in tag.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    let masked = (hash & 0x7fff_ffff) as i32;
    if masked == 0 {
        1
    } else {
        masked
    }
}

fn request_identifier_for(id: Option<i32>, timestamp_nanos: u128, seq: u64) -> String {
    match id {
        Some(tag_id) => format!("pf-tag-{tag_id}"),
        None => format!("pf-{timestamp_nanos:x}-{seq}"),
    }
}

fn prepare_notification(
    title: &str,
    body: &str,
    tag: Option<&str>,
) -> Option<PreparedNotification> {
    let clean_title = sanitize_text(title, MAX_TITLE_CHARS, false);
    let clean_body = sanitize_text(body, MAX_BODY_CHARS, true);
    if clean_title.is_empty() && clean_body.is_empty() {
        return None;
    }
    let clean_tag = sanitize_tag(tag);
    let id = clean_tag.as_deref().map(deterministic_notification_id);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = NEXT_UNTAGGED_SEQ.fetch_add(1, Ordering::Relaxed);
    let request_identifier = request_identifier_for(id, nanos, seq);
    Some(PreparedNotification {
        title: clean_title,
        body: clean_body,
        tag: clean_tag,
        id,
        request_identifier,
    })
}

fn permission_state_label(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt => "prompt",
        PermissionState::PromptWithRationale => "prompt-with-rationale",
    }
}

fn permission_result_label(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt | PermissionState::PromptWithRationale => "prompt",
    }
}

/// Maps raw macOS `UNAuthorizationStatus` integer values to `PermissionState`.
/// Values: 0 = NotDetermined, 1 = Denied, 2 = Authorized, 3 = Provisional, 4 = Ephemeral.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn map_macos_authorization_status(raw: isize) -> Result<PermissionState, String> {
    match raw {
        0 => Ok(PermissionState::Prompt),
        1 => Ok(PermissionState::Denied),
        2..=4 => Ok(PermissionState::Granted),
        other => Err(format!("Unknown macOS authorization status: {other}")),
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn classify_macos_delivery_error(is_not_allowed: bool) -> DeliveryFailure {
    if is_not_allowed {
        DeliveryFailure::Denied
    } else {
        DeliveryFailure::Unsupported
    }
}

fn resolve_permission_with_policy<C, R>(
    initial: Result<PermissionState, String>,
    claim_request: C,
    request_once: R,
) -> (bool, Result<PermissionState, String>)
where
    C: FnOnce() -> bool,
    R: FnOnce() -> Result<PermissionState, String>,
{
    match initial {
        Ok(PermissionState::Granted) => (true, Ok(PermissionState::Granted)),
        Ok(PermissionState::Denied) => (false, Ok(PermissionState::Denied)),
        Ok(state @ (PermissionState::Prompt | PermissionState::PromptWithRationale)) => {
            if !claim_request() {
                return (false, Ok(state));
            }
            match request_once() {
                Ok(PermissionState::Granted) => (true, Ok(PermissionState::Granted)),
                Ok(other) => (false, Ok(other)),
                Err(err) => (false, Err(err)),
            }
        }
        Err(err) => (false, Err(err)),
    }
}

fn claim_permission_request_once() -> bool {
    !PERMISSION_REQUESTED_ONCE.swap(true, Ordering::AcqRel)
}

fn format_permission_state(result: Result<PermissionState, String>) -> String {
    match result {
        Ok(state) => permission_state_label(state).to_string(),
        Err(_) => "unsupported".to_string(),
    }
}

fn format_permission_result(result: Result<PermissionState, String>) -> String {
    match result {
        Ok(state) => permission_result_label(state).to_string(),
        Err(_) => "unsupported".to_string(),
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use std::sync::{mpsc, Mutex};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, ProtocolObject};
    use objc2::{define_class, AnyThread, DefinedClass};
    use objc2_foundation::{NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNErrorCode, UNErrorDomain, UNMutableNotificationContent,
        UNNotification, UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
        UNNotificationRequest, UNNotificationResponse, UNNotificationSettings, UNNotificationSound,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use tauri::AppHandle;
    use tauri_plugin_notification::PermissionState;

    use super::{
        classify_macos_delivery_error, focus_main_window, map_macos_authorization_status,
        DeliveryFailure, PreparedNotification,
    };

    const SETTINGS_TIMEOUT: Duration = Duration::from_secs(5);
    const DELIVERY_TIMEOUT: Duration = Duration::from_secs(5);
    const AUTH_PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

    struct DelegateIvars {
        app: AppHandle,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "PitchforkNotificationCenterDelegate"]
        #[ivars = DelegateIvars]
        struct NotificationCenterDelegate;

        unsafe impl NSObjectProtocol for NotificationCenterDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for NotificationCenterDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                let options = UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound;
                completion_handler.call((options,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion_handler: &block2::DynBlock<dyn Fn()>,
            ) {
                let default_action = unsafe { UNNotificationDefaultActionIdentifier }.to_string();
                if response.actionIdentifier().to_string() == default_action {
                    focus_main_window(&self.ivars().app);
                }
                completion_handler.call(());
            }
        }
    );

    thread_local! {
        static INSTALLED_DELEGATE: RefCell<Option<Retained<NotificationCenterDelegate>>> =
            const { RefCell::new(None) };
    }

    fn is_bundled_app() -> bool {
        let bundle = NSBundle::mainBundle();
        let Some(bundle_id) = bundle.bundleIdentifier() else {
            return false;
        };
        if bundle_id.to_string().trim().is_empty() {
            return false;
        }
        bundle
            .bundleURL()
            .path()
            .is_some_and(|path| path.to_string().ends_with(".app"))
    }

    fn notification_center() -> Result<Retained<UNUserNotificationCenter>, String> {
        if !is_bundled_app() {
            return Err("UNUserNotificationCenter requires a bundled macOS .app".into());
        }
        Ok(UNUserNotificationCenter::currentNotificationCenter())
    }

    pub fn install_click_to_focus(app: &AppHandle) {
        if !is_bundled_app() {
            return;
        }
        let delegate_app = app.clone();
        let _ = app.run_on_main_thread(move || {
            INSTALLED_DELEGATE.with(|slot| {
                let mut guard = slot.borrow_mut();
                if guard.is_some() {
                    return;
                }
                let this = NotificationCenterDelegate::alloc()
                    .set_ivars(DelegateIvars { app: delegate_app });
                let delegate: Retained<NotificationCenterDelegate> =
                    unsafe { objc2::msg_send![super(this), init] };
                let center = UNUserNotificationCenter::currentNotificationCenter();
                let proto = ProtocolObject::from_ref(&*delegate);
                center.setDelegate(Some(proto));
                *guard = Some(delegate);
            });
        });
    }

    pub fn permission_state(_app: &AppHandle) -> Result<PermissionState, String> {
        let center = notification_center()?;
        let (tx, rx) = mpsc::channel::<Result<PermissionState, String>>();
        let sender = Mutex::new(Some(tx));
        let block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            let raw = unsafe { settings.as_ref() }.authorizationStatus().0;
            let mapped = map_macos_authorization_status(raw);
            if let Ok(mut guard) = sender.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(mapped);
                }
            }
        });
        center.getNotificationSettingsWithCompletionHandler(&block);
        rx.recv_timeout(SETTINGS_TIMEOUT)
            .map_err(|_| "Timed out querying macOS notification settings".to_string())?
    }

    pub fn request_permission(_app: &AppHandle) -> Result<PermissionState, String> {
        let center = notification_center()?;
        let options = UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge;
        let (tx, rx) = mpsc::channel::<Result<PermissionState, String>>();
        let sender = Mutex::new(Some(tx));
        let block = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            let result = if !error.is_null() {
                let err_ref = unsafe { &*error };
                Err(err_ref.localizedDescription().to_string())
            } else if granted.as_bool() {
                Ok(PermissionState::Granted)
            } else {
                Ok(PermissionState::Denied)
            };
            if let Ok(mut guard) = sender.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(result);
                }
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(options, &block);
        rx.recv_timeout(AUTH_PROMPT_TIMEOUT)
            .map_err(|_| "Timed out waiting for macOS notification authorization".to_string())?
    }

    fn is_not_allowed_error(error: &NSError) -> bool {
        let domain_matches = unsafe { UNErrorDomain }
            .is_some_and(|expected| error.domain().to_string() == expected.to_string());
        domain_matches && error.code() == UNErrorCode::NotificationsNotAllowed.0
    }

    pub fn send_notification(
        app: &AppHandle,
        prepared: PreparedNotification,
    ) -> Result<(), DeliveryFailure> {
        let center = notification_center().map_err(|_| DeliveryFailure::Unsupported)?;
        let content = UNMutableNotificationContent::new();
        let title = if prepared.title.is_empty() {
            app.config()
                .product_name
                .as_deref()
                .unwrap_or("Pitchfork")
                .to_string()
        } else {
            prepared.title
        };
        content.setTitle(&NSString::from_str(&title));
        if !prepared.body.is_empty() {
            content.setBody(&NSString::from_str(&prepared.body));
        }
        if let Some(tag) = prepared.tag.as_deref() {
            content.setThreadIdentifier(&NSString::from_str(tag));
        }
        content.setSound(Some(&UNNotificationSound::defaultSound()));

        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&prepared.request_identifier),
            &content,
            None,
        );

        let (tx, rx) = mpsc::channel::<Result<(), DeliveryFailure>>();
        let sender = Mutex::new(Some(tx));
        let block = RcBlock::new(move |error: *mut NSError| {
            let result = if error.is_null() {
                Ok(())
            } else {
                let err_ref = unsafe { &*error };
                Err(classify_macos_delivery_error(is_not_allowed_error(err_ref)))
            };
            if let Ok(mut guard) = sender.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(result);
                }
            }
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&block));
        rx.recv_timeout(DELIVERY_TIMEOUT)
            .map_err(|_| DeliveryFailure::Unsupported)?
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use tauri::AppHandle;
    use tauri_plugin_notification::{NotificationExt, PermissionState};

    use super::{focus_main_window, DeliveryFailure, PreparedNotification};

    pub fn install_click_to_focus(app: &AppHandle) {
        let handle = app.clone();
        let _ = app.notification().on_action(move |action| {
            if action.action_id() == "tap" {
                focus_main_window(&handle);
            }
        });
    }

    pub fn permission_state(app: &AppHandle) -> Result<PermissionState, String> {
        app.notification()
            .permission_state()
            .map_err(|e| e.to_string())
    }

    pub fn request_permission(app: &AppHandle) -> Result<PermissionState, String> {
        app.notification()
            .request_permission()
            .map_err(|e| e.to_string())
    }

    pub fn send_notification(
        app: &AppHandle,
        prepared: PreparedNotification,
    ) -> Result<(), DeliveryFailure> {
        let mut builder = app.notification().builder();
        if !prepared.title.is_empty() {
            builder = builder.title(prepared.title);
        }
        if !prepared.body.is_empty() {
            builder = builder.body(prepared.body);
        }
        if let Some(tag_value) = prepared.tag {
            builder = builder.group(tag_value);
        }
        if let Some(id_value) = prepared.id {
            builder = builder.id(id_value);
        }
        builder.show().map_err(|_| DeliveryFailure::Unsupported)
    }
}

pub fn focus_main_window(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    });
}

pub fn install_click_to_focus(app: &AppHandle) {
    platform::install_click_to_focus(app);
}

#[tauri::command]
pub async fn get_desktop_notification_permission(
    app: AppHandle,
    webview: Webview,
) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may query notification permission".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        format_permission_state(platform::permission_state(&app))
    })
    .await
    .map_err(|e| format!("Notification permission check failed: {e}"))
}

#[tauri::command]
pub async fn request_desktop_notification_permission(
    app: AppHandle,
    webview: Webview,
) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may request notification permission".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let initial = platform::permission_state(&app);
        let (_, resolved) =
            resolve_permission_with_policy(initial, claim_permission_request_once, || {
                platform::request_permission(&app)
            });
        format_permission_state(resolved)
    })
    .await
    .map_err(|e| format!("Notification permission request failed: {e}"))
}

#[tauri::command]
pub async fn send_desktop_notification(
    app: AppHandle,
    webview: Webview,
    title: String,
    body: String,
    tag: Option<String>,
) -> Result<DesktopNotificationResult, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may send desktop notifications".into());
    }

    let Some(prepared) = prepare_notification(&title, &body, tag.as_deref()) else {
        return tauri::async_runtime::spawn_blocking(move || DesktopNotificationResult {
            sent: false,
            permission: format_permission_result(platform::permission_state(&app)),
        })
        .await
        .map_err(|e| format!("Notification permission check failed: {e}"));
    };

    tauri::async_runtime::spawn_blocking(move || {
        let initial = platform::permission_state(&app);
        let (granted, resolved) =
            resolve_permission_with_policy(initial, claim_permission_request_once, || {
                platform::request_permission(&app)
            });
        if !granted {
            return DesktopNotificationResult {
                sent: false,
                permission: format_permission_result(resolved),
            };
        }

        match platform::send_notification(&app, prepared) {
            Ok(()) => DesktopNotificationResult {
                sent: true,
                permission: "granted".to_string(),
            },
            Err(DeliveryFailure::Denied) => DesktopNotificationResult {
                sent: false,
                permission: "denied".to_string(),
            },
            Err(DeliveryFailure::Unsupported) => DesktopNotificationResult {
                sent: false,
                permission: "unsupported".to_string(),
            },
        }
    })
    .await
    .map_err(|e| format!("Notification dispatch failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_control_chars_and_whitespace() {
        assert_eq!(
            sanitize_text(
                "  Build\tready\u{0000}\u{0007}\u{001b}\u{007f}\nnow  ",
                160,
                false
            ),
            "Build ready now"
        );
        assert_eq!(
            sanitize_text("  Line 1\r\nLine 2\u{0008}\n\n\nLine 3  ", 500, true),
            "Line 1\nLine 2\n\nLine 3"
        );
        assert_eq!(
            sanitize_text("  Hello\u{0085}world  ", 160, false),
            "Hello world"
        );
        assert_eq!(sanitize_text("Clean\u{009b}text", 160, true), "Cleantext");
    }

    #[test]
    fn caps_lengths_safely_on_unicode_boundaries() {
        let long_title = "🚀".repeat(200);
        let title = sanitize_text(&long_title, MAX_TITLE_CHARS, false);
        assert_eq!(title.chars().count(), MAX_TITLE_CHARS);
        assert!(title.ends_with('…'));

        let long_body = "a".repeat(650);
        let body = sanitize_text(&long_body, MAX_BODY_CHARS, true);
        assert_eq!(body.chars().count(), MAX_BODY_CHARS);
        assert!(body.ends_with('…'));

        let exact = "x".repeat(MAX_TITLE_CHARS);
        assert_eq!(sanitize_text(&exact, MAX_TITLE_CHARS, false), exact);
    }

    #[test]
    fn handles_empty_and_partial_notifications() {
        assert!(prepare_notification("", "", None).is_none());
        assert!(prepare_notification("   \t\n\u{0007}", "\r\n  \u{001b}", Some("  ")).is_none());

        let title_only = prepare_notification("  Done  ", "   ", Some("job-1")).unwrap();
        assert_eq!(title_only.title, "Done");
        assert!(title_only.body.is_empty());
        assert_eq!(title_only.tag.as_deref(), Some("job-1"));
        assert!(title_only.id.is_some());
        assert_eq!(
            title_only.request_identifier,
            format!("pf-tag-{}", title_only.id.unwrap())
        );

        let body_only = prepare_notification("", "Worker finished", None).unwrap();
        assert!(body_only.title.is_empty());
        assert_eq!(body_only.body, "Worker finished");
        assert!(body_only.tag.is_none());
        assert!(body_only.id.is_none());
        assert!(body_only.request_identifier.starts_with("pf-"));
    }

    #[test]
    fn deterministic_tag_ids_and_untagged_request_ids() {
        let first = deterministic_notification_id("thread:abc");
        let second = deterministic_notification_id("thread:abc");
        let other = deterministic_notification_id("thread:xyz");
        assert_eq!(first, second);
        assert_ne!(first, other);
        assert!(first > 0);
        assert!(other > 0);

        assert_eq!(
            request_identifier_for(Some(first), 100, 1),
            request_identifier_for(Some(second), 200, 2)
        );
        assert_ne!(
            request_identifier_for(None, 100, 1),
            request_identifier_for(None, 100, 2)
        );
    }

    #[test]
    fn sanitizes_and_caps_tags() {
        assert_eq!(sanitize_tag(None), None);
        assert_eq!(sanitize_tag(Some("  \u{0000}\n ")), None);
        assert_eq!(
            sanitize_tag(Some("  worker:\u{0007}ready  ")),
            Some("worker:ready".to_string())
        );
        let long_tag = "t".repeat(MAX_TAG_CHARS + 20);
        let capped = sanitize_tag(Some(&long_tag)).unwrap();
        assert_eq!(capped.chars().count(), MAX_TAG_CHARS);
        assert!(capped.ends_with('…'));
    }

    #[test]
    fn maps_macos_authorization_statuses_and_delivery_errors() {
        assert_eq!(
            map_macos_authorization_status(0).unwrap(),
            PermissionState::Prompt
        );
        assert_eq!(
            map_macos_authorization_status(1).unwrap(),
            PermissionState::Denied
        );
        assert_eq!(
            map_macos_authorization_status(2).unwrap(),
            PermissionState::Granted
        );
        assert_eq!(
            map_macos_authorization_status(3).unwrap(),
            PermissionState::Granted
        );
        assert_eq!(
            map_macos_authorization_status(4).unwrap(),
            PermissionState::Granted
        );
        assert!(map_macos_authorization_status(99).is_err());

        assert_eq!(classify_macos_delivery_error(true), DeliveryFailure::Denied);
        assert_eq!(
            classify_macos_delivery_error(false),
            DeliveryFailure::Unsupported
        );
    }

    #[test]
    fn maps_permission_states_and_shared_request_policy() {
        assert_eq!(permission_state_label(PermissionState::Granted), "granted");
        assert_eq!(permission_state_label(PermissionState::Denied), "denied");
        assert_eq!(permission_state_label(PermissionState::Prompt), "prompt");
        assert_eq!(
            permission_state_label(PermissionState::PromptWithRationale),
            "prompt-with-rationale"
        );
        assert_eq!(
            permission_result_label(PermissionState::PromptWithRationale),
            "prompt"
        );

        let mut calls = 0;
        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::Granted),
            || panic!("must not claim request when already granted"),
            || {
                calls += 1;
                Ok(PermissionState::Denied)
            },
        );
        assert!(granted);
        assert_eq!(format_permission_state(state), "granted");
        assert_eq!(calls, 0);

        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::Denied),
            || panic!("must not claim request when already denied"),
            || {
                calls += 1;
                Ok(PermissionState::Granted)
            },
        );
        assert!(!granted);
        assert_eq!(format_permission_state(state), "denied");
        assert_eq!(calls, 0);

        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::Prompt),
            || true,
            || {
                calls += 1;
                Ok(PermissionState::Granted)
            },
        );
        assert!(granted);
        assert_eq!(format_permission_state(state), "granted");
        assert_eq!(calls, 1);

        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::Prompt),
            || false,
            || {
                calls += 1;
                Ok(PermissionState::Granted)
            },
        );
        assert!(!granted);
        assert_eq!(format_permission_state(state), "prompt");
        assert_eq!(calls, 1);

        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::PromptWithRationale),
            || true,
            || {
                calls += 1;
                Ok(PermissionState::Denied)
            },
        );
        assert!(!granted);
        assert_eq!(format_permission_state(state), "denied");
        assert_eq!(calls, 2);

        let (granted, state) = resolve_permission_with_policy(
            Err("unavailable".into()),
            || panic!("must not claim request when permission state failed"),
            || {
                calls += 1;
                Ok(PermissionState::Granted)
            },
        );
        assert!(!granted);
        assert_eq!(format_permission_state(state.clone()), "unsupported");
        assert_eq!(format_permission_result(state), "unsupported");
        assert_eq!(calls, 2);

        let (granted, state) = resolve_permission_with_policy(
            Ok(PermissionState::Prompt),
            || true,
            || {
                calls += 1;
                Err("boom".into())
            },
        );
        assert!(!granted);
        assert_eq!(format_permission_result(state), "unsupported");
        assert_eq!(calls, 3);
    }

    #[test]
    fn serializes_result_contract_fields() {
        let json = serde_json::to_value(DesktopNotificationResult {
            sent: true,
            permission: "granted".to_string(),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "sent": true, "permission": "granted" })
        );
    }
}
