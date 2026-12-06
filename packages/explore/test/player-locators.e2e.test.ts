import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadStories } from '../src/explore.js';
import { playStory, type PlayOptions, type Story } from '../src/player.js';
import type { Step } from '../src/observe.js';

let server: Server;
let url: string;
let tmp: string;
beforeAll(async () => {
  const html = await readFile(fileURLToPath(new URL('./fixtures/locators.html', import.meta.url)), 'utf8');
  server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  tmp = await mkdtemp(join(tmpdir(), 'gp-locators-'));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

const play = (steps: Step[], extra: Partial<PlayOptions> = {}) =>
  playStory({
    story: { id: 'S1', laws: [], steps } satisfies Story,
    baseUrl: url,
    entry: '/',
    forbid: [],
    secrets: [],
    insecureTls: false,
    timeoutMs: 15_000,
    dir: tmp,
    ...extra,
  });

describe('шаги с локаторами', () => {
  it('select по label выбирает значение, оно видно в наблюдении', { timeout: 60_000 }, async () => {
    const r = await play([{ kind: 'select', locator: { kind: 'label', value: 'Период' }, value: 'week' }]);
    expect(r.skipped).toEqual([]);
    expect(r.observations[0]!.aria).toContain('выбрано: week');
  });

  it('combobox: fill по role, затем click по option срабатывает через запасной поиск после задержки', { timeout: 60_000 }, async () => {
    const r = await play([
      { kind: 'fill', role: 'combobox', name: 'Проект', value: 'Web' },
      { kind: 'click', locator: { kind: 'role', role: 'option', name: 'Website Relaunch' } },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.executed).toBe(2);
    expect(r.observations[1]!.aria).toContain('проект: Website Relaunch');
  });

  it('click по css, под который попали две видимые кнопки: locator-ambiguous, шаг пропущен', { timeout: 60_000 }, async () => {
    const r = await play([{ kind: 'click', locator: { kind: 'css', value: 'button:visible' } }]);
    expect(r.skipped).toEqual([{ index: 0, reason: 'locator-ambiguous' }]);
    expect(r.executed).toBe(0);
  });

  it('testid, placeholder и attr находят элемент', { timeout: 60_000 }, async () => {
    const r = await play([
      { kind: 'fill', locator: { kind: 'testid', value: 'search-box' }, value: 'a' },
      { kind: 'fill', locator: { kind: 'placeholder', value: 'Поиск по сайту' }, value: 'ab' },
      { kind: 'click', locator: { kind: 'attr', name: 'data-qa', value: 'export-btn' } },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.executed).toBe(3);
    expect(r.observations[2]!.aria).toContain('экспортировано');
  });

  it('press с locator и без него', { timeout: 60_000 }, async () => {
    const r = await play([
      { kind: 'press', key: 'Enter', locator: { kind: 'testid', value: 'search-box' } },
      { kind: 'press', key: 'Escape' },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.observations[0]!.aria).toContain('клавиша: Enter');
  });

  it('несуществующий локатор: locator-not-found', { timeout: 60_000 }, async () => {
    const r = await play([{ kind: 'click', locator: { kind: 'testid', value: 'нет-такого' } }]);
    expect(r.skipped).toEqual([{ index: 0, reason: 'locator-not-found' }]);
  });

  it('старая история с role/name проигрывается как прежде', { timeout: 60_000 }, async () => {
    const r = await play([
      { kind: 'click', role: 'button', name: 'Экспорт' },
      { kind: 'click', role: 'button', name: 'Дубль' },
    ]);
    expect(r.skipped).toEqual([]);
    expect(r.executed).toBe(2);
    expect(r.observations[0]!.aria).toContain('экспортировано');
  });
});

describe('loadStories и шаги с локаторами', () => {
  const write = async (steps: unknown[]): Promise<string> => {
    const dir = await mkdtemp(join(tmp, 'corpus-'));
    const d = join(dir, 'greenproof', 'stories', 'area');
    await mkdir(d, { recursive: true });
    await writeFile(join(d, 'S1.json'), JSON.stringify({ id: 'S1', laws: ['L1'], steps }));
    return dir;
  };

  it('файл истории с locator-шагом проходит', async () => {
    const dir = await write([
      { kind: 'select', locator: { kind: 'label', value: 'Период' }, value: 'week' },
      { kind: 'press', key: 'Enter' },
      { kind: 'click', locator: { kind: 'role', role: 'option', name: 'X' } },
    ]);
    const stories = await loadStories(dir, 'area');
    expect(stories[0]!.steps).toHaveLength(3);
  });

  it('неизвестный kind локатора: отказ', async () => {
    const dir = await write([{ kind: 'click', locator: { kind: 'xpath', value: '//a' } }]);
    await expect(loadStories(dir, 'area')).rejects.toThrow(/Некорректная история/);
  });
});
