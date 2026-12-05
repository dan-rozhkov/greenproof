import { test } from 'node:test';
import assert from 'node:assert/strict';

const origin = process.env.APP_ORIGIN;
const get = () => fetch(`${origin}/api/plan`, { headers: { authorization: 'Bearer demo' } });

test('plan is pro', async () => {
  const res = await get();
  const body = await res.json();
  assert.equal(body.plan, 'pro');
});

test('plan responds ok', async () => {
  const res = await get();
  assert.ok(res.ok);
});
