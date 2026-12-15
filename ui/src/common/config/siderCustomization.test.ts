import { describe, expect, test } from 'bun:test';
import {
  normalizeSiderPreference,
  resolveSiderLayout,
  SIDER_CUSTOMIZATION_ITEMS,
} from './siderCustomization';

describe('sider customization', () => {
  test('no preference keeps the default order and visibility', () => {
    const layout = resolveSiderLayout(undefined);
    expect(layout.map((item) => item.id)).toEqual(SIDER_CUSTOMIZATION_ITEMS.map((item) => item.id));
    expect(layout.every((item) => item.visible)).toBe(true);
  });

  test('hidden ids are excluded from visible while order is honored', () => {
    const layout = resolveSiderLayout({ order: ['apps', 'conversation', 'nomi'], hidden: ['apps', 'knowledge'] });
    expect(layout.map((item) => item.id).slice(0, 2)).toEqual(['apps', 'conversation']);
    expect(layout.find((item) => item.id === 'apps')?.visible).toBe(false);
    expect(layout.find((item) => item.id === 'knowledge')?.visible).toBe(false);
    expect(layout.find((item) => item.id === 'nomi')?.visible).toBe(true);
    // Missing entries are appended after explicitly ordered ones.
    expect(layout.length).toBe(SIDER_CUSTOMIZATION_ITEMS.length);
  });

  test('unknown ids and duplicates are ignored', () => {
    const layout = resolveSiderLayout({ order: ['ghost', 'nomi', 'nomi'], hidden: ['ghost'] });
    expect(layout[0].id).toBe('nomi');
    expect(new Set(layout.map((item) => item.id)).size).toBe(layout.length);
  });

  test('normalize keeps string arrays only', () => {
    expect(normalizeSiderPreference({ order: ['a', 3, null], hidden: 'x' })).toEqual({ order: ['a'] });
    expect(normalizeSiderPreference(null)).toEqual({});
  });
});
