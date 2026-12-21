//! Connection owner for a user's Chrome over remote debugging.
//!
//! Two entry points: attach to an already-running Chrome that enabled remote
//! debugging itself, or connect through explicit user configuration (portable
//! install directory + debug port + independent user-data-dir) from
//! Settings -> Capability & permissions. Chrome refuses remote debugging on
//! the default profile, so the configured path always uses a non-default
//! user-data-dir and, when nothing is listening on the debug port yet,
//! launches the configured executable with that independent profile. The
//! launched browser is the user's: disconnect/drop only dispose our socket,
//! never the browser process, its tabs or its profile.
//! No raw protocol handle is exposed to application/model callers. The
//! application owns Browser Module/Resource authority; this engine supplies
//! only installation-connected tab handles and Agent operations.

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};

use chromiumoxide::cdp::browser_protocol::browser::GetVersionParams;
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use tokio::io::AsyncReadExt;

use crate::transport::{Connection, ROOT_SESSION};

mod automation;
mod tabs;
pub use tabs::{AttachedProviderTab, GrantedTab, GrantedTabInfo};

const MAX_PORT_FILE_BYTES: u64 = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AttachError {
    #[error("Connecting an existing browser is not yet supported on this platform")]
    UnsupportedPlatform,
    #[error(
        "Chrome is not ready for an authorized connection; enable remote debugging in the running browser"
    )]
    NotReady,
    #[error("The running browser connection metadata is invalid")]
    InvalidEndpoint,
    #[error("The browser connection was denied, lost, or timed out")]
    ConnectionFailed,
    #[error("The connected browser does not meet the Chrome 144+ connection requirement")]
    UnsupportedBrowser,
    #[error("The attached browser target is no longer current")]
    StaleTarget,
    #[error("The browser tab list exceeded its bounded capacity")]
    InventoryLimit,
    #[error("No Chrome executable was found in the configured install directory")]
    ExecutableMissing,
    #[error(
        "Chrome refuses remote debugging on the default profile; choose an independent user-data-dir"
    )]
    DefaultProfileDir,
}

/// Explicit user configuration for the attached-Chrome connection, managed in
/// Settings -> Capability & permissions. All fields optional: an empty config
/// keeps the legacy already-running-Chrome discovery.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AttachedChromeLaunchConfig {
    /// Portable Chrome install directory (or the executable itself).
    pub install_dir: Option<PathBuf>,
    /// Remote-debugging port; defaults to 9222 when a config is present.
    pub debug_port: Option<u16>,
    /// Independent profile directory; must not be Chrome's default profile.
    pub user_data_dir: Option<PathBuf>,
    /// Host-supplied base for the app-managed independent profile used when
    /// `user_data_dir` is unset (never the default Chrome profile).
    pub profile_base_dir: Option<PathBuf>,
}

impl AttachedChromeLaunchConfig {
    pub fn is_empty(&self) -> bool {
        self.install_dir.is_none() && self.debug_port.is_none() && self.user_data_dir.is_none()
    }

    fn port(&self) -> u16 {
        self.debug_port.filter(|port| *port != 0).unwrap_or(9222)
    }
}

/// Result of the settings "test connection" probe. Never launches Chrome.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct AttachedChromeProbe {
    /// ready | not_running | executable_missing | default_profile |
    /// unsupported_version | invalid_config
    pub state: &'static str,
    pub executable_path: Option<String>,
    pub executable_found: bool,
    pub debug_port: u16,
    pub reachable: bool,
    pub chromium_major: Option<u32>,
    pub product: Option<String>,
    pub user_data_dir: String,
    pub user_data_dir_is_default: bool,
}

