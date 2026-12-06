// Сбрасывает корзину демо-приложения (explore.reset). BASE_URL задаётся окружением.
const base = process.env.BASE_URL;
if (!base) {
  console.error('reset: не задан BASE_URL');
  process.exit(2);
}
const res = await fetch(new URL('/api/test/reset', base), { method: 'POST' });
if (!res.ok) {
  console.error(`reset: сброс не удался, статус ${res.status}`);
  process.exit(1);
}
