//! Persistent window geometry (size, position, and maximized state) for Pitchfork Desktop.
//! Stores logical coordinates in `<app_config_dir>/window-state.json` so Retina / HiDPI
//! scaling round-trips cleanly without doubling or halving window dimensions across restarts.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

pub const STATE_FILE_NAME: &str = "window-state.json";
pub const MIN_WINDOW_WIDTH: u32 = 720;
pub const MIN_WINDOW_HEIGHT: u32 = 480;
pub const TINY_WINDOW_THRESHOLD: u32 = 200;

const MIN_VISIBLE_OVERLAP_X: i64 = 100;
const MIN_VISIBLE_OVERLAP_Y: i64 = 40;
const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl MonitorBounds {
    pub fn from_physical(x: i32, y: i32, width: u32, height: u32, scale_factor: f64) -> Self {
        let (lx, ly) = physical_to_logical_pos(x, y, scale_factor);
        let (lw, lh) = physical_to_logical_size(width, height, scale_factor);
        Self {
            x: lx,
            y: ly,
            width: lw,
            height: lh,
        }
    }

    fn right(self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    fn bottom(self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }
}

pub fn normalize_scale_factor(scale: f64) -> f64 {
    if !scale.is_finite() || scale <= 0.0 {
        1.0
    } else {
        scale
    }
}

pub fn physical_to_logical_size(width_px: u32, height_px: u32, scale_factor: f64) -> (u32, u32) {
    let s = normalize_scale_factor(scale_factor);
    let w = (f64::from(width_px) / s).round().max(0.0);
    let h = (f64::from(height_px) / s).round().max(0.0);
    (w.min(f64::from(u32::MAX)) as u32, h.min(f64::from(u32::MAX)) as u32)
}

pub fn physical_to_logical_pos(x_px: i32, y_px: i32, scale_factor: f64) -> (i32, i32) {
    let s = normalize_scale_factor(scale_factor);
    let x = (f64::from(x_px) / s).round();
    let y = (f64::from(y_px) / s).round();
    (
        x.clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32,
        y.clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32,
    )
}

/// Applies an observed physical window geometry update onto `previous`.
/// Ignores minimized or tiny (`< TINY_WINDOW_THRESHOLD` logical px) dimensions, and preserves
/// normal bounds when the window is maximized so un-maximizing restores the pre-maximize frame.
pub fn apply_geometry_update(
    previous: Option<WindowState>,
    inner_width_px: u32,
    inner_height_px: u32,
    outer_x_px: i32,
    outer_y_px: i32,
    scale_factor: f64,
    maximized: bool,
    minimized: bool,
) -> Option<WindowState> {
    if minimized {
        return previous;
    }
    if maximized {
        return previous.map(|prev| WindowState {
            maximized: true,
            ..prev
        });
    }
    let (width, height) = physical_to_logical_size(inner_width_px, inner_height_px, scale_factor);
    if width < TINY_WINDOW_THRESHOLD || height < TINY_WINDOW_THRESHOLD {
        return previous;
    }
    let (x, y) = physical_to_logical_pos(outer_x_px, outer_y_px, scale_factor);
    Some(WindowState {
        width: width.max(MIN_WINDOW_WIDTH),
        height: height.max(MIN_WINDOW_HEIGHT),
        x,
        y,
        maximized: false,
    })
}

fn overlap_area(state: WindowState, monitor: MonitorBounds) -> (i64, i64, i64) {
    let wx1 = i64::from(state.x);
    let wy1 = i64::from(state.y);
    let wx2 = wx1 + i64::from(state.width);
    let wy2 = wy1 + i64::from(state.height);

    let mx1 = i64::from(monitor.x);
    let my1 = i64::from(monitor.y);
    let mx2 = monitor.right();
    let my2 = monitor.bottom();

    let ox = (wx2.min(mx2) - wx1.max(mx1)).max(0);
    let oy = (wy2.min(my2) - wy1.max(my1)).max(0);
    (ox, oy, ox.saturating_mul(oy))
}

fn center_on_monitor(state: WindowState, monitor: MonitorBounds) -> WindowState {
    let width = if monitor.width > 0 {
        state.width.min(monitor.width)
    } else {
        state.width
    };
    let height = if monitor.height > 0 {
        state.height.min(monitor.height)
    } else {
        state.height
    };
    let x = i64::from(monitor.x) + (i64::from(monitor.width) - i64::from(width)).max(0) / 2;
    let y = i64::from(monitor.y) + (i64::from(monitor.height) - i64::from(height)).max(0) / 2;
    WindowState {
        width,
        height,
        x: x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        y: y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        maximized: state.maximized,
    }
}

/// Enforces minimum dimensions and guarantees the restored window opens visibly on-screen.
/// If the saved coordinates no longer intersect any connected monitor (e.g., an external
/// display was unplugged), the window is centered and sized to fit the first available monitor.
pub fn sanitize_for_monitors(state: WindowState, monitors: &[MonitorBounds]) -> WindowState {
    let clamped = WindowState {
        width: state.width.max(MIN_WINDOW_WIDTH),
        height: state.height.max(MIN_WINDOW_HEIGHT),
        x: state.x,
        y: state.y,
        maximized: state.maximized,
    };

    let valid_monitors: Vec<MonitorBounds> = monitors
        .iter()
        .copied()
        .filter(|m| m.width > 0 && m.height > 0)
        .collect();
    if valid_monitors.is_empty() {
        return clamped;
    }

    let best = valid_monitors
        .iter()
        .copied()
        .map(|m| (m, overlap_area(clamped, m)))
        .max_by_key(|(_, (_, _, area))| *area);

    if let Some((monitor, (ox, oy, _area))) = best {
        let min_ox = MIN_VISIBLE_OVERLAP_X.min(i64::from(monitor.width));
        let min_oy = MIN_VISIBLE_OVERLAP_Y.min(i64::from(monitor.height));
        let top_on_monitor = i64::from(clamped.y) >= i64::from(monitor.y)
            && i64::from(clamped.y) <= monitor.bottom() - min_oy;

        if ox >= min_ox && oy >= min_oy {
            let width = clamped.width.min(monitor.width);
            let height = clamped.height.min(monitor.height);
            let x = if i64::from(clamped.x) + i64::from(width) < i64::from(monitor.x) + min_ox {
                i64::from(monitor.x)
            } else if i64::from(clamped.x) > monitor.right() - min_ox {
                monitor.right() - min_ox
            } else {
                i64::from(clamped.x)
            };
            let y = if top_on_monitor {
                i64::from(clamped.y)
            } else {
                i64::from(clamped.y)
                    .clamp(i64::from(monitor.y), (monitor.bottom() - min_oy).max(i64::from(monitor.y)))
            };
            return WindowState {
                width,
                height,
                x: x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
                y: y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
                maximized: clamped.maximized,
            };
        }
    }

    center_on_monitor(clamped, valid_monitors[0])
}

pub fn load_from_path(path: &Path) -> Option<WindowState> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: WindowState = serde_json::from_str(&raw).ok()?;
    if parsed.width < TINY_WINDOW_THRESHOLD || parsed.height < TINY_WINDOW_THRESHOLD {
        return None;
    }
    Some(WindowState {
        width: parsed.width.max(MIN_WINDOW_WIDTH),
        height: parsed.height.max(MIN_WINDOW_HEIGHT),
        x: parsed.x,
        y: parsed.y,
        maximized: parsed.maximized,
    })
}

