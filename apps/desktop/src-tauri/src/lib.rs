//! Pitchfork Desktop shell: native macOS window, menu bar forwarding,
//! multi-webview embedded Browser, hardened HTTP/HTTPS fkd bridge, and Keychain secrets.

mod browser;
mod client;
mod http;
mod keychain;
mod notifications;
mod screenshot;
mod sha256;
mod ui_bundle;
mod window_state;

use std::sync::Arc;
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, Url, Webview, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};
use window_state::{MonitorBounds, WindowState, WindowStateTracker};

#[derive(Debug, Clone, PartialEq, Eq)]
struct DevOrigin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavigationAction {
    Allow,
    OpenExternal,
    Block,
}

fn validate_external_url(raw: &str) -> Result<Url, String> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Invalid URL: contains control characters".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Invalid URL: empty".into());
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("Invalid URL: {trimmed}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            match trimmed.split_once("://") {
                Some((_, rest)) if !rest.starts_with('/') => {}
                Some(_) => return Err(format!("Invalid URL: missing host in {trimmed}")),
                None => return Err(format!("Invalid URL: missing authority in {trimmed}")),
            }
            if parsed.host_str().is_none() {
                return Err(format!("Invalid URL: missing host in {trimmed}"));
            }
            Ok(parsed)
        }
        "mailto" => {
            if parsed.path().trim().is_empty() {
                return Err(format!("Invalid mailto URL: missing recipient in {trimmed}"));
            }
            Ok(parsed)
        }
        other => Err(format!(
            "Only http://, https://, and mailto: URLs may be opened externally: {other}"
        )),
    }
}

fn is_loopback_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "127.0.0.1" | "[::1]"
    )
}

fn is_app_origin(url: &Url, dev_origin: Option<&DevOrigin>) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower_host = host.to_ascii_lowercase();
    if matches!(
        lower_host.as_str(),
        "tauri.localhost" | "ipc.localhost" | "asset.localhost"
    ) {
        return true;
    }
    if let Some(dev) = dev_origin {
        let scheme_matches = url.scheme().eq_ignore_ascii_case(&dev.scheme);
        let port_matches = url.port_or_known_default() == dev.port;
        let host_matches = lower_host == dev.host.to_ascii_lowercase()
            || (is_loopback_host(&lower_host) && is_loopback_host(&dev.host));
        if scheme_matches && port_matches && host_matches {
            return true;
        }
    }
    false
}

fn classify_navigation(url: &Url, dev_origin: Option<&DevOrigin>) -> NavigationAction {
    match url.scheme() {
        "mailto" => NavigationAction::OpenExternal,
        "http" | "https" => {
            if is_app_origin(url, dev_origin) {
                NavigationAction::Allow
            } else {
                NavigationAction::OpenExternal
            }
        }
        "file" | "javascript" | "vbscript" => NavigationAction::Block,
        _ => NavigationAction::Allow,
    }
}

fn launch_external_url(raw: &str) -> Result<(), String> {
    let parsed = validate_external_url(raw)?;
    let target = parsed.as_str();
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(target).spawn();
    #[cfg(target_os = "linux")]
    let status = std::process::Command::new("xdg-open").arg(target).spawn();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", target])
        .spawn();

    status
        .map(|_| ())
        .map_err(|e| format!("Failed to open external URL: {e}"))
}

#[tauri::command]
fn open_external_url(webview: Webview, url: String) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may open external URLs".into());
    }
    launch_external_url(&url)
}

/// Menu ids the web UI listens for on the `menu` event.
const FORWARDED: &[(&str, &str, &str)] = &[
    ("new_tab", "New Tab", "CmdOrCtrl+T"),
    ("fork_branch", "Fork Branch", "CmdOrCtrl+Shift+B"),
    ("close_tab", "Close Tab", "CmdOrCtrl+W"),
    ("toggle_workbench", "Toggle Workbench", "CmdOrCtrl+B"),
    ("swap_workbench", "Swap Workbench Side", "CmdOrCtrl+Shift+S"),
    ("expand_workbench", "Expand Workbench", "CmdOrCtrl+Shift+Enter"),
    ("command_palette", "Search and Commands", "CmdOrCtrl+K"),
    ("open_inbox", "Inbox", "CmdOrCtrl+Shift+I"),
    ("open_tasks", "Tasks", "CmdOrCtrl+Shift+T"),
    ("open_wiki", "Tree Wiki", "CmdOrCtrl+Shift+K"),
    ("interrupt", "Interrupt Turn", "CmdOrCtrl+."),
];