/// This object never owns the browser. Explicit disconnect and Drop only
/// invalidate and dispose our socket. Disconnect is terminal for this object.
pub struct AttachedBrowser {
    state: std::sync::Arc<Mutex<AttachedState>>,
    // Readers are exact native operations; the disconnect writer joins all
    // of them before disposing the transport. Target/input locks are separate.
    operations: std::sync::Arc<tokio::sync::RwLock<()>>,
    targets: Mutex<std::collections::BTreeMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
    inputs: std::sync::Arc<tokio::sync::Mutex<()>>,
    incarnation: String,
    browser_identity: [u8; 32],
    chromium_major: u32,
}

type Retirement = Shared<BoxFuture<'static, Result<(), AttachError>>>;

struct AttachedState {
    connection: Option<Connection>,
    retirement: Option<Retirement>,
    automation: std::collections::BTreeMap<String, automation::TabAutomation>,
    pending: std::collections::BTreeMap<String, automation::Pending>,
    #[cfg(test)]
    retirement_pause: Option<(
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    )>,
}

impl AttachedBrowser {
    /// Test harness seam for a separately owned, disposable browser. It uses
    /// the production attach path but is absent from normal desktop builds.
    #[cfg(feature = "conformance")]
    pub async fn connect_for_conformance(port_file: &Path) -> Result<Self, AttachError> {
        Self::connect_port_file(port_file).await
    }
    /// Invoke only following an explicit user connection request. This reads
    /// Chrome's small connection-discovery file, not Cookies, Login Data, Local
    /// State, Preferences or history. It does not enable debugging for the user.
    /// Non-default Profile/Edge discovery requires separate platform evidence.
    pub async fn connect_running_chrome() -> Result<Self, AttachError> {
        #[cfg(target_os = "windows")]
        {
            let local_data = std::env::var_os("LOCALAPPDATA")
                .filter(|value| !value.is_empty())
                .ok_or(AttachError::NotReady)?;
            let local_data = std::path::PathBuf::from(local_data);
            if !local_data.is_absolute() {
                return Err(AttachError::NotReady);
            }
            Self::connect_port_file(&local_data.join("Google/Chrome/User Data/DevToolsActivePort"))
                .await
        }
        #[cfg(target_os = "macos")]
        {
            let home = dirs::home_dir()
                .filter(|path| path.is_absolute())
                .ok_or(AttachError::NotReady)?;
            Self::connect_port_file(&macos_chrome_port_file(&home)).await
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            Err(AttachError::UnsupportedPlatform)
        }
    }

/// Connect through explicit user configuration (Settings -> Capability &
    /// permissions). Empty config keeps legacy running-Chrome discovery.
    /// With a config: probe the debug port first and attach to whatever is
    /// already listening; otherwise launch the configured (portable)
    /// executable with an independent user-data-dir — Chrome >= 136 ignores
    /// `--remote-debugging-port` on the default profile, so the default
    /// profile is rejected instead of silently failing.
    pub async fn connect_configured(
        config: &AttachedChromeLaunchConfig,
    ) -> Result<Self, AttachError> {
        if config.is_empty() {
            return Self::connect_running_chrome().await;
        }
        let port = config.port();
        if let Some(endpoint) = probe_debug_port(port).await {
            return Self::connect_endpoint(endpoint).await;
        }
        let Some(install_dir) = config.install_dir.as_deref() else {
            return Err(AttachError::NotReady);
        };
        let executable = resolve_chrome_executable(install_dir).ok_or(AttachError::ExecutableMissing)?;
        let user_data_dir = effective_user_data_dir(config);
        if is_default_user_data_dir(&user_data_dir) {
            return Err(AttachError::DefaultProfileDir);
        }
        tokio::fs::create_dir_all(&user_data_dir)
            .await
            .map_err(|_| AttachError::ConnectionFailed)?;
        // Detached on purpose: this is the user's browser. Dropping the
        // child handle does not terminate it, and disconnect never closes it.
        let mut command = std::process::Command::new(&executable);
        command
            .arg(format!("--remote-debugging-port={port}"))
            .arg(format!("--user-data-dir={}", user_data_dir.display()))
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("about:blank")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(parent) = executable.parent() {
            command.current_dir(parent);
        }
        let _child = command.spawn().map_err(|_| AttachError::ConnectionFailed)?;
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if let Some(endpoint) = probe_debug_port(port).await {
                return Self::connect_endpoint(endpoint).await;
            }
        }
        Err(AttachError::NotReady)
    }

    /// Settings "test connection" probe: reports executable, port
    /// reachability, browser version and the effective independent profile
    /// without launching or connecting anything.
    pub async fn probe_configured(config: &AttachedChromeLaunchConfig) -> AttachedChromeProbe {
        let port = config.port();
        let user_data_dir = effective_user_data_dir(config);
        let user_data_dir_is_default = is_default_user_data_dir(&user_data_dir);
        let executable = config
            .install_dir
            .as_deref()
            .and_then(resolve_chrome_executable);
        let version = probe_debug_version(port).await;
        let reachable = version.is_some();
        let product = version
            .as_ref()
            .and_then(|value| value.get("Browser"))
            .and_then(|value| value.as_str())
            .map(str::to_owned);
        let chromium_major = product.as_deref().and_then(chromium_major_from_product);
        let state = if user_data_dir_is_default && config.user_data_dir.is_some() {
            "default_profile"
        } else if config.install_dir.is_some() && executable.is_none() {
            "executable_missing"
        } else if reachable && chromium_major.is_none_or(|major| major < 144) {
            "unsupported_version"
        } else if reachable {
            "ready"
        } else {
            "not_running"
        };
        AttachedChromeProbe {
            state,
            executable_path: executable.as_ref().map(|path| path.display().to_string()),
            executable_found: executable.is_some(),
            debug_port: port,
            reachable,
            chromium_major,
            product,
            user_data_dir: user_data_dir.display().to_string(),
            user_data_dir_is_default,
        }
    }

    async fn connect_port_file(path: &Path) -> Result<Self, AttachError> {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|_| AttachError::NotReady)?;
        let metadata = file.metadata().await.map_err(|_| AttachError::NotReady)?;
        if !metadata.is_file() || metadata.len() > MAX_PORT_FILE_BYTES {
            return Err(AttachError::InvalidEndpoint);
        }
        let mut bytes = Vec::new();
        file.take(MAX_PORT_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| AttachError::NotReady)?;
        let endpoint = parse_endpoint(&bytes)?;
        Self::connect_endpoint(endpoint).await
    }

    async fn connect_endpoint(endpoint: String) -> Result<Self, AttachError> {
        // Connection::connect neither launches nor attaches targets. Never
        // enable the managed engine's global auto-attach/cleanup machinery.
        let connection = Connection::connect(&endpoint)
            .await
            .map_err(|_| AttachError::ConnectionFailed)?;
        let probe = connection
            .send(ROOT_SESSION, &GetVersionParams::default())
            .await;
        let chromium_major = probe
            .as_ref()
            .ok()
            .and_then(|value| value.get("product"))
            .and_then(|value| value.as_str())
            .and_then(|product| product.strip_prefix("Chrome/"))
            .and_then(|version| version.split('.').next())
            .and_then(|major| major.parse::<u32>().ok())
            .filter(|major| *major >= 144);
        match chromium_major {
            Some(chromium_major) if !connection.registry().is_connection_closed() => Ok(Self {
                state: std::sync::Arc::new(Mutex::new(AttachedState {
                    connection: Some(connection),
                    retirement: None,
                    automation: Default::default(),
                    pending: Default::default(),
                    #[cfg(test)]
                    retirement_pause: None,
                })),
                operations: std::sync::Arc::new(tokio::sync::RwLock::new(())),
                targets: Mutex::new(Default::default()),
                inputs: std::sync::Arc::new(tokio::sync::Mutex::new(())),
                incarnation: nomifun_common::generate_id(),
                browser_identity: {
                    use sha2::Digest;
                    sha2::Sha256::digest(endpoint.as_bytes()).into()
                },
                chromium_major,
            }),
            _ => {
                let failed = probe.is_err() || connection.registry().is_connection_closed();
                connection.shutdown().await;
                Err(if failed {
                    AttachError::ConnectionFailed
                } else {
                    AttachError::UnsupportedBrowser
                })
            }
        }
    }

    pub fn chromium_major(&self) -> u32 {
        self.chromium_major
    }

    fn target_operation(&self, target: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        let mut targets = self.targets.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        targets.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = targets.get(target).and_then(std::sync::Weak::upgrade) { return gate; }
        let gate = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        targets.insert(target.to_owned(), std::sync::Arc::downgrade(&gate));
        gate
    }

    pub fn is_connected(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .connection
            .as_ref()
            .is_some_and(|conn| !conn.registry().is_connection_closed())
    }

    /// Synchronous admission/I/O fence. The owner still must await disconnect
    /// to prove physical disposal; this can interrupt a pending inventory read.
    pub fn request_disconnect(&self) {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(connection) = &state.connection {
            connection.registry().fail_connection();
        }
    }

    /// Stop admission synchronously even if the caller later cancels the close
    /// future. This never emits Browser.close or Target.closeTarget.
    pub async fn disconnect(&self) -> Result<(), AttachError> {
        let retirement = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(retirement) = &state.retirement {
                retirement.clone()
            } else {
                let connection = state
                    .connection
                    .take()
                    .expect("connection retires exactly once");
                connection.registry().fail_connection();
                let mut cleanup: Vec<_> = state
                    .pending
                    .values()
                    .map(automation::Pending::retirement)
                    .collect();
                cleanup.extend(
                    state
                        .automation
                        .values()
                        .filter_map(automation::TabAutomation::retire_dialogs),
                );
                state.automation.clear();
                state.pending.clear();
                let operations = self.operations.clone();
                #[cfg(test)]
                let pause = state.retirement_pause.take();
                // One task owns physical disposal. Cancellation only stops a
                // caller's wait; a later/concurrent caller joins the same task.
                let task = tokio::spawn(async move {
                    #[cfg(test)]
                    if let Some((started, resume)) = pause {
                        let _ = started.send(());
                        let _ = resume.await;
                    }
                    // Input/preparation owns the gate; reply-drain and dialog
                    // observers also retain explicit receipts beyond that gate.
                    let _operations = operations.write().await;
                    connection.shutdown().await;
                    // Dispose the sink even without a WebSocket Close ACK.
                    drop(connection);
                    for receipt in cleanup {
                        receipt.await;
                    }
                });
                let retirement =
                    async move { task.await.map_err(|_| AttachError::ConnectionFailed) }
                        .boxed()
                        .shared();
                state.retirement = Some(retirement.clone());
                retirement
            }
        };
        retirement.await
    }
}

