/**
 * Chrome remote-debugging connection setting — the single home for the
 * attached-Chrome configuration (moved out of the per-session browser
 * resource picker): portable install directory, debug port, independent
 * user-data-dir, test-connection probe, and connect/disconnect.
 *
 * Chrome refuses remote debugging on the default profile, so the profile
 * directory must be independent; blank means an app-managed independent
 * directory. Connecting with an install directory launches that Chrome with
 * the independent profile when nothing is listening on the debug port yet.
 */
import { DEFAULT_CHROME_DEBUG_PORT, type AttachedChromeSettings } from '@/common/genericConfig';
import {
  attachedChromeClient,
  type AttachedChromeClient,
  type AttachedChromeProbe,
  type AttachedChromeSnapshot,
} from '@/renderer/components/agent/attachedChromeClient';
import DirectorySelectionModal from '@/renderer/components/settings/DirectorySelectionModal';
import { useConfig } from '@/renderer/hooks/config/useConfig';
import { VisualPanel, VisualStatus } from '@/renderer/pages/settings/components/CodeVisualPrimitives';
import { Button, Input, InputNumber } from '@arco-design/web-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

type Props = { client?: AttachedChromeClient };

const AttachedChromeSetting: React.FC<Props> = ({ client = attachedChromeClient }) => {
  const { t } = useTranslation();
  const [saved, setSaved] = useConfig('browser.attachedChrome');
  const [installDir, setInstallDir] = useState('');
  const [debugPort, setDebugPort] = useState<number>(DEFAULT_CHROME_DEBUG_PORT);
  const [userDataDir, setUserDataDir] = useState('');
  const [picker, setPicker] = useState<'install' | 'profile' | null>(null);
  const [snapshot, setSnapshot] = useState<AttachedChromeSnapshot | null>(null);
  const [probe, setProbe] = useState<AttachedChromeProbe | null>(null);
  const [busy, setBusy] = useState<'test' | 'connect' | 'disconnect' | 'save' | null>(null);
  const [failed, setFailed] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const hydrated = useRef(false);

  useEffect(() => {
    if (hydrated.current || saved === undefined) return;
    hydrated.current = true;
    setInstallDir(saved.installDir ?? '');
    setDebugPort(saved.debugPort ?? DEFAULT_CHROME_DEBUG_PORT);
    setUserDataDir(saved.userDataDir ?? '');
  }, [saved]);

  const refresh = useCallback(async () => {
    try {
      setSnapshot(await client.snapshot());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [client]);

  useEffect(() => { void refresh(); }, [refresh]);

  const draft = (): AttachedChromeSettings => ({
    installDir: installDir.trim() || undefined,
    debugPort: debugPort || undefined,
    userDataDir: userDataDir.trim() || undefined,
  });

  const act = async (kind: 'test' | 'connect' | 'disconnect' | 'save') => {
    if (busy) return;
    setBusy(kind);
    setFailed(false);
    try {
      if (kind === 'save') {
        await setSaved(draft());
        setSavedNotice(true);
      } else if (kind === 'test') {
        setProbe(await client.test(draft()));
      } else if (kind === 'connect') {
        await setSaved(draft());
        setSnapshot(await client.connect(draft()));
        setProbe(null);
      } else if (snapshot) {
        await client.disconnect(snapshot.incarnation);
        setSnapshot(null);
      }
    } catch {
      setFailed(true);
      // A failed disconnect must not claim success: re-read the real state.
      if (kind === 'disconnect') await refresh();
    } finally {
      setBusy(null);
    }
  };

  const connected = snapshot?.state === 'connected';
  const probeTone = probe?.state === 'ready' ? 'success' : probe?.state === 'not_running' ? 'warning' : 'danger';

  return (
    <VisualPanel
      title={t('settings.capabilityPermissions.browser.chrome.title')}
      description={t('settings.capabilityPermissions.browser.chrome.description')}
    >
      <div className='flex flex-col gap-12px p-4px'>
        <div className='flex items-center gap-8px'>
          <VisualStatus tone={connected ? 'success' : failed ? 'danger' : 'neutral'}>
            {failed
              ? t('settings.capabilityPermissions.browser.chrome.failed')
              : t(`settings.capabilityPermissions.browser.chrome.connectionStates.${snapshot?.state ?? 'disconnected'}`)}
          </VisualStatus>
          {connected && <span className='text-12px text-t-tertiary'>Chrome {snapshot.chromium_major}</span>}
          <span className='flex-1' />
          <Button size='small' loading={busy === 'test'} disabled={Boolean(busy)} onClick={() => void act('test')}>
            {t('settings.capabilityPermissions.browser.chrome.test')}
          </Button>
          {snapshot ? (
            <Button size='small' loading={busy === 'disconnect'} disabled={Boolean(busy)} onClick={() => void act('disconnect')}>
              {t('settings.capabilityPermissions.browser.chrome.disconnect')}
            </Button>
          ) : (
            <Button size='small' type='primary' loading={busy === 'connect'} disabled={Boolean(busy)} onClick={() => void act('connect')}>
              {t('settings.capabilityPermissions.browser.chrome.connect')}
            </Button>
          )}
        </div>

        <label className='text-12px'>
          {t('settings.capabilityPermissions.browser.chrome.installDir')}
          <div className='flex gap-8px'>
            <Input
              value={installDir}
              placeholder={t('settings.capabilityPermissions.browser.chrome.installDirPlaceholder')}
              onChange={setInstallDir}
            />
            <Button size='small' onClick={() => setPicker('install')}>
              {t('settings.capabilityPermissions.browser.chrome.browse')}
            </Button>
          </div>
        </label>

        <label className='text-12px'>
          {t('settings.capabilityPermissions.browser.chrome.debugPort')}
          <InputNumber
            value={debugPort}
            min={1}
            max={65535}
            style={{ width: 160 }}
            onChange={(value) => setDebugPort(typeof value === 'number' ? value : DEFAULT_CHROME_DEBUG_PORT)}
          />
        </label>

        <label className='text-12px'>
          {t('settings.capabilityPermissions.browser.chrome.userDataDir')}
          <div className='flex gap-8px'>
            <Input
              value={userDataDir}
              placeholder={t('settings.capabilityPermissions.browser.chrome.userDataDirPlaceholder')}
              onChange={setUserDataDir}
            />
            <Button size='small' onClick={() => setPicker('profile')}>
              {t('settings.capabilityPermissions.browser.chrome.browse')}
            </Button>
          </div>
          <span className='text-t-tertiary'>{t('settings.capabilityPermissions.browser.chrome.userDataDirHint')}</span>
        </label>

        {probe && (
          <div className='flex flex-col gap-4px text-12px' role='status' data-testid='chrome-probe'>
            <VisualStatus tone={probeTone}>
              {t(`settings.capabilityPermissions.browser.chrome.probeStates.${probe.state}`)}
            </VisualStatus>
            <span className='text-t-tertiary'>
              {t('settings.capabilityPermissions.browser.chrome.executable')}: {probe.executable_path ?? '—'}
            </span>
            <span className='text-t-tertiary'>
              {t('settings.capabilityPermissions.browser.chrome.profileDir')}: {probe.user_data_dir}
              {probe.user_data_dir_is_default ? ` (${t('settings.capabilityPermissions.browser.chrome.defaultProfile')})` : ''}
            </span>
            {probe.product && (
              <span className='text-t-tertiary'>
                {t('settings.capabilityPermissions.browser.chrome.version')}: {probe.product}
              </span>
            )}
          </div>
        )}

        <div>
          <Button size='small' loading={busy === 'save'} disabled={Boolean(busy)} onClick={() => void act('save')}>
            {t('settings.capabilityPermissions.browser.chrome.save')}
          </Button>
          {savedNotice && <span className='ml-8px text-12px text-t-tertiary' role='status'>{t('settings.capabilityPermissions.browser.chrome.saved')}</span>}
        </div>
      </div>
      {picker && (
        <DirectorySelectionModal
          visible
          onCancel={() => setPicker(null)}
          onConfirm={(paths) => {
            const picked = paths?.[0];
            if (picked) {
              if (picker === 'install') setInstallDir(picked);
              else setUserDataDir(picked);
            }
            setPicker(null);
          }}
        />
      )}
    </VisualPanel>
  );
};

export default AttachedChromeSetting;
