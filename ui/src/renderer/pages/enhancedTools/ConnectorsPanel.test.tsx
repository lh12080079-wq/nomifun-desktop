import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { feishuConnector } from '@/common/adapter/feishuConnectorBridge';
import { configService } from '@/common/config/configService';
import type { FeishuStatus } from '@/common/types/feishuConnector';
import settings from '@/renderer/services/i18n/locales/en-US/settings.json';
import common from '@/renderer/services/i18n/locales/en-US/common.json';
import feishu from '@/renderer/services/i18n/locales/en-US/feishu.json';
import knowledge from '@/renderer/services/i18n/locales/en-US/knowledge.json';
import ConnectorsPanel from './ConnectorsPanel';

const locale = createInstance();
const restores: Array<() => void> = [];
const track = <T extends { mockRestore: () => void }>(spy: T): T => { restores.push(() => spy.mockRestore()); return spy; };
const actor = { app_id: 'cli_app', user_id: 'user_1', name: 'Ada' };
const ready = (): FeishuStatus => ({
  provider: 'feishu',
  connection: { id: 'connection', name: 'Work connection', enabled: true, profile: 'work', executable: null, created_at: '2026-10-26T00:00:00Z', updated_at: '2026-10-26T00:00:00Z' },
  runtime: { phase: 'ready', executable: 'C:/tools/lark-cli.exe', version: '1.0.98', source: 'external', message: null, official_install_command: 'npx @larksuite/cli@latest install' },
  phase: 'ready', actor, host_name: 'backend-machine', host_os: 'windows', message: null,
  permissions: ['documents.browse', 'documents.create', 'documents.delete', 'base.read', 'base.write'].map(capability => ({ capability, granted: true, required_scopes: [capability + '-scope'] })),
});

beforeAll(async () => { await locale.init({ lng: 'en-US', resources: { 'en-US': { translation: { settings, common, feishu, knowledge } } } }); });
beforeEach(() => {
  configService.reset();
  track(spyOn(configService, 'initialize').mockResolvedValue(undefined));
  track(spyOn(configService, 'isInitialized').mockReturnValue(true));
  track(spyOn(configService, 'set').mockImplementation(async (key, value) => { configService.setLocal(key, value); }));
});
afterEach(() => { cleanup(); restores.splice(0).reverse().forEach(restore => restore()); configService.reset(); });

const mount = async () => {
  const router = createMemoryRouter([{ path: '/enhanced-tools', element: <ConnectorsPanel /> }, { path: '/knowledge/feishu', element: <div>Feishu space</div> }], { initialEntries: ['/enhanced-tools'] });
  restores.push(() => router.dispose());
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(<I18nextProvider i18n={locale}><RouterProvider router={router} /></I18nextProvider>); });
  return { ...view, router };
};

describe('Connectors panel (generic configuration)', () => {
  test('migrates the legacy Feishu preset into one generic entry with its capabilities', async () => {
    track(spyOn(feishuConnector, 'status').mockResolvedValue(ready()));
    const view = await mount();
    const card = await view.findByTestId('connector-card-migrated-feishu');
    expect(card.textContent).toContain('Work connection');
    expect(card.textContent).toContain(settings.connectors.migrated);
    expect(card.textContent).toContain(settings.connectors.status.ready);
    expect(card.textContent).toContain(actor.name);
    expect(card.textContent).toContain('lark-cli');
    expect(configService.get('connectors.generic')).toEqual([
      expect.objectContaining({ id: 'migrated-feishu', kind: 'cli', migratedFrom: 'feishu', providedSkills: ['lark-cli'] }),
    ]);
    const knowledgeEntry = card.querySelector<HTMLButtonElement>('button.connector-capability');
    expect(knowledgeEntry?.disabled).toBe(false);
    fireEvent.click(knowledgeEntry!);
    expect(view.router.state.location.pathname).toBe('/knowledge/feishu');
  });

  test('shows an empty generic list instead of a preset when nothing was configured', async () => {
    track(spyOn(feishuConnector, 'status').mockResolvedValue({
      ...ready(), phase: 'not_configured', actor: null,
      connection: { ...ready().connection, name: '', profile: null, executable: null },
    }));
    const view = await mount();
    await view.findByText(settings.connectors.empty);
    expect(view.queryByTestId('connector-card-migrated-feishu')).toBeNull();
    await waitFor(() => expect(configService.get('connectors.generic')).toEqual([]));
  });

  test('adds a generic connector through the form and persists it', async () => {
    configService.setLocal('connectors.generic', []);
    track(spyOn(feishuConnector, 'status').mockRejectedValue(new Error('offline')));
    const view = await mount();
    fireEvent.click(await view.findByRole('button', { name: settings.connectors.add }));
    const form = await view.findByTestId('connector-form');
    fireEvent.change(within(form).getByPlaceholderText(settings.connectors.namePlaceholder), { target: { value: 'My MCP' } });
    fireEvent.change(within(form).getByPlaceholderText(settings.connectors.endpointPlaceholder['mcp-http']), { target: { value: 'https://example.com/mcp' } });
    fireEvent.click(within(form).getByRole('button', { name: settings.connectors.save }));
    await waitFor(() => expect(configService.get('connectors.generic')).toEqual([
      expect.objectContaining({ name: 'My MCP', kind: 'mcp-http', endpoint: 'https://example.com/mcp', enabled: true }),
    ]));
    expect(await view.findByText('My MCP')).toBeTruthy();
  });

  test('opens the legacy connection settings dialog from the migrated entry', async () => {
    configService.setLocal('connectors.generic', [{
      id: 'migrated-feishu', name: 'Work connection', kind: 'cli', endpoint: 'lark-cli',
      auth: 'none', providedSkills: ['lark-cli'], enabled: true, migratedFrom: 'feishu',
    }]);
    track(spyOn(feishuConnector, 'status').mockResolvedValue(ready()));
    track(spyOn(feishuConnector, 'profiles').mockResolvedValue([{ name: 'work', app_id: actor.app_id, brand: 'feishu', user_name: actor.name, token_status: 'valid' }]));
    const view = await mount();
    await view.findByTestId('connector-card-migrated-feishu');
    fireEvent.click(view.getByRole('button', { name: settings.connectors.legacySettings }));
    await waitFor(() => expect(view.getByRole('dialog')).toBeTruthy());
  });
});
