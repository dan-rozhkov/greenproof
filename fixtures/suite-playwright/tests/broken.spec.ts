import { test, expect } from '@playwright/test';

test('expects broken page ok', async ({ page }) => {
  const res = await page.goto('/broken');
  expect(res?.status()).toBe(200);
});
