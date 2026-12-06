import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error: plain JS fixture without types
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

interface Entry { id: number; seconds: number; description: string }
type App = { url: string; stop(): Promise<void> };

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

const save = async (hours: string, description = 'work'): Promise<Entry> => {
  const r = await fetch(`${app!.url}/api/hours`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hours, description }),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as Entry;
};
const list = async (): Promise<Entry[]> => (await fetch(`${app!.url}/api/hours`)).json() as Promise<Entry[]>;

describe('demo hours page', () => {
  it('bug: 1.15 -> 4139 s, shown as 1:08', async () => {
    app = await startDemoApp(0, { fixed: [] });
    expect((await save('1.15')).seconds).toBe(4139);
    expect((await save('2.15', 'probe')).seconds).toBe(7739);
    const page = await fetch(`${app!.url}/hours`, { headers: { cookie: 'session=demo' } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<tr><td>probe</td><td>2:08</td></tr>');
  });

  it('fixed: 1.15 -> 4140 s, shown as 1:09', async () => {
    app = await startDemoApp(0, { fixed: [4] });
    expect((await save('1.15')).seconds).toBe(4140);
    expect((await save('2.15', 'probe')).seconds).toBe(7740);
    const page = await fetch(`${app!.url}/hours`, { headers: { cookie: 'session=demo' } });
    expect(await page.text()).toContain('<tr><td>probe</td><td>2:09</td></tr>');
  });

  it('fixed: 3:24 and 3.40 (and 3,40) are equal', async () => {
    app = await startDemoApp(0, { fixed: [4] });
    const a = await save('3:24');
    expect((await save('3.40')).seconds).toBe(a.seconds);
    expect((await save('3,40')).seconds).toBe(a.seconds);
    expect((await save('2')).seconds).toBe(7200);
  });

  it('reset restores the initial record', async () => {
    app = await startDemoApp(0, { fixed: [] });
    const before = await list();
    expect(before).toHaveLength(1);
    expect(before[0]!.seconds).toBe(4139);
    await save('2');
    expect(await list()).toHaveLength(2);
    await fetch(`${app!.url}/api/test/reset`, { method: 'POST' });
    expect(await list()).toEqual(before);
  });

  it('/hours redirects to login without a session', async () => {
    app = await startDemoApp(0, { fixed: [] });
    const r = await fetch(`${app!.url}/hours`, { redirect: 'manual' });
    expect(r.status).toBe(302);
  });
});
