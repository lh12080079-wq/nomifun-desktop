import { Button, Select, Spin } from '@arco-design/web-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { attachedChromeClient, type AttachedChromeClient, type AttachedChromeSnapshot } from './attachedChromeClient';
import styles from './AgentResourcePicker.module.css';

type Props = {
  value?: string;
  onChange: (resourceId: 'managed-browser' | 'attached-chrome') => void;
  onReadinessChange: (ready: boolean) => void;
  disabled?: boolean;
  client?: AttachedChromeClient;
};

/**
 * Per-session browser resource choice only. The Chrome remote-debugging
 * connection itself (portable install dir, debug port, independent
 * user-data-dir, test/connect) is configured once in
 * Settings -> Capability & permissions -> Browser Use.
 */
export default function BrowserResourceField({ value = 'managed-browser', onChange, onReadinessChange, disabled = false, client = attachedChromeClient }: Props) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<AttachedChromeSnapshot | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const showStatus = value === 'attached-chrome' || configurationOpen;
  const generation = useRef(0);
  const connected = snapshot?.state === 'connected';
  const ready = value === 'managed-browser' ? true : !pending && connected && !error;

  useEffect(() => { onReadinessChange(ready); }, [onReadinessChange, ready]);

  const refresh = async () => {
    const current = ++generation.current;
    setPending(true);
    setError(false);
    try {
      const next = await client.snapshot();
      if (generation.current === current) setSnapshot(next);
    } catch {
      if (generation.current === current) setError(true);
    } finally {
      if (generation.current === current) setPending(false);
    }
  };

  useEffect(() => {
    if (!showStatus) {
      setPending(false);
      setError(false);
      return;
    }
    void refresh();
    return () => { generation.current += 1; };
    // refresh is intentionally re-run only when the status row appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, showStatus]);

  return <div className={styles.field}>
    <span className={styles.fieldLabel}>{t('agentSettings.resources.kinds.browser')}</span>
    <div className={styles.fieldControl}>
      <Select value={value} disabled={disabled || pending}
        aria-label={t('agentSettings.resources.selectAria', { resource: t('agentSettings.resources.kinds.browser') })}
        onVisibleChange={(visible) => { if (visible) setConfigurationOpen(true); }}
        onSelect={(next) => {
          if (next === 'managed-browser' || next === 'attached-chrome' && connected) setConfigurationOpen(false);
        }}
        onChange={(next: string) => {
          if (next === 'managed-browser' || next === 'attached-chrome' && connected) {
            onChange(next);
            setConfigurationOpen(false);
          }
        }}>
        <Select.Option value='managed-browser'>{t('agentSettings.resources.browser.managed')}</Select.Option>
        <Select.Option value='attached-chrome' disabled={!connected}>{t('agentSettings.resources.browser.attached')}</Select.Option>
      </Select>
    </div>
    {showStatus && <>
      <span className={styles.fieldHint}>{t('agentSettings.resources.browser.scope')}</span>
      <div className={styles.fieldControl}>
        <span className={`${styles.fieldHint} ${error ? styles.fieldError : ''}`} role='status'>
          {pending ? <Spin size={10} /> : error ? t('agentSettings.resources.browser.failed') : t(`agentSettings.resources.browser.states.${snapshot?.state ?? 'disconnected'}`)}
        </span>
        <Button size='mini' disabled={disabled || pending} onClick={() => void refresh()}>{t('agentSettings.resources.browser.refresh')}</Button>
      </div>
      {!connected && !pending && <span className={styles.fieldHint}>{t('agentSettings.resources.browser.setup')}</span>}
      {value === 'attached-chrome' && !connected && !pending && <span className={`${styles.fieldHint} ${styles.fieldError}`}>{t('agentSettings.resources.browser.selectedUnavailable')}</span>}
    </>}
  </div>;
}
