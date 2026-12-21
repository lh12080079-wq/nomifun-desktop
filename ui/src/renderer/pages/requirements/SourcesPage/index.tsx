/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Input, Select, Switch } from '@arco-design/web-react';
import { DatabaseConfig, Delete, Edit, Plug, Plus } from '@icon-park/react';
import {
  isValidAuthEnv,
  newGenericId,
  validateGenericEndpoint,
  type GenericAuth,
  type GenericSourceConfig,
  type GenericSourceKind,
} from '@/common/genericConfig';
import { useConfig } from '@/renderer/hooks/config/useConfig';
import SourceCard from './SourceCard';

/**
 * SourcesPage — the requirements「数据源 / Data Sources」section.
 *
 * The local requirements DB is the built-in active source. Every other source
 * is generic user configuration (kind + endpoint + credential reference +
 * sync mode) stored in the `requirements.sources.generic` client preference;
 * there is no vendor preset/reserved card. The previous placeholder cards
 * held no persisted configuration, so removing them loses no data.
 */
const GRID_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))',
  gap: '14px',
};

const KINDS: GenericSourceKind[] = ['http-api', 'database', 'file', 'mcp-http'];
const AUTHS: GenericAuth[] = ['none', 'bearer-env', 'api-key-env'];

type Draft = Omit<GenericSourceConfig, 'id'> & { id?: string };
const emptyDraft = (): Draft => ({
  name: '', kind: 'http-api', endpoint: '', auth: 'none', authEnv: '', authHeader: '', sync: 'manual', enabled: true,
});

