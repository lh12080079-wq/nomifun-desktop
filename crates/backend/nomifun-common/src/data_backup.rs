//! User-facing data backup archives (Settings -> Data management).
//!
//! This is the portable, category-selectable counterpart of the offline
//! canonical-dataset bundle in `nomifun-db::backup_bundle`: a single
//! `.nfbak` file that can live in a local folder or on a WebDAV server.
//!
//! Format
//! ------
//! Plain archive: a ZIP containing `manifest.json` plus payload entries
//! under `data/<root>/...`, `work/conversations/...` and
//! `database.sqlite3` (a WAL-safe snapshot produced by the caller).
//!
//! Encrypted archive: magic `NFBAK1\n`, one JSON header line describing the
//! KDF, then AES-256-GCM chunks of the same ZIP byte stream. The key is
//! derived from the user passphrase with PBKDF2-HMAC-SHA256 (600k
//! iterations, OWASP 2023 recommendation) and a random 16-byte salt.
//! Each 1 MiB chunk uses nonce = random 8-byte prefix || u32 counter and
//! binds the header + counter as AAD, so chunks cannot be reordered,
//! truncated silently, or spliced across archives.
//!
//! Categories
//! ----------
//! * `work`      - conversations, attachments, knowledge, projects, ...
//! * `settings`  - skills, presets, extensions, browser state, ...
//! * `providers` - provider/model configuration (database rows)
//! * `api-keys`  - `encryption_key`, `browser-secrets`, and the unscrubbed
//!   credential columns inside the database snapshot. Selecting this
//!   category forces passphrase encryption; the caller scrubs credential
//!   columns from the snapshot whenever it is not selected.
//!
//! The database is a monolith (sessions, settings and providers share one
//! SQLite file), so a snapshot is included whenever any category is
//! selected. Category selection therefore controls the file roots and the
//! credential scrubbing exactly, while database rows travel together;
//! merge-restore applies only the selected categories' tables, and
//! overwrite-restore replaces the database wholesale (see
//! [`apply_pending_restore`]).

