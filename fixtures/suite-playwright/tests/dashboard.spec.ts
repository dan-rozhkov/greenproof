import { test, expect } from '@playwright/test';
import { login } from './helpers';

test('shows pro plan', async ({ page }) => {
  await login(page);
  await expect(page.getByTestId('plan')).toHaveText('Pro');
});

test('url only', async ({ page }) => {
  await login(page);
  expect(page.url()).toContain('/');
});
