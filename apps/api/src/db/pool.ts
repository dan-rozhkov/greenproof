import pg from 'pg';

export function createPool(connectionString: string): pg.Pool {
  // Ограниченное ожидание превращает исчерпание пула в ошибку, а не в зависание.
  return new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 15_000 });
}