fn item(app: &AppHandle, id: &str) -> tauri::Result<tauri::menu::MenuItem<Wry>> {
    let (_, label, accel) = FORWARDED
        .iter()
        .find(|(key, _, _)| *key == id)
        .copied()
        .unwrap_or((id, id, ""));
    let builder = MenuItemBuilder::with_id(id, label);
    if accel.is_empty() {
        builder.build(app)
    } else {
        builder.accelerator(accel).build(app)
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<Wry>> {
    let settings = MenuItemBuilder::with_id("open_settings", "Settings…")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let close_window = MenuItemBuilder::with_id("close_window", "Close Window")
        .accelerator("CmdOrCtrl+Shift+W")
        .build(app)?;

    let app_menu = SubmenuBuilder::new(app, "Pitchfork")
        .about(None)
        .separator()
        .item(&settings)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&item(app, "new_tab")?)
        .item(&item(app, "fork_branch")?)
        .separator()
        .item(&item(app, "close_tab")?)
        .item(&close_window)
        .build()?;

    // Predefined items keep native clipboard and undo working inside the web view.
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let view_menu = SubmenuBuilder::new(app, "View")
        .item(&item(app, "toggle_workbench")?)
        .item(&item(app, "swap_workbench")?)
        .item(&item(app, "expand_workbench")?)
        .separator()
        .item(&item(app, "command_palette")?)
        .item(&item(app, "open_inbox")?)
        .item(&item(app, "open_tasks")?)
        .item(&item(app, "open_wiki")?)
        .separator()
        .item(&item(app, "interrupt")?)
        .separator()
        .fullscreen()
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .build()?;

    MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
        .build()
}

fn window_state_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .or_else(|_| app.path().app_data_dir())
        .ok()
        .map(|dir| dir.join(window_state::STATE_FILE_NAME))
}

fn collect_monitor_bounds(app: &AppHandle) -> Vec<MonitorBounds> {
    app.available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let work = m.work_area();
            MonitorBounds::from_physical(
                work.position.x,
                work.position.y,
                work.size.width,
                work.size.height,
                m.scale_factor(),
            )
        })
        .collect()
}

