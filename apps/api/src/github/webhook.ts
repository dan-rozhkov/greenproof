import { createHmac, timingSafeEqual } from 'node:crypto';

/** Проверка X-Hub-Signature-256: `sha256=<hex>` — HMAC-SHA256 от сырого тела. */
export function verifyWebhook(secret: string, rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const given = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}