#[cfg(target_os = "macos")]
fn macos_chrome_port_file(home: &Path) -> std::path::PathBuf {
    home.join("Library/Application Support/Google/Chrome/DevToolsActivePort")
}

impl Drop for AttachedBrowser {
    fn drop(&mut self) {
        // Retained modal/input tasks may outlive their caller. Dropping the
        // unique connection owner must fence them rather than form an Arc cycle.
        self.request_disconnect();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending.clear();
        state.automation.clear();
    }
}

/// Do not accept a URL from the file, model, or network. Construct a loopback
/// URL from strictly validated port + opaque browser path. No redirects, user
/// info, query, fragment, traversal, percent escapes or alternate hosts.
fn parse_endpoint(bytes: &[u8]) -> Result<String, AttachError> {
    if bytes.len() as u64 > MAX_PORT_FILE_BYTES || !bytes.is_ascii() {
        return Err(AttachError::InvalidEndpoint);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| AttachError::InvalidEndpoint)?;
    let mut lines = text.lines();
    let port = lines.next().ok_or(AttachError::InvalidEndpoint)?;
    let path = lines.next().ok_or(AttachError::InvalidEndpoint)?;
    if lines.next().is_some() || port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AttachError::InvalidEndpoint);
    }
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|port| *port != 0)
        .ok_or(AttachError::InvalidEndpoint)?;
    let token = path
        .strip_prefix("/devtools/browser/")
        .ok_or(AttachError::InvalidEndpoint)?;
    if token.is_empty()
        || token.len() > 128
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(AttachError::InvalidEndpoint);
    }
    Ok(format!("ws://127.0.0.1:{port}{path}"))
}

