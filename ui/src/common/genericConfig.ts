/**
 * Generic third-party configuration shared by the connectors entry
 * (MCP & 技能 → 连接器) and the requirements data-source entry
 * (需求 → 需求平台 → 数据源).
 *
 * Neither entry ships a vendor preset any more: a connector / source is a
 * user-defined record (kind + endpoint + credential *reference*). Secrets
 * are never stored here — only the name of the environment variable that
 * holds the credential, so client preferences stay free of plaintext keys.
 */
import type { FeishuStatus } from './types/feishuConnector';

export type GenericAuth = 'none' | 'bearer-env' | 'api-key-env';

export type GenericConnectorKind = 'mcp-http' | 'http-api' | 'cli';

export interface GenericConnectorConfig {
  id: string;
  name: string;
  kind: GenericConnectorKind;
  /** URL for http kinds, executable/command for `cli`. */
  endpoint: string;
  auth: GenericAuth;
  /** Environment variable name holding the credential (never the value). */
  authEnv?: string;
  /** Header name for `api-key-env` (defaults to X-Api-Key). */
  authHeader?: string;
  /** Skill names surfaced through this connector instead of the skills grid. */
  providedSkills?: string[];
  enabled: boolean;
  /** Set only on the one-time migration of the retired Feishu preset. */
  migratedFrom?: 'feishu';
  legacyConnectionId?: string;
}

export type GenericSourceKind = 'http-api' | 'database' | 'file' | 'mcp-http';

export interface GenericSourceConfig {
  id: string;
  name: string;
  kind: GenericSourceKind;
  /** URL, connection string template, file/folder path or MCP endpoint. */
  endpoint: string;
  auth: GenericAuth;
  authEnv?: string;
  authHeader?: string;
  sync: 'manual' | 'periodic';
  enabled: boolean;
}

/** Chrome remote-debugging settings (设置 → 能力与权限 → Browser Use). */
export interface AttachedChromeSettings {
  /** Portable Chrome install directory (or the chrome executable itself). */
  installDir?: string;
  /** Remote-debugging port; defaults to 9222 when unset. */
  debugPort?: number;
  /**
   * Independent profile directory. Chrome refuses remote debugging on the
   * default profile, so this must not be the default user-data-dir; blank
   * means an app-managed independent directory.
   */
  userDataDir?: string;
}

export const DEFAULT_CHROME_DEBUG_PORT = 9222;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isValidAuthEnv = (value: string | undefined): boolean =>
  value === undefined || value === '' || ENV_NAME.test(value.trim());

/** Returns an error code, or null when the endpoint is usable for the kind. */
export const validateGenericEndpoint = (kind: string, endpoint: string): 'empty' | 'url' | null => {
  const value = endpoint.trim();
  if (!value) return 'empty';
  if (kind === 'mcp-http' || kind === 'http-api') {
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'url';
    } catch {
      return 'url';
    }
  }
  return null;
};

export const newGenericId = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * One-time migration of the retired Feishu connector preset.
 *
 * Returns the generic list to persist, or null when no migration should run:
 * a defined list (even empty — the user deleted everything) is authoritative
 * and is never re-seeded. When the legacy Feishu connection was actually
 * configured, it becomes one generic `cli` connector entry so the existing
 * setup, its provided skill and its legacy settings dialog stay reachable.
 * The backend Feishu crate and knowledge-base Feishu data are untouched.
 * When nothing was configured, migration yields an empty list (the marker
 * that the preset is gone for good).
 */
export const migrateLegacyFeishuConnector = (
  existing: GenericConnectorConfig[] | undefined,
  status: FeishuStatus | null,
  fallbackName: string
): GenericConnectorConfig[] | null => {
  if (existing !== undefined || !status) return null;
  const configured =
    status.phase !== 'not_configured' ||
    status.actor !== null ||
    Boolean(status.connection.profile) ||
    Boolean(status.connection.executable);
  if (!configured) return [];
  return [
    {
      id: 'migrated-feishu',
      name: status.connection.name?.trim() || fallbackName,
      kind: 'cli',
      endpoint: status.connection.executable || status.runtime.executable || 'lark-cli',
      auth: 'none',
      providedSkills: ['lark-cli'],
      enabled: status.connection.enabled,
      migratedFrom: 'feishu',
      legacyConnectionId: status.connection.id,
    },
  ];
};