use std::collections::BTreeSet;
use std::fs;
use std::io::{self, Read, Seek, Write};
use std::path::{Component, Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::AppError;
use crate::now_ms;

impl From<io::Error> for AppError {
    fn from(error: io::Error) -> Self {
        AppError::Internal(format!("data backup I/O error: {error}"))
    }
}

pub const BACKUP_FILE_EXTENSION: &str = "nfbak";
pub const BACKUP_FORMAT: &str = "nomifun-data-backup";
pub const BACKUP_FORMAT_VERSION: u32 = 1;
pub const MANIFEST_ENTRY: &str = "manifest.json";
pub const DATABASE_ENTRY: &str = "database.sqlite3";
/// Live database file name inside the data directory.
pub const LIVE_DATABASE_FILE: &str = "nomifun-backend.db";
pub const ENCRYPTION_KEY_FILE: &str = "encryption_key";
/// Managed local backup folder below the data directory.
pub const LOCAL_BACKUPS_DIR: &str = "backups";
/// Staging directory + marker consumed by [`apply_pending_restore`] at boot.
pub const PENDING_RESTORE_DIR: &str = ".data-backup-restore.pending";
pub const PENDING_RESTORE_MARKER: &str = ".data-backup-restore.pending.json";

const ENCRYPTED_MAGIC: &[u8] = b"NFBAK1\n";
const PBKDF2_ITERATIONS: u32 = 600_000;
const SALT_BYTES: usize = 16;
const NONCE_PREFIX_BYTES: usize = 8;
const CHUNK_BYTES: usize = 1024 * 1024;
const MIN_PASSPHRASE_CHARS: usize = 8;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024 * 1024;
const COPY_BUFFER_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BackupCategory {
    /// 工作内容: conversations and user content roots.
    Work,
    /// 客户端设置: skills/presets/extensions/browser state + settings rows.
    Settings,
    /// 供应商配置: provider/model rows (credentials scrubbed unless
    /// `ApiKeys` is also selected).
    Providers,
    /// API Key 与凭据: encryption key + unscrubbed credential columns.
    /// Forces passphrase encryption.
    ApiKeys,
}

impl BackupCategory {
    pub fn all() -> [BackupCategory; 4] {
        [
            BackupCategory::Work,
            BackupCategory::Settings,
            BackupCategory::Providers,
            BackupCategory::ApiKeys,
        ]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootBase {
    Data,
    Work,
}

/// File roots captured per category. Names mirror the `BackupPolicy::Include`
/// entries of [`crate::dataset_roots`]; runtime/host-local roots stay out.
fn category_roots(category: BackupCategory) -> &'static [(&'static str, RootBase)] {
    match category {
        BackupCategory::Work => &[
            ("conversations", RootBase::Work),
            ("attachments", RootBase::Data),
            ("knowledge", RootBase::Data),
            ("projects", RootBase::Data),
            ("companion", RootBase::Data),
            ("cron", RootBase::Data),
            ("workshop", RootBase::Data),
            ("public-agents", RootBase::Data),
            ("preview-history", RootBase::Data),
            ("agent-executions", RootBase::Data),
        ],
        BackupCategory::Settings => &[
            ("skills", RootBase::Data),
            ("preset-rules", RootBase::Data),
            ("preset-skills", RootBase::Data),
            ("preset-instructions", RootBase::Data),
            ("preset-avatars", RootBase::Data),
            ("extensions", RootBase::Data),
            ("extension-states.json", RootBase::Data),
            ("browser-profiles", RootBase::Data),
            ("browser-state", RootBase::Data),
            ("login-profile", RootBase::Data),
        ],
        BackupCategory::Providers => &[],
        BackupCategory::ApiKeys => &[
            (ENCRYPTION_KEY_FILE, RootBase::Data),
            ("browser-secrets", RootBase::Data),
        ],
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupFileEntry {
    /// Archive-relative path, always `/`-separated.
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupManifest {
    pub format: String,
    pub version: u32,
    pub created_at_ms: i64,
    pub app_version: String,
    pub categories: Vec<BackupCategory>,
    pub encrypted: bool,
    pub includes_api_keys: bool,
    pub database_included: bool,
    /// True when credential columns were scrubbed from the DB snapshot.
    pub credentials_scrubbed: bool,
    pub files: Vec<BackupFileEntry>,
    pub total_bytes: u64,
}

impl BackupManifest {
    fn validate(&self) -> Result<(), AppError> {
        if self.format != BACKUP_FORMAT || self.version != BACKUP_FORMAT_VERSION {
            return Err(AppError::BadRequest(format!(
                "unsupported backup format {} v{}",
                self.format, self.version
            )));
        }
        if self.includes_api_keys && !self.encrypted {
            return Err(AppError::BadRequest(
                "backup claims to include API keys but is not encrypted; refusing".into(),
            ));
        }
        for entry in &self.files {
            validate_archive_path(&entry.path)?;
        }
        Ok(())
    }
}

pub struct CreateBackupRequest<'a> {
    pub data_dir: &'a Path,
    pub work_dir: &'a Path,
    pub categories: &'a [BackupCategory],
    /// WAL-safe SQLite snapshot prepared (and scrubbed, when required) by
    /// the caller. `None` produces a files-only archive.
    pub database_snapshot: Option<&'a Path>,
    pub credentials_scrubbed: bool,
    pub passphrase: Option<&'a str>,
    pub app_version: &'a str,
}

/// Create a `.nfbak` archive at `destination` (parent must exist).
/// Writes via a sibling temp file + rename so a crash never leaves a
/// half-written archive at the final name.
pub fn create_backup_archive(
    destination: &Path,
    request: &CreateBackupRequest<'_>,
) -> Result<BackupManifest, AppError> {
    let categories: BTreeSet<BackupCategory> = request.categories.iter().copied().collect();
    if categories.is_empty() {
        return Err(AppError::BadRequest(
            "select at least one backup category".into(),
        ));
    }
    let includes_api_keys = categories.contains(&BackupCategory::ApiKeys);
    let passphrase = request.passphrase.filter(|p| !p.is_empty());
    if includes_api_keys && passphrase.is_none() {
        return Err(AppError::BadRequest(
            "including API keys requires a backup passphrase (forced encryption)".into(),
        ));
    }
    if let Some(passphrase) = passphrase {
        if passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
            return Err(AppError::BadRequest(format!(
                "backup passphrase must be at least {MIN_PASSPHRASE_CHARS} characters"
            )));
        }
    }
    if includes_api_keys && request.credentials_scrubbed {
        return Err(AppError::BadRequest(
            "internal error: API keys selected but snapshot was scrubbed".into(),
        ));
    }

    // Collect payload files first so the manifest can carry checksums.
    let mut payload: Vec<(String, PathBuf)> = Vec::new();
    for category in &categories {
        for (root, base) in category_roots(*category) {
            let base_dir = match base {
                RootBase::Data => request.data_dir,
                RootBase::Work => request.work_dir,
            };
            let prefix = match base {
                RootBase::Data => "data",
                RootBase::Work => "work",
            };
            collect_root(
                &base_dir.join(root),
                &format!("{prefix}/{root}"),
                &mut payload,
            )?;
        }
    }
    if let Some(snapshot) = request.database_snapshot {
        payload.push((DATABASE_ENTRY.to_owned(), snapshot.to_path_buf()));
    }
    payload.sort_by(|a, b| a.0.cmp(&b.0));
    payload.dedup_by(|a, b| a.0 == b.0);

    let mut files = Vec::with_capacity(payload.len());
    let mut total_bytes: u64 = 0;
    for (archive_path, source) in &payload {
        let (bytes, sha256) = hash_file(source)?;
        total_bytes = total_bytes.saturating_add(bytes);
        files.push(BackupFileEntry {
            path: archive_path.clone(),
            bytes,
            sha256,
        });
    }

    let manifest = BackupManifest {
        format: BACKUP_FORMAT.to_owned(),
        version: BACKUP_FORMAT_VERSION,
        created_at_ms: now_ms(),
        app_version: request.app_version.to_owned(),
        categories: categories.into_iter().collect(),
        encrypted: passphrase.is_some(),
        includes_api_keys,
        database_included: request.database_snapshot.is_some(),
        credentials_scrubbed: request.credentials_scrubbed,
        files,
        total_bytes,
    };

    let parent = destination
        .parent()
        .ok_or_else(|| AppError::BadRequest("backup destination has no parent".into()))?;
    fs::create_dir_all(parent)?;
    let zip_temp = parent.join(format!(".nfbak-zip-{}", std::process::id()));
    let result = (|| -> Result<(), AppError> {
        write_zip(&zip_temp, &manifest, &payload)?;
        match passphrase {
            Some(passphrase) => encrypt_file(&zip_temp, destination, passphrase),
            None => {
                fs::rename(&zip_temp, destination).or_else(|_| {
                    fs::copy(&zip_temp, destination)?;
                    Ok::<(), AppError>(())
                })?;
                Ok(())
            }
        }
    })();
    let _ = fs::remove_file(&zip_temp);
    result?;
    Ok(manifest)
}

fn collect_root(
    source: &Path,
    archive_prefix: &str,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), AppError> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() {
        // Never follow links out of the dataset roots.
        return Ok(());
    }
    if metadata.is_file() {
        out.push((archive_prefix.to_owned(), source.to_path_buf()));
        return Ok(());
    }
    if !metadata.is_dir() {
        return Ok(());
    }
    let mut stack = vec![(source.to_path_buf(), archive_prefix.to_owned())];
    while let Some((dir, prefix)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            let file_type = entry.file_type()?;
            if file_type.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let archive_path = format!("{prefix}/{name}");
            if file_type.is_dir() {
                stack.push((entry.path(), archive_path));
            } else if file_type.is_file() {
                out.push((archive_path, entry.path()));
            }
        }
    }
    Ok(())
}

