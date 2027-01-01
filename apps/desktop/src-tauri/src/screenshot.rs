//! Native macOS screenshot capture for attaching window or screen captures
//! straight to the Pitchfork Desktop composer.
//!
//! - `window`: leaves windows visible so the user can interactively pick any window
//!   (including Pitchfork itself) via `screencapture -i -W -x -t png`.
//! - `screen`: captures the whole screen directly via `screencapture -x -t png`
//!   without hiding Pitchfork, so users can screenshot Pitchfork or the desktop.

use serde::Serialize;
use tauri::Webview;

#[cfg(any(target_os = "macos", test))]
const MAX_SCREENSHOT_BYTES: usize = 12 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenshotMode {
    Window,
    Screen,
}

impl ScreenshotMode {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "window" => Ok(Self::Window),
            "screen" => Ok(Self::Screen),
            other => Err(format!(
                "Unsupported screenshot mode '{other}'. Expected 'window' or 'screen'."
            )),
        }
    }

    #[cfg(any(target_os = "macos", test))]
    pub fn label(self) -> &'static str {
        match self {
            Self::Window => "window",
            Self::Screen => "screen",
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn screencapture_args(self, target_path: &std::path::Path) -> Vec<std::ffi::OsString> {
        let mut args: Vec<std::ffi::OsString> = match self {
            Self::Window => vec!["-i".into(), "-W".into(), "-x".into(), "-t".into(), "png".into()],
            Self::Screen => vec!["-x".into(), "-t".into(), "png".into()],
        };
        args.push(target_path.as_os_str().to_os_string());
        args
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerScreenshotResult {
    pub cancelled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,
}

#[cfg(any(target_os = "macos", test))]
const PERMISSION_HELP: &str =
    "Screen Recording permission is required. Open System Settings -> Privacy & Security -> Screen Recording, enable Pitchfork, and try again.";

#[cfg(any(target_os = "macos", test))]
fn looks_like_permission_error(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("could not create image")
        || lower.contains("not permitted")
        || lower.contains("not authorized")
        || lower.contains("screen recording")
        || lower.contains("permission")
        || lower.contains("denied")
        || lower.contains("cannot capture")
}

#[cfg(any(target_os = "macos", test))]
fn validate_captured_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err(format!("Captured screenshot was empty. {PERMISSION_HELP}"));
    }
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        let mib = bytes.len() as f64 / (1024.0 * 1024.0);
        return Err(format!(
            "Screenshot is {mib:.1} MiB, which exceeds the 12 MiB composer upload limit. Try capturing a smaller window."
        ));
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn classify_missing_capture(
    mode: ScreenshotMode,
    exit_success: bool,
    stderr: &str,
) -> Result<ComposerScreenshotResult, String> {
    let trimmed = stderr.trim();
    if looks_like_permission_error(trimmed) {
        return Err(if trimmed.is_empty() {
            PERMISSION_HELP.to_string()
        } else {
            format!("{PERMISSION_HELP} ({trimmed})")
        });
    }
    match mode {
        ScreenshotMode::Window => {
            if !exit_success && !trimmed.is_empty() {
                return Err(format!("Screenshot capture failed: {trimmed}"));
            }
            // Esc in interactive `-i -W` exits 0 (or non-zero with empty stderr) without creating a file.
            Ok(ComposerScreenshotResult {
                cancelled: true,
                filename: None,
                mime_type: None,
                bytes_base64: None,
            })
        }
        ScreenshotMode::Screen => {
            if trimmed.is_empty() {
                Err(format!("Could not capture the screen. {PERMISSION_HELP}"))
            } else {
                Err(format!(
                    "Could not capture the screen: {trimmed}. {PERMISSION_HELP}"
                ))
            }
        }
    }
}

#[cfg(any(target_os = "macos", test))]
fn build_capture_filename(mode: ScreenshotMode) -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("screenshot-{}-{secs}.png", mode.label())
}

#[cfg(any(target_os = "macos", test))]
struct PrivateTempDir {
    path: std::path::PathBuf,
}

#[cfg(any(target_os = "macos", test))]
impl PrivateTempDir {
    fn create(prefix: &str) -> Result<Self, String> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(1);

        let pid = std::process::id();
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);

        let path = std::env::temp_dir().join(format!("{prefix}-{pid}-{seq:x}-{nanos:x}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&path)
            .map_err(|e| format!("Failed to create temporary capture directory: {e}"))?;

        Ok(Self { path })
    }

    fn file(&self, name: &str) -> std::path::PathBuf {
        self.path.join(name)
    }
}

