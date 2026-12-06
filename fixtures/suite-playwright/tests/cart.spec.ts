import { test, expect } from '@playwright/test';
import { login } from './helpers';

// Корзина живёт в памяти стенда: каждый тест начинает с пустой.
test.beforeEach(async ({ request }) => {
  await request.post('/api/test/reset');
});

// Единственный тест, который видит двойное добавление: проверяет число позиций в ответе сервера.
test('добавить позицию', async ({ page }) => {
  await login(page);
  await page.goto('/cart');
  await page.getByRole('button', { name: 'Добавить яблоко' }).click();
  await expect(page.getByRole('status', { name: 'Позиций' })).toHaveText('1');
  const cart = await page.request.get('/api/cart').then((r) => r.json());
  expect(cart.items).toHaveLength(1);
});

// Итог без скидки: проверяет только заголовок и наличие итога, а не его значение.
test('итог показан', async ({ page }) => {
  await login(page);
  await page.goto('/cart');
  await page.getByRole('button', { name: 'Добавить грушу' }).click();
  await expect(page.getByRole('status', { name: 'Итог' })).not.toBeEmpty();
});

test('заголовок страницы', async ({ page }) => {
  await login(page);
  await page.goto('/cart');
  await expect(page.getByRole('heading', { name: 'Корзина' })).toBeVisible();
});
