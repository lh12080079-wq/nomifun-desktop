/**
 * Connector management surface — generic third-party connections live here
 * instead of as standalone product entries. There is no vendor preset: each
 * connector is user configuration (kind + endpoint + credential reference).
 * The retired Feishu preset migrates once into a generic entry (see
 * migrateLegacyFeishuConnector); its legacy connection dialog stays reachable
 * from that entry, and the backend Feishu crate / knowledge data are untouched.
 */
import { configService } from '@/common/config/configService';
import {
  isValidAuthEnv,
  migrateLegacyFeishuConnector,
  newGenericId,
  validateGenericEndpoint,
  type GenericAuth,
  type GenericConnectorConfig,
  type GenericConnectorKind,
} from '@/common/genericConfig';
import { useConfig } from '@/renderer/hooks/config/useConfig';
import { ConnectionDialog } from '@/renderer/pages/feishuConnector/ConnectionDialog';
import { AuthorizationPanel, FeishuBadge, FeishuButton, FeishuDialog } from '@/renderer/pages/feishuConnector/dialogs';
import { useFeishuConnection } from '@/renderer/pages/feishuConnector/useFeishuConnection';
import '@/renderer/pages/feishuConnector/styles.css';
import { Button, Input, Select, Switch } from '@arco-design/web-react';
import { Delete, DocSearch, Edit, Plus, Right, Setting } from '@icon-park/react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

const KINDS: GenericConnectorKind[] = ['mcp-http', 'http-api', 'cli'];
const AUTHS: GenericAuth[] = ['none', 'bearer-env', 'api-key-env'];

type Draft = Omit<GenericConnectorConfig, 'id' | 'migratedFrom' | 'legacyConnectionId'> & { id?: string };

const emptyDraft = (): Draft => ({ name: '', kind: 'mcp-http', endpoint: '', auth: 'none', authEnv: '', authHeader: '', providedSkills: [], enabled: true });

