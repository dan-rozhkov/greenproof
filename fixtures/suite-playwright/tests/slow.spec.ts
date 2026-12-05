import { test, expect } from '@playwright/test';
import { login } from './helpers';

test('waits for plan with short timeout', async ({ page }) => {
  await login(page);
  await expect(page.getByTestId('plan')).toBeVisible({ timeout: 2000 });
});
