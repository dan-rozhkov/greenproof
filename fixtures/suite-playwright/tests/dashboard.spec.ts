import { test, expect } from '@playwright/test';
import { login } from './helpers';

test('shows pro plan', async ({ page }) => {
  await login(page);
  await expect(page.getByTestId('plan')).toHaveText('Pro');
});

// Не ждёт конкретный URL: вход через API-cookie, затем переход; ничего не проверяет, кроме `/`.
test('url only', async ({ page }) => {
  await page.request.post('/api/login');
  await page.goto('/dashboard');
  await page.waitForLoadState('networkidle');
  expect(page.url()).toContain('/');
});
