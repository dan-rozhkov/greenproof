import type { Page } from '@playwright/test';

export async function login(page: Page) {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Войти' }).click();
  await page.waitForURL('**/dashboard');
}
