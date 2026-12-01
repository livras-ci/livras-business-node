# @livras/business

Client Node.js de l'API Livras Business. Référence de l'API : https://business.livras.ci/docs/

**Serveur uniquement.** Le client refuse de fonctionner dans un navigateur, parce qu'une clé secrète y serait volée.

```bash
npm install @livras/business
```

## Démarrer

```ts
import { Livras } from '@livras/business';

const livras = new Livras({ apiKey: process.env.LIVRAS_API_KEY! }); // livras_test_sk_… ou livras_live_sk_…

// 1. Le client choisit son adresse (sélecteur Livras)
const session = await livras.addressSessions.create({
  return_url: 'https://boutique.ci/livraison/retour',
  state: 'panier-1048',
  mode: 'redirect',
});
// → rediriger le client vers session.hosted_url

// 2. Au retour (?code=…) : échanger le code, côté serveur
const place = await livras.addressSessions.exchange(code);

// 3. Tarif puis commande (le prix vient toujours de Livras)
const quote = await livras.quotes.create({ location_id: place.location_id });
const order = await livras.orders.create({
  quote_id: quote.quote_id,
  external_reference: 'CMD-2026-1048',
  product_amount: 24500,
  shop: { name: 'Kady Fashion', phone: '+2250555402118' }, // marketplace uniquement
  marketplace_commission: { type: 'PERCENTAGE', value: 10 }, // facultatif
  recipient: { name: 'Awa Koné', phone: '+2250700000000' },
  success_url: 'https://boutique.ci/livras/merci', // facultatif : retour après Wave (adresse déclarée)
});
// Conservez order.order_id. payment_url vaut une URL privée ou null.
```

**Paiement :** toujours en ligne, par Wave, via Livras. Aucun paiement en espèces ni à la livraison, quel que soit le canal. Livras verse ensuite directement la boutique (et la marketplace, si une commission est prévue).

**Quel profil choisir ?** Pour votre propre boutique, choisissez **Vente directe** et omettez `shop` et `marketplace_commission`. Pour une **Marketplace**, envoyez le vendeur dans `shop`. Avant sa première commande réelle, faites vérifier son numéro de reversement dans le portail. Il n’a pas besoin de créer un compte dans l’app Livras. Le numéro d’une autre marketplace ne suffit pas.

Si la création répond explicitement **422 `SHOP_PAYOUT_NOT_VERIFIED`**, aucune commande ni aucun paiement n’a été créé. Après vérification, utilisez le même devis s’il est encore valable, la même référence commerciale et une **nouvelle clé d’idempotence** pour cette demande corrigée. Si vous n’avez pas reçu de réponse, c’est différent : rejouez la demande avec sa **clé d’origine**.

N’affichez le bouton « Payer » que si `payment_url` est fourni et que `payment_status` et `order_status` valent tous les deux `pending`. La page Livras vérifie encore le délai de paiement. Ne partagez le lien qu’avec le destinataire prévu, sans le journaliser. Un lien `null` ou devenu indisponible ne signifie pas que le paiement a échoué.

```ts
// Statut actuel : ne recréez pas la commande et ne construisez pas de lien avec son ID.
const current = await livras.orders.get(order.order_id);
const paymentLink =
  current.payment_status === 'pending' && current.order_status === 'pending'
    ? current.payment_url
    : null;
```

Si la création a perdu sa réponse, rejouez seulement la même demande avec la même clé d’idempotence. Ce rejeu restitue la réponse d’origine ; pour la disponibilité actuelle et le statut, relisez la commande.

## Synchroniser et traiter

```ts
for await (const o of livras.orders.iterate({ updated_since: lastSync })) {
  // commandes de l'API et de l'app Livras (boutique reliée)
}

await livras.orders.ready(order.order_id, { version: order }); // « Colis prêt »
await livras.orders.update(order.order_id, { internal_note: 'Préparé par Aya' }, { version: 5 });
```

Chaque action envoie la version connue de la commande. Si quelqu'un a agi dans l'app entre-temps, Livras répond `VERSION_CONFLICT` : `error.body` contient la commande à jour.

## Webhooks (Express)

```ts
import express from 'express';
import { verifyWebhook, LivrasWebhookError } from '@livras/business';

app.post('/webhooks/livras', express.raw({ type: 'application/json' }), (req, res) => {
  try {
    const event = verifyWebhook({ payload: req.body, headers: req.headers, secret: process.env.LIVRAS_WEBHOOK_SECRET! });
    // Ignorer un event.id déjà traité, et une data.version plus ancienne que la vôtre.
    res.sendStatus(200);
  } catch (e) {
    res.sendStatus(e instanceof LivrasWebhookError ? 400 : 500);
  }
});
```

Le corps doit rester **brut** : la signature porte sur les octets reçus. Pendant un changement de secret, passez `secret: [nouveau, ancien]`.

## Ce que fait le client pour vous

| Comportement | Détail |
|---|---|
| Idempotence | Une clé d'idempotence sur chaque création. Pour une commande, elle vient de `external_reference` : relancer ne crée jamais de doublon. |
| Relances | Seulement si elles sont sûres (lecture ou appel avec clé d'idempotence), après une coupure, un 429 ou un 5xx, en respectant `Retry-After`. Jamais pour l'échange d'un code, qui ne sert qu'une fois. |
| Erreurs | `LivrasError` avec `status`, `code` (`SHOP_REQUIRED`, `VERSION_CONFLICT`…), `requestId`, et un message simple en français. |

## Développement

| Commande | Rôle |
|---|---|
| `npm run generate` | régénère `src/schema.d.ts` depuis la référence OpenAPI |
| `npm run build` | `dist/` en ESM et CommonJS |
| `npm test` | tests unitaires, plus le parcours complet si la démonstration de `../livras-adresse` tourne |