pub fn save_to_path(path: &Path, state: WindowState) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Window state path has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {e}"))?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(STATE_FILE_NAME);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", std::process::id()));
    let payload = serde_json::to_vec_pretty(&state)
        .map_err(|e| format!("Failed to serialize window state: {e}"))?;

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(&payload)?;
        file.write_all(b"\n")?;
        let _ = file.sync_all();
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temp window state: {err}"));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to commit window state: {err}"));
    }
    Ok(())
}

struct TrackerInner {
    path: PathBuf,
    state: Option<WindowState>,
    dirty_version: u64,
    saved_version: u64,
    flush_scheduled: bool,
}

/// Thread-safe, debounced window geometry persistence tracker.
/// Coalesces rapid drag/resize events onto a single background writer thread while
/// offering `flush_now()` for synchronous saves on window close.
#[derive(Clone)]
pub struct WindowStateTracker {
    inner: Arc<Mutex<TrackerInner>>,
    write_lock: Arc<Mutex<()>>,
}

impl WindowStateTracker {
    pub fn new(path: PathBuf, initial: Option<WindowState>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(TrackerInner {
                path,
                state: initial,
                dirty_version: 0,
                saved_version: 0,
                flush_scheduled: false,
            })),
            write_lock: Arc::new(Mutex::new(())),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_geometry(
        &self,
        inner_width_px: u32,
        inner_height_px: u32,
        outer_x_px: i32,
        outer_y_px: i32,
        scale_factor: f64,
        maximized: bool,
        minimized: bool,
    ) {
        let should_spawn = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let next = apply_geometry_update(
                guard.state,
                inner_width_px,
                inner_height_px,
                outer_x_px,
                outer_y_px,
                scale_factor,
                maximized,
                minimized,
            );
            if next == guard.state || next.is_none() {
                return;
            }
            guard.state = next;
            guard.dirty_version = guard.dirty_version.wrapping_add(1);
            if guard.flush_scheduled {
                false
            } else {
                guard.flush_scheduled = true;
                true
            }
        };

