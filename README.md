# payload-cod-adapter

[![npm version](https://img.shields.io/npm/v/payload-cod-adapter.svg)](https://www.npmjs.com/package/payload-cod-adapter)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Cash-on-Delivery (COD / _Pouzeće_) payment adapter for the [PayloadCMS](https://payloadcms.com/) ecommerce plugin.

Lets shoppers pay in cash when the courier hands over the package. No external payment gateway, no redirect — the order is created directly from the transaction once the customer confirms checkout. A configurable surcharge can be added to the cart total to recover the courier's COD handling fee.

## Current version

`0.2.0` (per `package.json`).

## Installation

```bash
pnpm add payload-cod-adapter
```

## Peer dependencies

```jsonc
{
  "@payloadcms/plugin-ecommerce": "^3.81.0",
  "payload": "^3.81.0",
  "payload-payment-shared": "^0.1.0"
}
```

`payload-payment-shared` (commit `0cd6307e`) is a hard peer — see [Shared payment runtime](#shared-payment-runtime) below.

## Shared payment runtime

This adapter delegates all of its cross-cutting concerns to the shared `payload-payment-shared` package, which is consumed via the workspace peer dep:

| Symbol from `payload-payment-shared` | Used here for                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `PaymentError`                       | Single error class. `instanceof PaymentError` works across all four payment adapters.        |
| `resolveCustomerId(req, email)`      | Authenticated user → real id; guest → `null`. Never email-looks-up by default (see commit `0ab525c2`). |

The local `src/resolveCustomerId.ts` file is kept only as a re-export shim for legacy imports; new call sites should import from `payload-payment-shared` directly.

## Quick Start

### Server

```typescript
// payload.config.ts
import { buildConfig } from 'payload'
import { ecommercePlugin } from '@payloadcms/plugin-ecommerce'
import { codAdapter } from 'payload-cod-adapter'

export default buildConfig({
  plugins: [
    ecommercePlugin({
      payments: {
        paymentMethods: [
          codAdapter({
            label: 'Pouzeće',
            surchargeAmount: 200, // 200 RSD added to order total
          }),
        ],
      },
    }),
  ],
})
```

### Client

```typescript
// providers.tsx
import { EcommerceProvider } from '@payloadcms/plugin-ecommerce/client/react'
import { codAdapterClient } from 'payload-cod-adapter/client'

export function Providers({ children }) {
  return (
    <EcommerceProvider
      paymentMethods={[codAdapterClient({ label: 'Pouzeće' })]}
    >
      {children}
    </EcommerceProvider>
  )
}
```

The client adapter declares `initiatePayment: true` and `confirmOrder: true` — both phases run server-side via the standard ecommerce plugin endpoints; there is no payment form to render.

## Configuration

### `codAdapter(config)`

| Option            | Type                                  | Default       | Description                                                                                                       |
| ----------------- | ------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `surchargeAmount` | `number`                              | `200`         | COD surcharge in **full currency units** (e.g. `200` = 200 RSD). Added to the order total and copied to the order. |
| `label`           | `string`                              | `'Pouzeće'`   | Admin/checkout display label.                                                                                     |
| `locale`          | `string`                              | `'rs'`        | Reserved for future redirect URLs. Currently unused (no redirect happens).                                        |
| `serverUrl`       | `string`                              | env / unused  | Reserved. Currently unused.                                                                                       |
| `groupOverrides`  | `{ fields?, admin? }`                 | —             | Override the `cod` group on the `transactions` collection.                                                        |

### `codAdapterClient(config)`

| Option  | Type     | Default     | Description                              |
| ------- | -------- | ----------- | ---------------------------------------- |
| `label` | `string` | `'Pouzeće'` | Display label inside `EcommerceProvider`. |

## Runtime behaviour

### Success path

1. **Cart validation** — currency, cart subtotal (cents) and customer email are mandatory. Throws `PaymentError('CURRENCY_REQUIRED' | 'CUSTOMER_EMAIL_REQUIRED' | 'CART_INVALID')` otherwise.
2. **Customer resolution** — `resolveCustomerId(req, email)` returns the authenticated user id, or `null` for guests (no email lookup, by design).
3. **Server-side total recalc** — `subtotal − discount + shipping + surcharge`. If the client-supplied `pricing.grandTotal` differs by more than 1 currency unit, a `payload.logger.warn` is emitted but the **server** total is what gets persisted.
4. **Transaction created** with `status: 'pending'`, threaded through `req` so the multi-tenant `assignTenantFromCurrency` hook can read `x-tenant-id`. Includes the full pricing breakdown plus addresses, OSS data, invoice type and tax number when present.
5. `initiatePayment` returns `{ message, transactionID }` **without a `redirect`** — the client treats the missing `redirect` as a signal to call `confirmOrder` inline, no third-party round-trip.
6. **`confirmOrder({ transactionId })`** loads the transaction (depth 2 to populate cart items), guards against double creation via the existing `transaction.order` link, builds order items with currency-specific prices (`priceInRSD`, `salePriceInRSD`, etc.) and creates the order with `status: 'processing'`. Cart is marked `purchasedAt`. Transaction is linked to the order but its status stays `pending` — it flips to `succeeded` only when the courier collects the cash (handled outside this adapter).

### Failure paths

- Validation errors throw `PaymentError` with structured `code` (`CURRENCY_REQUIRED`, `CUSTOMER_EMAIL_REQUIRED`, `CART_INVALID`, `TRANSACTION_ID_REQUIRED`, `TRANSACTION_NOT_FOUND`).
- Other initiation errors are caught, logged via `payload.logger.error` and re-wrapped as `PaymentError('COD_INIT_FAILED', { cause })`.
- Confirmation errors wrap as `PaymentError('COD_CONFIRM_FAILED', { cause })`. `PaymentError` instances are re-thrown unchanged so callers can `instanceof`-discriminate.

### Idempotency

`confirmOrder` short-circuits if `transaction.order` is already populated — re-runs return the existing order id, never duplicate.

### Guest-checkout note

`confirmOrder` no longer requires `req.user`. The transaction id itself is the authorisation token: an attacker would need to know it **and** have minted the prior `initiatePayment` call. This matches the Comgate + CorvusPay confirm flows (commit `0ab525c2` — _drop guest auth gate, thread req, secure resolveCustomerId_).

## Transaction `cod` group

Stored on the `transactions` collection (gated by `paymentMethod === 'cod'`):

| Field             | Type     | Description                |
| ----------------- | -------- | -------------------------- |
| `surchargeAmount` | `number` | COD surcharge applied (RSD). |

Override via `groupOverrides.fields` if you need extra columns.

## TypeScript

```typescript
import { codAdapter } from 'payload-cod-adapter'
import { codAdapterClient } from 'payload-cod-adapter/client'
import type { CodAdapterArgs } from 'payload-cod-adapter'
import type { CodAdapterClientArgs } from 'payload-cod-adapter/client'
```

## Recent changes

| Commit     | Change                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `0ab525c2` | P1 hardening — shared `PaymentError`, drop guest auth gate, thread `req`, secure `resolveCustomerId`. |
| `cca647c9` | OSS VAT pass-through for EU cross-border deliveries.                                                  |
| `40502ef1` | Pass `req` to transaction create so the multi-tenant hook can read `x-tenant-id`.                     |
| `5573aa7b` | Link transactions to customer via email lookup (now centralised in shared package).                   |
| `441c8951` | Initial publish at `0.1.0` alongside CorvusPay/Comgate `0.3.0`.                                       |
| `2209d361` | Convert package to ESM-first (`type: module`).                                                        |
| `5533b8a1` | Replace `Record` casts with shared utilities.                                                         |
| `79727b4d` | Ship `codAdapterClient` — fixes "payment initialization error" on voxberg.rs.                         |
| `9fa6cf10` | Initial implementation.                                                                               |

## Webhook

No webhook required — order is finalized inline at checkout, no async confirmation. Unlike Comgate / CorvusPay, there's no redirect flow or callback URL to register.

## Env vars

None — surcharge is configured via plugin options at registration time. See `apps/voxberg/src/payload.config.ts` for the wiring.

## License

MIT © [blaze IT s.r.o.](https://www.blazeit.sk/)
