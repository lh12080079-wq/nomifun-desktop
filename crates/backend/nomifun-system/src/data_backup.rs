//! Settings -> Data management -> Data backup HTTP handlers.
//!
//! Local folder + WebDAV destinations, category selection, optional
//! passphrase encryption (forced when API keys are included), and
//! merge/overwrite restore. Archive format and pending-restore mechanics
//! live in `nomifun_common::data_backup`.
//!
//! Restore modes
//! -------------
//! * Merge: applies the selected categories without removing current data.
//!   Settings/provider database rows are upserted from the backup snapshot
//!   and file roots are copied over (same-path files are replaced, other
//!   files are kept). Work-content database rows (sessions/events) are
//!   *not* merged - their foreign-key graph makes row-level merging
//!   unsafe; use overwrite restore for a full work-content rollback.
//! * Overwrite: takes an automatic local snapshot of the current dataset
//!   first, stages the backup payload, and applies it at next boot before
//!   the database is opened (the live SQLite file cannot be swapped under
//!   an open pool). The response carries `restart_required: true`.

use std::path::{Path, PathBuf};

use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use nomifun_api_types::ApiResponse;
use nomifun_common::AppError;
use nomifun_common::data_backup::{
    BACKUP_FILE_EXTENSION, BackupCategory, BackupManifest, CreateBackupRequest,
    LOCAL_BACKUPS_DIR, PendingRestoreMarker, create_backup_archive, extract_backup_archive,
    is_encrypted_archive, read_backup_manifest, read_pending_restore, stage_pending_restore,
};
use nomifun_db::sqlx;
use serde::{Deserialize, Serialize};

use crate::data_backup_credentials;
use crate::data_backup_webdav::{WebDavClient, WebDavConfig, validate_backup_name};
use crate::routes::SystemRouterState;

const WEBDAV_CONFIG_FILE: &str = "data-backup-webdav.json";

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum BackupSource {
    /// Managed folder (`<data_dir>/backups`) or a user-chosen local folder.
    Local { dir: Option<String> },
    WebDav,
}

