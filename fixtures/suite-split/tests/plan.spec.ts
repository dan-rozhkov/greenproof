import { test, expect } from '@playwright/test';

test('показывает план', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page.getByTestId('plan')).toHaveText('Pro');
});

// Ничего не ловит: проверяет только url после входа.
test('только url', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.waitForURL('**/dashboard');
  expect(page.url()).toContain('/dashboard');
});