fn write_zip(
    destination: &Path,
    manifest: &BackupManifest,
    payload: &[(String, PathBuf)],
) -> Result<(), AppError> {
    let file = fs::File::create(destination)?;
    let mut writer = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(true);
    writer
        .start_file(MANIFEST_ENTRY, options)
        .map_err(zip_error)?;
    let manifest_bytes = serde_json::to_vec_pretty(manifest)
        .map_err(|e| AppError::Internal(format!("serialize backup manifest: {e}")))?;
    writer.write_all(&manifest_bytes)?;
    let mut buffer = vec![0u8; COPY_BUFFER_BYTES];
    for (archive_path, source) in payload {
        writer.start_file(archive_path, options).map_err(zip_error)?;
        let mut input = fs::File::open(source)?;
        loop {
            let read = input.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            writer.write_all(&buffer[..read])?;
        }
    }
    writer.finish().map_err(zip_error)?;
    Ok(())
}

fn zip_error(error: zip::result::ZipError) -> AppError {
    AppError::BadRequest(format!("backup archive error: {error}"))
}

fn hash_file(path: &Path) -> Result<(u64, String), AppError> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; COPY_BUFFER_BYTES];
    let mut bytes: u64 = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        bytes += read as u64;
    }
    Ok((bytes, hex_encode(&hasher.finalize())))
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ---------------------------------------------------------------------------
// Passphrase encryption (PBKDF2-HMAC-SHA256 + AES-256-GCM, chunked)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
struct EncryptionHeader {
    kdf: String,
    iterations: u32,
    salt: String,
    nonce_prefix: String,
    chunk_bytes: usize,
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    // PBKDF2 with a single 32-byte block (dkLen == hLen).
    let mut block = Vec::with_capacity(salt.len() + 4);
    block.extend_from_slice(salt);
    block.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac_sha256(passphrase.as_bytes(), &block);
    let mut derived = u;
    for _ in 1..iterations {
        u = hmac_sha256(passphrase.as_bytes(), &u);
        for (byte, next) in derived.iter_mut().zip(u.iter()) {
            *byte ^= next;
        }
    }
    derived
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(message);
    mac.finalize().into_bytes().into()
}

