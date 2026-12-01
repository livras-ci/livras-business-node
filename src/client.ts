import { randomUUID } from 'node:crypto';
import type { components, operations } from './schema';
import { LivrasError } from './errors';

type S = components['schemas'];
type JsonBody<Op extends keyof operations> = operations[Op] extends { requestBody: { content: { 'application/json': infer B } } }
  ? B
  : operations[Op] extends { requestBody?: { content: { 'application/json': infer B } } }
    ? B
    : never;
type Query<Op extends keyof operations> = operations[Op] extends { parameters: { query?: infer Q } } ? NonNullable<Q> : never;

export type Quote = S['Quote'];
export type QuoteRequest = S['QuoteRequest'];
export type Order = S['Order'];
export type OrderList = S['OrderList'];
export type CreateOrderRequest = S['CreateOrderRequest'];
export type OrderStatus = S['OrderStatus'];
export type PaymentStatus = S['PaymentStatus'];
export type Settlement = S['Settlement'];
export type SettlementList = S['SettlementList'];
export type PickupPoint = S['PickupPoint'];
export type PickupPointInput = S['PickupPointInput'];
export type PickupPointPatch = S['PickupPointPatch'];
export type AddressSession = S['AddressSession'];
export type AddressSessionRequest = S['AddressSessionRequest'];
export type AddressExchange = S['AddressExchange'];
export type ListOrdersParams = Query<'listOrders'>;
export type ListSettlementsParams = Query<'listSettlements'>;

export interface LivrasOptions {
  /** Clé secrète `livras_test_sk_…` ou `livras_live_sk_…`. Serveur uniquement. */
  apiKey: string;
  baseUrl?: string;
  /** Délai maximal d'un appel, en millisecondes (défaut : 15 s). */
  timeoutMs?: number;
  /** Nouvelles tentatives sûres après une coupure réseau, un 429 ou un 5xx (défaut : 2). */
  maxRetries?: number;
  /** Pour les tests : un autre fetch. */
  fetch?: typeof fetch;
}

interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  idempotencyKey?: string;
  version?: number;
}

/** La version connue d'une commande : un nombre, ou la commande elle-même. */
export type VersionOf = number | { version: number };
const versionOf = (v: VersionOf) => (typeof v === 'number' ? v : v.version);

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Client de l'API Livras Business.
 *
 * ```ts
 * const livras = new Livras({ apiKey: process.env.LIVRAS_API_KEY! });
 * const quote = await livras.quotes.create({ location_id });
 * const order = await livras.orders.create({ quote_id: quote.quote_id, … });
 * ```
 */
export class Livras {
  readonly environment: 'test' | 'live';
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;

  readonly quotes = {
    /** Prix calculé par Livras ; un tarif sert une seule fois. */
    create: (body: QuoteRequest, opts: { idempotencyKey?: string } = {}) =>
      this.request<Quote>('POST', '/v1/quotes', { body, idempotencyKey: opts.idempotencyKey ?? `quote_${randomUUID()}` }),
  };

  readonly orders = {
    /**
     * Crée une commande. Sans clé fournie, la clé d'idempotence est tirée de
     * `external_reference` : relancer après une coupure ne crée jamais de doublon.
     * Un `payment_url` à null est une réponse valide, pas un échec de paiement.
     * Conservez `order_id` et utilisez `orders.get` pour le statut courant ;
     * ne rejouez pas la création pour obtenir un autre lien.
     */
    create: (body: CreateOrderRequest, opts: { idempotencyKey?: string } = {}) =>
      this.request<Order>('POST', '/v1/orders', { body, idempotencyKey: opts.idempotencyKey ?? `order:${body.external_reference}` }),
    list: (params: ListOrdersParams = {}) => this.request<OrderList>('GET', '/v1/orders', { query: params as RequestOptions['query'] }),
    /** Parcourt toutes les pages (synchronisation par curseur). */
    iterate: (params: Omit<ListOrdersParams, 'cursor'> = {}) => this.paginate<Order>('/v1/orders', params as RequestOptions['query']),
    /** Lit la commande et la disponibilité actuelle du lien privé, sans lancer de paiement. */
    get: (orderId: string) => this.request<Order>('GET', `/v1/orders/${encodeURIComponent(orderId)}`),
    /** Votre référence ou une note interne. Sans effet sur la livraison. */
    update: (orderId: string, body: JsonBody<'updateOrderReference'>, opts: { version: VersionOf }) =>
      this.request<Order>('PATCH', `/v1/orders/${encodeURIComponent(orderId)}`, { body, version: versionOf(opts.version) }),
    cancel: (orderId: string, body: { reason?: string | null } = {}, opts: { version?: VersionOf; idempotencyKey?: string } = {}) =>
      this.request<Order>('POST', `/v1/orders/${encodeURIComponent(orderId)}/cancel`, {
        body,
        version: opts.version === undefined ? undefined : versionOf(opts.version),
        idempotencyKey: opts.idempotencyKey ?? `cancel:${orderId}`,
      }),
    accept: (orderId: string, opts: { version: VersionOf }) =>
      this.request<Order>('POST', `/v1/orders/${encodeURIComponent(orderId)}/accept`, {
        version: versionOf(opts.version),
        idempotencyKey: `accept:${orderId}:${versionOf(opts.version)}`,
      }),
    refuse: (orderId: string, reason: string, opts: { version: VersionOf }) =>
      this.request<Order>('POST', `/v1/orders/${encodeURIComponent(orderId)}/refuse`, {
        body: { reason },
        version: versionOf(opts.version),
        idempotencyKey: `refuse:${orderId}:${versionOf(opts.version)}`,
      }),
    /** « Colis prêt » : mêmes règles que l'app Livras. */
    ready: (orderId: string, opts: { version: VersionOf }) =>
      this.request<Order>('POST', `/v1/orders/${encodeURIComponent(orderId)}/ready`, {
        version: versionOf(opts.version),
        idempotencyKey: `ready:${orderId}:${versionOf(opts.version)}`,
      }),
  };

