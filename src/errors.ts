/** Erreur renvoyée par l'API Livras, avec son code stable (SHOP_REQUIRED, VERSION_CONFLICT…). */
export class LivrasError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  /** Corps complet de la réponse (pour VERSION_CONFLICT : la commande à jour). */
  readonly body: unknown;

  constructor(status: number, code: string, message: string, requestId?: string, body?: unknown) {
    super(message);
    this.name = 'LivrasError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.body = body;
  }
}

/** Signature de webhook absente, fausse ou trop ancienne. */
export class LivrasWebhookError extends Error {
  readonly reason: 'missing_headers' | 'bad_signature' | 'too_old' | 'bad_payload';

  constructor(reason: LivrasWebhookError['reason'], message: string) {
    super(message);
    this.name = 'LivrasWebhookError';
    this.reason = reason;
  }
}