fn chunk_nonce(prefix: &[u8], counter: u32) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[..NONCE_PREFIX_BYTES].copy_from_slice(&prefix[..NONCE_PREFIX_BYTES]);
    nonce[NONCE_PREFIX_BYTES..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

fn encrypt_file(source: &Path, destination: &Path, passphrase: &str) -> Result<(), AppError> {
    let mut salt = [0u8; SALT_BYTES];
    let mut nonce_prefix = [0u8; NONCE_PREFIX_BYTES];
    getrandom::getrandom(&mut salt)
        .map_err(|e| AppError::Internal(format!("RNG failure: {e}")))?;
    getrandom::getrandom(&mut nonce_prefix)
        .map_err(|e| AppError::Internal(format!("RNG failure: {e}")))?;
    let header = EncryptionHeader {
        kdf: "pbkdf2-hmac-sha256".to_owned(),
        iterations: PBKDF2_ITERATIONS,
        salt: BASE64.encode(salt),
        nonce_prefix: BASE64.encode(nonce_prefix),
        chunk_bytes: CHUNK_BYTES,
    };
    let header_bytes = serde_json::to_vec(&header)
        .map_err(|e| AppError::Internal(format!("serialize encryption header: {e}")))?;
    let key = derive_key(passphrase, &salt, PBKDF2_ITERATIONS);
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| AppError::Internal(format!("create cipher: {e}")))?;

    let mut input = fs::File::open(source)?;
    let temp = destination.with_extension("nfbak-partial");
    let result = (|| -> Result<(), AppError> {
        let mut output = fs::File::create(&temp)?;
        output.write_all(ENCRYPTED_MAGIC)?;
        output.write_all(&header_bytes)?;
        output.write_all(b"\n")?;
        let mut buffer = vec![0u8; CHUNK_BYTES];
        let mut counter: u32 = 0;
        loop {
            let read = read_full(&mut input, &mut buffer)?;
            if read == 0 && counter > 0 {
                break;
            }
            let mut aad = header_bytes.clone();
            aad.extend_from_slice(&counter.to_be_bytes());
            let ciphertext = cipher
                .encrypt(
                    Nonce::from_slice(&chunk_nonce(&nonce_prefix, counter)),
                    Payload {
                        msg: &buffer[..read],
                        aad: &aad,
                    },
                )
                .map_err(|_| AppError::Internal("backup encryption failed".into()))?;
            output.write_all(&(ciphertext.len() as u32).to_le_bytes())?;
            output.write_all(&ciphertext)?;
            counter = counter
                .checked_add(1)
                .ok_or_else(|| AppError::Internal("backup too large to encrypt".into()))?;
            if read < CHUNK_BYTES {
                break;
            }
        }
        output.sync_all()?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    fs::rename(&temp, destination).or_else(|_| {
        fs::copy(&temp, destination)?;
        let _ = fs::remove_file(&temp);
        Ok::<(), AppError>(())
    })
}

fn read_full(input: &mut impl Read, buffer: &mut [u8]) -> Result<usize, AppError> {
    let mut filled = 0;
    while filled < buffer.len() {
        let read = input.read(&mut buffer[filled..])?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    Ok(filled)
}

/// True when the file starts with the encrypted-archive magic.
pub fn is_encrypted_archive(path: &Path) -> Result<bool, AppError> {
    let mut file = fs::File::open(path)?;
    let mut magic = [0u8; ENCRYPTED_MAGIC.len()];
    let read = read_full(&mut file, &mut magic)?;
    Ok(read == magic.len() && &magic == ENCRYPTED_MAGIC)
}

fn decrypt_file(source: &Path, destination: &Path, passphrase: &str) -> Result<(), AppError> {
    let mut input = io::BufReader::new(fs::File::open(source)?);
    let mut magic = [0u8; ENCRYPTED_MAGIC.len()];
    input.read_exact(&mut magic)?;
    if &magic != ENCRYPTED_MAGIC {
        return Err(AppError::BadRequest("not an encrypted backup archive".into()));
    }
    let mut header_line = Vec::new();
    {
        use io::BufRead;
        input.read_until(b'\n', &mut header_line)?;
    }
    if header_line.last() == Some(&b'\n') {
        header_line.pop();
    }
    let header: EncryptionHeader = serde_json::from_slice(&header_line)
        .map_err(|_| AppError::BadRequest("corrupt backup encryption header".into()))?;
    if header.kdf != "pbkdf2-hmac-sha256" || header.iterations == 0 || header.chunk_bytes == 0 {
        return Err(AppError::BadRequest(
            "unsupported backup encryption parameters".into(),
        ));
    }
    let salt = BASE64
        .decode(&header.salt)
        .map_err(|_| AppError::BadRequest("corrupt backup salt".into()))?;
    let nonce_prefix = BASE64
        .decode(&header.nonce_prefix)
        .map_err(|_| AppError::BadRequest("corrupt backup nonce".into()))?;
    if nonce_prefix.len() != NONCE_PREFIX_BYTES {
        return Err(AppError::BadRequest("corrupt backup nonce".into()));
    }
    let key = derive_key(passphrase, &salt, header.iterations);
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| AppError::Internal(format!("create cipher: {e}")))?;

    let mut output = fs::File::create(destination)?;
    let mut counter: u32 = 0;
    loop {
        let mut len_bytes = [0u8; 4];
        match read_full(&mut input, &mut len_bytes)? {
            0 => break,
            4 => {}
            _ => return Err(AppError::BadRequest("truncated backup archive".into())),
        }
        let cipher_len = u32::from_le_bytes(len_bytes) as usize;
        if cipher_len > header.chunk_bytes + 16 {
            return Err(AppError::BadRequest("corrupt backup chunk length".into()));
        }
        let mut ciphertext = vec![0u8; cipher_len];
        input
            .read_exact(&mut ciphertext)
            .map_err(|_| AppError::BadRequest("truncated backup archive".into()))?;
        let mut aad = header_line.clone();
        aad.extend_from_slice(&counter.to_be_bytes());
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&chunk_nonce(&nonce_prefix, counter)),
                Payload {
                    msg: &ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| {
                AppError::BadRequest(
                    "backup decryption failed: wrong passphrase or corrupted archive".into(),
                )
            })?;
        output.write_all(&plaintext)?;
        counter = counter
            .checked_add(1)
            .ok_or_else(|| AppError::BadRequest("backup archive too large".into()))?;
    }
    if counter == 0 {
        return Err(AppError::BadRequest("empty encrypted backup archive".into()));
    }
    output.sync_all()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Reading / extracting
// ---------------------------------------------------------------------------

/// Materialize the plain ZIP behind `archive` (decrypting when needed).
/// Returns the path to read and whether it is a temp file the caller must
/// delete. `scratch_dir` must exist and be private to the caller.
fn materialize_zip(
    archive: &Path,
    passphrase: Option<&str>,
    scratch_dir: &Path,
) -> Result<(PathBuf, bool), AppError> {
    if is_encrypted_archive(archive)? {
        let passphrase = passphrase.filter(|p| !p.is_empty()).ok_or_else(|| {
            AppError::BadRequest("this backup is encrypted; a passphrase is required".into())
        })?;
        let plain = scratch_dir.join(".nfbak-decrypted.zip");
        decrypt_file(archive, &plain, passphrase)?;
        Ok((plain, true))
    } else {
        Ok((archive.to_path_buf(), false))
    }
}

/// Read and validate the manifest without extracting payload files.
pub fn read_backup_manifest(
    archive: &Path,
    passphrase: Option<&str>,
    scratch_dir: &Path,
) -> Result<BackupManifest, AppError> {
    let (zip_path, is_temp) = materialize_zip(archive, passphrase, scratch_dir)?;
    let result = read_manifest_from_zip(&zip_path);
    if is_temp {
        let _ = fs::remove_file(&zip_path);
    }
    result
}

fn read_manifest_from_zip(zip_path: &Path) -> Result<BackupManifest, AppError> {
    let file = fs::File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(zip_error)?;
    let mut entry = archive.by_name(MANIFEST_ENTRY).map_err(zip_error)?;
    if entry.size() > MAX_MANIFEST_BYTES {
        return Err(AppError::BadRequest("backup manifest too large".into()));
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut bytes)?;
    let manifest: BackupManifest = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::BadRequest(format!("invalid backup manifest: {e}")))?;
    manifest.validate()?;
    Ok(manifest)
}

/// Extract payload files into `staging_dir` (created if needed), verifying
/// size + SHA-256 of every manifest entry. Returns the manifest.
pub fn extract_backup_archive(
    archive: &Path,
    passphrase: Option<&str>,
    staging_dir: &Path,
) -> Result<BackupManifest, AppError> {
    fs::create_dir_all(staging_dir)?;
    let (zip_path, is_temp) = materialize_zip(archive, passphrase, staging_dir)?;
    let result = extract_zip(&zip_path, staging_dir);
    if is_temp {
        let _ = fs::remove_file(&zip_path);
    }
    result
}

fn extract_zip(zip_path: &Path, staging_dir: &Path) -> Result<BackupManifest, AppError> {
    let manifest = read_manifest_from_zip(zip_path)?;
    let expected: std::collections::HashMap<&str, &BackupFileEntry> = manifest
        .files
        .iter()
        .map(|entry| (entry.path.as_str(), entry))
        .collect();
    let file = fs::File::open(zip_path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(zip_error)?;
    let mut extracted: BTreeSet<String> = BTreeSet::new();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(zip_error)?;
        let name = entry.name().to_owned();
        if name == MANIFEST_ENTRY || entry.is_dir() {
            continue;
        }
        let Some(expected_entry) = expected.get(name.as_str()) else {
            return Err(AppError::BadRequest(format!(
                "backup archive contains unlisted entry {name}"
            )));
        };
        validate_archive_path(&name)?;
        let destination = staging_dir.join(&name);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = fs::File::create(&destination)?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0u8; COPY_BUFFER_BYTES];
        let mut bytes: u64 = 0;
        loop {
            let read = entry.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
            output.write_all(&buffer[..read])?;
            bytes += read as u64;
            if bytes > expected_entry.bytes {
                return Err(AppError::BadRequest(format!(
                    "backup entry {name} exceeds manifest size"
                )));
            }
        }
        output.sync_all()?;
        if bytes != expected_entry.bytes || hex_encode(&hasher.finalize()) != expected_entry.sha256
        {
            return Err(AppError::BadRequest(format!(
                "backup entry {name} failed checksum verification"
            )));
        }
        extracted.insert(name);
    }
    if extracted.len() != expected.len() {
        return Err(AppError::BadRequest(
            "backup archive is missing manifest entries".into(),
        ));
    }
    Ok(manifest)
}