  readonly settlements = {
    list: (params: ListSettlementsParams = {}) =>
      this.request<SettlementList>('GET', '/v1/settlements', { query: params as RequestOptions['query'] }),
    iterate: (params: Omit<ListSettlementsParams, 'cursor'> = {}) =>
      this.paginate<Settlement>('/v1/settlements', params as RequestOptions['query']),
  };

  readonly pickupPoints = {
    list: async () => (await this.request<{ data: PickupPoint[] }>('GET', '/v1/pickup-points')).data,
    create: (body: PickupPointInput, opts: { idempotencyKey?: string } = {}) =>
      this.request<PickupPoint>('POST', '/v1/pickup-points', { body, idempotencyKey: opts.idempotencyKey ?? `pickup_${randomUUID()}` }),
    update: (id: string, body: PickupPointPatch) => this.request<PickupPoint>('PATCH', `/v1/pickup-points/${encodeURIComponent(id)}`, { body }),
    delete: (id: string) => this.request<void>('DELETE', `/v1/pickup-points/${encodeURIComponent(id)}`),
  };

  readonly addressSessions = {
    /** Ouvre le sélecteur d'adresse pour un client (jeton de 15 minutes). */
    create: (body: AddressSessionRequest, opts: { idempotencyKey?: string } = {}) =>
      this.request<AddressSession>('POST', '/v1/address-sessions', { body, idempotencyKey: opts.idempotencyKey ?? `adr_${randomUUID()}` }),
    /** Échange le code de traitement reçu au retour (10 minutes, une seule fois). */
    exchange: (code: string) => this.request<AddressExchange>('POST', '/v1/address-sessions/exchange', { body: { code } }),
  };

  constructor(opts: LivrasOptions) {
    const g = globalThis as { window?: unknown; document?: unknown };
    if (typeof g.window !== 'undefined' && typeof g.document !== 'undefined') {
      throw new Error('@livras/business s’utilise sur votre serveur uniquement : une clé secrète dans un navigateur peut être volée.');
    }
    const match = /^livras_(test|live)_sk_[A-Za-z0-9_]{8,}$/.exec(opts.apiKey ?? '');
    if (!match) throw new Error('Clé API invalide : elle commence par livras_test_sk_ ou livras_live_sk_.');
    this.environment = match[1] as 'test' | 'live';
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? 'https://api.livras.online').replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxRetries = Math.max(0, opts.maxRetries ?? 2);
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private async *paginate<T>(path: string, query: RequestOptions['query'] = {}): AsyncGenerator<T> {
    let cursor: string | null | undefined;
    do {
      const page = await this.request<{ data: T[]; next_cursor: string | null }>('GET', path, { query: { ...query, cursor } });
      for (const item of page.data) yield item;
      cursor = page.next_cursor;
    } while (cursor);
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
      'User-Agent': 'livras-business-node/0.1.0',
    };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    if (opts.version !== undefined) headers['If-Match'] = String(opts.version);
    // On ne relance que ce qui ne peut pas créer de doublon.
    const retryable = method === 'GET' || Boolean(opts.idempotencyKey);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (retryable && attempt < this.maxRetries) {
          await sleep(this.backoff(attempt));
          continue;
        }
        throw new LivrasError(0, 'NETWORK', `Livras injoignable : ${(e as Error).message}`);
      }
      if (retryable && RETRY_STATUS.has(res.status) && attempt < this.maxRetries) {
        await sleep(this.backoff(attempt, res.headers.get('retry-after')));
        continue;
      }
      if (res.status === 204) return undefined as T;
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const err = (data as { error?: { code?: string; message?: string; request_id?: string } } | null)?.error;
        throw new LivrasError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? `Réponse ${res.status} de Livras`, err?.request_id, data);
      }
      return data as T;
    }
  }

  private backoff(attempt: number, retryAfter?: string | null): number {
    const seconds = retryAfter ? Number(retryAfter) : Number.NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
    return Math.min(300 * 2 ** attempt, 5_000) + Math.floor(Math.random() * 150);
  }
}
