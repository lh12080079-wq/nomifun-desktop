/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  checkForkUpdate,
  checkForkUpdateShared,
  compareVersions,
  isNewerForkVersion,
  resetForkUpdateSharedForTests,
} from './forkUpdate';
import { DESKTOP_RELEASES_API } from './releaseSource';

const restores: Array<() => void> = [];
afterEach(() => {
  restores.splice(0).forEach((restore) => restore());
  resetForkUpdateSharedForTests();
});

const releaseJson = (overrides: Record<string, unknown> = {}) => ({
  tag_name: 'v0.8.22-yiyi-no.5',
  name: 'NomiFun 0.8.22-yiyi-no.5',
  body: '忆乂版更新说明',
  html_url: 'https://github.com/lh12080079-wq/nomifun-desktop/releases/tag/v0.8.22-yiyi-no.5',
  published_at: '2026-12-21T12:00:00Z',
  prerelease: false,
  draft: false,
  assets: [
    {
      name: 'NomiFun_0.8.22-yiyi-no.5_x64-setup.exe.sig',
      browser_download_url: 'https://example.com/sig',
      size: 10,
    },
    {
      name: 'NomiFun_0.8.22-yiyi-no.5_x64-setup.exe',
      browser_download_url: 'https://example.com/NomiFun_0.8.22-yiyi-no.5_x64-setup.exe',
      size: 89_000_000,
    },
  ],
  ...overrides,
});

describe('fork version comparison', () => {
  test('compares yiyi-no suffixes numerically', () => {
    expect(compareVersions('0.8.22-yiyi-no.5', '0.8.22-yiyi-no.4')).toBe(1);
    expect(compareVersions('0.8.22-yiyi-no.4', '0.8.22-yiyi-no.5')).toBe(-1);
    expect(compareVersions('0.8.22-yiyi-no.5', '0.8.22-yiyi-no.5')).toBe(0);
    expect(compareVersions('0.8.22-yiyi-no.10', '0.8.22-yiyi-no.5')).toBe(1);
  });

  test('isNewerForkVersion detects newer fork releases and ignores equal/older ones', () => {
    expect(isNewerForkVersion('0.8.22-yiyi-no.4', 'v0.8.22-yiyi-no.5')).toBe(true);
    expect(isNewerForkVersion('0.8.22-yiyi-no.3', 'v0.8.22-yiyi-no.4')).toBe(true);
    expect(isNewerForkVersion('0.8.22-yiyi-no.4', 'v0.8.22-yiyi-no.4')).toBe(false);
    expect(isNewerForkVersion('0.8.22-yiyi-no.5', 'v0.8.22-yiyi-no.4')).toBe(false);
  });

  test('isNewerForkVersion keeps upstream releases from replacing a fork build', () => {
    expect(isNewerForkVersion('0.8.22-yiyi-no.4', 'v0.8.24')).toBe(false);
    expect(isNewerForkVersion('0.8.22-yiyi-no.4', 'v0.8.23')).toBe(false);
    expect(isNewerForkVersion('0.8.22', 'v0.8.24')).toBe(true);
  });

  test('malformed versions never report an update', () => {
    expect(isNewerForkVersion('not-a-version', 'v0.8.22-yiyi-no.5')).toBe(false);
    expect(isNewerForkVersion('0.8.22-yiyi-no.4', 'not-a-version')).toBe(false);
  });
});

describe('fork GitHub release check', () => {
  test('checks the fork releases/latest API and returns the direct installer link', async () => {
    let requestedUrl = '';
    const fetchImpl = (async (input: RequestInfo | URL) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify(releaseJson()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const result = await checkForkUpdate('0.8.22-yiyi-no.4', { fetchImpl, os: 'win32' });

    expect(requestedUrl).toBe(DESKTOP_RELEASES_API);
    expect(DESKTOP_RELEASES_API).toBe(
      'https://api.github.com/repos/lh12080079-wq/nomifun-desktop/releases/latest'
    );
    expect(result.updateAvailable).toBe(true);
    expect(result.latest?.version).toBe('0.8.22-yiyi-no.5');
    expect(result.latest?.tagName).toBe('v0.8.22-yiyi-no.5');
    expect(result.latest?.assetName).toBe('NomiFun_0.8.22-yiyi-no.5_x64-setup.exe');
    expect(result.latest?.downloadUrl).toBe(
      'https://example.com/NomiFun_0.8.22-yiyi-no.5_x64-setup.exe'
    );
  });

  test('reports no update when the local version already matches the latest tag', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(releaseJson({ tag_name: 'v0.8.22-yiyi-no.4' })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const result = await checkForkUpdate('0.8.22-yiyi-no.4', { fetchImpl, os: 'win32' });
    expect(result.updateAvailable).toBe(false);
    expect(result.latest).toBeUndefined();
  });

  test('degrades silently on HTTP errors, network failures and malformed JSON', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    restores.push(() => warn.mockRestore());

    const httpError = (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch;
    const networkError = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const parseError = (async () =>
      new Response('not-json', { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

    for (const fetchImpl of [httpError, networkError, parseError]) {
      const result = await checkForkUpdate('0.8.22-yiyi-no.4', { fetchImpl, os: 'win32' });
      expect(result).toEqual({ currentVersion: '0.8.22-yiyi-no.4', updateAvailable: false });
    }
  });

  test('ignores draft releases and shares one in-flight check', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(JSON.stringify(releaseJson({ draft: true })), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const draft = await checkForkUpdate('0.8.22-yiyi-no.4', { fetchImpl, os: 'win32' });
    expect(draft.updateAvailable).toBe(false);

    const sharedFetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify(releaseJson()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const realFetch = globalThis.fetch;
    globalThis.fetch = sharedFetch;
    try {
      const before = calls;
      const first = checkForkUpdateShared('0.8.22-yiyi-no.4', true);
      const second = checkForkUpdateShared('0.8.22-yiyi-no.4', false);
      expect(second).toBe(first);
      const result = await first;
      expect(result.updateAvailable).toBe(true);
      expect(calls).toBe(before + 1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
