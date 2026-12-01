import { createHmac, timingSafeEqual } from 'node:crypto';
import type { components } from './schema';
import { LivrasWebhookError } from './errors';

export type WebhookEvent = components['schemas']['WebhookEvent'];
type HeaderBag = Record<string, string | string[] | undefined> | Headers;

function header(headers: HeaderBag, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const bag = headers as Record<string, string | string[] | undefined>;
  const key = Object.keys(bag).find((k) => k.toLowerCase() === name);
  const v = key ? bag[key] : undefined;
  return Array.isArray(v) ? v[0] : v;
}

const hmac = (secret: string, timestamp: number | string, payload: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');

/**
 * Signature Livras : `sha256=` + HMAC-SHA256(secret, `<horodatage>.<corps brut>`).
 * `previousSecret` ajoute `X-Livras-Signature-Previous`, comme Livras pendant les 24 h
 * qui suivent un changement de secret (utile pour vos tests).
 */
export function signWebhook(
  payload: string,
  secret: string,
  timestamp: number = Math.floor(Date.now() / 1000),
  previousSecret?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Livras-Signature': `sha256=${hmac(secret, timestamp, payload)}`,
    'X-Livras-Timestamp': String(timestamp),
  };
  if (previousSecret) headers['X-Livras-Signature-Previous'] = `sha256=${hmac(previousSecret, timestamp, payload)}`;
  return headers;
}

/**
 * Vérifie qu'un webhook vient bien de Livras, puis renvoie l'événement.
 *
 * - `payload` : le corps BRUT, tel que reçu (pas l'objet déjà analysé).
 * - `secret` : votre secret, ou une liste pendant les 24 h d'un changement de secret.
 * - Pendant ces 24 h, Livras joint aussi `X-Livras-Signature-Previous`, signée avec
 *   l'ancien secret : un serveur qui n'a pas encore le nouveau reste accepté.
 * - Refuse un appel de plus de 5 minutes (protection contre le rejeu).
 */
export function verifyWebhook(input: {
  payload: string | Buffer;
  headers: HeaderBag;
  secret: string | string[];
  toleranceSeconds?: number;
  now?: number;
}): WebhookEvent {
  const raw = typeof input.payload === 'string' ? input.payload : input.payload.toString('utf8');
  const signature = header(input.headers, 'x-livras-signature');
  const timestamp = header(input.headers, 'x-livras-timestamp');
  if (!signature || !timestamp) throw new LivrasWebhookError('missing_headers', 'En-têtes X-Livras-Signature ou X-Livras-Timestamp absents.');
  const ts = Number(timestamp);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(ts) || Math.abs(now - ts) > (input.toleranceSeconds ?? 300)) {
    throw new LivrasWebhookError('too_old', 'Webhook trop ancien ou horodatage invalide.');
  }
  const previous = header(input.headers, 'x-livras-signature-previous');
  const given = [signature, previous]
    .filter((s): s is string => Boolean(s))
    .map((s) => Buffer.from(s.replace(/^sha256=/, ''), 'hex'));
  const secrets = Array.isArray(input.secret) ? input.secret : [input.secret];
  const valid = secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(`${ts}.${raw}`).digest();
    return given.some((g) => expected.length === g.length && timingSafeEqual(expected, g));
  });
  if (!valid) throw new LivrasWebhookError('bad_signature', 'Signature invalide : cet appel ne vient pas de Livras.');
  try {
    return JSON.parse(raw) as WebhookEvent;
  } catch {
    throw new LivrasWebhookError('bad_payload', 'Corps du webhook illisible.');
  }
}
