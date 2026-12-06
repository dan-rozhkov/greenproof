import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error: фикстура на чистом JS без типов
import { startDemoApp } from '../../../fixtures/demo-app/server.mjs';

interface Cart { items: { id: number; name: string; price: number }[]; discount: number; total: number; count: number }
type App = { url: string; stop(): Promise<void> };

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

const post = (sku: string) =>
  fetch(`${app!.url}/api/cart/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku }) });
const cart = async (): Promise<Cart> => (await fetch(`${app!.url}/api/cart`)).json() as Promise<Cart>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('демо-корзина', () => {
  it('баг 2: два быстрых POST с одним sku дают две позиции, через 1200 мс позиция одна', async () => {
    app = await startDemoApp(0, { fixed: [] });
    await post('apple');
    await post('apple');
    expect((await cart()).items).toHaveLength(2);
    await fetch(`${app!.url}/api/test/reset`, { method: 'POST' });
    await post('apple');
    await sleep(1200);
    await post('apple');
    expect((await cart()).items).toHaveLength(1);
  });

  it('DEMO_FIXED=2: два быстрых POST дают одну позицию', async () => {
    app = await startDemoApp(0, { fixed: [2] });
    await post('apple');
    await post('apple');
    expect((await cart()).items).toHaveLength(1);
  });

  it('DELETE: итог сервера равен сумме минус скидка', async () => {
    app = await startDemoApp(0, { fixed: [] });
    await post('apple');
    await post('pear');
    const before = await cart();
    expect(before.total).toBe(250 - before.discount);
    const del = await fetch(`${app!.url}/api/cart/items/${before.items[0]!.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const after = await cart();
    expect(after.items).toHaveLength(1);
    expect(after.discount).toBeGreaterThan(0);
    expect(after.total).toBe(after.items[0]!.price - after.discount);
    expect(after.count).toBe(1);
  });

  it('reset очищает корзину; неизвестный sku — 400', async () => {
    app = await startDemoApp(0, { fixed: [] });
    await post('apple');
    expect((await post('nope')).status).toBe(400);
    expect((await fetch(`${app!.url}/api/test/reset`, { method: 'POST' })).status).toBe(200);
    expect(await cart()).toMatchObject({ items: [], total: 0, count: 0 });
  });
});
