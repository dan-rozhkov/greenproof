import { test } from '@playwright/test';
import { login } from './helpers';

// Чистый таймаут без expect: при поломке /api/plan падение не несёт признаков утверждения.
test('waits for plan with short timeout', async ({ page }) => {
  await login(page);
  await page.waitForSelector('[data-testid=plan]:has-text("Pro")', { timeout: 2000 });
});