#[derive(Debug, Deserialize)]
pub struct CreateBackupBody {
    pub categories: Vec<BackupCategory>,
    pub passphrase: Option<String>,
    pub destination: BackupSource,
    /// Session-only WebDAV password (platforms without a credential store,
    /// or to override the stored one). Never persisted.
    pub webdav_password: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListBackupsBody {
    pub source: BackupSource,
    pub webdav_password: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct InspectBackupBody {
    pub source: BackupSource,
    pub name: String,
    pub passphrase: Option<String>,
    pub webdav_password: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RestoreMode {
    Merge,
    Overwrite,
}

#[derive(Debug, Deserialize)]
pub struct RestoreBackupBody {
    pub source: BackupSource,
    pub name: String,
    pub passphrase: Option<String>,
    pub webdav_password: Option<String>,
    pub mode: RestoreMode,
    /// Subset of the manifest categories to apply; defaults to all.
    pub categories: Option<Vec<BackupCategory>>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteBackupBody {
    pub source: BackupSource,
    pub name: String,
    pub webdav_password: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SaveWebDavConfigBody {
    pub url: String,
    pub username: String,
    /// When present, stored in the OS credential store (never on disk).
    pub password: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct TestWebDavBody {
    pub url: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct BackupEntryInfo {
    pub name: String,
    pub bytes: Option<u64>,
    pub modified: Option<String>,
    pub encrypted: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct DataBackupStatus {
    pub local_backups_dir: String,
    pub pending_restore: Option<PendingRestoreMarker>,
    pub webdav_configured: bool,
    pub webdav_url: Option<String>,
    pub webdav_username: Option<String>,
    pub credential_store_available: bool,
    pub webdav_password_stored: bool,
}

#[derive(Debug, Serialize)]
pub struct CreateBackupResult {
    pub name: String,
    pub bytes: u64,
    pub manifest: BackupManifest,
}

#[derive(Debug, Serialize)]
pub struct RestoreBackupResult {
    pub mode: RestoreMode,
    pub restart_required: bool,
    pub auto_snapshot: Option<String>,
    pub manifest: BackupManifest,
    pub notes: Vec<String>,
}

impl Serialize for RestoreMode {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(match self {
            RestoreMode::Merge => "merge",
            RestoreMode::Overwrite => "overwrite",
        })
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn local_backups_dir(state: &SystemRouterState, dir: &Option<String>) -> PathBuf {
    match dir {
        Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir.trim()),
        _ => state.data_dir.join(LOCAL_BACKUPS_DIR),
    }
}

fn backup_file_name() -> String {
    let now = chrono::Local::now();
    format!(
        "nomifun-backup-{}.{}",
        now.format("%Y%m%d-%H%M%S"),
        BACKUP_FILE_EXTENSION
    )
}

fn load_webdav_config(data_dir: &Path) -> Option<WebDavConfig> {
    let bytes = std::fs::read(data_dir.join(WEBDAV_CONFIG_FILE)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn webdav_client(
    state: &SystemRouterState,
    session_password: &Option<String>,
) -> Result<WebDavClient, AppError> {
    let config = load_webdav_config(&state.data_dir).ok_or_else(|| {
        AppError::BadRequest("WebDAV is not configured yet; save the server settings first".into())
    })?;
    let password = match session_password {
        Some(password) if !password.is_empty() => password.clone(),
        _ => data_backup_credentials::read_webdav_password()?.ok_or_else(|| {
            AppError::BadRequest(
                "no WebDAV password available; save it to the system credential store or enter it for this session"
                    .into(),
            )
        })?,
    };
    WebDavClient::new(&config, &password)
}

fn scratch_dir(state: &SystemRouterState) -> Result<PathBuf, AppError> {
    let dir = state
        .data_dir
        .join(format!(".data-backup-scratch-{}", std::process::id()));
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::Internal(format!("create backup scratch dir: {e}")))?;
    Ok(dir)
}

/// WAL-safe snapshot of the live database via `VACUUM INTO`, optionally
/// scrubbing every known credential column when API keys are excluded.
async fn snapshot_database(
    state: &SystemRouterState,
    destination: &Path,
    scrub_credentials: bool,
) -> Result<(), AppError> {
    if destination.exists() {
        std::fs::remove_file(destination)
            .map_err(|e| AppError::Internal(format!("remove stale DB snapshot: {e}")))?;
    }
    let escaped = destination.to_string_lossy().replace('\'', "''");
    sqlx::query(&format!("VACUUM INTO '{escaped}'"))
        .execute(&state.database_pool)
        .await
        .map_err(|e| AppError::Internal(format!("snapshot database: {e}")))?;
    if scrub_credentials {
        scrub_snapshot_credentials(destination).await?;
    }
    Ok(())
}

async fn scrub_snapshot_credentials(snapshot: &Path) -> Result<(), AppError> {
    let options = sqlx::sqlite::SqliteConnectOptions::new().filename(snapshot);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|e| AppError::Internal(format!("open DB snapshot for scrubbing: {e}")))?;
    // Every credential-bearing column known to the current schema. Tables
    // are checked first so older/newer snapshots scrub cleanly.
    let statements: &[(&str, &str)] = &[
        (
            "providers",
            "UPDATE providers SET credentials_encrypted = ''",
        ),
        (
            "provider_connections",
            "UPDATE provider_connections SET credentials_encrypted = ''",
        ),
        ("oauth_tokens", "DELETE FROM oauth_tokens"),
        (
            "instance_access_token",
            "DELETE FROM instance_access_token",
        ),
        (
            "plugin_credential_bindings",
            "DELETE FROM plugin_credential_bindings",
        ),
        (
            "ssh_hosts",
            "UPDATE ssh_hosts SET password_encrypted = NULL, \
             private_key_encrypted = NULL, passphrase_encrypted = NULL, \
             certificate_encrypted = NULL, sudo_password_encrypted = NULL",
        ),
        ("users", "UPDATE users SET jwt_secret = NULL"),
        ("webhooks", "UPDATE webhooks SET secret = NULL"),
    ];
    for (table, statement) in statements {
        let exists: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .bind(table)
        .fetch_optional(&pool)
        .await
        .map_err(|e| AppError::Internal(format!("inspect snapshot schema: {e}")))?;
        if exists.is_some() {
            sqlx::query(statement)
                .execute(&pool)
                .await
                .map_err(|e| AppError::Internal(format!("scrub {table}: {e}")))?;
        }
    }
    scrub_mcp_server_secrets(&pool).await?;
    sqlx::query("VACUUM")
        .execute(&pool)
        .await
        .map_err(|e| AppError::Internal(format!("vacuum scrubbed snapshot: {e}")))?;
    pool.close().await;
    Ok(())
}

/// MCP transport configs can embed API keys in env/headers JSON.
async fn scrub_mcp_server_secrets(pool: &sqlx::SqlitePool) -> Result<(), AppError> {
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_servers'")
            .fetch_optional(pool)
            .await
            .map_err(|e| AppError::Internal(format!("inspect snapshot schema: {e}")))?;
    if exists.is_none() {
        return Ok(());
    }
    let rows: Vec<(i64, String)> =
        sqlx::query_as("SELECT id, transport_config FROM mcp_servers")
            .fetch_all(pool)
            .await
            .map_err(|e| AppError::Internal(format!("read MCP configs for scrubbing: {e}")))?;
    for (id, config) in rows {
        if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&config) {
            redact_secret_values(&mut value);
            sqlx::query(
                "UPDATE mcp_servers SET transport_config = ?, original_json = NULL WHERE id = ?",
            )
            .bind(value.to_string())
            .bind(id)
            .execute(pool)
            .await
            .map_err(|e| AppError::Internal(format!("scrub MCP config: {e}")))?;
        }
    }
    Ok(())
}

fn redact_secret_values(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                let lowered = key.to_ascii_lowercase();
                if lowered.contains("key")
                    || lowered.contains("token")
                    || lowered.contains("secret")
                    || lowered.contains("password")
                    || lowered.contains("authorization")
                {
                    *child = serde_json::Value::String(String::new());
                } else {
                    redact_secret_values(child);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                redact_secret_values(item);
            }
        }
        _ => {}
    }
}

async fn create_archive_to(
    state: &SystemRouterState,
    categories: &[BackupCategory],
    passphrase: Option<&str>,
    destination: &Path,
) -> Result<BackupManifest, AppError> {
    let includes_api_keys = categories.contains(&BackupCategory::ApiKeys);
    let scratch = scratch_dir(state)?;
    let snapshot = scratch.join("database-snapshot.sqlite3");
    let result = async {
        snapshot_database(state, &snapshot, !includes_api_keys).await?;
        let data_dir = state.data_dir.clone();
        let work_dir = state.work_dir.clone();
        let categories = categories.to_vec();
        let passphrase = passphrase.map(str::to_owned);
        let destination = destination.to_path_buf();
        tokio::task::spawn_blocking(move || {
            create_backup_archive(
                &destination,
                &CreateBackupRequest {
                    data_dir: &data_dir,
                    work_dir: &work_dir,
                    categories: &categories,
                    database_snapshot: Some(&snapshot),
                    credentials_scrubbed: !includes_api_keys,
                    passphrase: passphrase.as_deref(),
                    app_version: env!("CARGO_PKG_VERSION"),
                },
            )
        })
        .await
        .map_err(|e| AppError::Internal(format!("backup task failed: {e}")))?
    }
    .await;
    let _ = std::fs::remove_dir_all(&scratch);
    result
}

/// Resolve a backup to a local file path, downloading from WebDAV when
/// needed. Returns (path, is_temp).
async fn materialize_backup(
    state: &SystemRouterState,
    source: &BackupSource,
    name: &str,
    webdav_password: &Option<String>,
) -> Result<(PathBuf, bool), AppError> {
    validate_backup_name(name)?;
    match source {
        BackupSource::Local { dir } => {
            let path = local_backups_dir(state, dir).join(name);
            if !path.is_file() {
                return Err(AppError::NotFound(format!("backup {name} not found")));
            }
            Ok((path, false))
        }
        BackupSource::WebDav => {
            let client = webdav_client(state, webdav_password)?;
            let scratch = scratch_dir(state)?;
            let path = scratch.join(name);
            client.download(name, &path).await?;
            Ok((path, true))
        }
    }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

pub async fn status(
    State(state): State<SystemRouterState>,
) -> Result<Json<ApiResponse<DataBackupStatus>>, AppError> {
    let config = load_webdav_config(&state.data_dir);
    Ok(Json(ApiResponse::ok(DataBackupStatus {
        local_backups_dir: state
            .data_dir
            .join(LOCAL_BACKUPS_DIR)
            .to_string_lossy()
            .into_owned(),
        pending_restore: read_pending_restore(&state.data_dir),
        webdav_configured: config.is_some(),
        webdav_url: config.as_ref().map(|c| c.url.clone()),
        webdav_username: config.as_ref().map(|c| c.username.clone()),
        credential_store_available: data_backup_credentials::credential_store_available(),
        webdav_password_stored: data_backup_credentials::read_webdav_password()
            .map(|password| password.is_some())
            .unwrap_or(false),
    })))
}

pub async fn create(
    State(state): State<SystemRouterState>,
    body: Result<Json<CreateBackupBody>, JsonRejection>,
) -> Result<Json<ApiResponse<CreateBackupResult>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    let name = backup_file_name();
    let (manifest, bytes) = match &body.destination {
        BackupSource::Local { dir } => {
            let directory = local_backups_dir(&state, dir);
            std::fs::create_dir_all(&directory)
                .map_err(|e| AppError::Internal(format!("create backup folder: {e}")))?;
            let destination = directory.join(&name);
            let manifest = create_archive_to(
                &state,
                &body.categories,
                body.passphrase.as_deref(),
                &destination,
            )
            .await?;
            let bytes = std::fs::metadata(&destination)
                .map(|m| m.len())
                .unwrap_or(0);
            (manifest, bytes)
        }
        BackupSource::WebDav => {
            let client = webdav_client(&state, &body.webdav_password)?;
            let scratch = scratch_dir(&state)?;
            let destination = scratch.join(&name);
            let result = async {
                let manifest = create_archive_to(
                    &state,
                    &body.categories,
                    body.passphrase.as_deref(),
                    &destination,
                )
                .await?;
                let bytes = client.upload(&name, &destination).await?;
                Ok::<_, AppError>((manifest, bytes))
            }
            .await;
            let _ = std::fs::remove_dir_all(&scratch);
            result?
        }
    };
    Ok(Json(ApiResponse::ok(CreateBackupResult {
        name,
        bytes,
        manifest,
    })))
}

pub async fn list(
    State(state): State<SystemRouterState>,
    body: Result<Json<ListBackupsBody>, JsonRejection>,
) -> Result<Json<ApiResponse<Vec<BackupEntryInfo>>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    let entries = match &body.source {
        BackupSource::Local { dir } => {
            let directory = local_backups_dir(&state, dir);
            let mut entries = Vec::new();
            if let Ok(read_dir) = std::fs::read_dir(&directory) {
                for entry in read_dir.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.ends_with(&format!(".{BACKUP_FILE_EXTENSION}")) {
                        continue;
                    }
                    let metadata = entry.metadata().ok();
                    entries.push(BackupEntryInfo {
                        encrypted: is_encrypted_archive(&entry.path()).ok(),
                        bytes: metadata.as_ref().map(|m| m.len()),
                        modified: metadata
                            .and_then(|m| m.modified().ok())
                            .map(|time| {
                                chrono::DateTime::<chrono::Local>::from(time)
                                    .format("%Y-%m-%d %H:%M:%S")
                                    .to_string()
                            }),
                        name,
                    });
                }
            }
            entries.sort_by(|a, b| b.name.cmp(&a.name));
            entries
        }
        BackupSource::WebDav => {
            let client = webdav_client(&state, &body.webdav_password)?;
            client
                .list()
                .await?
                .into_iter()
                .map(|entry| BackupEntryInfo {
                    name: entry.name,
                    bytes: entry.bytes,
                    modified: entry.modified,
                    encrypted: None,
                })
                .collect()
        }
    };
    Ok(Json(ApiResponse::ok(entries)))
}

pub async fn inspect(
    State(state): State<SystemRouterState>,
    body: Result<Json<InspectBackupBody>, JsonRejection>,
) -> Result<Json<ApiResponse<BackupManifest>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    let (path, is_temp) =
        materialize_backup(&state, &body.source, &body.name, &body.webdav_password).await?;
    let scratch = scratch_dir(&state)?;
    let result = read_backup_manifest(&path, body.passphrase.as_deref(), &scratch);
    let _ = std::fs::remove_dir_all(&scratch);
    if is_temp {
        if let Some(parent) = path.parent() {
            let _ = std::fs::remove_dir_all(parent);
        }
    }
    Ok(Json(ApiResponse::ok(result?)))
}

pub async fn restore(
    State(state): State<SystemRouterState>,
    body: Result<Json<RestoreBackupBody>, JsonRejection>,
) -> Result<Json<ApiResponse<RestoreBackupResult>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    let (path, is_temp) =
        materialize_backup(&state, &body.source, &body.name, &body.webdav_password).await?;
    let result = restore_from_local(&state, &path, &body).await;
    if is_temp {
        if let Some(parent) = path.parent() {
            let _ = std::fs::remove_dir_all(parent);
        }
    }
    Ok(Json(ApiResponse::ok(result?)))
}

async fn restore_from_local(
    state: &SystemRouterState,
    archive: &Path,
    body: &RestoreBackupBody,
) -> Result<RestoreBackupResult, AppError> {
    let scratch = scratch_dir(state)?;
    let extracted = scratch.join("extracted");
    let manifest = extract_backup_archive(archive, body.passphrase.as_deref(), &extracted);
    let manifest = match manifest {
        Ok(manifest) => manifest,
        Err(error) => {
            let _ = std::fs::remove_dir_all(&scratch);
            return Err(error);
        }
    };
    let selected: Vec<BackupCategory> = match &body.categories {
        Some(categories) => categories
            .iter()
            .copied()
            .filter(|category| manifest.categories.contains(category))
            .collect(),
        None => manifest.categories.clone(),
    };
    if selected.is_empty() {
        let _ = std::fs::remove_dir_all(&scratch);
        return Err(AppError::BadRequest(
            "none of the selected categories exist in this backup".into(),
        ));
    }

    let result = match body.mode {
        RestoreMode::Merge => {
            merge_restore(state, &extracted, &manifest, &selected).await.map(
                |notes| RestoreBackupResult {
                    mode: RestoreMode::Merge,
                    restart_required: false,
                    auto_snapshot: None,
                    manifest: manifest.clone(),
                    notes,
                },
            )
        }
        RestoreMode::Overwrite => {
            overwrite_restore(state, &extracted, &manifest, &selected, body).await
        }
    };
    let _ = std::fs::remove_dir_all(&scratch);
    result
}

async fn overwrite_restore(
    state: &SystemRouterState,
    extracted: &Path,
    manifest: &BackupManifest,
    selected: &[BackupCategory],
    body: &RestoreBackupBody,
) -> Result<RestoreBackupResult, AppError> {
    if read_pending_restore(&state.data_dir).is_some() {
        return Err(AppError::BadRequest(
            "another overwrite restore is already staged; restart the app to apply it first"
                .into(),
        ));
    }
    // Automatic snapshot of the current dataset before anything is staged.
    // It includes API keys only when the user supplied a passphrase for
    // this restore (forced-encryption rule); otherwise credentials are
    // scrubbed from the snapshot and the note below says so.
    let snapshot_dir = state.data_dir.join(LOCAL_BACKUPS_DIR);
    std::fs::create_dir_all(&snapshot_dir)
        .map_err(|e| AppError::Internal(format!("create backup folder: {e}")))?;
    let snapshot_name = format!(
        "nomifun-auto-snapshot-{}.{}",
        chrono::Local::now().format("%Y%m%d-%H%M%S"),
        BACKUP_FILE_EXTENSION
    );
    let snapshot_categories: Vec<BackupCategory> = if body.passphrase.is_some() {
        BackupCategory::all().to_vec()
    } else {
        vec![
            BackupCategory::Work,
            BackupCategory::Settings,
            BackupCategory::Providers,
        ]
    };
    create_archive_to(
        state,
        &snapshot_categories,
        body.passphrase.as_deref(),
        &snapshot_dir.join(&snapshot_name),
    )
    .await?;

    stage_pending_restore(
        &state.data_dir,
        extracted,
        &PendingRestoreMarker {
            categories: selected.to_vec(),
            includes_api_keys: manifest.includes_api_keys
                && selected.contains(&BackupCategory::ApiKeys),
            database_included: manifest.database_included,
            source_name: body.name.clone(),
            staged_at_ms: nomifun_common::now_ms(),
            auto_snapshot: Some(snapshot_name.clone()),
        },
    )?;

    let mut notes = vec![
        "overwrite restore staged; restart NomiFun to apply it".to_owned(),
        format!("automatic pre-restore snapshot saved as {snapshot_name}"),
    ];
    if body.passphrase.is_none() {
        notes.push(
            "the automatic snapshot excludes API keys because no passphrase was provided"
                .to_owned(),
        );
    }
    if manifest.credentials_scrubbed {
        notes.push(
            "this backup was created without API keys; provider credentials will be empty after restore and must be re-entered"
                .to_owned(),
        );
    }
    Ok(RestoreBackupResult {
        mode: RestoreMode::Overwrite,
        restart_required: true,
        auto_snapshot: Some(snapshot_name),
        manifest: manifest.clone(),
        notes,
    })
}

/// Merge restore: upsert settings/provider rows from the backup snapshot
/// and copy file roots over the live ones (keeping unrelated files).
async fn merge_restore(
    state: &SystemRouterState,
    extracted: &Path,
    manifest: &BackupManifest,
    selected: &[BackupCategory],
) -> Result<Vec<String>, AppError> {
    let mut notes = Vec::new();
    let snapshot = extracted.join(nomifun_common::data_backup::DATABASE_ENTRY);
    if manifest.database_included && snapshot.is_file() {
        merge_database_rows(state, &snapshot, selected, manifest).await?;
        if selected.contains(&BackupCategory::Work) {
            notes.push(
                "work-content files were merged, but session/event database rows are not merged; use overwrite restore for a full rollback"
                    .to_owned(),
            );
        }
    }
    // File roots: copy extracted data/ and work/ trees over the live roots
    // for the selected categories only.
    for category in selected {
        for (base, name) in category_file_roots(*category) {
            let (source, destination) = if base == "work" {
                (
                    extracted.join("work").join(name),
                    state.work_dir.join(name),
                )
            } else {
                (
                    extracted.join("data").join(name),
                    state.data_dir.join(name),
                )
            };
            if source.exists() {
                copy_tree_over(&source, &destination).map_err(|e| {
                    AppError::Internal(format!("merge restore {name}: {e}"))
                })?;
            }
        }
    }
    if selected.contains(&BackupCategory::ApiKeys) {
        notes.push(
            "encryption key merged; restart NomiFun so provider credentials decrypt with the restored key"
                .to_owned(),
        );
    }
    if manifest.credentials_scrubbed && selected.contains(&BackupCategory::Providers) {
        notes.push(
            "backup contains no API keys; existing provider credentials were kept".to_owned(),
        );
    }
    Ok(notes)
}

/// (base, root) pairs mirrored from `nomifun_common::data_backup` category
/// definitions for merge file copying.
fn category_file_roots(category: BackupCategory) -> Vec<(&'static str, &'static str)> {
    match category {
        BackupCategory::Work => vec![
            ("work", "conversations"),
            ("data", "attachments"),
            ("data", "knowledge"),
            ("data", "projects"),
            ("data", "companion"),
            ("data", "cron"),
            ("data", "workshop"),
            ("data", "public-agents"),
            ("data", "preview-history"),
            ("data", "agent-executions"),
        ],
        BackupCategory::Settings => vec![
            ("data", "skills"),
            ("data", "preset-rules"),
            ("data", "preset-skills"),
            ("data", "preset-instructions"),
            ("data", "preset-avatars"),
            ("data", "extensions"),
            ("data", "extension-states.json"),
            ("data", "browser-profiles"),
            ("data", "browser-state"),
            ("data", "login-profile"),
        ],
        BackupCategory::Providers => vec![],
        BackupCategory::ApiKeys => vec![
            ("data", "encryption_key"),
            ("data", "browser-secrets"),
        ],
    }
}

fn copy_tree_over(source: &Path, destination: &Path) -> std::io::Result<()> {
    let metadata = std::fs::symlink_metadata(source)?;
    if metadata.is_dir() {
        std::fs::create_dir_all(destination)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            if entry.file_type()?.is_symlink() {
                continue;
            }
            copy_tree_over(&entry.path(), &destination.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(source, destination)?;
        Ok(())
    }
}

async fn merge_database_rows(
    state: &SystemRouterState,
    snapshot: &Path,
    selected: &[BackupCategory],
    manifest: &BackupManifest,
) -> Result<(), AppError> {
    let escaped = snapshot.to_string_lossy().replace('\'', "''");
    let pool = &state.database_pool;
    sqlx::query(&format!("ATTACH DATABASE '{escaped}' AS backup"))
        .execute(pool)
        .await
        .map_err(|e| AppError::Internal(format!("attach backup snapshot: {e}")))?;
    let result = merge_attached_rows(pool, selected, manifest).await;
    let _ = sqlx::query("DETACH DATABASE backup").execute(pool).await;
    result
}

async fn merge_attached_rows(
    pool: &sqlx::SqlitePool,
    selected: &[BackupCategory],
    manifest: &BackupManifest,
) -> Result<(), AppError> {
    // (table, conflict handling). Column lists are intersected with the
    // live schema so a backup from a nearby app version still merges.
    let mut tables: Vec<(&str, &str)> = Vec::new();
    if selected.contains(&BackupCategory::Settings) {
        tables.push(("client_preferences", "REPLACE"));
        tables.push(("system_settings", "REPLACE"));
        tables.push(("tag_settings", "REPLACE"));
    }
    if selected.contains(&BackupCategory::Providers)
        || selected.contains(&BackupCategory::ApiKeys)
    {
        // INSERT OR IGNORE keeps existing rows (and therefore existing
        // credentials) when the backup was scrubbed; when the backup
        // carries credentials and the row is new, they come along.
        tables.push(("providers", "IGNORE"));
        tables.push(("provider_connections", "IGNORE"));
        tables.push(("provider_models", "IGNORE"));
        tables.push(("provider_model_capabilities", "IGNORE"));
    }
    for (table, conflict) in tables {
        let live_columns = table_columns(pool, "main", table).await?;
        let backup_columns = table_columns(pool, "backup", table).await?;
        let columns: Vec<&String> = live_columns
            .iter()
            .filter(|column| backup_columns.contains(column) && column.as_str() != "id")
            .collect();
        if columns.is_empty() {
            continue;
        }
        let column_list = columns
            .iter()
            .map(|column| format!("\"{column}\""))
            .collect::<Vec<_>>()
            .join(", ");
        let statement = format!(
            "INSERT OR {conflict} INTO main.\"{table}\" ({column_list}) \
             SELECT {column_list} FROM backup.\"{table}\""
        );
        sqlx::query(&statement)
            .execute(pool)
            .await
            .map_err(|e| AppError::Internal(format!("merge table {table}: {e}")))?;
    }
    let _ = manifest;
    Ok(())
}

async fn table_columns(
    pool: &sqlx::SqlitePool,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, AppError> {
    let rows: Vec<(String,)> = sqlx::query_as(&format!(
        "SELECT name FROM {schema}.pragma_table_info('{table}')"
    ))
    .fetch_all(pool)
    .await
    .map_err(|e| AppError::Internal(format!("inspect table {table}: {e}")))?;
    Ok(rows.into_iter().map(|(name,)| name).collect())
}

pub async fn delete(
    State(state): State<SystemRouterState>,
    body: Result<Json<DeleteBackupBody>, JsonRejection>,
) -> Result<Json<ApiResponse<()>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    validate_backup_name(&body.name)?;
    match &body.source {
        BackupSource::Local { dir } => {
            let path = local_backups_dir(&state, dir).join(&body.name);
            std::fs::remove_file(&path)
                .map_err(|e| AppError::BadRequest(format!("delete backup: {e}")))?;
        }
        BackupSource::WebDav => {
            let client = webdav_client(&state, &body.webdav_password)?;
            client.delete(&body.name).await?;
        }
    }
    Ok(Json(ApiResponse::ok(())))
}

pub async fn save_webdav_config(
    State(state): State<SystemRouterState>,
    body: Result<Json<SaveWebDavConfigBody>, JsonRejection>,
) -> Result<Json<ApiResponse<DataBackupStatus>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    // Validate URL shape before persisting anything.
    let _ = WebDavClient::new(
        &WebDavConfig {
            url: body.url.clone(),
            username: body.username.clone(),
        },
        "",
    )?;
    if let Some(password) = &body.password {
        if !password.is_empty() {
            data_backup_credentials::store_webdav_password(&body.username, password)?;
        }
    }
    let config = WebDavConfig {
        url: body.url.trim().to_owned(),
        username: body.username.trim().to_owned(),
    };
    let bytes = serde_json::to_vec_pretty(&config)
        .map_err(|e| AppError::Internal(format!("serialize WebDAV config: {e}")))?;
    std::fs::write(state.data_dir.join(WEBDAV_CONFIG_FILE), bytes)
        .map_err(|e| AppError::Internal(format!("save WebDAV config: {e}")))?;
    status(State(state)).await
}

pub async fn test_webdav(
    State(state): State<SystemRouterState>,
    body: Result<Json<TestWebDavBody>, JsonRejection>,
) -> Result<Json<ApiResponse<()>>, AppError> {
    let Json(body) = body.map_err(|e| AppError::BadRequest(e.to_string()))?;
    let client = match (&body.url, &body.username, &body.password) {
        (Some(url), Some(username), Some(password)) => WebDavClient::new(
            &WebDavConfig {
                url: url.clone(),
                username: username.clone(),
            },
            password,
        )?,
        _ => webdav_client(&state, &body.password)?,
    };
    client.test().await?;
    Ok(Json(ApiResponse::ok(())))
}