export default function ConnectorsPanel() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [connectors, setConnectors] = useConfig('connectors.generic');
  const connection = useFeishuConnection({ onNeedSettings: () => setLegacyDialog(true) });
  const { hub, busy, actionError, setActionError, authVisible, startAuth, closeAuth, signedOut, errorPanel, authorization } = connection;
  const [legacyDialog, setLegacyDialog] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [skillsText, setSkillsText] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const migrationStarted = useRef(false);
  const status = hub.status;
  const list = connectors ?? [];
  const legacy = list.find((connector) => connector.migratedFrom === 'feishu');
  const legacyReady = status?.phase === 'ready' && status.runtime.phase === 'ready';

  // One-time migration of the retired preset. Wait for the config cache so a
  // not-yet-loaded list is never mistaken for "never configured".
  useEffect(() => {
    if (migrationStarted.current || connectors !== undefined || !status) return;
    migrationStarted.current = true;
    void (async () => {
      await configService.whenReady();
      if (!configService.isInitialized()) return;
      const migrated = migrateLegacyFeishuConnector(
        configService.get('connectors.generic'),
        status,
        t('settings.connectors.migratedName')
      );
      if (migrated) await setConnectors(migrated);
    })();
  }, [connectors, setConnectors, status, t]);

  const openDraft = (connector?: GenericConnectorConfig) => {
    setDraft(connector ? { ...connector } : emptyDraft());
    setSkillsText((connector?.providedSkills ?? []).join(', '));
  };

  const saveDraft = async () => {
    if (!draft) return;
    if (!draft.name.trim()) return setFormError(t('settings.connectors.validation.name'));
    const endpointError = validateGenericEndpoint(draft.kind, draft.endpoint);
    if (endpointError) return setFormError(t(`settings.connectors.validation.${endpointError}`));
    if (draft.auth !== 'none' && (!draft.authEnv?.trim() || !isValidAuthEnv(draft.authEnv))) {
      return setFormError(t('settings.connectors.validation.authEnv'));
    }
    const existing = draft.id ? list.find((connector) => connector.id === draft.id) : undefined;
    const record: GenericConnectorConfig = {
      ...existing,
      id: draft.id ?? newGenericId('connector'),
      name: draft.name.trim(),
      kind: draft.kind,
      endpoint: draft.endpoint.trim(),
      auth: draft.auth,
      authEnv: draft.auth === 'none' ? undefined : draft.authEnv?.trim(),
      authHeader: draft.auth === 'api-key-env' ? draft.authHeader?.trim() || undefined : undefined,
      providedSkills: skillsText.split(',').map((skill) => skill.trim()).filter(Boolean),
      enabled: draft.enabled,
    };
    await setConnectors(draft.id ? list.map((connector) => (connector.id === draft.id ? record : connector)) : [...list, record]);
    setDraft(null);
    setFormError(null);
  };

  const remove = async (id: string) => {
    await setConnectors(list.filter((connector) => connector.id !== id));
    if (draft?.id === id) setDraft(null);
  };

  const toggle = async (connector: GenericConnectorConfig, enabled: boolean) => {
    await setConnectors(list.map((item) => (item.id === connector.id ? { ...item, enabled } : item)));
  };

  return <div className='connectors-panel'>
    <div className='connectors-panel__body' inert={!!legacyDialog || authVisible}>
      {errorPanel(actionError)}
      <div className='connector-card__actions' style={{ marginBottom: 12 }}>
        <p className='feishu-muted feishu-small' style={{ flex: 1, margin: 0 }}>{t('settings.connectors.genericHint')}</p>
        <Button type='primary' size='small' icon={<Plus size={14} />} onClick={() => openDraft()}>{t('settings.connectors.add')}</Button>
      </div>

      {draft && <article className='connector-card' data-testid='connector-form' style={{ marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>{t(draft.id ? 'settings.connectors.edit' : 'settings.connectors.add')}</h3>
        <label className='feishu-small'>{t('settings.connectors.name')}
          <Input value={draft.name} placeholder={t('settings.connectors.namePlaceholder')} onChange={(name) => setDraft({ ...draft, name })} />
        </label>
        <label className='feishu-small'>{t('settings.connectors.kind')}
          <Select value={draft.kind} style={{ width: '100%' }} onChange={(kind: GenericConnectorKind) => setDraft({ ...draft, kind })}>
            {KINDS.map((kind) => <Select.Option key={kind} value={kind}>{t(`settings.connectors.kinds.${kind}`)}</Select.Option>)}
          </Select>
        </label>
        <label className='feishu-small'>{t('settings.connectors.endpoint')}
          <Input value={draft.endpoint} placeholder={t(`settings.connectors.endpointPlaceholder.${draft.kind}`)} onChange={(endpoint) => setDraft({ ...draft, endpoint })} />
        </label>
        <label className='feishu-small'>{t('settings.connectors.auth')}
          <Select value={draft.auth} style={{ width: '100%' }} onChange={(auth: GenericAuth) => setDraft({ ...draft, auth })}>
            {AUTHS.map((auth) => <Select.Option key={auth} value={auth}>{t(`settings.connectors.authKinds.${auth}`)}</Select.Option>)}
          </Select>
        </label>
        {draft.auth !== 'none' && <>
          <label className='feishu-small'>{t('settings.connectors.authEnv')}
            <Input value={draft.authEnv} placeholder='MY_CONNECTOR_TOKEN' onChange={(authEnv) => setDraft({ ...draft, authEnv })} />
            <span className='feishu-muted'>{t('settings.connectors.authEnvHint')}</span>
          </label>
          {draft.auth === 'api-key-env' && <label className='feishu-small'>{t('settings.connectors.authHeader')}
            <Input value={draft.authHeader} placeholder='X-Api-Key' onChange={(authHeader) => setDraft({ ...draft, authHeader })} />
          </label>}
        </>}
        <label className='feishu-small'>{t('settings.connectors.providedSkills')}
          <Input value={skillsText} placeholder='skill-a, skill-b' onChange={setSkillsText} />
          <span className='feishu-muted'>{t('settings.connectors.providedSkillsHint')}</span>
        </label>
        {formError && <p className='feishu-small' role='alert' style={{ margin: 0, color: 'var(--color-danger-6, #f53f3f)' }}>{formError}</p>}
        <div className='connector-card__actions'>
          <Button type='primary' size='small' onClick={() => void saveDraft()}>{t('settings.connectors.save')}</Button>
          <Button size='small' onClick={() => setDraft(null)}>{t('settings.connectors.cancel')}</Button>
        </div>
      </article>}

      {connectors !== undefined && list.length === 0 && !draft && <article className='connector-card'>
        <h3 style={{ margin: 0 }}>{t('settings.connectors.empty')}</h3>
        <p className='feishu-muted feishu-small' style={{ margin: 0 }}>{t('settings.connectors.emptyHint')}</p>
      </article>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {list.map((connector) => {
          const isLegacy = connector.migratedFrom === 'feishu';
          return <article key={connector.id} className='connector-card' data-testid={`connector-card-${connector.id}`}>
            <header className='connector-card__header'>
              <div className='connector-card__title'>
                <h3>{connector.name}</h3>
                <p className='feishu-muted feishu-small'>{t(`settings.connectors.kinds.${connector.kind}`)} · <code>{connector.endpoint}</code></p>
              </div>
              {isLegacy && <FeishuBadge state='neutral'>{t('settings.connectors.migrated')}</FeishuBadge>}
              <FeishuBadge state={connector.enabled ? (isLegacy && !legacyReady ? 'warning' : 'good') : 'neutral'}>
                {isLegacy && status
                  ? status.runtime.phase !== 'ready' ? t('feishu.runtime.phase.' + status.runtime.phase) : t('settings.connectors.status.' + status.phase)
                  : t(connector.enabled ? 'settings.connectors.status.ready' : 'settings.connectors.status.disabled')}
              </FeishuBadge>
            </header>
            {isLegacy && <p className='feishu-muted feishu-small' style={{ margin: 0 }}>{t('settings.connectors.migratedHint')}</p>}
            {isLegacy && status && <dl className='connector-card__meta feishu-small'>
              <div><dt>{t('feishu.account.currentAccount')}</dt><dd>{status.actor?.name || '—'}</dd></div>
              <div><dt>{t('settings.connectors.connectionName')}</dt><dd>{status.connection.name || connector.name}</dd></div>
            </dl>}
            {(connector.providedSkills?.length || isLegacy) ? <section className='connector-card__capabilities'>
              <h4>{t('settings.connectors.capabilities')}</h4>
              <ul>
                {isLegacy && <li>
                  <button type='button' className='connector-capability' disabled={!legacyReady} onClick={() => navigate('/knowledge/feishu')}>
                    <DocSearch size={16} />
                    <span><strong>{t('knowledge.feishu.title')}</strong><small className='feishu-muted'>{t('settings.connectors.knowledgeHint')}</small></span>
                    <Right size={13} />
                  </button>
                </li>}
                {(connector.providedSkills ?? []).map((skill) => <li key={skill}>
                  <div className='connector-capability connector-capability--static' title={skill}>
                    <Setting size={16} />
                    <span><strong>{skill}</strong><small className='feishu-muted'>{t('settings.connectors.skillHint')}</small></span>
                  </div>
                </li>)}
              </ul>
            </section> : null}
            <footer className='connector-card__actions'>
              <Switch size='small' checked={connector.enabled} onChange={(enabled) => void toggle(connector, enabled)} />
              <span className='feishu-small'>{t('settings.connectors.enabled')}</span>
              <span style={{ flex: 1 }} />
              {isLegacy && <FeishuButton primary={status?.runtime.phase === 'ready'} onClick={() => { setActionError(null); setLegacyDialog(true); }}>{t('settings.connectors.legacySettings')}</FeishuButton>}
              <Button size='small' icon={<Edit size={14} />} onClick={() => openDraft(connector)}>{t('settings.connectors.edit')}</Button>
              <Button size='small' status='danger' icon={<Delete size={14} />} onClick={() => void remove(connector.id)}>{t('settings.connectors.delete')}</Button>
            </footer>
          </article>;
        })}
      </div>
      {legacy && !status && <p className='feishu-muted feishu-small'>{t('feishu.loading')}</p>}
    </div>
    {legacyDialog && status && <ConnectionDialog status={status} authorization={authorization} onStart={startAuth} refresh={hub.refreshStatus} onClose={() => setLegacyDialog(false)} onError={setActionError} onSignedOut={() => { signedOut(); }} />}
    {authVisible && <FeishuDialog title={t('feishu.auth.title')} onClose={closeAuth} busy={busy} footer={<FeishuButton primary disabled={busy} onClick={closeAuth}>{t('feishu.auth.return')}</FeishuButton>}><AuthorizationPanel {...authorization} /></FeishuDialog>}
  </div>;
}