#[cfg(any(target_os = "macos", test))]
impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(target_os = "macos")]
fn capture_on_macos(mode: ScreenshotMode) -> Result<ComposerScreenshotResult, String> {
    let temp_dir = PrivateTempDir::create("pitchfork-shot")?;
    let tmp_path = temp_dir.file("capture.png");

    let output = std::process::Command::new("/usr/sbin/screencapture")
        .args(mode.screencapture_args(&tmp_path))
        .output()
        .map_err(|e| format!("Failed to invoke /usr/sbin/screencapture: {e}"))?;

    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let meta = std::fs::metadata(&tmp_path).ok();
    let file_len = meta.as_ref().map(|m| m.len()).unwrap_or(0);

    if file_len == 0 {
        return classify_missing_capture(mode, output.status.success(), &stderr);
    }
    if !output.status.success() {
        return classify_missing_capture(mode, false, &stderr);
    }

    let bytes = std::fs::read(&tmp_path)
        .map_err(|e| format!("Failed to read captured screenshot: {e}"))?;
    drop(temp_dir);
    validate_captured_bytes(&bytes)?;

    Ok(ComposerScreenshotResult {
        cancelled: false,
        filename: Some(build_capture_filename(mode)),
        mime_type: Some("image/png".to_string()),
        bytes_base64: Some(crate::browser::encode_base64(&bytes)),
    })
}

#[tauri::command]
pub async fn capture_composer_screenshot(
    webview: Webview,
    mode: String,
) -> Result<ComposerScreenshotResult, String> {
    if webview.label() != "main" {
        return Err("Forbidden: only the main webview may capture screenshots".into());
    }
    let parsed_mode = ScreenshotMode::parse(&mode)?;

    #[cfg(target_os = "macos")]
    {
        return tauri::async_runtime::spawn_blocking(move || capture_on_macos(parsed_mode))
            .await
            .map_err(|e| format!("Screenshot task failed: {e}"))?;
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = parsed_mode;
        Err("Native screenshot capture is only supported on macOS in this build.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_modes_and_rejects_invalid() {
        assert_eq!(ScreenshotMode::parse("window").unwrap(), ScreenshotMode::Window);
        assert_eq!(ScreenshotMode::parse("SCREEN").unwrap(), ScreenshotMode::Screen);
        assert!(ScreenshotMode::parse("region").is_err());
        assert!(ScreenshotMode::parse("").is_err());
    }

    #[test]
    fn builds_expected_screencapture_args() {
        let path = std::path::Path::new("/tmp/test-shot.png");
        let win_args: Vec<String> = ScreenshotMode::Window
            .screencapture_args(path)
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(win_args, vec!["-i", "-W", "-x", "-t", "png", "/tmp/test-shot.png"]);

        let scr_args: Vec<String> = ScreenshotMode::Screen
            .screencapture_args(path)
            .into_iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(scr_args, vec!["-x", "-t", "png", "/tmp/test-shot.png"]);
    }

    #[test]
    fn classifies_cancel_vs_permission_errors() {
        let cancelled = classify_missing_capture(ScreenshotMode::Window, true, "").unwrap();
        assert!(cancelled.cancelled);
        assert!(cancelled.bytes_base64.is_none());

        let perm_err = classify_missing_capture(
            ScreenshotMode::Window,
            false,
            "could not create image from display",
        )
        .unwrap_err();
        assert!(perm_err.contains("Screen Recording"));

        let screen_missing = classify_missing_capture(ScreenshotMode::Screen, true, "").unwrap_err();
        assert!(screen_missing.contains("Screen Recording"));

        let win_err =
            classify_missing_capture(ScreenshotMode::Window, false, "unexpected boom").unwrap_err();
        assert!(win_err.contains("unexpected boom"));
    }

    #[test]
    fn enforces_size_cap_and_cleans_up_temp_dir() {
        assert!(validate_captured_bytes(&[]).is_err());
        assert!(validate_captured_bytes(&[1, 2, 3, 4]).is_ok());
        assert!(validate_captured_bytes(&vec![0u8; MAX_SCREENSHOT_BYTES + 1]).is_err());

        let created_path = {
            let dir = PrivateTempDir::create("pitchfork-shot-test").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&dir.path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o700, "temp dir must be created atomically with 0o700");
            }
            let file_path = dir.file("capture.png");
            std::fs::write(&file_path, b"png").unwrap();
            assert!(file_path.exists());
            dir.path.clone()
        };
        assert!(!created_path.exists());
    }
}
