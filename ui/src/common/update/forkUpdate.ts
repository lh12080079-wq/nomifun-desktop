/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UpdateCheckResult, UpdateReleaseInfo } from './updateTypes';
import { DESKTOP_RELEASES_API, DESKTOP_RELEASES_PAGE } from './releaseSource';

/**
 * Update check for the 忆乂 fork (lh12080079-wq/nomifun-desktop).
 *
 * The upstream Tauri updater requires a minisign-signed `latest.json` and the
 * fork has no signing private key, so the fork checks the public GitHub
 * releases API instead and hands the user the release/asset download link.
 * Any network/API/parsing failure degrades silently to "no update" — the
 * caller never shows an error dialog for a failed check.
 */

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC_RE = /^\d+$/;

export function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, pre };
}

function comparePreIdentifier(a: string, b: string): number {
  const aNumeric = NUMERIC_RE.test(a);
  const bNumeric = NUMERIC_RE.test(b);
  if (aNumeric && bNumeric) {
    const left = BigInt(a);
    const right = BigInt(b);
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareParsedVersions(left: ParsedVersion, right: ParsedVersion): number {
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;

  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;

  const length = Math.max(left.pre.length, right.pre.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.pre[index];
    const b = right.pre[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const order = comparePreIdentifier(a, b);
    if (order !== 0) return order;
  }
  return 0;
}

/** Compare two SemVer-like display versions; null when either cannot be parsed. */
export function compareVersions(leftRaw: string, rightRaw: string): number | null {
  const left = parseVersion(leftRaw);
  const right = parseVersion(rightRaw);
  if (!left || !right) return null;
  return compareParsedVersions(left, right);
}

function forkLineage(version: ParsedVersion): { prefix: string; number: string } | null {
  if (version.pre.length < 2) return null;
  const number = version.pre[version.pre.length - 1];
  if (!NUMERIC_RE.test(number)) return null;
  return { prefix: version.pre.slice(0, -1).join('.'), number };
}

/**
 * Whether `candidate` is a newer release for `current`.
 *
 * Fork builds use a numeric prerelease suffix (`0.8.22-yiyi-no.5` > `...no.4`).
 * When `current` is on such a lineage, releases outside the same base version
 * and prerelease prefix are ignored so an upstream `v0.8.24` release in the
 * fork repository can never replace a fork build.
 */
export function isNewerForkVersion(currentRaw: string, candidateRaw: string): boolean {
  const current = parseVersion(currentRaw);
  const candidate = parseVersion(candidateRaw);
  if (!current || !candidate) return false;
  const currentLineage = forkLineage(current);
  if (currentLineage) {
    if (
      current.major !== candidate.major ||
      current.minor !== candidate.minor ||
      current.patch !== candidate.patch
    ) {
      return false;
    }
    const candidateLineage = forkLineage(candidate);
    if (!candidateLineage || candidateLineage.prefix !== currentLineage.prefix) return false;
  }
  return compareParsedVersions(candidate, current) > 0;
}

interface GitHubAssetJson {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
}

interface GitHubReleaseJson {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  prerelease?: unknown;
  draft?: unknown;
  assets?: unknown;
}

interface PickableAsset {
  name: string;
  url: string;
  size?: number;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function detectOs(explicit?: string): string {
  if (explicit) return explicit;
  if (typeof window !== 'undefined') {
    const injected = (window as Window & { __os?: unknown }).__os;
    if (typeof injected === 'string' && injected.length > 0) return injected;
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/mac/i.test(ua)) return 'darwin';
  if (/linux/i.test(ua)) return 'linux';
  return 'win32';
}

function pickDownloadAsset(assets: GitHubAssetJson[], os?: string): PickableAsset | undefined {
  const candidates = assets
    .map((asset) => {
      const name = stringField(asset.name);
      const url = stringField(asset.browser_download_url);
      if (!name || !url) return null;
      return {
        name,
        url,
        ...(typeof asset.size === 'number' ? { size: asset.size } : {}),
      };
    })
    .filter((asset): asset is PickableAsset => asset !== null)
    .filter((asset) => {
      const lower = asset.name.toLowerCase();
      return !lower.endsWith('.sig') && !lower.endsWith('.release-lock.json');
    });

  const platform = detectOs(os);
  const extensions =
    platform === 'darwin'
      ? ['.dmg']
      : platform === 'linux'
        ? ['.appimage', '.deb', '.rpm']
        : ['.exe', '.msi'];
  return (
    candidates.find((asset) => extensions.some((ext) => asset.name.toLowerCase().endsWith(ext))) ??
    candidates[0]
  );
}

function noUpdate(currentVersion: string): UpdateCheckResult {
  return { currentVersion, updateAvailable: false };
}

export interface ForkUpdateCheckOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  os?: string;
}

export async function checkForkUpdate(
  currentVersion: string,
  options: ForkUpdateCheckOptions = {}
): Promise<UpdateCheckResult> {
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!fetchImpl) return noUpdate(currentVersion);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const response = await fetchImpl(DESKTOP_RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      console.warn(`Fork update check failed with HTTP ${response.status}; skipping update prompt.`);
      return noUpdate(currentVersion);
    }
    const release = (await response.json()) as GitHubReleaseJson;
    if (!release || typeof release !== 'object') return noUpdate(currentVersion);
    if (release.draft === true) return noUpdate(currentVersion);

    const tagName = stringField(release.tag_name);
    if (!tagName || !isNewerForkVersion(currentVersion, tagName)) {
      return noUpdate(currentVersion);
    }

    const htmlUrl = stringField(release.html_url) ?? DESKTOP_RELEASES_PAGE;
    const assets = Array.isArray(release.assets)
      ? release.assets.filter((asset): asset is GitHubAssetJson => Boolean(asset) && typeof asset === 'object')
      : [];
    const asset = pickDownloadAsset(assets, options.os);
    const latest: UpdateReleaseInfo = {
      tagName,
      version: tagName.replace(/^v/i, ''),
      name: stringField(release.name),
      body: stringField(release.body),
      htmlUrl,
      publishedAt: stringField(release.published_at),
      prerelease: release.prerelease === true,
      draft: false,
      downloadUrl: asset?.url ?? htmlUrl,
      assetName: asset?.name,
    };
    return { currentVersion, updateAvailable: true, latest };
  } catch (error) {
    // Network timeout, rate limit, malformed JSON and offline modes all degrade
    // to the neutral "no update" result; never surface a check-failure popup.
    console.warn('Fork update check failed; skipping update prompt:', error);
    return noUpdate(currentVersion);
  } finally {
    clearTimeout(timeout);
  }
}

interface SharedForkCheck {
  currentVersion: string;
  promise: Promise<UpdateCheckResult>;
}

let sharedCheck: SharedForkCheck | null = null;

/** Share the check started by autoUpdate.check with the following update.check. */
export function checkForkUpdateShared(currentVersion: string, force = false): Promise<UpdateCheckResult> {
  if (!force && sharedCheck?.currentVersion === currentVersion) return sharedCheck.promise;
  const promise = checkForkUpdate(currentVersion);
  sharedCheck = { currentVersion, promise };
  return promise;
}

export function resetForkUpdateSharedForTests(): void {
  sharedCheck = null;
}
