//! Persisted main-window size for the desktop shell.
//!
//! The file lives next to the other user-scoped shell state under
//! `{data_dir}/window-state.json`. It is deliberately independent of the
//! backend database: the window must be built before the async backend is
//! ready. A malformed or out-of-range file falls back to the default size.
//! The saved size is clamped to the usable monitor area on restore so a window
//! from a disconnected monitor never opens larger than the current display.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const DEFAULT_WIDTH: f64 = 1280.0;
pub const DEFAULT_HEIGHT: f64 = 832.0;
pub const MIN_WIDTH: f64 = 880.0;
pub const MIN_HEIGHT: f64 = 600.0;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct WindowSize {
    pub width: f64,
    pub height: f64,
}

impl Default for WindowSize {
    fn default() -> Self {
        Self { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }
    }
}

impl WindowSize {
    /// Normalize a logical or physical measurement for persistence. Rejects
    /// NaN/inf and absurd values; small sizes are lifted to the window's
    /// documented minimum instead of producing a degenerate saved state.
    pub fn sanitized(self) -> Option<Self> {
        if !self.width.is_finite() || !self.height.is_finite() {
            return None;
        }
        let width = self.width.max(MIN_WIDTH).min(16_384.0);
        let height = self.height.max(MIN_HEIGHT).min(16_384.0);
        Some(Self { width, height })
    }

    /// Clamp the restored logical size to the current monitor's logical size.
    /// This prevents a larger window on a smaller display; the minimum is
    /// still honored even when the monitor itself is smaller than it.
    pub fn clamped_to(self, monitor_logical: Option<Self>) -> Self {
        let Some(monitor) = monitor_logical else {
            return self;
        };
        Self {
            width: self.width.min(monitor.width.max(MIN_WIDTH)),
            height: self.height.min(monitor.height.max(MIN_HEIGHT)),
        }
    }
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join("window-state.json")
}

pub fn load(data_dir: &Path) -> WindowSize {
    let path = state_path(data_dir);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return WindowSize::default();
    };
    let Ok(parsed) = serde_json::from_str::<WindowSize>(&text) else {
        return WindowSize::default();
    };
    parsed.sanitized().unwrap_or_default()
}

/// Atomically replace the saved window size (write temp + rename). Failures
/// are non-fatal: the next launch simply uses the default size.
pub fn save(data_dir: &Path, size: WindowSize) {
    let Some(size) = size.sanitized() else {
        return;
    };
    let path = state_path(data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(json) = serde_json::to_string_pretty(&size) else {
        return;
    };
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, json).is_ok() {
        let _ = std::fs::rename(temp, path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_size_is_valid() {
        let size = WindowSize::default();
        assert_eq!(size, WindowSize { width: 1280.0, height: 832.0 });
        assert_eq!(size.sanitized(), Some(size));
    }

    #[test]
    fn sanitize_clamps_min_and_rejects_non_finite() {
        assert_eq!(WindowSize { width: 100.0, height: 100.0 }.sanitized(), Some(WindowSize { width: MIN_WIDTH, height: MIN_HEIGHT }));
        assert_eq!(WindowSize { width: f64::NAN, height: 800.0 }.sanitized(), None);
        assert_eq!(WindowSize { width: f64::INFINITY, height: 800.0 }.sanitized(), None);
    }

    #[test]
    fn clamped_to_monitor_respects_smaller_display() {
        let size = WindowSize { width: 1600.0, height: 1000.0 };
        let monitor = WindowSize { width: 1366.0, height: 768.0 };
        assert_eq!(size.clamped_to(Some(monitor)), WindowSize { width: 1366.0, height: 768.0 });
    }

    #[test]
    fn roundtrip_through_file_uses_data_dir() {
        let dir = std::env::temp_dir().join(format!("nomifun-window-state-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wanted = WindowSize { width: 1440.0, height: 900.0 };
        save(&dir, wanted);
        assert_eq!(load(&dir), wanted);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_file_falls_back_to_default() {
        let dir = std::env::temp_dir().join(format!("nomifun-window-state-bad-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(state_path(&dir), "not-json").unwrap();
        assert_eq!(load(&dir), WindowSize::default());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