const SourcesPage: React.FC = () => {
  const { t } = useTranslation();
  const [sources, setSources] = useConfig('requirements.sources.generic');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const list = sources ?? [];

  const saveDraft = async () => {
    if (!draft) return;
    if (!draft.name.trim()) return setFormError(t('requirements.source.validation.name'));
    const endpointError = validateGenericEndpoint(draft.kind, draft.endpoint);
    if (endpointError) return setFormError(t(`requirements.source.validation.${endpointError}`));
    if (draft.auth !== 'none' && (!draft.authEnv?.trim() || !isValidAuthEnv(draft.authEnv))) {
      return setFormError(t('requirements.source.validation.authEnv'));
    }
    const record: GenericSourceConfig = {
      id: draft.id ?? newGenericId('source'),
      name: draft.name.trim(),
      kind: draft.kind,
      endpoint: draft.endpoint.trim(),
      auth: draft.auth,
      authEnv: draft.auth === 'none' ? undefined : draft.authEnv?.trim(),
      authHeader: draft.auth === 'api-key-env' ? draft.authHeader?.trim() || undefined : undefined,
      sync: draft.sync,
      enabled: draft.enabled,
    };
    await setSources(draft.id ? list.map((source) => (source.id === draft.id ? record : source)) : [...list, record]);
    setDraft(null);
    setFormError(null);
  };

  return (
    <div className='flex flex-col gap-32px'>
      <div className='flex flex-col gap-14px'>
        <div className='text-13px font-600 leading-18px text-t-secondary uppercase tracking-wide'>
          {t('requirements.source.connectedTitle')}
        </div>
        <div style={GRID_STYLE}>
          <SourceCard
            icon={<DatabaseConfig theme='outline' size={20} strokeWidth={3} />}
            name={t('requirements.source.local.name')}
            description={t('requirements.source.local.desc')}
            status='active'
          />
        </div>
      </div>

      <div className='flex flex-col gap-14px'>
        <div className='flex items-center gap-12px'>
          <div className='flex-1 text-13px font-600 leading-18px text-t-secondary uppercase tracking-wide'>
            {t('requirements.source.genericTitle')}
          </div>
          <Button type='primary' size='small' icon={<Plus size={14} />} onClick={() => setDraft(emptyDraft())}>
            {t('requirements.source.add')}
          </Button>
        </div>
        <p className='m-0 text-12px leading-20px text-t-tertiary'>{t('requirements.source.genericHint')}</p>

        {draft && (
          <div className='flex flex-col gap-12px rounded-16px border border-solid border-[var(--color-border-2)] bg-[var(--color-bg-2)] p-16px' data-testid='source-form'>
            <h3 className='m-0 text-14px font-600'>{t(draft.id ? 'requirements.source.edit' : 'requirements.source.add')}</h3>
            <label className='text-12px'>{t('requirements.source.name')}
              <Input value={draft.name} placeholder={t('requirements.source.namePlaceholder')} onChange={(name) => setDraft({ ...draft, name })} />
            </label>
            <label className='text-12px'>{t('requirements.source.kind')}
              <Select value={draft.kind} style={{ width: '100%' }} onChange={(kind: GenericSourceKind) => setDraft({ ...draft, kind })}>
                {KINDS.map((kind) => <Select.Option key={kind} value={kind}>{t(`requirements.source.kinds.${kind}`)}</Select.Option>)}
              </Select>
            </label>
            <label className='text-12px'>{t('requirements.source.endpoint')}
              <Input value={draft.endpoint} placeholder={t(`requirements.source.endpointPlaceholder.${draft.kind}`)} onChange={(endpoint) => setDraft({ ...draft, endpoint })} />
            </label>
            <label className='text-12px'>{t('requirements.source.auth')}
              <Select value={draft.auth} style={{ width: '100%' }} onChange={(auth: GenericAuth) => setDraft({ ...draft, auth })}>
                {AUTHS.map((auth) => <Select.Option key={auth} value={auth}>{t(`requirements.source.authKinds.${auth}`)}</Select.Option>)}
              </Select>
            </label>
            {draft.auth !== 'none' && <>
              <label className='text-12px'>{t('requirements.source.authEnv')}
                <Input value={draft.authEnv} placeholder='MY_SOURCE_TOKEN' onChange={(authEnv) => setDraft({ ...draft, authEnv })} />
                <span className='text-t-tertiary'>{t('requirements.source.authEnvHint')}</span>
              </label>
              {draft.auth === 'api-key-env' && <label className='text-12px'>{t('requirements.source.authHeader')}
                <Input value={draft.authHeader} placeholder='X-Api-Key' onChange={(authHeader) => setDraft({ ...draft, authHeader })} />
              </label>}
            </>}
            <label className='text-12px'>{t('requirements.source.sync')}
              <Select value={draft.sync} style={{ width: '100%' }} onChange={(sync: GenericSourceConfig['sync']) => setDraft({ ...draft, sync })}>
                {(['manual', 'periodic'] as const).map((sync) => <Select.Option key={sync} value={sync}>{t(`requirements.source.syncKinds.${sync}`)}</Select.Option>)}
              </Select>
            </label>
            {formError && <p className='m-0 text-12px' role='alert' style={{ color: 'var(--color-danger-6, #f53f3f)' }}>{formError}</p>}
            <div className='flex gap-8px'>
              <Button type='primary' size='small' onClick={() => void saveDraft()}>{t('requirements.source.save')}</Button>
              <Button size='small' onClick={() => setDraft(null)}>{t('requirements.source.cancel')}</Button>
            </div>
          </div>
        )}

        {list.length === 0 && !draft ? (
          <p className='m-0 text-12px leading-20px text-t-tertiary'>{t('requirements.source.emptyHint')}</p>
        ) : (
          <div style={GRID_STYLE}>
            {list.map((source) => (
              <SourceCard
                key={source.id}
                icon={<Plug theme='outline' size={20} strokeWidth={3} />}
                name={source.name}
                description={`${t(`requirements.source.kinds.${source.kind}`)} · ${source.endpoint} · ${t(`requirements.source.syncKinds.${source.sync}`)}`}
                status={source.enabled ? 'enabled' : 'disabled'}
                footer={(
                  <div className='flex items-center gap-8px'>
                    <Switch size='small' checked={source.enabled} onChange={(enabled) => void setSources(list.map((item) => (item.id === source.id ? { ...item, enabled } : item)))} />
                    <span className='flex-1 text-12px'>{t('requirements.source.enabled')}</span>
                    <Button size='mini' icon={<Edit size={13} />} onClick={() => setDraft({ ...source })}>{t('requirements.source.edit')}</Button>
                    <Button size='mini' status='danger' icon={<Delete size={13} />} onClick={() => void setSources(list.filter((item) => item.id !== source.id))}>{t('requirements.source.delete')}</Button>
                  </div>
                )}
              />
            ))}
          </div>
        )}
      </div>

      <p className='m-0 text-12px leading-20px text-t-tertiary'>{t('requirements.source.note')}</p>
    </div>
  );
};

export default SourcesPage;