fn record_window_geometry(window: &WebviewWindow, tracker: &WindowStateTracker) {
    let Ok(scale) = window.scale_factor() else {
        return;
    };
    let Ok(size) = window.inner_size() else {
        return;
    };
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    tracker.record_geometry(
        size.width,
        size.height,
        pos.x,
        pos.y,
        scale,
        maximized,
        minimized,
    );
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    let cache_root = ui_bundle::default_cache_root(&context.config().identifier);
    let bundle_manager = Arc::new(ui_bundle::UiBundleManager::new(cache_root));
    bundle_manager.load_initial();
    let embedded_assets = context.set_assets(Box::new(ui_bundle::EmptyAssets));
    context.set_assets(Box::new(ui_bundle::DynamicAssets::new(
        embedded_assets,
        Arc::clone(&bundle_manager),
    )));
    let setup_bundle_manager = Arc::clone(&bundle_manager);

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(bundle_manager)
        .invoke_handler(tauri::generate_handler![
            open_external_url,
            http::fkd_http,
            browser::browser_sync,
            browser::browser_navigate,
            browser::browser_action,
            browser::browser_close,
            browser::browser_eval_js,
            browser::browser_screenshot,
            screenshot::capture_composer_screenshot,
            keychain::secret_get_token,
            keychain::secret_set_token,
            keychain::secret_delete_token,
            notifications::send_desktop_notification,
            notifications::get_desktop_notification_permission,
            notifications::request_desktop_notification_permission,
            ui_bundle::sync_desktop_bundle,
            ui_bundle::apply_desktop_bundle,
            ui_bundle::cancel_desktop_bundle_apply,
            ui_bundle::confirm_desktop_bundle_ready,
            ui_bundle::get_desktop_bundle_state,
            ui_bundle::clear_staged_ui_bundle,
            ui_bundle::rollback_desktop_bundle,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            if setup_bundle_manager.pending_hash().is_some() {
                let gen = setup_bundle_manager.current_watchdog_gen();
                ui_bundle::spawn_boot_watchdog(handle.clone(), Arc::clone(&setup_bundle_manager), gen);
            }
            let menu = build_menu(&handle)?;
            app.set_menu(menu)?;
            notifications::install_click_to_focus(&handle);

            // Build the main webview window manually (create: false in tauri.conf.json) so both
            // WKWebView context-menu "Open Link" (on_navigation) and "Open Link in New Window"
            // (on_new_window) open external URLs in the OS default browser without hijacking the app.
            let dev_origin = if cfg!(debug_assertions) {
                app.config().build.dev_url.as_ref().and_then(|u| {
                    u.host_str().map(|host| DevOrigin {
                        scheme: u.scheme().to_string(),
                        host: host.to_string(),
                        port: u.port_or_known_default(),
                    })
                })
            } else {
                None
            };

            if let Some(mut config) = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
            {
                let state_path = window_state_path(&handle);
                let restored_state: Option<WindowState> = state_path
                    .as_deref()
                    .and_then(window_state::load_from_path)
                    .map(|saved| {
                        let monitors = collect_monitor_bounds(&handle);
                        window_state::sanitize_for_monitors(saved, &monitors)
                    });

                let restore_maximized = if let Some(state) = restored_state {
                    config.center = false;
                    config.x = Some(f64::from(state.x));
                    config.y = Some(f64::from(state.y));
                    config.width = f64::from(state.width);
                    config.height = f64::from(state.height);
                    // Apply maximized after building so macOS retains normal pre-maximize bounds.
                    config.maximized = false;
                    state.maximized
                } else {
                    false
                };

                let nav_dev_origin = dev_origin;
                let window = WebviewWindowBuilder::from_config(&handle, &config)?
                    .on_navigation(move |url| match classify_navigation(url, nav_dev_origin.as_ref()) {
                        NavigationAction::Allow => true,
                        NavigationAction::OpenExternal => {
                            let _ = launch_external_url(url.as_str());
                            false
                        }
                        NavigationAction::Block => false,
                    })
                    .on_new_window(|url, _features| {
                        if validate_external_url(url.as_str()).is_ok() {
                            let _ = launch_external_url(url.as_str());
                        }
                        NewWindowResponse::Deny
                    })
                    .build()?;

                if restore_maximized {
                    let _ = window.maximize();
                }

                if let Some(path) = state_path {
                    let initial_state = restored_state.or_else(|| {
                        let scale = window.scale_factor().ok()?;
                        let size = window.inner_size().ok()?;
                        let pos = window.outer_position().ok()?;
                        window_state::apply_geometry_update(
                            None,
                            size.width,
                            size.height,
                            pos.x,
                            pos.y,
                            scale,
                            false,
                            window.is_minimized().unwrap_or(false),
                        )
                    });
                    let tracker = WindowStateTracker::new(path, initial_state);
                    let win_for_events = window.clone();
                    window.on_window_event(move |event| match event {
                        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                            record_window_geometry(&win_for_events, &tracker);
                        }
                        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
                            record_window_geometry(&win_for_events, &tracker);
                            tracker.flush_now();
                        }
                        _ => {}
                    });
                }
            }

            app.on_menu_event(|app, event| {
                let id = event.id().as_ref().to_string();
                if id == "close_window" {
                    if let Some(window) = app.get_window("main") {
                        let _ = window.close();
                    }
                    return;
                }
                let _ = app.emit_to(
                    EventTarget::Webview {
                        label: "main".to_string(),
                    },
                    "menu",
                    id,
                );
            });
            Ok(())
        })
        .run(context)
        .expect("error while running Pitchfork");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev_origin() -> DevOrigin {
        DevOrigin {
            scheme: "http".into(),
            host: "localhost".into(),
            port: Some(1420),
        }
    }

    #[test]
    fn validates_allowed_external_schemes() {
        assert_eq!(
            validate_external_url("https://example.com/docs?q=1")
                .unwrap()
                .scheme(),
            "https"
        );
        assert_eq!(
            validate_external_url("http://127.0.0.1:5173/app")
                .unwrap()
                .scheme(),
            "http"
        );
        assert_eq!(
            validate_external_url("mailto:team@example.com")
                .unwrap()
                .scheme(),
            "mailto"
        );
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("data:text/html,<h1>x</h1>").is_err());
        assert!(validate_external_url("mailto:").is_err());
        assert!(validate_external_url("https://example.com/\nline").is_err());
        assert!(validate_external_url("http:///missing-host").is_err());
    }

    #[test]
    fn classifies_navigation_origins_and_external_links() {
        let dev = dev_origin();
        let allow_cases = [
            "tauri://localhost/index.html",
            "https://tauri.localhost/index.html",
            "http://ipc.localhost/call",
            "http://localhost:1420/",
            "http://127.0.0.1:1420/assets/app.js",
            "about:blank",
            "about:srcdoc",
            "data:text/html,ok",
            "blob:https://tauri.localhost/1234",
        ];
        for raw in allow_cases {
            let url = Url::parse(raw).unwrap();
            assert_eq!(
                classify_navigation(&url, Some(&dev)),
                NavigationAction::Allow,
                "expected Allow for {raw}"
            );
        }

        let external_cases = [
            "https://example.com/docs",
            "http://localhost:5173/",
            "http://127.0.0.1:3000/app",
            "mailto:team@example.com",
        ];
        for raw in external_cases {
            let url = Url::parse(raw).unwrap();
            assert_eq!(
                classify_navigation(&url, Some(&dev)),
                NavigationAction::OpenExternal,
                "expected OpenExternal for {raw}"
            );
        }

        let block_cases = ["file:///etc/passwd", "javascript:alert(1)"];
        for raw in block_cases {
            let url = Url::parse(raw).unwrap();
            assert_eq!(
                classify_navigation(&url, Some(&dev)),
                NavigationAction::Block,
                "expected Block for {raw}"
            );
        }

        // In release builds (no dev_origin), localhost:1420 also opens externally.
        let prod_localhost = Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(
            classify_navigation(&prod_localhost, None),
            NavigationAction::OpenExternal
        );
    }
}
