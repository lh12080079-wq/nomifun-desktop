/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/** Wire types for Settings -> Data management -> Data backup. */

export type DataBackupCategory = 'work' | 'settings' | 'providers' | 'api-keys';

export type DataBackupSource = { kind: 'local'; dir?: string } | { kind: 'webdav' };

export interface DataBackupManifest {
  format: string;
  version: number;
  created_at_ms: number;
  app_version: string;
  categories: DataBackupCategory[];
  encrypted: boolean;
  includes_api_keys: boolean;
  database_included: boolean;
  credentials_scrubbed: boolean;
  files: Array<{ path: string; bytes: number; sha256: string }>;
  total_bytes: number;
}

export interface DataBackupStatus {
  local_backups_dir: string;
  pending_restore: {
    categories: DataBackupCategory[];
    includes_api_keys: boolean;
    database_included: boolean;
    source_name: string;
    staged_at_ms: number;
    auto_snapshot: string | null;
  } | null;
  webdav_configured: boolean;
  webdav_url: string | null;
  webdav_username: string | null;
  credential_store_available: boolean;
  webdav_password_stored: boolean;
}

export interface DataBackupEntry {
  name: string;
  bytes: number | null;
  modified: string | null;
  encrypted: boolean | null;
}

export interface CreateDataBackupRequest {
  categories: DataBackupCategory[];
  passphrase?: string;
  destination: DataBackupSource;
  webdav_password?: string;
}

export interface CreateDataBackupResult {
  name: string;
  bytes: number;
  manifest: DataBackupManifest;
}

export type DataRestoreMode = 'merge' | 'overwrite';

export interface RestoreDataBackupRequest {
  source: DataBackupSource;
  name: string;
  passphrase?: string;
  webdav_password?: string;
  mode: DataRestoreMode;
  categories?: DataBackupCategory[];
}

export interface RestoreDataBackupResult {
  mode: DataRestoreMode;
  restart_required: boolean;
  auto_snapshot: string | null;
  manifest: DataBackupManifest;
  notes: string[];
}