/// Resolve the Chrome executable inside a (portable) install directory. The
/// configured path may also point at the executable itself.
fn resolve_chrome_executable(install_dir: &Path) -> Option<PathBuf> {
    if install_dir.is_file() {
        return Some(install_dir.to_path_buf());
    }
    [
        "chrome.exe",
        "chrome",
        "chromium.exe",
        "chromium",
        "Google Chrome",
        "Contents/MacOS/Google Chrome",
        "Application/chrome.exe",
    ]
    .iter()
    .map(|name| install_dir.join(name))
    .find(|candidate| candidate.is_file())
}

fn default_user_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(|value| PathBuf::from(value).join("Google/Chrome/User Data"))
    }
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir().map(|home| home.join("Library/Application Support/Google/Chrome"))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(|value| PathBuf::from(value).join(".config/google-chrome"))
    }
}

fn effective_user_data_dir(config: &AttachedChromeLaunchConfig) -> PathBuf {
    if let Some(dir) = &config.user_data_dir {
        return dir.clone();
    }
    if let Some(base) = &config.profile_base_dir {
        return base.join("attached-chrome-profile");
    }
    if let Some(install_dir) = &config.install_dir {
        return install_dir.join("nomifun-user-data");
    }
    std::env::temp_dir().join("nomifun-attached-chrome-profile")
}

