import '../../../../../../test/setup-dom.ts';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { configService } from '@/common/config/configService';
import type { AttachedChromeClient, AttachedChromeProbe } from '@/renderer/components/agent/attachedChromeClient';
import settings from '@/renderer/services/i18n/locales/en-US/settings.json';
import AttachedChromeSetting from './AttachedChromeSetting';

const i18n = createInstance();
await i18n.use(initReactI18next).init({
  lng: 'en-US',
  resources: { 'en-US': { translation: { settings } } },
  interpolation: { escapeValue: false },
});
const chrome = settings.capabilityPermissions.browser.chrome;
const restores: Array<() => void> = [];

beforeEach(() => {
  configService.reset();
  const set = spyOn(configService, 'set').mockImplementation(async (key, value) => { configService.setLocal(key, value); });
  restores.push(() => set.mockRestore());
});
afterEach(() => { cleanup(); restores.splice(0).forEach((restore) => restore()); configService.reset(); });

test('tests and connects with the portable dir, port and independent profile from settings', async () => {
  configService.setLocal('browser.attachedChrome', { installDir: 'D:/chrome-portable', debugPort: 9333 });
  const probe: AttachedChromeProbe = {
    state: 'not_running', executable_path: 'D:/chrome-portable/chrome.exe', executable_found: true,
    debug_port: 9333, reachable: false, chromium_major: null, product: null,
    user_data_dir: 'D:/data/browser/attached-chrome-profile', user_data_dir_is_default: false,
  };
  const calls: unknown[] = [];
  const client: AttachedChromeClient = {
    snapshot: async () => null,
    test: async (config) => { calls.push(['test', config]); return probe; },
    connect: async (config) => { calls.push(['connect', config]); return { incarnation: 'c1', state: 'connected', chromium_major: 152 }; },
    disconnect: async () => {},
  };
  const screen = render(<I18nextProvider i18n={i18n}><AttachedChromeSetting client={client} /></I18nextProvider>);
  expect(await screen.findByDisplayValue('D:/chrome-portable')).toBeTruthy();
  expect(screen.getByText(chrome.connectionStates.disconnected)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: chrome.test }));
  const probeBox = await screen.findByTestId('chrome-probe');
  expect(probeBox.textContent).toContain(chrome.probeStates.not_running);
  expect(probeBox.textContent).toContain('D:/data/browser/attached-chrome-profile');
  expect(calls).toEqual([['test', { installDir: 'D:/chrome-portable', debugPort: 9333, userDataDir: undefined }]]);

  fireEvent.click(screen.getByRole('button', { name: chrome.connect }));
  await screen.findByText(chrome.connectionStates.connected);
  expect(calls[1]).toEqual(['connect', { installDir: 'D:/chrome-portable', debugPort: 9333, userDataDir: undefined }]);
  await waitFor(() => expect(configService.get('browser.attachedChrome')).toEqual({ installDir: 'D:/chrome-portable', debugPort: 9333, userDataDir: undefined }));
});
