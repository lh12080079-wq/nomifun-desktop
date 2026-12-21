import { describe, expect, test } from 'bun:test';
import { isValidAuthEnv, migrateLegacyFeishuConnector, validateGenericEndpoint } from './genericConfig';
import type { FeishuStatus } from './types/feishuConnector';

const status = (overrides: Partial<FeishuStatus> = {}): FeishuStatus => ({
  provider: 'feishu',
  connection: { id: 'c1', name: 'Work', enabled: true, profile: 'work', executable: null, created_at: '', updated_at: '' },
  runtime: { phase: 'ready', executable: 'C:/tools/lark-cli.exe', version: '1', source: 'external', message: null, official_install_command: '' },
  phase: 'ready', actor: { app_id: 'a', user_id: 'u', name: 'Ada' }, host_name: 'h', host_os: 'windows', message: null,
  permissions: [],
  ...overrides,
});

describe('generic connector migration', () => {
  test('configured legacy preset becomes one generic cli entry', () => {
    expect(migrateLegacyFeishuConnector(undefined, status(), 'Feishu')).toEqual([
      expect.objectContaining({
        id: 'migrated-feishu', name: 'Work', kind: 'cli', endpoint: 'C:/tools/lark-cli.exe',
        providedSkills: ['lark-cli'], migratedFrom: 'feishu', legacyConnectionId: 'c1', enabled: true,
      }),
    ]);
  });

  test('unconfigured legacy preset migrates to an empty generic list', () => {
    const empty = status({
      phase: 'not_configured', actor: null,
      connection: { id: 'c1', name: '', enabled: true, profile: null, executable: null, created_at: '', updated_at: '' },
    });
    expect(migrateLegacyFeishuConnector(undefined, empty, 'Feishu')).toEqual([]);
  });

  test('a defined generic list is authoritative and never re-seeded', () => {
    expect(migrateLegacyFeishuConnector([], status(), 'Feishu')).toBeNull();
    expect(migrateLegacyFeishuConnector(undefined, null, 'Feishu')).toBeNull();
  });

  test('endpoint and credential-reference validation', () => {
    expect(validateGenericEndpoint('mcp-http', 'https://example.com/mcp')).toBeNull();
    expect(validateGenericEndpoint('mcp-http', 'example.com')).toBe('url');
    expect(validateGenericEndpoint('cli', 'lark-cli')).toBeNull();
    expect(validateGenericEndpoint('database', '  ')).toBe('empty');
    expect(isValidAuthEnv('MY_TOKEN_1')).toBe(true);
    expect(isValidAuthEnv('not a var')).toBe(false);
    expect(isValidAuthEnv('')).toBe(true);
  });
});
