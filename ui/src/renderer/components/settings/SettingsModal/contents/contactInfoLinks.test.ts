/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import zhSettings from '@/renderer/services/i18n/locales/zh-CN/settings.json';

const readSource = (url: URL) => readFileSync(url, 'utf8');

describe('public contact links', () => {
  test('keeps About and Contact surfaces wired to current public channels', () => {
    const aboutSource = readSource(new URL('./AboutModalContent.tsx', import.meta.url));
    const contactSource = readSource(new URL('./FeedbackReportModal.tsx', import.meta.url));
    const combined = `${aboutSource}\n${contactSource}`;

    for (const target of [
      'https://github.com/lh12080079-wq/nomifun-desktop',
      'https://github.com/lh12080079-wq/nomifun-desktop/issues',
      'https://github.com/lh12080079-wq/nomifun-desktop/releases',
    ]) {
      expect(combined.includes(target)).toBe(true);
    }

    expect(combined.includes('https://www.nomifun.com')).toBe(false);
    expect(combined.includes('github.com/nomifun/nomifun-tauri')).toBe(false);
    expect(combined.includes('mailto:')).toBe(false);
    expect(aboutSource.includes('NOMIFUN_PUBLIC_LINKS.email')).toBe(false);
    expect(aboutSource.includes('ABOUT_LINK_TARGET')).toBe(false);
    expect(aboutSource.includes('settings.aboutUpstreamNotice')).toBe(true);
  });

  test('keeps the fork download link visible beside update checks and keeps the upstream license notice', () => {
    const aboutSource = readSource(new URL('./AboutModalContent.tsx', import.meta.url));
    const contactSource = readSource(new URL('./FeedbackReportModal.tsx', import.meta.url));
    const updateModalSource = readSource(new URL('../../UpdateModal.tsx', import.meta.url));

    expect(contactSource.includes("download: 'https://github.com/lh12080079-wq/nomifun-desktop/releases/latest'")).toBe(true);
    expect(contactSource.includes('Apache-2.0')).toBe(true);
    expect(contactSource.includes('基于上游 NomiFun')).toBe(true);
    expect(zhSettings.aboutUpstreamNotice.includes('https://github.com/nomifun/nomifun-desktop')).toBe(true);
    expect(zhSettings.aboutUpstreamNotice.includes('Apache-2.0')).toBe(true);
    expect(aboutSource.includes('NOMIFUN_PUBLIC_LINKS.download')).toBe(true);
    expect(aboutSource.includes('settings.officialDownload')).toBe(true);
    expect(updateModalSource.includes('settings.officialDownload')).toBe(true);
  });

  test('keeps the Contact modal visually quiet instead of rendering chunky cards', () => {
    const contactSource = readSource(new URL('./FeedbackReportModal.tsx', import.meta.url));

    expect(contactSource.includes("import CopyIconButton from '@/renderer/components/base/CopyIconButton'")).toBe(true);
    expect(contactSource.includes("<Info theme='outline' size='28' />")).toBe(false);
    expect(contactSource.includes("bg-fill-2 px-12px py-10px")).toBe(false);
    expect(contactSource.includes('>↗<')).toBe(false);
  });

});
