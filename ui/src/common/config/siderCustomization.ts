/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * User-customizable sidebar layout: visibility and order of the primary
 * navigation entries. Stored in `client_preferences` under
 * `system.siderCustomization` ({ order: string[]; hidden: string[] }).
 */

export interface SiderCustomizationPreference {
  order?: string[];
  hidden?: string[];
}

export interface SiderCustomizationItem {
  id: string;
  /** i18n key under `common.*` for the label. */
  labelKey: string;
  /** i18n key under `common.siderSection.*` for the group header. */
  groupKey: string;
}

/** Default order, grouped the way the rail renders them out of the box. */
export const SIDER_CUSTOMIZATION_ITEMS: readonly SiderCustomizationItem[] = [
  { id: 'conversation', labelKey: 'common.sidebar.conversation', groupKey: 'common.siderSection.common' },
  { id: 'agent', labelKey: 'common.sidebar.agent', groupKey: 'common.siderSection.common' },
  { id: 'nomi', labelKey: 'common.sidebar.nomi', groupKey: 'common.siderSection.common' },
  { id: 'canvases', labelKey: 'creativeStudio.navigation.canvases', groupKey: 'common.siderSection.common' },
  { id: 'knowledge', labelKey: 'common.sidebar.knowledge', groupKey: 'common.siderSection.data' },
  { id: 'resources', labelKey: 'common.sidebar.resources', groupKey: 'common.siderSection.data' },
  { id: 'prompts', labelKey: 'creativeStudio.navigation.prompts', groupKey: 'common.siderSection.data' },
  { id: 'scheduled', labelKey: 'common.sidebar.scheduled', groupKey: 'common.siderSection.automation' },
  { id: 'requirements', labelKey: 'common.sidebar.requirements', groupKey: 'common.siderSection.automation' },
  { id: 'enhanced', labelKey: 'common.sidebar.enhanced', groupKey: 'common.siderSection.tools' },
  { id: 'apps', labelKey: 'common.sidebar.apps', groupKey: 'common.siderSection.services' },
  { id: 'customerService', labelKey: 'common.sidebar.customerService', groupKey: 'common.siderSection.services' },
];

export interface ResolvedSiderEntry extends SiderCustomizationItem {
  visible: boolean;
}

/**
 * Apply persisted order/visibility to the known entries. Unknown stored ids are
 * ignored; new entries added in a later release are appended in their default
 * position instead of disappearing. A missing preference keeps defaults.
 */
export function resolveSiderLayout(
  preference: SiderCustomizationPreference | undefined,
  items: readonly SiderCustomizationItem[] = SIDER_CUSTOMIZATION_ITEMS
): ResolvedSiderEntry[] {
  const known = new Map(items.map((item) => [item.id, item]));
  const hidden = new Set(
    (preference?.hidden ?? []).filter((id): id is string => typeof id === 'string' && known.has(id))
  );
  const ordered: SiderCustomizationItem[] = [];
  const seen = new Set<string>();
  for (const id of preference?.order ?? []) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    const item = known.get(id);
    if (!item) continue;
    seen.add(id);
    ordered.push(item);
  }
  for (const item of items) {
    if (!seen.has(item.id)) ordered.push(item);
  }
  return ordered.map((item) => ({ ...item, visible: !hidden.has(item.id) }));
}

/** Persisted shape from config, normalized to plain arrays for safe writes. */
export function normalizeSiderPreference(value: unknown): SiderCustomizationPreference {
  if (!value || typeof value !== 'object') return {};
  const raw = value as { order?: unknown; hidden?: unknown };
  const strings = (input: unknown): string[] | undefined =>
    Array.isArray(input) ? input.filter((entry): entry is string => typeof entry === 'string') : undefined;
  const order = strings(raw.order);
  const hidden = strings(raw.hidden);
  return {
    ...(order ? { order } : {}),
    ...(hidden ? { hidden } : {}),
  };
}
