import { beforeAll, describe, expect, it } from 'vitest';
import { Livras, LivrasError } from '../src/index';

/**
 * De bout en bout contre la démonstration du sélecteur (../livras-adresse,
 * « npm run dev »). Sauté si elle ne tourne pas.
 */
const BASE = process.env.LIVRAS_BASE_URL ?? 'http://localhost:4300';
const SITE = process.env.LIVRAS_SITE ?? 'http://localhost:4301';
const RETURN = `${SITE}/livraison/retour`;
let up = false;

beforeAll(async () => {
  up = await fetch(`${BASE}/`).then((r) => r.ok).catch(() => false);
});

describe('sélecteur d’adresse, avec la démonstration', () => {
  it('ouvre une session, le client confirme, le serveur échange le code une fois', async (ctx) => {
    if (!up) return ctx.skip();
    const livras = new Livras({ apiKey: 'livras_test_sk_demo_akwaba_0001', baseUrl: BASE });
    const session = await livras.addressSessions.create({ return_url: RETURN, state: 'sdk-node', mode: 'embedded' });
    expect(session.session_token).toMatch(/^ast_/);

    // Ce que fait le navigateur du client : chercher puis confirmer.
    const browser = { Authorization: `Session ${session.session_token}`, Origin: SITE };
    const places = (await (await fetch(`${BASE}/v1/address-sessions/current/places?q=pharmacie`, { headers: browser })).json()) as { place_ref: string }[];
    const confirm = (await (
      await fetch(`${BASE}/v1/address-sessions/current/confirm`, {
        method: 'POST',
        headers: { ...browser, 'Content-Type': 'application/json' },
        body: JSON.stringify({ place_ref: places[0]!.place_ref }),
      })
    ).json()) as { code: string };

    const loc = await livras.addressSessions.exchange(confirm.code);
    expect(loc.location_id).toMatch(/^loc_/);
    expect(loc.state).toBe('sdk-node');
    expect(loc.estimate.delivery_fee).toBeGreaterThan(0);

    const again = await livras.addressSessions.exchange(confirm.code).catch((e) => e);
    expect(again).toBeInstanceOf(LivrasError);
    expect(again.code).toBe('CODE_ALREADY_USED');
  });

  it('refuse une adresse de retour non déclarée', async (ctx) => {
    if (!up) return ctx.skip();
    const livras = new Livras({ apiKey: 'livras_test_sk_demo_akwaba_0001', baseUrl: BASE });
    await expect(livras.addressSessions.create({ return_url: 'https://pirate.example/x' })).rejects.toMatchObject({ code: 'RETURN_URL_NOT_ALLOWED' });
  });
});