        if should_spawn {
            let shared = Arc::clone(&self.inner);
            let write_lock = Arc::clone(&self.write_lock);
            thread::spawn(move || {
                thread::sleep(SAVE_DEBOUNCE);
                flush_loop(&shared, &write_lock);
            });
        }
    }

    pub fn flush_now(&self) {
        let _io_guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            match guard.state {
                Some(state) if guard.dirty_version != guard.saved_version => {
                    Some((guard.path.clone(), state, guard.dirty_version))
                }
                _ => None,
            }
        };
        if let Some((path, state, ver)) = snapshot {
            if save_to_path(&path, state).is_ok() {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if guard.saved_version < ver {
                    guard.saved_version = ver;
                }
            }
        }
    }

    #[cfg(test)]
    fn current(&self) -> Option<WindowState> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).state
    }
}

fn flush_loop(shared: &Arc<Mutex<TrackerInner>>, write_lock: &Arc<Mutex<()>>) {
    loop {
        let _io_guard = write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = {
            let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
            match guard.state {
                Some(state) if guard.dirty_version != guard.saved_version => {
                    (guard.path.clone(), state, guard.dirty_version)
                }
                _ => {
                    guard.flush_scheduled = false;
                    return;
                }
            }
        };

        let (path, state, ver) = snapshot;
        let _ = save_to_path(&path, state);

        let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        if guard.saved_version < ver {
            guard.saved_version = ver;
        }
        if guard.dirty_version == guard.saved_version {
            guard.flush_scheduled = false;
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pitchfork-window-state-{label}-{}-{nanos}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn serializes_and_deserializes_with_default_maximized() {
        let state = WindowState {
            width: 1440,
            height: 900,
            x: 120,
            y: 80,
            maximized: true,
        };
        let json = serde_json::to_string(&state).unwrap();
        let decoded: WindowState = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, state);

        let legacy: WindowState =
            serde_json::from_str(r#"{"width":1280,"height":800,"x":40,"y":60}"#).unwrap();
        assert!(!legacy.maximized);
        assert_eq!(legacy.width, 1280);
    }

    #[test]
    fn clamps_minimum_dimensions_on_restore() {
        let primary = MonitorBounds {
            x: 0,
            y: 25,
            width: 1440,
            height: 875,
        };
        let tiny = WindowState {
            width: 300,
            height: 200,
            x: 100,
            y: 100,
            maximized: false,
        };
        let sanitized = sanitize_for_monitors(tiny, &[primary]);
        assert_eq!(sanitized.width, MIN_WINDOW_WIDTH);
        assert_eq!(sanitized.height, MIN_WINDOW_HEIGHT);
        assert_eq!(sanitized.x, 100);
        assert_eq!(sanitized.y, 100);
    }

    #[test]
    fn ignores_tiny_and_minimized_dimensions_and_preserves_normal_when_maximized() {
        let base = WindowState {
            width: 1280,
            height: 800,
            x: 90,
            y: 70,
            maximized: false,
        };

        // Minimized update is ignored completely.
        assert_eq!(
            apply_geometry_update(Some(base), 0, 0, -32000, -32000, 1.0, false, true),
            Some(base)
        );
        // Collapsed / tiny update (< 200px logical) is ignored completely.
        assert_eq!(
            apply_geometry_update(Some(base), 320, 180, 0, 0, 2.0, false, false),
            Some(base)
        );
        // Maximized keeps normal bounds and flips maximized = true.
        let max_state =
            apply_geometry_update(Some(base), 3840, 2160, 0, 0, 2.0, true, false).unwrap();
        assert_eq!(
            max_state,
            WindowState {
                maximized: true,
                ..base
            }
        );
        // Un-maximizing with a real resize updates normal bounds.
        let unmax =
            apply_geometry_update(Some(max_state), 2400, 1500, 200, 140, 2.0, false, false)
                .unwrap();
        assert_eq!(
            unmax,
            WindowState {
                width: 1200,
                height: 750,
                x: 100,
                y: 70,
                maximized: false,
            }
        );
    }

    #[test]
    fn retina_2x_scale_factor_round_trip_never_doubles_or_halves() {
        let scale = 2.0;
        let logical_w = 1440u32;
        let logical_h = 900u32;
        let logical_x = 120i32;
        let logical_y = 64i32;

        // Simulate Tauri physical readings on a Retina 2x display.
        let phys_w = logical_w * 2;
        let phys_h = logical_h * 2;
        let phys_x = logical_x * 2;
        let phys_y = logical_y * 2;

        let saved =
            apply_geometry_update(None, phys_w, phys_h, phys_x, phys_y, scale, false, false)
                .unwrap();
        assert_eq!(saved.width, logical_w);
        assert_eq!(saved.height, logical_h);
        assert_eq!(saved.x, logical_x);
        assert_eq!(saved.y, logical_y);

        // Monitor work_area in physical pixels converts identically to logical bounds.
        let monitor = MonitorBounds::from_physical(0, 50, 3456, 2160, scale);
        assert_eq!(
            monitor,
            MonitorBounds {
                x: 0,
                y: 25,
                width: 1728,
                height: 1080,
            }
        );

        let restored = sanitize_for_monitors(saved, &[monitor]);
        assert_eq!(restored, saved);

        // Verify simulated restore back to physical pixels produces the exact original frame.
        assert_eq!((f64::from(restored.width) * scale).round() as u32, phys_w);
        assert_eq!((f64::from(restored.height) * scale).round() as u32, phys_h);
        assert_eq!((f64::from(restored.x) * scale).round() as i32, phys_x);
        assert_eq!((f64::from(restored.y) * scale).round() as i32, phys_y);
    }

    #[test]
    fn normalizes_invalid_scale_factors_safely() {
        assert_eq!(normalize_scale_factor(0.0), 1.0);
        assert_eq!(normalize_scale_factor(-2.0), 1.0);
        assert_eq!(normalize_scale_factor(f64::NAN), 1.0);
        assert_eq!(normalize_scale_factor(f64::INFINITY), 1.0);
        assert_eq!(physical_to_logical_size(1200, 800, 0.0), (1200, 800));
        assert_eq!(physical_to_logical_pos(100, -40, f64::NAN), (100, -40));
    }

    #[test]
    fn recenters_window_when_saved_monitor_is_unplugged() {
        let laptop = MonitorBounds {
            x: 0,
            y: 25,
            width: 1440,
            height: 875,
        };
        let offscreen_external = WindowState {
            width: 1800,
            height: 1000,
            x: 2000,
            y: 120,
            maximized: false,
        };
        let restored = sanitize_for_monitors(offscreen_external, &[laptop]);
        assert_eq!(restored.width, 1440);
        assert_eq!(restored.height, 875);
        assert_eq!(restored.x, 0);
        assert_eq!(restored.y, 25);
    }

    #[test]
    fn preserves_connected_negative_coordinate_secondary_monitor() {
        let primary = MonitorBounds {
            x: 0,
            y: 0,
            width: 1512,
            height: 982,
        };
        let left_display = MonitorBounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let saved = WindowState {
            width: 1280,
            height: 800,
            x: -1600,
            y: 100,
            maximized: false,
        };
        let restored = sanitize_for_monitors(saved, &[primary, left_display]);
        assert_eq!(restored, saved);
    }

    #[test]
    fn clamps_title_bar_above_menu_bar_back_onto_monitor() {
        let monitor = MonitorBounds {
            x: 0,
            y: 25,
            width: 1440,
            height: 875,
        };
        let too_high = WindowState {
            width: 1200,
            height: 800,
            x: 120,
            y: -40,
            maximized: false,
        };
        let restored = sanitize_for_monitors(too_high, &[monitor]);
        assert_eq!(restored.y, 25);
        assert_eq!(restored.x, 120);
        assert_eq!(restored.width, 1200);
        assert_eq!(restored.height, 800);
    }

    #[test]
    fn atomic_save_load_and_corrupt_json_handling() {
        let dir = unique_temp_dir("atomic");
        let path = dir.join(STATE_FILE_NAME);
        let state = WindowState {
            width: 1320,
            height: 840,
            x: 60,
            y: 48,
            maximized: false,
        };
        save_to_path(&path, state).unwrap();
        assert_eq!(load_from_path(&path), Some(state));

        // Ensure no temp file remains after rename.
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![STATE_FILE_NAME.to_string()]);

        // Corrupt JSON returns None instead of panicking.
        fs::write(&path, "{not-valid-json").unwrap();
        assert_eq!(load_from_path(&path), None);

        // Tiny persisted file returns None instead of restoring a sliver.
        fs::write(
            &path,
            r#"{"width":80,"height":60,"x":0,"y":0,"maximized":false}"#,
        )
        .unwrap();
        assert_eq!(load_from_path(&path), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tracker_flushes_latest_state_synchronously_on_close() {
        let dir = unique_temp_dir("tracker");
        let path = dir.join(STATE_FILE_NAME);
        let tracker = WindowStateTracker::new(path.clone(), None);

        tracker.record_geometry(2400, 1600, 160, 100, 2.0, false, false);
        tracker.record_geometry(2560, 1700, 200, 120, 2.0, false, false);
        assert_eq!(
            tracker.current(),
            Some(WindowState {
                width: 1280,
                height: 850,
                x: 100,
                y: 60,
                maximized: false,
            })
        );
        tracker.flush_now();
        assert_eq!(load_from_path(&path), tracker.current());

        let _ = fs::remove_dir_all(&dir);
    }
}