fn normalize_path_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// Chrome refuses remote debugging when user-data-dir is (or sits inside) the
/// default profile, so both count as "default" here.
fn is_default_user_data_dir(path: &Path) -> bool {
    let Some(default) = default_user_data_dir() else {
        return false;
    };
    let candidate = normalize_path_key(path);
    let default = normalize_path_key(&default);
    candidate == default || candidate.starts_with(&format!("{default}/"))
}

fn chromium_major_from_product(product: &str) -> Option<u32> {
    product
        .strip_prefix("Chrome/")
        .and_then(|version| version.split('.').next())
        .and_then(|major| major.parse::<u32>().ok())
}

/// Validate a `webSocketDebuggerUrl` from /json/version: loopback only, the
/// configured port, and the opaque browser path shape. Never trust a URL
/// that points anywhere else.
fn validate_ws_endpoint(url: &str, port: u16) -> Option<String> {
    let rest = url
        .strip_prefix(&format!("ws://127.0.0.1:{port}"))
        .or_else(|| url.strip_prefix(&format!("ws://localhost:{port}")))?;
    let token = rest.strip_prefix("/devtools/browser/")?;
    if token.is_empty()
        || token.len() > 128
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return None;
    }
    Some(format!("ws://127.0.0.1:{port}{rest}"))
}

async fn probe_debug_version(port: u16) -> Option<serde_json::Value> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_millis(900))
        .build()
        .ok()?;
    let response = client
        .get(format!("http://127.0.0.1:{port}/json/version"))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<serde_json::Value>().await.ok()
}

async fn probe_debug_port(port: u16) -> Option<String> {
    let version = probe_debug_version(port).await?;
    let url = version.get("webSocketDebuggerUrl")?.as_str()?;
    validate_ws_endpoint(url, port)
}

#[cfg(test)]
#[path = "attached_browser_tests.rs"]
mod tests;
