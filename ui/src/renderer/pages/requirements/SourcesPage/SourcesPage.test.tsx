import '../../../../../test/setup-dom.ts';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { configService } from '@/common/config/configService';
import requirements from '@/renderer/services/i18n/locales/en-US/requirements.json';
import SourcesPage from './index';

const i18n = createInstance();
await i18n.use(initReactI18next).init({
  lng: 'en-US',
  resources: { 'en-US': { translation: { requirements } } },
  interpolation: { escapeValue: false },
});
const source = requirements.source;
const restores: Array<() => void> = [];

beforeEach(() => {
  configService.reset();
  const set = spyOn(configService, 'set').mockImplementation(async (key, value) => { configService.setLocal(key, value); });
  restores.push(() => set.mockRestore());
});
afterEach(() => { cleanup(); restores.splice(0).forEach((restore) => restore()); configService.reset(); });

test('local source stays active and generic sources are user configuration, with no vendor preset', async () => {
  const screen = render(<I18nextProvider i18n={i18n}><SourcesPage /></I18nextProvider>);
  expect(screen.getByText(source.local.name)).toBeTruthy();
  expect(screen.queryByText(/Feishu|Lark|Bitable/)).toBeNull();
  expect(screen.getByText(source.emptyHint)).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: source.add }));
  const form = await screen.findByTestId('source-form');
  fireEvent.change(within(form).getByPlaceholderText(source.namePlaceholder), { target: { value: 'Internal API' } });
  fireEvent.change(within(form).getByPlaceholderText(source.endpointPlaceholder['http-api']), { target: { value: 'https://api.example.com/requirements' } });
  fireEvent.click(within(form).getByRole('button', { name: source.save }));

  await waitFor(() => expect(configService.get('requirements.sources.generic')).toEqual([
    expect.objectContaining({ name: 'Internal API', kind: 'http-api', endpoint: 'https://api.example.com/requirements', sync: 'manual', enabled: true }),
  ]));
  expect(await screen.findByText('Internal API')).toBeTruthy();
});
