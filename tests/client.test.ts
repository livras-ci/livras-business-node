import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { Livras, LivrasError, LivrasWebhookError, signWebhook, verifyWebhook } from '../src/index';

const KEY = 'livras_test_sk_unit_0001';
type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** Un faux fetch qui rejoue des réponses et garde trace des appels. */
function fakeFetch(replies: (Response | Error)[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const next = replies.shift();
    if (!next) throw new Error('aucune réponse prévue');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { impl, calls };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const order = { order_id: 'LVR-1', version: 4, external_reference: 'CMD-1' };

describe('configuration', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
  });

  it('reconnaît l’environnement de la clé et refuse une clé mal formée', () => {
    expect(new Livras({ apiKey: KEY }).environment).toBe('test');
    expect(new Livras({ apiKey: 'livras_live_sk_abcdefgh' }).environment).toBe('live');
    expect(() => new Livras({ apiKey: 'pk_123' })).toThrow(/livras_test_sk_/);
  });

  it('refuse de fonctionner dans un navigateur', () => {
    Object.assign(globalThis, { window: {}, document: {} });
    expect(() => new Livras({ apiKey: KEY })).toThrow(/serveur uniquement/);
  });
});

describe('appels', () => {
  it('crée une commande avec une clé d’idempotence tirée de la référence', async () => {
    const f = fakeFetch([json(201, order)]);
    const livras = new Livras({ apiKey: KEY, baseUrl: 'https://api.test', fetch: f.impl });
    const r = await livras.orders.create({ quote_id: 'quo_1', external_reference: 'CMD-1', product_amount: 24500, recipient: { phone: '+2250700000000' } });
    expect(r.order_id).toBe('LVR-1');
    expect(f.calls[0]!.url).toBe('https://api.test/v1/orders');
    expect(f.calls[0]!.headers['Idempotency-Key']).toBe('order:CMD-1');
    expect(f.calls[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it('garde le lien nullable et relit la même commande, sans recréer de commande ni lien', async () => {
    const noLink = { ...order, order_status: 'pending', payment_status: 'pending', payment_url: null };
    const privateLink = 'https://paiement.example.invalid/business/pay/lien-prive-fictif';
    const f = fakeFetch([
      json(201, noLink),
      json(200, { ...noLink, payment_url: privateLink }),
      json(200, { ...noLink, payment_status: 'paid' }),
    ]);
    const livras = new Livras({ apiKey: KEY, baseUrl: 'https://api.test', fetch: f.impl });
    const created = await livras.orders.create({ quote_id: 'q', external_reference: 'CMD-1', product_amount: 100, recipient: { phone: '+2250700000000' } });
    expectTypeOf(created.payment_url).toEqualTypeOf<string | null>();
    expect(created).toMatchObject(noLink);
    expect((await livras.orders.get(created.order_id)).payment_url).toBe(privateLink);
    expect(await livras.orders.get(created.order_id)).toMatchObject({ payment_url: null, payment_status: 'paid' });
    expect(f.calls.map(({ method, url }) => [method, url])).toEqual([
      ['POST', 'https://api.test/v1/orders'],
      ['GET', 'https://api.test/v1/orders/LVR-1'],
      ['GET', 'https://api.test/v1/orders/LVR-1'],
    ]);
  });

  it('relance après un 503 ou une coupure, avec la même clé, puis réussit', async () => {
    const f = fakeFetch([json(503, {}, { 'Retry-After': '0' }), new TypeError('socket hang up'), json(201, order)]);
    const livras = new Livras({ apiKey: KEY, fetch: f.impl, maxRetries: 2 });
    await livras.orders.create({ quote_id: 'q', external_reference: 'CMD-1', product_amount: 100, recipient: { phone: '+2250700000000' } });
    expect(f.calls).toHaveLength(3);
    expect(new Set(f.calls.map((c) => c.headers['Idempotency-Key']))).toEqual(new Set(['order:CMD-1']));
  });

  it('ne relance jamais l’échange d’un code (usage unique)', async () => {
    const f = fakeFetch([json(503, {}, { 'Retry-After': '0' })]);
    const livras = new Livras({ apiKey: KEY, fetch: f.impl });
    await expect(livras.addressSessions.exchange('lvc_AAAAAAAAAAAAAA')).rejects.toMatchObject({ status: 503 });
    expect(f.calls).toHaveLength(1);
  });

  it('transforme une erreur Livras en LivrasError lisible', async () => {
    const f = fakeFetch([json(422, { error: { code: 'SHOP_REQUIRED', message: 'La boutique est obligatoire.', request_id: 'req_1' } })]);
    const livras = new Livras({ apiKey: KEY, fetch: f.impl });
    const e = await livras.quotes.create({ location_id: 'loc_1' }).catch((x) => x);
    expect(e).toBeInstanceOf(LivrasError);
    expect(e).toMatchObject({ status: 422, code: 'SHOP_REQUIRED', requestId: 'req_1', message: 'La boutique est obligatoire.' });
  });

  it('envoie la version connue dans If-Match', async () => {
    const f = fakeFetch([json(200, { ...order, version: 5 })]);
    const livras = new Livras({ apiKey: KEY, fetch: f.impl });
    await livras.orders.ready('LVR-1', { version: order });
    expect(f.calls[0]!.headers['If-Match']).toBe('4');
    expect(f.calls[0]!.url).toMatch(/\/v1\/orders\/LVR-1\/ready$/);
  });

  it('parcourt toutes les pages de la synchronisation', async () => {
    const f = fakeFetch([
      json(200, { data: [{ order_id: 'A' }, { order_id: 'B' }], next_cursor: 'c2' }),
      json(200, { data: [{ order_id: 'C' }], next_cursor: null }),
    ]);
    const livras = new Livras({ apiKey: KEY, fetch: f.impl });
    const ids: string[] = [];
    for await (const o of livras.orders.iterate({ updated_since: '2026-11-13T10:00:00Z', limit: 2 })) ids.push(o.order_id);
    expect(ids).toEqual(['A', 'B', 'C']);
    expect(new URL(f.calls[1]!.url).searchParams.get('cursor')).toBe('c2');
    expect(new URL(f.calls[1]!.url).searchParams.get('updated_since')).toBe('2026-11-13T10:00:00Z');
  });
});

describe('webhooks', () => {
  const secret = 'whsec_unit_test';
  const payload = JSON.stringify({ id: 'evt_1', event: 'order.updated', created_at: '2026-11-13T10:00:00Z', data: { order_id: 'LVR-1', version: 5 } });

  it('accepte un appel signé par Livras', () => {
    const headers = signWebhook(payload, secret);
    expect(verifyWebhook({ payload, headers, secret }).event).toBe('order.updated');
  });

  it('accepte l’ancien et le nouveau secret pendant un changement', () => {
    const headers = signWebhook(payload, 'whsec_ancien');
    expect(verifyWebhook({ payload, headers, secret: ['whsec_nouveau', 'whsec_ancien'] }).id).toBe('evt_1');
  });

  it('accepte la signature de secours tant que le serveur a encore l’ancien secret', () => {
    // Juste après un changement de secret : Livras signe avec le nouveau, et avec l'ancien en secours.
    const headers = signWebhook(payload, 'whsec_nouveau', undefined, 'whsec_ancien');
    expect(headers['X-Livras-Signature-Previous']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhook({ payload, headers, secret: 'whsec_ancien' }).id).toBe('evt_1');
    expect(verifyWebhook({ payload, headers, secret: 'whsec_nouveau' }).id).toBe('evt_1');
    // La signature de secours ne vaut que pour l'ancien secret, jamais pour un autre.
    expect(() => verifyWebhook({ payload, headers, secret: 'whsec_autre' })).toThrow(LivrasWebhookError);
    // Et elle ne remplace pas l'en-tête principal, toujours obligatoire.
    const onlyPrevious = { 'X-Livras-Signature-Previous': headers['X-Livras-Signature-Previous'], 'X-Livras-Timestamp': headers['X-Livras-Timestamp'] };
    expect(() => verifyWebhook({ payload, headers: onlyPrevious, secret: 'whsec_ancien' })).toThrow('absents');
  });

  it('refuse un corps modifié, un mauvais secret et un appel trop ancien', () => {
    const headers = signWebhook(payload, secret);
    const reason = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as LivrasWebhookError).reason;
      }
      return 'ok';
    };
    expect(reason(() => verifyWebhook({ payload: payload.replace('LVR-1', 'LVR-2'), headers, secret }))).toBe('bad_signature');
    expect(reason(() => verifyWebhook({ payload, headers, secret: 'autre' }))).toBe('bad_signature');
    const old = signWebhook(payload, secret, Math.floor(Date.now() / 1000) - 3600);
    expect(reason(() => verifyWebhook({ payload, headers: old, secret }))).toBe('too_old');
    expect(reason(() => verifyWebhook({ payload, headers: {}, secret }))).toBe('missing_headers');
  });
});
