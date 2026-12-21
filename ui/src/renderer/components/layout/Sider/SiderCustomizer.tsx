/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo } from 'react';
import { Button, Modal, Switch } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { configService } from '@/common/config/configService';
import {
  normalizeSiderPreference,
  resolveSiderLayout,
  type SiderCustomizationPreference,
} from '@/common/config/siderCustomization';

interface SiderCustomizerProps {
  visible: boolean;
  onClose: () => void;
  preference: SiderCustomizationPreference | undefined;
}

/**
 * Shared controls for showing/hiding primary sidebar entries and changing
 * their order. Persists through configService (system.siderCustomization) and
 * updates the rail optimistically through the same store subscription.
 */
export const SiderCustomizerControls: React.FC<{ preference: SiderCustomizationPreference | undefined }> = ({ preference }) => {
  const { t } = useTranslation();
  const layout = useMemo(() => resolveSiderLayout(preference), [preference]);

  const commit = async (next: SiderCustomizationPreference) => {
    const previous = preference;
    configService.setLocal('system.siderCustomization', next);
    try {
      await configService.set('system.siderCustomization', next);
    } catch {
      configService.setLocal('system.siderCustomization', previous);
    }
  };

  const toggleVisible = (id: string, visibleNext: boolean) => {
    const hidden = new Set(normalizeSiderPreference(preference).hidden ?? []);
    if (visibleNext) hidden.delete(id);
    else hidden.add(id);
    void commit({ order: layout.map((item) => item.id), hidden: [...hidden] });
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= layout.length) return;
    const order = layout.map((item) => item.id);
    [order[index], order[target]] = [order[target], order[index]];
    void commit({ ...normalizeSiderPreference(preference), order });
  };

  const reset = () => void commit({});

  return (
    <>
      <div className='text-12px text-t-secondary mb-8px'>{t('common.sidebar.customizeHint')}</div>
      <div className='flex flex-col gap-4px'>
        {layout.map((item, index) => (
          <div key={item.id} className='flex items-center gap-8px'>
            <Switch
              size='small'
              checked={item.visible}
              aria-label={`${t('common.sidebar.visible')} ${item.id}`}
              onChange={(checked) => toggleVisible(item.id, checked)}
            />
            <span className='flex-1 text-13px truncate'>{t(item.labelKey)}</span>
            <Button
              size='mini'
              disabled={index === 0}
              aria-label={`${t('common.sidebar.moveUp')} ${item.id}`}
              onClick={() => move(index, -1)}
            >
              ↑
            </Button>
            <Button
              size='mini'
              disabled={index === layout.length - 1}
              aria-label={`${t('common.sidebar.moveDown')} ${item.id}`}
              onClick={() => move(index, 1)}
            >
              ↓
            </Button>
          </div>
        ))}
      </div>
      <div className='mt-8px'>
        <Button type='secondary' size='mini' onClick={reset}>
          {t('common.sidebar.reset')}
        </Button>
      </div>
    </>
  );
};

const SiderCustomizer: React.FC<SiderCustomizerProps> = ({ visible, onClose, preference }) => {
  const { t } = useTranslation();
  return (
    <Modal visible={visible} title={t('common.sidebar.customize')} onCancel={onClose} footer={null} style={{ width: 420 }}>
      <SiderCustomizerControls preference={preference} />
    </Modal>
  );
};

export default SiderCustomizer;
