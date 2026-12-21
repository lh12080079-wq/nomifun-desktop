import { httpRequest } from '@/common/adapter/httpBridge';
import type { AttachedChromeSettings } from '@/common/genericConfig';

export type { AttachedChromeSettings } from '@/common/genericConfig';

export type AttachedChromeSnapshot = {
  incarnation: string;
  state: 'connected' | 'connection_lost' | 'disconnecting' | 'cleanup_failed';
  chromium_major: number;
};

/** Result of the settings "test connection" probe (never launches Chrome). */
export type AttachedChromeProbe = {
  state: 'ready' | 'not_running' | 'executable_missing' | 'default_profile' | 'unsupported_version' | 'invalid_config';
  executable_path: string | null;
  executable_found: boolean;
  debug_port: number;
  reachable: boolean;
  chromium_major: number | null;
  product: string | null;
  user_data_dir: string;
  user_data_dir_is_default: boolean;
};

export interface AttachedChromeClient {
  snapshot(): Promise<AttachedChromeSnapshot | null>;
  connect(config?: AttachedChromeSettings): Promise<AttachedChromeSnapshot>;
  disconnect(incarnation: string): Promise<void>;
  test(config?: AttachedChromeSettings): Promise<AttachedChromeProbe>;
}

const path = '/api/browser-providers/attached-chrome';

const configBody = (config?: AttachedChromeSettings) => ({
  install_dir: config?.installDir?.trim() || undefined,
  debug_port: config?.debugPort || undefined,
  user_data_dir: config?.userDataDir?.trim() || undefined,
});

export const attachedChromeClient: AttachedChromeClient = {
  snapshot: () => httpRequest('GET', path),
  connect: (config) => httpRequest('POST', path, configBody(config)),
  disconnect: (incarnation) => httpRequest('DELETE', path, { incarnation }),
  test: (config) => httpRequest('POST', `${path}/test`, configBody(config)),
};
