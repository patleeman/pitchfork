//! Native Tauri v2 multi-webview embedded Browser tab controller.
//! Child webviews (`pf_browser_<safe_id>`) attach to the main `Window` as strictly
//! untrusted surfaces (no capabilities granted in `capabilities/default.json`) and
//! only permit `http://` and `https://` navigation.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Url, Webview,
    WebviewBuilder, WebviewUrl,
};

const EVAL_SCHEME: &str = "pf-eval";

#[derive(Default)]
struct EvalRegistry {
    seq: u64,
    pending: HashMap<String, mpsc::Sender<Result<Value, String>>>,
}

fn eval_registry() -> &'static Mutex<EvalRegistry> {
    static REGISTRY: OnceLock<Mutex<EvalRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(EvalRegistry::default()))
}

fn browser_bounds_registry() -> &'static Mutex<HashMap<String, (f64, f64, f64, f64)>> {
    static BOUNDS: OnceLock<Mutex<HashMap<String, (f64, f64, f64, f64)>>> = OnceLock::new();
    BOUNDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_eval_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut reg = eval_registry().lock().unwrap_or_else(|e| e.into_inner());
    reg.seq = reg.seq.wrapping_add(1);
    format!("{:x}_{:x}", reg.seq, nanos)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn try_complete_eval_callback(url: &Url) -> bool {
    if url.scheme() != EVAL_SCHEME {
        return false;
    }
    let Some(token) = url.host_str() else {
        return true;
    };
    let sender = {
        let mut reg = eval_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.pending.remove(token)
    };
    let Some(tx) = sender else {
        return true;
    };
    let raw_fragment = url.fragment().unwrap_or("");
    let decoded = percent_decode(raw_fragment);
    let parsed: Result<Value, String> = match serde_json::from_str::<Value>(&decoded) {
        Ok(Value::Object(mut map)) => {
            if map.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(map.remove("value").unwrap_or(Value::Null))
            } else {
                let err = map
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Browser script evaluation failed")
                    .to_string();
                Err(err)
            }
        }
        Ok(other) => Ok(other),
        Err(e) => Err(format!("Failed to decode browser eval result: {e}")),
    };
    let _ = tx.send(parsed);
    true
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserScreenshotResult {
    pub png_base64: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserEventPayload {
    tab_id: String,
    url: String,
    state: &'static str,
}

pub fn browser_label(tab_id: &str) -> Result<String, String> {
    let safe: String = tab_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(48)
        .collect();
    if safe.is_empty() {
        return Err("Invalid browser tab id".into());
    }
    Ok(format!("pf_browser_{safe}"))
}

pub fn is_allowed_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

pub fn validate_http_url(raw: &str) -> Result<Url, String> {
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Invalid URL: contains control characters".into());
    }
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if let Some(after_scheme) = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
    {
        if after_scheme.is_empty() || after_scheme.starts_with('/') {
            return Err(format!("Invalid URL: missing host in {trimmed}"));
        }
    }
    let parsed = Url::parse(trimmed).map_err(|_| format!("Invalid URL: {trimmed}"))?;
    if !is_allowed_http_url(&parsed) {
        return Err(format!(
            "Only http:// and https:// URLs are permitted in Browser: {}",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

fn sanitize_bounds(x: f64, y: f64, width: f64, height: f64) -> Option<(f64, f64, f64, f64)> {
    if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
        return None;
    }
    if width < 1.0 || height < 1.0 {
        return None;
    }
    Some((x.max(0.0), y.max(0.0), width, height))
}

fn emit_browser_event(app: &AppHandle, tab_id: &str, url: &Url, state: &'static str) {
    let payload = BrowserEventPayload {
        tab_id: tab_id.to_string(),
        url: url.to_string(),
        state,
    };
    let _ = app.emit_to(
        EventTarget::Webview {
            label: "main".to_string(),
        },
        "browser_event",
        payload,
    );
}

fn open_system_browser(url: &Url) -> Result<(), String> {
    if !is_allowed_http_url(url) {
        return Err("Only http:// and https:// URLs may be opened externally".into());
    }
    let target = url.as_str();
    #[cfg(target_os = "macos")]
    let status = std::process::Command::new("open").arg(target).spawn();
    #[cfg(target_os = "linux")]
    let status = std::process::Command::new("xdg-open").arg(target).spawn();
    #[cfg(target_os = "windows")]
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", "", target])
        .spawn();

    status.map(|_| ()).map_err(|e| format!("Failed to open browser: {e}"))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn browser_sync(
    app: AppHandle,
    webview: Webview,
    tab_id: String,
    url: Option<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may manage browser tabs".into());
    }
    let label = browser_label(&tab_id)?;
    let bounds = sanitize_bounds(x, y, width, height);
    if let Some(b) = bounds {
        let mut reg = browser_bounds_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.insert(label.clone(), b);
    }

    if let Some(child) = app.get_webview(&label) {
        if let Some((cx, cy, cw, ch)) = bounds {
            child
                .set_position(LogicalPosition::new(cx, cy))
                .map_err(|e| e.to_string())?;
            child
                .set_size(LogicalSize::new(cw, ch))
                .map_err(|e| e.to_string())?;
            if visible {
                child.show().map_err(|e| e.to_string())?;
            } else {
                child.hide().map_err(|e| e.to_string())?;
            }
        } else {
            let _ = child.hide();
        }
        return Ok(());
    }

    let Some(raw_url) = url else {
        return Ok(());
    };
    let parsed = validate_http_url(&raw_url)?;
    let window = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;

    let (cx, cy, cw, ch) = bounds.unwrap_or((0.0, 0.0, 1.0, 1.0));
    let app_nav = app.clone();
    let tab_nav = tab_id.clone();
    let app_load = app.clone();
    let tab_load = tab_id;

    let builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
        .on_navigation(move |nav_url| {
            if try_complete_eval_callback(nav_url) {
                return false;
            }
            if !is_allowed_http_url(nav_url) {
                return false;
            }
            emit_browser_event(&app_nav, &tab_nav, nav_url, "loading");
            true
        })
        .on_page_load(move |_wv, payload| {
            let load_url = payload.url();
            if !is_allowed_http_url(load_url) {
                return;
            }
            let state = match payload.event() {
                PageLoadEvent::Started => "loading",
                PageLoadEvent::Finished => "loaded",
            };
            emit_browser_event(&app_load, &tab_load, load_url, state);
        });

    let child = window
        .add_child(
            builder,
            LogicalPosition::new(cx, cy),
            LogicalSize::new(cw, ch),
        )
        .map_err(|e| e.to_string())?;

    if !visible || bounds.is_none() {
        let _ = child.hide();
    }
    Ok(())
}

#[tauri::command]
pub fn browser_navigate(
    app: AppHandle,
    webview: Webview,
    tab_id: String,
    url: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may navigate browser tabs".into());
    }
    let label = browser_label(&tab_id)?;
    let parsed = validate_http_url(&url)?;
    let child = app
        .get_webview(&label)
        .ok_or_else(|| "Browser webview not created yet".to_string())?;
    child.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn browser_action(
    app: AppHandle,
    webview: Webview,
    tab_id: String,
    action: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may control browser tabs".into());
    }
    let label = browser_label(&tab_id)?;
    let child = app
        .get_webview(&label)
        .ok_or_else(|| "Browser webview not found".to_string())?;
    match action.as_str() {
        "back" => child.eval("window.history.back()").map_err(|e| e.to_string()),
        "forward" => child
            .eval("window.history.forward()")
            .map_err(|e| e.to_string()),
        "reload" => child.reload().map_err(|e| e.to_string()),
        "open_external" => {
            let current = child.url().map_err(|e| e.to_string())?;
            open_system_browser(&current)
        }
        other => Err(format!("Unsupported browser action: {other}")),
    }
}

#[tauri::command]
pub fn browser_close(app: AppHandle, webview: Webview, tab_id: String) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may close browser tabs".into());
    }
    let label = browser_label(&tab_id)?;
    {
        let mut reg = browser_bounds_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.remove(&label);
    }
    if let Some(child) = app.get_webview(&label) {
        child.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_eval_js(
    app: AppHandle,
    webview: Webview,
    tab_id: String,
    script: String,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may evaluate browser scripts".into());
    }
    let label = browser_label(&tab_id)?;
    let child = app
        .get_webview(&label)
        .ok_or_else(|| "Browser webview not found".to_string())?;

    let token = next_eval_token();
    let (tx, rx) = mpsc::channel();
    {
        let mut reg = eval_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.pending.insert(token.clone(), tx);
    }

    let script_json = serde_json::to_string(&script).map_err(|e| e.to_string())?;
    let wrapped = format!(
        r#"(function(){{
  var __pfSend = function(payload){{
    try {{
      var f = document.createElement('iframe');
      f.style.display = 'none';
      f.src = '{EVAL_SCHEME}://{token}/#' + encodeURIComponent(JSON.stringify(payload));
      (document.documentElement || document.body).appendChild(f);
      setTimeout(function(){{ try {{ f.remove(); }} catch(_e) {{}} }}, 0);
    }} catch(_e) {{}}
  }};
  try {{
    var __pfRes = (0, eval)({script_json});
    if (__pfRes && typeof __pfRes.then === 'function') {{
      __pfRes.then(
        function(v){{ __pfSend({{ ok: true, value: v === undefined ? null : v }}); }},
        function(err){{ __pfSend({{ ok: false, error: String(err && err.message || err) }}); }}
      );
    }} else {{
      __pfSend({{ ok: true, value: __pfRes === undefined ? null : __pfRes }});
    }}
  }} catch(err) {{
    __pfSend({{ ok: false, error: String(err && err.message || err) }});
  }}
}})();"#
    );

    if let Err(err) = child.eval(&wrapped) {
        let mut reg = eval_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.pending.remove(&token);
        return Err(err.to_string());
    }

    let token_cleanup = token.clone();
    tauri::async_runtime::spawn_blocking(move || match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(res) => res,
        Err(_) => {
            let mut reg = eval_registry().lock().unwrap_or_else(|e| e.into_inner());
            reg.pending.remove(&token_cleanup);
            Err("Browser script evaluation timed out".to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn browser_screenshot(
    app: AppHandle,
    webview: Webview,
    tab_id: String,
) -> Result<BrowserScreenshotResult, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may capture browser screenshots".into());
    }
    let label = browser_label(&tab_id)?;
    if app.get_webview(&label).is_none() {
        return Err("Browser webview not found".to_string());
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;

    let (bx, by, bw, bh) = {
        let reg = browser_bounds_registry().lock().unwrap_or_else(|e| e.into_inner());
        reg.get(&label)
            .copied()
            .ok_or_else(|| "Browser viewport bounds are unavailable".to_string())?
    };

    if bw < 1.0 || bh < 1.0 {
        return Err("Browser viewport has zero size".to_string());
    }

    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let win_pos = window
        .inner_position()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(scale);

    let x = (win_pos.x + bx).round() as i64;
    let y = (win_pos.y + by).round() as i64;
    let w = bw.round().max(1.0) as u32;
    let h = bh.round().max(1.0) as u32;
    let region = format!("{x},{y},{w},{h}");

    let nonce = next_eval_token();
    let tmp_path = std::env::temp_dir().join(format!("pitchfork-browser-{nonce}.png"));

    tauri::async_runtime::spawn_blocking(move || {
        let status = std::process::Command::new("screencapture")
            .args(["-x", "-t", "png", "-R", &region])
            .arg(&tmp_path)
            .status()
            .map_err(|e| format!("Failed to invoke screencapture: {e}"))?;
        if !status.success() {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("screencapture exited with status {status}"));
        }
        let bytes = std::fs::read(&tmp_path)
            .map_err(|e| format!("Failed to read screenshot file: {e}"));
        let _ = std::fs::remove_file(&tmp_path);
        let bytes = bytes?;
        if bytes.is_empty() {
            return Err("Captured browser screenshot was empty".to_string());
        }
        Ok(BrowserScreenshotResult {
            png_base64: encode_base64(&bytes),
            width: w,
            height: h,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn browser_screenshot(
    _app: AppHandle,
    webview: Webview,
    _tab_id: String,
) -> Result<BrowserScreenshotResult, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may capture browser screenshots".into());
    }
    Err("Native browser screenshot capture is only supported on macOS in this build.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_tab_labels_and_rejects_empty() {
        assert_eq!(browser_label("tab_123-abc").unwrap(), "pf_browser_tab_123-abc");
        assert_eq!(browser_label("../evil/tab!@#").unwrap(), "pf_browser_eviltab");
        assert!(browser_label("!!!").is_err());
    }

    #[test]
    fn enforces_strict_http_https_urls() {
        assert_eq!(
            validate_http_url("https://github.com/pitchfork").unwrap().scheme(),
            "https"
        );
        assert_eq!(
            validate_http_url("http://127.0.0.1:5173/app").unwrap().scheme(),
            "http"
        );
        assert!(validate_http_url("file:///etc/passwd").is_err());
        assert!(validate_http_url("javascript:alert(1)").is_err());
        assert!(validate_http_url("data:text/html,<h1>hi</h1>").is_err());
        assert!(validate_http_url("tauri://localhost/index.html").is_err());
        assert!(validate_http_url("http:///missing-host").is_err());
    }

    #[test]
    fn validates_viewport_bounds() {
        assert_eq!(sanitize_bounds(10.0, 20.0, 800.0, 600.0), Some((10.0, 20.0, 800.0, 600.0)));
        assert_eq!(sanitize_bounds(-4.0, 12.0, 400.0, 300.0), Some((0.0, 12.0, 400.0, 300.0)));
        assert_eq!(sanitize_bounds(0.0, 0.0, 0.0, 400.0), None);
        assert_eq!(sanitize_bounds(f64::NAN, 0.0, 400.0, 400.0), None);
    }
}