fn validate_archive_path(path: &str) -> Result<(), AppError> {
    let candidate = Path::new(path);
    let mut components = candidate.components();
    match components.next() {
        Some(Component::Normal(first))
            if first == "data" || first == "work" || path == DATABASE_ENTRY => {}
        _ => {
            return Err(AppError::BadRequest(format!(
                "invalid backup entry path {path}"
            )));
        }
    }
    for component in candidate.components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(AppError::BadRequest(format!(
                "invalid backup entry path {path}"
            )));
        }
    }
    if path.contains('\\') {
        return Err(AppError::BadRequest(format!(
            "invalid backup entry path {path}"
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Overwrite restore: staged at request time, applied at next boot before
// the database is opened (the live SQLite file cannot be swapped safely
// under an open connection pool).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingRestoreMarker {
    pub categories: Vec<BackupCategory>,
    pub includes_api_keys: bool,
    pub database_included: bool,
    pub source_name: String,
    pub staged_at_ms: i64,
    /// Local auto-snapshot taken before staging, when one was created.
    pub auto_snapshot: Option<String>,
}

/// Move an extracted archive payload into the pending-restore staging area
/// and publish the marker. `extracted_dir` must contain the payload layout
/// produced by [`extract_backup_archive`].
pub fn stage_pending_restore(
    data_dir: &Path,
    extracted_dir: &Path,
    marker: &PendingRestoreMarker,
) -> Result<(), AppError> {
    let staging = data_dir.join(PENDING_RESTORE_DIR);
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    fs::create_dir_all(&staging)?;
    for child in ["data", "work", DATABASE_ENTRY] {
        let source = extracted_dir.join(child);
        if source.exists() {
            move_path(&source, &staging.join(child))?;
        }
    }
    let marker_bytes = serde_json::to_vec_pretty(marker)
        .map_err(|e| AppError::Internal(format!("serialize pending restore marker: {e}")))?;
    let marker_path = data_dir.join(PENDING_RESTORE_MARKER);
    let marker_temp = data_dir.join(format!("{PENDING_RESTORE_MARKER}.tmp"));
    fs::write(&marker_temp, marker_bytes)?;
    fs::rename(&marker_temp, &marker_path)?;
    Ok(())
}

pub fn read_pending_restore(data_dir: &Path) -> Option<PendingRestoreMarker> {
    let bytes = fs::read(data_dir.join(PENDING_RESTORE_MARKER)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Apply a staged overwrite restore. Called during bootstrap after the
/// data/work root locks are held and before the database is opened.
/// Returns true when a restore was applied.
///
/// Replaced items are moved (not deleted) into
/// `.data-backup-restore.retired-<ts>` inside the data directory; only the
/// most recent retired set is kept. The storage generation is rotated and
/// a fresh dataset receipt is published so browser-side caches and the
/// work-root binding match the restored dataset, mirroring the offline
/// bundle restore.
pub fn apply_pending_restore(data_dir: &Path, work_dir: &Path) -> Result<bool, AppError> {
    let Some(marker) = read_pending_restore(data_dir) else {
        return Ok(false);
    };
    // An explicit factory reset supersedes a staged restore.
    if data_dir
        .join(crate::factory_reset::V3_DATASET_RESET_REQUEST_FILE)
        .exists()
    {
        tracing::warn!(
            target: "boot",
            "pending data-backup restore skipped: factory reset is pending"
        );
        return Ok(false);
    }
    let staging = data_dir.join(PENDING_RESTORE_DIR);
    if !staging.is_dir() {
        return Err(AppError::Internal(
            "pending data-backup restore marker exists but staging directory is missing".into(),
        ));
    }

    // Prune older retired sets, then retire everything we are about to
    // replace so a failed apply never destroys the previous dataset.
    prune_retired_restores(data_dir);
    let retired = data_dir.join(format!(".data-backup-restore.retired-{}", now_ms()));
    fs::create_dir_all(&retired)?;

    let categories: BTreeSet<BackupCategory> = marker.categories.iter().copied().collect();
    for category in &categories {
        for (root, base) in category_roots(*category) {
            let (base_dir, prefix) = match base {
                RootBase::Data => (data_dir, "data"),
                RootBase::Work => (work_dir, "work"),
            };
            let staged_root = staging.join(prefix).join(root);
            if !staged_root.exists() {
                continue;
            }
            let live_root = base_dir.join(root);
            if live_root.exists() {
                let retired_root = retired.join(prefix).join(root);
                if let Some(parent) = retired_root.parent() {
                    fs::create_dir_all(parent)?;
                }
                move_path(&live_root, &retired_root)?;
            }
            if let Some(parent) = live_root.parent() {
                fs::create_dir_all(parent)?;
            }
            move_path(&staged_root, &live_root)?;
        }
    }

    if marker.database_included {
        let staged_db = staging.join(DATABASE_ENTRY);
        if staged_db.is_file() {
            for suffix in ["", "-wal", "-shm"] {
                let live = data_dir.join(format!("{LIVE_DATABASE_FILE}{suffix}"));
                if live.exists() {
                    move_path(&live, &retired.join(format!("{LIVE_DATABASE_FILE}{suffix}")))?;
                }
            }
            move_path(&staged_db, &data_dir.join(LIVE_DATABASE_FILE))?;
        }
    }

    // Rotate the storage generation + receipt for the restored dataset.
    let generation = uuid::Uuid::now_v7().to_string();
    fs::write(data_dir.join("storage-generation"), generation.as_bytes())?;
    crate::factory_reset::write_v3_dataset_receipt_for_work_dir(data_dir, work_dir, &generation)?;

    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_file(data_dir.join(PENDING_RESTORE_MARKER));
    tracing::info!(
        target: "boot",
        source = %marker.source_name,
        retired = %retired.display(),
        "pending data-backup overwrite restore applied"
    );
    Ok(true)
}

fn prune_retired_restores(data_dir: &Path) {
    let Ok(entries) = fs::read_dir(data_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".data-backup-restore.retired-") {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn move_path(source: &Path, destination: &Path) -> Result<(), AppError> {
    match fs::rename(source, destination) {
        Ok(()) => Ok(()),
        Err(_) => {
            // Cross-volume fallback (work dir on another drive).
            copy_path_recursive(source, destination)?;
            if source.is_dir() {
                fs::remove_dir_all(source)?;
            } else {
                fs::remove_file(source)?;
            }
            Ok(())
        }
    }
}

fn copy_path_recursive(source: &Path, destination: &Path) -> Result<(), AppError> {
    let metadata = fs::symlink_metadata(source)?;
    if metadata.is_dir() {
        fs::create_dir_all(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_path_recursive(&entry.path(), &destination.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, destination)?;
        Ok(())
    }
}

/// Seek helper kept for callers that probe archive size without reading it.
pub fn archive_len(path: &Path) -> Result<u64, AppError> {
    let mut file = fs::File::open(path)?;
    Ok(file.seek(io::SeekFrom::End(0))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let work_dir = temp.path().join("work");
        fs::create_dir_all(data_dir.join("knowledge")).unwrap();
        fs::create_dir_all(work_dir.join("conversations/c1")).unwrap();
        fs::write(data_dir.join("knowledge/note.md"), b"hello").unwrap();
        fs::write(work_dir.join("conversations/c1/chat.txt"), b"chat").unwrap();
        fs::write(data_dir.join(ENCRYPTION_KEY_FILE), b"secret-key-material").unwrap();
        (temp, data_dir, work_dir)
    }

    #[test]
    fn pbkdf2_matches_rfc6070_vector() {
        // RFC 6070 PBKDF2-HMAC-SHA1 vectors do not apply; use the widely
        // published PBKDF2-HMAC-SHA256 vector: P="password", S="salt", c=1.
        let derived = derive_key("password", b"salt", 1);
        assert_eq!(
            hex_encode(&derived),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
    }

    #[test]
    fn plain_archive_roundtrip_excludes_api_keys_by_default() {
        let (temp, data_dir, work_dir) = fixture();
        let destination = temp.path().join("backup.nfbak");
        let manifest = create_backup_archive(
            &destination,
            &CreateBackupRequest {
                data_dir: &data_dir,
                work_dir: &work_dir,
                categories: &[BackupCategory::Work],
                database_snapshot: None,
                credentials_scrubbed: true,
                passphrase: None,
                app_version: "test",
            },
        )
        .unwrap();
        assert!(!manifest.encrypted);
        assert!(!manifest.includes_api_keys);
        assert!(
            manifest
                .files
                .iter()
                .all(|f| !f.path.contains(ENCRYPTION_KEY_FILE))
        );
        let staging = temp.path().join("staging");
        let extracted = extract_backup_archive(&destination, None, &staging).unwrap();
        assert_eq!(extracted.files.len(), manifest.files.len());
        assert_eq!(
            fs::read(staging.join("data/knowledge/note.md")).unwrap(),
            b"hello"
        );
        assert_eq!(
            fs::read(staging.join("work/conversations/c1/chat.txt")).unwrap(),
            b"chat"
        );
    }

    #[test]
    fn api_keys_require_passphrase_and_encrypt() {
        let (temp, data_dir, work_dir) = fixture();
        let destination = temp.path().join("backup.nfbak");
        let request = |passphrase| CreateBackupRequest {
            data_dir: &data_dir,
            work_dir: &work_dir,
            categories: &[BackupCategory::ApiKeys],
            database_snapshot: None,
            credentials_scrubbed: false,
            passphrase,
            app_version: "test",
        };
        assert!(create_backup_archive(&destination, &request(None)).is_err());
        let manifest =
            create_backup_archive(&destination, &request(Some("correct horse"))).unwrap();
        assert!(manifest.encrypted && manifest.includes_api_keys);
        assert!(is_encrypted_archive(&destination).unwrap());
        // Wrong passphrase and missing passphrase both fail closed.
        let staging = temp.path().join("staging");
        assert!(extract_backup_archive(&destination, None, &staging).is_err());
        assert!(extract_backup_archive(&destination, Some("wrong passphrase"), &staging).is_err());
        let extracted =
            extract_backup_archive(&destination, Some("correct horse"), &staging).unwrap();
        assert!(extracted.includes_api_keys);
        assert_eq!(
            fs::read(staging.join("data/encryption_key")).unwrap(),
            b"secret-key-material"
        );
    }

    #[test]
    fn tampered_encrypted_archive_is_rejected() {
        let (temp, data_dir, work_dir) = fixture();
        let destination = temp.path().join("backup.nfbak");
        create_backup_archive(
            &destination,
            &CreateBackupRequest {
                data_dir: &data_dir,
                work_dir: &work_dir,
                categories: &[BackupCategory::Work],
                database_snapshot: None,
                credentials_scrubbed: true,
                passphrase: Some("correct horse"),
                app_version: "test",
            },
        )
        .unwrap();
        let mut bytes = fs::read(&destination).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&destination, bytes).unwrap();
        let staging = temp.path().join("staging");
        assert!(extract_backup_archive(&destination, Some("correct horse"), &staging).is_err());
    }

    #[test]
    fn pending_overwrite_restore_applies_and_retires_previous() {
        let (temp, data_dir, work_dir) = fixture();
        // Current live database + a staged replacement payload.
        fs::write(data_dir.join(LIVE_DATABASE_FILE), b"old-db").unwrap();
        let extracted = temp.path().join("extracted");
        fs::create_dir_all(extracted.join("data/knowledge")).unwrap();
        fs::write(extracted.join("data/knowledge/note.md"), b"restored").unwrap();
        fs::write(extracted.join(DATABASE_ENTRY), b"new-db").unwrap();
        stage_pending_restore(
            &data_dir,
            &extracted,
            &PendingRestoreMarker {
                categories: vec![BackupCategory::Work],
                includes_api_keys: false,
                database_included: true,
                source_name: "test.nfbak".into(),
                staged_at_ms: now_ms(),
                auto_snapshot: None,
            },
        )
        .unwrap();
        assert!(apply_pending_restore(&data_dir, &work_dir).unwrap());
        assert_eq!(
            fs::read(data_dir.join("knowledge/note.md")).unwrap(),
            b"restored"
        );
        assert_eq!(
            fs::read(data_dir.join(LIVE_DATABASE_FILE)).unwrap(),
            b"new-db"
        );
        assert!(read_pending_restore(&data_dir).is_none());
        // Previous dataset was retired, not deleted.
        let retired: Vec<_> = fs::read_dir(&data_dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".data-backup-restore.retired-")
            })
            .collect();
        assert_eq!(retired.len(), 1);
        assert_eq!(
            fs::read(retired[0].path().join(LIVE_DATABASE_FILE)).unwrap(),
            b"old-db"
        );
    }
}
