import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelBudgetError } from '../src/model.js';
import type { Step } from '../src/observe.js';
import { playStory } from '../src/player.js';
import { AGENT_FORBID_MESSAGE } from '../src/agent-guard.js';
import { recordGoal } from '../src/recorder.js';
import { act, call, done, findElement, lastToolOutput, scripted, type Turn } from './agent-script.js';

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
  tmp = await mkdtemp(join(tmpdir(), 'gp-recorder-'));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

/** Агент: выбирает «Неделя» в select, проект в combobox (вариант появляется через 500 мс), вводит 8.20 в Duration и жмёт Save. */
const TURNS: (Turn | ((p: unknown[]) => Turn))[] = [
  call('browse_snapshot', {}),
  (p) => {
    const el = findElement(p, ['Период']);
    return act({ action: 'select', index: el.index, snapshotId: el.snapshotId, text: 'Неделя' });
  },
  act({ action: 'type', target: '#project', text: 'Web' }),
  act({ action: 'wait', text: 'Website Relaunch' }),
  act({ action: 'click', target: 'Website Relaunch' }),
  act({ action: 'type', target: '#dur', text: '8.20' }),
  act({ action: 'click', target: 'Save' }),
  done('Строка создана: 8.20, Website Relaunch'),
];

const record = (model: ReturnType<typeof scripted>) =>
  recordGoal('Создай строку длительностью 8.20 в проекте Website Relaunch и сохрани её', {
    baseUrl: url,
    entry: '/',
    forbid: [],
    secrets: [],
    agentModel: model,
    insecureTls: false,
    dir: tmp,
  });

const isClick = (s: Step, needle: string): boolean => s.kind === 'click' && JSON.stringify(s).includes(needle);

describe('recordGoal: агент записывает историю', () => {
  it('select, вариант combobox и Save записаны; повтор playStory создаёт строку', { timeout: 180_000 }, async () => {
    const r = await record(scripted(TURNS));
    expect('steps' in r, JSON.stringify(r)).toBe(true);
    if (!('steps' in r)) return;
    expect(r.budget).toBeUndefined();
    expect(r.steps[0]).toEqual({ kind: 'goto', path: '/' });
    expect(r.steps.some((s) => s.kind === 'select' && s.value === 'week')).toBe(true);
    expect(r.steps.some((s) => isClick(s, 'Website Relaunch'))).toBe(true);
    expect(r.steps.some((s) => s.kind === 'fill' && s.value === '8.20')).toBe(true);
    // рядом скрытый двойник «Save»: роль и текст не уникальны, библиотека берёт css-путь до кнопки диалога
    expect(r.steps.at(-1)).toMatchObject({ kind: 'click', locator: { kind: 'css', value: expect.stringContaining('dialog') } });

    const play = await playStory({ story: { id: 'S1', laws: [], steps: r.steps }, baseUrl: url, entry: '/', forbid: [], secrets: [], insecureTls: false, timeoutMs: 15_000, dir: tmp });
    expect(play.skipped, JSON.stringify({ steps: r.steps, skipped: play.skipped })).toEqual([]);
    expect(play.observations.at(-1)!.aria).toContain('строка: 8.20 · проект: Website Relaunch · выбрано: week');
  });

  it('бюджет модели кончился посреди цели: префикс с действием сохранён, budget: true', { timeout: 180_000 }, async () => {
    // третий вызов модели (после select) падает с ModelBudgetError, как у createAgentModel при исчерпанном бюджете
    const base = scripted(TURNS);
    const inner = base.doGenerate.bind(base);
    let n = 0;
    base.doGenerate = async (opts) => {
      if (++n === 3) throw new ModelBudgetError('Бюджет модели исчерпан: вызов агента не отправлен');
      return inner(opts);
    };
    const r = await record(base);
    expect(r.budget).toBe(true);
    expect('steps' in r, JSON.stringify(r)).toBe(true);
    if (!('steps' in r)) return;
    expect(r.steps.some((s) => s.kind === 'select' && s.value === 'week')).toBe(true);
    expect(r.steps.some((s) => s.kind === 'click' && JSON.stringify(s).includes('dialog'))).toBe(false);
  });

  it('forbid по имени: нажатие Save по индексу и по тексту отклонено, агент видит ошибку; reset перед записью', { timeout: 180_000 }, async () => {
    const seen: unknown[] = [];
    const turns: (Turn | ((p: unknown[]) => Turn))[] = [
      call('browse_snapshot', {}),
      (p) => {
        const el = findElement(p, ['Save']);
        return act({ action: 'click', index: el.index, snapshotId: el.snapshotId });
      },
      (p) => {
        seen.push(lastToolOutput(p));
        return act({ action: 'click', target: 'Save' });
      },
      (p) => {
        seen.push(lastToolOutput(p));
        return done('Сохранить не дали');
      },
    ];
    const r = await recordGoal('Сохрани строку', {
      baseUrl: url,
      entry: '/',
      reset: 'echo reset >> reset.log',
      forbid: [{ role: 'button', name: 'Save' }],
      secrets: [],
      agentModel: scripted(turns),
      insecureTls: false,
      dir: tmp,
    });
    expect(seen).toHaveLength(2);
    for (const out of seen) expect(JSON.stringify(out)).toContain(AGENT_FORBID_MESSAGE);
    if ('steps' in r) expect(r.steps.some((s) => isClick(s, 'Save') || isClick(s, 'dialog'))).toBe(false);
    expect((await readFile(join(tmp, 'reset.log'), 'utf8')).trim().split('\n')).toEqual(['reset']);
  });
});
