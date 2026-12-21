import '../../../../test/setup-dom.ts';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'bun:test';
import { createInstance } from 'i18next';
import { useState } from 'react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '../../services/i18n/locales/en-US/agentSettings.json';
import BrowserResourceField from './BrowserResourceField';
import { attachedChromeClient, type AttachedChromeClient, type AttachedChromeSnapshot } from './attachedChromeClient';

const i18n = createInstance();
await i18n.use(initReactI18next).init({ lng: 'en-US', resources: { 'en-US': { translation: { agentSettings: en } } }, interpolation: { escapeValue: false } });
const connected: AttachedChromeSnapshot = { incarnation: 'connection-1', state: 'connected', chromium_major: 144 };
const realFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = realFetch; });

const client = (overrides: Partial<AttachedChromeClient>): AttachedChromeClient => ({
  snapshot: async () => null,
  connect: async () => connected,
  disconnect: async () => {},
  test: async () => { throw new Error('unused'); },
  ...overrides,
});

function setup(c: AttachedChromeClient, initial?: string) {
  const states: boolean[] = [];
  function Harness() {
    const [value, setValue] = useState(initial);
    return <><BrowserResourceField value={value} onChange={setValue} client={c} onReadinessChange={(ready) => states.push(ready)} />
      <output data-testid='selection'>{value ?? 'managed-browser'}</output></>;
  }
  return { ...render(<I18nextProvider i18n={i18n}><Harness /></I18nextProvider>), states };
}

test('keeps the default managed browser quiet and reads Chrome state only after opening its choices', async () => {
  let resolve!: (snapshot: AttachedChromeSnapshot | null) => void;
  let reads = 0;
  const screen = setup(client({ snapshot: () => { reads += 1; return new Promise((done) => { resolve = done; }); } }));
  expect(screen.states.at(-1)).toBe(true);
  expect(reads).toBe(0);
  expect(screen.container.querySelector('span[role="status"]')).toBeNull();
  expect(screen.queryByText(en.resources.browser.scope)).toBeNull();
  expect(screen.queryByText(en.resources.browser.setup)).toBeNull();
  fireEvent.click(screen.getByRole('combobox'));
  expect(reads).toBe(1);
  await act(async () => resolve(null));
  expect(screen.getByTestId('selection').textContent).toBe('managed-browser');
  // No connect button here: connection lives in Settings; the hint points there.
  expect(screen.getByText(en.resources.browser.setup)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /connect/i })).toBeNull();
});

test('selects attached Chrome only when settings already connected it', async () => {
  let snapshot: AttachedChromeSnapshot | null = null;
  const screen = setup(client({ snapshot: async () => snapshot }));
  fireEvent.click(screen.getByRole('combobox'));
  await screen.findByText(en.resources.browser.setup);
  const option = await screen.findByText(en.resources.browser.attached);
  fireEvent.click(option);
  expect(screen.getByTestId('selection').textContent).toBe('managed-browser');
  // User connects in Settings, then refreshes here.
  snapshot = connected;
  fireEvent.click(screen.getByText(en.resources.browser.refresh));
  await screen.findByText(en.resources.browser.states.connected);
  fireEvent.click(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText(en.resources.browser.attached));
  await waitFor(() => expect(screen.getByTestId('selection').textContent).toBe('attached-chrome'));
  expect(screen.states.at(-1)).toBe(true);
});

test('connection loss preserves the explicit choice and lets the user choose the managed browser', async () => {
  const screen = setup(client({ snapshot: async () => ({ ...connected, state: 'connection_lost' }) }), 'attached-chrome');
  await screen.findByText(en.resources.browser.selectedUnavailable);
  expect(screen.states.at(-1)).toBe(false);
  fireEvent.click(screen.getByRole('combobox'));
  const options = await screen.findAllByText(en.resources.browser.managed);
  fireEvent.click(options.at(-1)!);
  await waitFor(() => expect(screen.getByTestId('selection').textContent).toBe('managed-browser'));
  expect(screen.states.at(-1)).toBe(true);
  expect(screen.container.querySelector('span[role="status"]')).toBeNull();
  expect(screen.queryByText(en.resources.browser.scope)).toBeNull();
});

test('the provider client uses authenticated kind-specific endpoints with the settings config', async () => {
  const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
  globalThis.fetch = (async (input, init) => {
    requests.push({ path: new URL(String(input), 'http://localhost').pathname, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ success: true, data: init?.method === 'DELETE' ? null : connected }), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  await attachedChromeClient.snapshot();
  await attachedChromeClient.connect({ installDir: 'D:/chrome-portable', debugPort: 9333 });
  await attachedChromeClient.test({ installDir: 'D:/chrome-portable', debugPort: 9333, userDataDir: 'D:/chrome-profile' });
  await attachedChromeClient.disconnect('connection-1');
  expect(requests).toEqual([
    { path: '/api/browser-providers/attached-chrome', method: 'GET', body: undefined },
    { path: '/api/browser-providers/attached-chrome', method: 'POST', body: { install_dir: 'D:/chrome-portable', debug_port: 9333 } },
    { path: '/api/browser-providers/attached-chrome/test', method: 'POST', body: { install_dir: 'D:/chrome-portable', debug_port: 9333, user_data_dir: 'D:/chrome-profile' } },
    { path: '/api/browser-providers/attached-chrome', method: 'DELETE', body: { incarnation: 'connection-1' } },
  ]);
});
