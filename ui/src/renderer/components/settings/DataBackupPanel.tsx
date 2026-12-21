/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import type {
  DataBackupCategory,
  DataBackupEntry,
  DataBackupManifest,
  DataBackupSource,
  DataBackupStatus,
  DataRestoreMode,
} from '@/common/adapter/dataBackupTypes';
import DirectorySelectionModal from '@/renderer/components/settings/DirectorySelectionModal';
import { formatBytes } from '@/renderer/utils/file/formatBytes';
import { Alert, Button, Checkbox, Input, Message, Modal, Radio, Switch } from '@arco-design/web-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const CATEGORIES: DataBackupCategory[] = ['work', 'settings', 'providers', 'api-keys'];

const requestMessage = (error: unknown): string => {
  if (isBackendHttpError(error) && error.backendMessage) return error.backendMessage;
  return error instanceof Error ? error.message : String(error);
};

/**
 * Settings -> Data -> Data backup.
 *
 * Local folder or WebDAV destination, category selection, optional
 * passphrase encryption (forced when API keys are included), and
 * merge/overwrite restore. The WebDAV password is stored in the OS
 * credential store by the backend, never in a config file.
 */
const DataBackupPanel: React.FC = () => {
  const { t } = useTranslation();
  const [status, setStatus] = useState<DataBackupStatus | null>(null);
  const [categories, setCategories] = useState<DataBackupCategory[]>(['work', 'settings', 'providers']);
  const [destinationKind, setDestinationKind] = useState<'local' | 'webdav'>('local');
  const [localDir, setLocalDir] = useState('');
  const [encrypt, setEncrypt] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [passphraseConfirm, setPassphraseConfirm] = useState('');
  const [webdavUrl, setWebdavUrl] = useState('');
  const [webdavUsername, setWebdavUsername] = useState('');
  const [webdavPassword, setWebdavPassword] = useState('');
  const [entries, setEntries] = useState<DataBackupEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [directorySelectorVisible, setDirectorySelectorVisible] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<DataBackupEntry | null>(null);
  const [restoreManifest, setRestoreManifest] = useState<DataBackupManifest | null>(null);
  const [restoreMode, setRestoreMode] = useState<DataRestoreMode>('merge');
  const [restorePassphrase, setRestorePassphrase] = useState('');

  const includesApiKeys = categories.includes('api-keys');
  const encryptionForced = includesApiKeys;
  const encryptionOn = encrypt || encryptionForced;

  const source = useCallback((): DataBackupSource => {
    return destinationKind === 'webdav' ? { kind: 'webdav' } : { kind: 'local', dir: localDir.trim() || undefined };
  }, [destinationKind, localDir]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } catch (caught) {
      Message.error(requestMessage(caught));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    const next = await ipcBridge.dataBackup.status.invoke();
    setStatus(next);
    setWebdavUrl((current) => current || next.webdav_url || '');
    setWebdavUsername((current) => current || next.webdav_username || '');
  }, []);

  const refreshEntries = useCallback(async () => {
    const list = await ipcBridge.dataBackup.list.invoke({
      source: source(),
      webdav_password: webdavPassword || undefined,
    });
    setEntries(list);
  }, [source, webdavPassword]);

  useEffect(() => {
    void run(async () => {
      await refreshStatus();
      await refreshEntries().catch(() => setEntries([]));
    });
    // Initial load only; later refreshes are explicit user actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleCategory = (category: DataBackupCategory, checked: boolean) => {
    setCategories((current) =>
      checked ? [...current, category] : current.filter((item) => item !== category)
    );
  };

  const handleCreate = () =>
    run(async () => {
      if (!categories.length) {
        Message.warning(t('settings.dataBackup.noCategory'));
        return;
      }
      if (encryptionOn) {
        if (passphrase.length < 8) {
          Message.warning(t('settings.dataBackup.passphraseTooShort'));
          return;
        }
        if (passphrase !== passphraseConfirm) {
          Message.warning(t('settings.dataBackup.passphraseMismatch'));
          return;
        }
      }
      const result = await ipcBridge.dataBackup.create.invoke({
        categories,
        passphrase: encryptionOn ? passphrase : undefined,
        destination: source(),
        webdav_password: webdavPassword || undefined,
      });
      Message.success(t('settings.dataBackup.created', { name: result.name }));
      setPassphrase('');
      setPassphraseConfirm('');
      await refreshEntries().catch(() => undefined);
    });

  const handleSaveWebDav = () =>
    run(async () => {
      const next = await ipcBridge.dataBackup.saveWebDavConfig.invoke({
        url: webdavUrl.trim(),
        username: webdavUsername.trim(),
        password: webdavPassword || undefined,
      });
      setStatus(next);
      if (next.credential_store_available && webdavPassword) setWebdavPassword('');
      Message.success(t('settings.dataBackup.webdavSaved'));
    });

  const handleTestWebDav = () =>
    run(async () => {
      await ipcBridge.dataBackup.testWebDav.invoke({
        url: webdavUrl.trim() || undefined,
        username: webdavUsername.trim() || undefined,
        password: webdavPassword || undefined,
      });
      Message.success(t('settings.dataBackup.webdavTestOk'));
    });

  const openRestore = (entry: DataBackupEntry) =>
    run(async () => {
      setRestoreTarget(entry);
      setRestoreManifest(null);
      setRestorePassphrase('');
      setRestoreMode('merge');
      try {
        const manifest = await ipcBridge.dataBackup.inspect.invoke({
          source: source(),
          name: entry.name,
          webdav_password: webdavPassword || undefined,
        });
        setRestoreManifest(manifest);
      } catch {
        // Encrypted backups need the passphrase before the manifest can be
        // read; the modal collects it and re-inspects on confirm.
        setRestoreManifest(null);
      }
    });

  const handleRestore = () =>
    run(async () => {
      if (!restoreTarget) return;
      const result = await ipcBridge.dataBackup.restore.invoke({
        source: source(),
        name: restoreTarget.name,
        passphrase: restorePassphrase || undefined,
        webdav_password: webdavPassword || undefined,
        mode: restoreMode,
      });
      setRestoreTarget(null);
      await refreshStatus().catch(() => undefined);
      if (result.restart_required) {
        Modal.info({
          title: t('settings.dataBackup.restoreStagedTitle'),
          content: (
            <div>
              <p>{t('settings.dataBackup.restoreStagedDesc')}</p>
              {result.auto_snapshot && (
                <p>{t('settings.dataBackup.autoSnapshot', { name: result.auto_snapshot })}</p>
              )}
              {result.notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
            </div>
          ),
        });
      } else {
        Message.success(t('settings.dataBackup.mergeDone'));
        result.notes.forEach((note) => Message.info(note));
      }
    });

  const handleDelete = (entry: DataBackupEntry) => {
    Modal.confirm({
      title: t('settings.dataBackup.deleteTitle'),
      content: t('settings.dataBackup.deleteDesc', { name: entry.name }),
      onOk: () =>
        run(async () => {
          await ipcBridge.dataBackup.delete.invoke({
            source: source(),
            name: entry.name,
            webdav_password: webdavPassword || undefined,
          });
          await refreshEntries().catch(() => undefined);
        }),
    });
  };

  return (
    <div className='data-backup-panel'>
      {status?.pending_restore && (
        <Alert
          type='warning'
          content={t('settings.dataBackup.pendingRestore', { name: status.pending_restore.source_name })}
          style={{ marginBottom: 12 }}
        />
      )}

      <div style={{ marginBottom: 12 }}>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('settings.dataBackup.categories')}</div>
        {CATEGORIES.map((category) => (
          <div key={category} style={{ marginBottom: 4 }}>
            <Checkbox
              checked={categories.includes(category)}
              onChange={(checked) => toggleCategory(category, checked)}
            >
              {t(`settings.dataBackup.category.${category}`)}
            </Checkbox>
            <span style={{ marginLeft: 8, opacity: 0.65 }}>
              {t(`settings.dataBackup.categoryDesc.${category}`)}
            </span>
          </div>
        ))}
        {includesApiKeys && (
          <Alert type='warning' content={t('settings.dataBackup.apiKeysForcedEncryption')} style={{ marginTop: 8 }} />
        )}
      </div>

      <div style={{ marginBottom: 12 }}>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('settings.dataBackup.destination')}</div>
        <Radio.Group value={destinationKind} onChange={(value) => setDestinationKind(value)}>
          <Radio value='local'>{t('settings.dataBackup.local')}</Radio>
          <Radio value='webdav'>WebDAV</Radio>
        </Radio.Group>
        {destinationKind === 'local' ? (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Input
              value={localDir}
              onChange={setLocalDir}
              placeholder={status?.local_backups_dir ?? t('settings.dataBackup.localDirPlaceholder')}
            />
            <Button onClick={() => setDirectorySelectorVisible(true)}>{t('settings.dataBackup.browse')}</Button>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
            <Input
              value={webdavUrl}
              onChange={setWebdavUrl}
              placeholder={t('settings.dataBackup.webdavUrlPlaceholder')}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <Input
                value={webdavUsername}
                onChange={setWebdavUsername}
                placeholder={t('settings.dataBackup.webdavUsername')}
              />
              <Input.Password
                value={webdavPassword}
                onChange={setWebdavPassword}
                placeholder={
                  status?.webdav_password_stored
                    ? t('settings.dataBackup.webdavPasswordStored')
                    : t('settings.dataBackup.webdavPassword')
                }
              />
            </div>
            <div style={{ opacity: 0.65 }}>
              {status?.credential_store_available
                ? t('settings.dataBackup.webdavPasswordStoreHint')
                : t('settings.dataBackup.webdavPasswordSessionHint')}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button loading={busy} onClick={handleSaveWebDav}>
                {t('settings.dataBackup.webdavSave')}
              </Button>
              <Button loading={busy} onClick={handleTestWebDav}>
                {t('settings.dataBackup.webdavTest')}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontWeight: 600 }}>{t('settings.dataBackup.encryption')}</span>
          <Switch checked={encryptionOn} disabled={encryptionForced} onChange={setEncrypt} />
          {encryptionForced && <span style={{ opacity: 0.65 }}>{t('settings.dataBackup.encryptionForced')}</span>}
        </div>
        {encryptionOn && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Input.Password
              value={passphrase}
              onChange={setPassphrase}
              placeholder={t('settings.dataBackup.passphrase')}
            />
            <Input.Password
              value={passphraseConfirm}
              onChange={setPassphraseConfirm}
              placeholder={t('settings.dataBackup.passphraseConfirm')}
            />
          </div>
        )}
        <div style={{ opacity: 0.65, marginTop: 6 }}>{t('settings.dataBackup.encryptionHint')}</div>
      </div>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <Button type='primary' loading={busy} onClick={handleCreate}>
          {t('settings.dataBackup.create')}
        </Button>
        <Button
          loading={busy}
          onClick={() =>
            run(async () => {
              await refreshStatus();
              await refreshEntries();
            })
          }
        >
          {t('settings.dataBackup.refresh')}
        </Button>
      </div>

      <div>
        <div style={{ fontWeight: 600, marginBottom: 6 }}>{t('settings.dataBackup.existing')}</div>
        {!entries.length && <div style={{ opacity: 0.65 }}>{t('settings.dataBackup.empty')}</div>}
        {entries.map((entry) => (
          <div
            key={entry.name}
            style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0' }}
          >
            <span style={{ flex: 1, wordBreak: 'break-all' }}>
              {entry.name}
              {entry.encrypted ? ` · ${t('settings.dataBackup.encryptedTag')}` : ''}
              {entry.bytes != null ? ` · ${formatBytes(entry.bytes)}` : ''}
              {entry.modified ? ` · ${entry.modified}` : ''}
            </span>
            <Button size='small' loading={busy} onClick={() => openRestore(entry)}>
              {t('settings.dataBackup.restore')}
            </Button>
            <Button size='small' status='danger' loading={busy} onClick={() => handleDelete(entry)}>
              {t('settings.dataBackup.delete')}
            </Button>
          </div>
        ))}
      </div>

      <Modal
        visible={Boolean(restoreTarget)}
        title={t('settings.dataBackup.restoreTitle', { name: restoreTarget?.name ?? '' })}
        onCancel={() => setRestoreTarget(null)}
        onOk={handleRestore}
        confirmLoading={busy}
        okText={t('settings.dataBackup.restoreConfirm')}
      >
        {restoreManifest ? (
          <div style={{ marginBottom: 12 }}>
            <div>
              {t('settings.dataBackup.manifestSummary', {
                categories: restoreManifest.categories
                  .map((category) => t(`settings.dataBackup.category.${category}`))
                  .join(' / '),
                size: formatBytes(restoreManifest.total_bytes),
                version: restoreManifest.app_version,
              })}
            </div>
            {restoreManifest.credentials_scrubbed && (
              <Alert
                type='warning'
                content={t('settings.dataBackup.scrubbedWarning')}
                style={{ marginTop: 8 }}
              />
            )}
          </div>
        ) : (
          <div style={{ marginBottom: 12, opacity: 0.65 }}>{t('settings.dataBackup.manifestEncryptedHint')}</div>
        )}
        <div style={{ marginBottom: 12 }}>
          <Radio.Group value={restoreMode} onChange={(value) => setRestoreMode(value)}>
            <Radio value='merge'>{t('settings.dataBackup.modeMerge')}</Radio>
            <Radio value='overwrite'>{t('settings.dataBackup.modeOverwrite')}</Radio>
          </Radio.Group>
          <div style={{ opacity: 0.65, marginTop: 6 }}>
            {restoreMode === 'merge'
              ? t('settings.dataBackup.modeMergeDesc')
              : t('settings.dataBackup.modeOverwriteDesc')}
          </div>
        </div>
        <Input.Password
          value={restorePassphrase}
          onChange={setRestorePassphrase}
          placeholder={t('settings.dataBackup.restorePassphrase')}
        />
      </Modal>

      {directorySelectorVisible && (
        <DirectorySelectionModal
          visible={directorySelectorVisible}
          onCancel={() => setDirectorySelectorVisible(false)}
          onConfirm={(paths) => {
            setDirectorySelectorVisible(false);
            if (paths?.[0]) setLocalDir(paths[0]);
          }}
        />
      )}
    </div>
  );
};

export default DataBackupPanel;
