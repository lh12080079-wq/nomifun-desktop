import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
const source = readFileSync(new URL('./index.tsx', import.meta.url), 'utf8');
const router = readFileSync(new URL('../Router.tsx', import.meta.url), 'utf8');
const titlebar = readFileSync(new URL('../Titlebar/index.tsx', import.meta.url), 'utf8');

describe('desktop resource navigation', () => {
  test('combines materials and templates in resource space and drops the prompt library entry', () => {
    const companion = source.indexOf('<SiderNomiEntry');
    const canvas = source.indexOf("label={t('creativeStudio.navigation.canvases'");
    const resources = source.indexOf('<SiderResourceSpaceEntry');
    expect(companion).toBeGreaterThan(-1);
    expect(canvas).toBeGreaterThan(companion);
    expect(resources).toBeGreaterThan(canvas);
    expect(source).not.toContain('creativeStudio.navigation.prompts');
    expect(source).not.toContain('PROMPTS_PATH');
    expect(source).not.toContain("case 'prompts'");
    expect(source).not.toContain("label={t('creativeStudio.navigation.templates'");
    expect(source).toContain('resourceSpaceSectionForPath(pathname) !== null');
    expect(source).toContain('navTo(lastResourcePathRef.current)');
    expect(source).not.toContain('CreativeStudioSider');
    expect(source).not.toContain('SiderCreativeStudioEntry');
  });
  test('mounts retained resource pages and does not mount old product or generation pages', () => {
    for (const route of ['CANVASES_PATH', 'CANVAS_PATTERN', 'MATERIALS_PATH', 'TEMPLATES_PATH']) {
      expect(router).toContain(`path={${route}}`);
    }
    expect(router).not.toContain('PROMPTS_PATH');
    expect(router).not.toContain("path='/workshop");
    expect(router).not.toContain('workbenches/product');
    expect(router).toContain('<Route element={withRouteFallback(ResourceSpaceRoute)}>');
    expect(router).not.toContain('PROMPTS_PATH');
    expect(router).not.toContain('CreativeStudioPromptsRoute');
    expect(router).not.toContain('loadCreativeStudioPromptsRoute');
    expect(existsSync(new URL('../../../pages/creativeStudio/workbenches', import.meta.url))).toBe(false);
  });
  test('keeps canvas save gating ahead of every primary rail and titlebar navigation', () => {
    expect(source.indexOf('await requestCreativeStudioBeforeLeave()')).toBeLessThan(source.indexOf('await navigate(pending.target'));
    expect(source).toContain('navTo(isSettings ?');
    expect(titlebar).toContain('await requestCreativeStudioBeforeLeave()');
    expect(titlebar).not.toContain('workbenchSiderChannels');
    expect(titlebar).toContain('isSessionRoute || isAgentRoute');
  });
});
