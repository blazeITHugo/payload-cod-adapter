import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Field, GroupField, JsonObject } from 'payload'
// Shared resolveCustomerId defaults to the secure "no email lookup"
// behaviour (previously only Comgate did this; COD + CorvusPay happily
// linked guest checkouts to existing users via email — account-takeover
// vector). The local `./resolveCustomerId` file is now a re-export shim.
import {
  resolveCustomerId,
  PaymentError,
  asTransactionDoc,
  withPaymentLock,
  resolveOrderItemPrice,
  calcSubscriptionDiscountCents,
  type Currency,
  type PricingContext,
} from 'payload-payment-shared'

/**
 * Supported COD currencies (ISO 4217), narrowed from the shared `Currency`
 * superset in `payload-payment-shared`. RSD = Pouzeće (Serbia), CZK = Dobírka
 * (Czechia), EUR = Dobierka (Slovakia). Narrowing here keeps the union
 * structurally compatible with cart / order / invoice code that types
 * `currency` as the wide `Currency`.
 * The adapter itself is currency-agnostic at runtime (no per-currency gate);
 * which markets surface COD is decided by the storefront payment step.
 */
export type CodCurrency = Extract<Currency, 'RSD' | 'CZK' | 'EUR'>

export interface CodAdapterArgs {
  /** COD surcharge amount in full currency units (e.g. 200 for 200 RSD) */
  surchargeAmount?: number
  /** Label shown in admin UI */
  label?: string
  /** Locale for redirect URLs */
  locale?: string
  /** Server URL override */
  serverUrl?: string
  /** Override group fields */
  groupOverrides?: {
    fields?: ((args: { defaultFields: Field[] }) => Field[]) | Field[]
    admin?: Record<string, unknown>
  }
}

/**
 * Cash on Delivery (Pouzeće) payment adapter for PayloadCMS ecommerce plugin
 *
 * Creates orders directly without redirecting to an external payment gateway.
 * Optionally adds a surcharge to the order total.
 */
export const codAdapter = (config: CodAdapterArgs = {}): PaymentAdapter => {
  const {
    surchargeAmount = 200,
    label = 'Pouzeće',
    locale: _locale = 'rs',
    serverUrl: _serverUrl,
    groupOverrides,
  } = config

  /**
   * Initiate a COD payment — creates a transaction record but does NOT redirect
   */
  const initiatePayment: PaymentAdapter['initiatePayment'] = async ({
    data,
    req,
    transactionsSlug,
  }) => {
    const payload = req.payload
    const currency = data.currency

    if (!currency) {
      throw new PaymentError('Currency is required.', { code: 'CURRENCY_REQUIRED' })
    }

    const cart = data.cart as
      | {
          id: string | number
          subtotal: number
          pricingContext?: PricingContext
          items: Array<{
            product: { title?: string; name?: string } | string | number
            quantity: number
          }>
        }
      | undefined

    const customerEmail =
      data.customerEmail || (req.user?.collection === 'users' ? req.user.email : undefined)

    if (!customerEmail) {
      throw new PaymentError('Customer email is required.', { code: 'CUSTOMER_EMAIL_REQUIRED' })
    }

    const customerId = await resolveCustomerId(req, customerEmail)

    if (!cart || typeof cart.subtotal !== 'number') {
      throw new PaymentError('Valid cart with subtotal is required.', {
        code: 'CART_INVALID',
      })
    }

    // Resolve the cart's pricing tier so it can be stamped on the transaction
    // (and copied to the order at confirmOrder). Prefer the value the plugin
    // passed on the cart; fall back to a direct read when it's absent.
    let pricingContext: PricingContext = cart.pricingContext ?? 'b2c'
    // Subscribe & Save discount (cents), recomputed server-side from the cart's
    // `subscriptionAssignments[]` snapshot so the charged amount reflects it.
    let subscriptionDiscountCents = 0
    if (typeof cart.id === 'number') {
      try {
        const cartDoc = await payload.findByID({
          collection: 'carts',
          id: cart.id,
          depth: 0,
          overrideAccess: true,
          req,
        })
        if (
          cart.pricingContext == null &&
          (cartDoc as { pricingContext?: PricingContext })?.pricingContext === 'b2b'
        ) {
          pricingContext = 'b2b'
        }
        subscriptionDiscountCents = calcSubscriptionDiscountCents(
          (cartDoc as { subscriptionAssignments?: unknown }).subscriptionAssignments,
        )
      } catch {
        // Cart not found — keep the default b2c context and no subscription discount.
      }
    }

    // Calculate total (same pattern as CorvusPay adapter)
    const additionalData = data as Record<string, unknown>
    const discount = additionalData.discount as { calculatedAmount?: number } | undefined
    const shippingMethod = additionalData.shippingMethod as { cost?: number } | undefined
    const shippingAddress = additionalData.shippingAddress as Record<string, unknown> | undefined
    const billingAddress = additionalData.billingAddress as Record<string, unknown> | undefined
    const pricing = additionalData.pricing as Record<string, unknown> | undefined

    const subtotalCents = cart.subtotal
    const promoDiscountCents = discount?.calculatedAmount || 0
    // Total monetary discount = promo + Subscribe & Save (recomputed server-side).
    const discountCents = promoDiscountCents + subscriptionDiscountCents
    const shippingCents = Math.round((shippingMethod?.cost || 0) * 100)
    const surchargeCents = surchargeAmount * 100

    const cartTotalCents =
      Math.max(0, subtotalCents - discountCents) + shippingCents + surchargeCents
    const cartTotal = cartTotalCents / 100

    // Server-side recalculation — never trust client-supplied grandTotal
    if (pricing?.grandTotal != null && Math.abs((pricing.grandTotal as number) - cartTotal) > 1) {
      payload.logger.warn({
        msg: '[COD] Client-supplied grandTotal differs from server calculation',
        clientGrandTotal: pricing.grandTotal,
        calculatedGrandTotal: cartTotal,
        difference: Math.abs((pricing.grandTotal as number) - cartTotal),
      })
    }

    try {
      // Serialise concurrent initiatePayment calls for the same cart: the
      // idempotency check + transaction create must be atomic, else a
      // double-tapped "place order" slips two pending COD txns past the check
      // and mints two orders (confirmOrder locks on the txn id, so it cannot
      // catch this). Mirrors payload-terms-adapter. Guest COD carts are still
      // numeric rows so cart.id keys guests too; a non-numeric cart.id (edge)
      // runs unlocked — a pre-existing gap, matched by terms.
      const runInit = async (lockedReq: typeof req) => {
        // Idempotency: reuse any existing pending COD txn for the same cart so
        // retries/double-taps land on one row.
        if (typeof cart.id === 'number') {
          const existing = await payload.find({
            collection: transactionsSlug as 'transactions',
            overrideAccess: true,
            req: lockedReq,
            limit: 1,
            where: {
              and: [
                { paymentMethod: { equals: 'cod' } },
                { status: { equals: 'pending' } },
                { cart: { equals: cart.id } },
                { order: { exists: false } },
              ],
            },
          })
          const existingTxn = existing.docs[0] as { id: number | string } | undefined
          if (existingTxn?.id != null) {
            payload.logger.info(
              `[COD] Reusing pending transaction ${existingTxn.id} for cart ${cart.id}`,
            )
            return {
              message: 'COD payment already initiated',
              transactionID: existingTxn.id,
            }
          }
        }

        // Create transaction record — pass req so assignTenantFromCurrency hook
        // can read x-tenant-id header from the request
        const transaction = await payload.create({
          collection: transactionsSlug as 'transactions',
          req: lockedReq,
          data: {
            paymentMethod: 'cod' as const,
            status: 'pending' as const,
            amount: cartTotal,
            currency,
            cart: typeof cart.id === 'number' ? cart.id : undefined,
            ...(customerId != null ? { customer: customerId } : {}),
            customerEmail,
            pricingContext,
            paymentSurcharge: surchargeAmount,
            // Store additional data for order creation
            ...(additionalData.discount ? { discount: additionalData.discount } : {}),
            ...(additionalData.shippingMethod
              ? { shippingMethod: additionalData.shippingMethod }
              : {}),
            ...(shippingAddress ? { shippingAddress } : {}),
            ...(billingAddress ? { billingAddress } : {}),
            // Pricing breakdown (flat fields matching Transaction schema)
            ...(pricing
              ? {
                  ...(pricing.subtotal != null ? { subtotal: pricing.subtotal } : {}),
                  ...(pricing.discountAmount != null
                    ? { discountAmount: pricing.discountAmount }
                    : {}),
                  ...(pricing.shippingCost != null ? { shippingCost: pricing.shippingCost } : {}),
                  ...(pricing.grandTotal != null ? { grandTotal: cartTotal } : {}),
                  ...(pricing.freeShipping != null ? { freeShipping: pricing.freeShipping } : {}),
                }
              : {}),
            ...(additionalData.invoiceType ? { invoiceType: additionalData.invoiceType } : {}),
            ...(additionalData.taxNumber ? { taxNumber: additionalData.taxNumber } : {}),
            ...(discountCents > 0 ? { subtotalBeforeDiscount: subtotalCents / 100 } : {}),
            ...(additionalData.ossData ? { ossData: additionalData.ossData } : {}),
          },
        })

        payload.logger.info(
          `[COD] Transaction ${transaction.id} created for ${cartTotal} ${currency}`,
        )

        // No redirect — COD flow continues on the client
        return {
          message: 'COD payment initiated',
          transactionID: transaction.id,
          // No `redirect` field — this signals the client to handle order confirmation inline
        }
      }

      return typeof cart.id === 'number'
        ? await withPaymentLock(payload, req, `cod-init:${cart.id}`, runInit)
        : await runInit(req)
    } catch (error) {
      payload.logger.error(error, 'Error initiating COD payment')
      if (error instanceof PaymentError) throw error
      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error initiating COD payment',
        { code: 'COD_INIT_FAILED', cause: error },
      )
    }
  }

  /**
   * Confirm a COD order — creates the order from transaction data
   */
  const confirmOrder: PaymentAdapter['confirmOrder'] = async ({
    data,
    ordersSlug = 'orders',
    req,
    transactionsSlug = 'transactions',
    cartsSlug = 'carts',
  }) => {
    const payload = req.payload

    // Previously this required `req.user` — but `initiatePayment` accepts
    // guest email-only checkouts, so rejecting guests at confirm
    // stranded them with a pending transaction and no way forward.
    // Comgate + CorvusPay confirmOrder both run without a user (webhook
    // path). The transaction id itself is the authorization token:
    // the attacker would need to know it AND forge the prior
    // `initiatePayment` call that minted it.

    const transactionId = data.transactionId as string | number

    if (!transactionId) {
      throw new PaymentError('Transaction ID is required for COD confirmation', {
        code: 'TRANSACTION_ID_REQUIRED',
      })
    }

    try {
      interface CodTransaction {
        id: string | number
        amount: number
        currency?: string
        customerEmail?: string
        paymentSurcharge?: number
        order?: { id: number } | number | null
        pricingContext?: PricingContext
        cart?: {
          id: string | number
          items: Array<{ product: unknown; variant?: unknown; quantity: number }>
        }
        subtotal?: number
        discountAmount?: number
        shippingCost?: number
        grandTotal?: number
        freeShipping?: boolean
        billingAddress?: Record<string, unknown>
        invoiceType?: string
        taxNumber?: string
        [key: string]: unknown
      }

      // First read (outside the lock) — short-circuit if the order is
      // already linked. COD is user-driven so the duplicate-webhook race
      // is less common than gateway adapters, but the same UX-pattern
      // (double-tap "Place order") still benefits from the guard.
      const initialResults = await payload.find({
        collection: transactionsSlug as 'transactions',
        overrideAccess: true,
        where: { id: { equals: transactionId } },
        depth: 0,
        limit: 1,
      })

      if (initialResults.docs.length === 0) {
        throw new PaymentError('Transaction not found', { code: 'TRANSACTION_NOT_FOUND' })
      }

      const initialTx = asTransactionDoc<CodTransaction>(initialResults.docs[0])
      if (initialTx.order) {
        const existingOrderId = typeof initialTx.order === 'object' && initialTx.order !== null
          ? (initialTx.order as { id: number }).id
          : (initialTx.order as number)
        return {
          message: 'Order already confirmed',
          orderID: existingOrderId,
          transactionID: initialTx.id,
          customerEmail: initialTx.customerEmail,
        }
      }

      const initialTenantRaw = (initialTx as { tenant?: unknown }).tenant
      const initialTenantId =
        typeof initialTenantRaw === 'object' && initialTenantRaw !== null
          ? (initialTenantRaw as { id: number | string }).id
          : (initialTenantRaw as number | string | undefined)
      const lockKey = `${transactionId}:cod:${initialTenantId ?? 'no-tenant'}`

      return await withPaymentLock(payload, req, lockKey, async (req) => {
        // Re-fetch INSIDE the lock — guard against double-tap creating
        // two orders for the same COD transaction.
        const transactionsResults = await payload.find({
          collection: transactionsSlug as 'transactions',
          overrideAccess: true,
          req,
          where: { id: { equals: transactionId } },
          depth: 2,
          limit: 1,
        })

        if (transactionsResults.docs.length === 0) {
          throw new PaymentError('Transaction not found', { code: 'TRANSACTION_NOT_FOUND' })
        }

        const transaction = asTransactionDoc<CodTransaction>(transactionsResults.docs[0])

        // Serialised idempotent short-circuit
        if (transaction.order) {
          const existingOrderId = typeof transaction.order === 'object' && transaction.order !== null
            ? (transaction.order as { id: number }).id
            : (transaction.order as number)
          return { message: 'Order already confirmed', orderID: existingOrderId, transactionID: transaction.id, customerEmail: transaction.customerEmail }
        }

        // Extract order items from cart — unit price re-derived via the shared
        // resolver so b2c (retail, honours salePrice) and b2b (wholesale tier)
        // stay consistent across every adapter.
        const orderPricingContext: PricingContext = transaction.pricingContext || 'b2c'
        const orderItems =
          transaction.cart?.items?.map((item) => {
            const product =
              typeof item.product === 'object' && item.product !== null
                ? (item.product as Record<string, unknown>)
                : null
            const variant =
              item.variant && typeof item.variant === 'object'
                ? (item.variant as Record<string, unknown>)
                : null
            const source = variant || product
            const price = resolveOrderItemPrice(
              source,
              transaction.currency || 'EUR',
              orderPricingContext,
            )

            return {
              product: product ? (product.id as number) : item.product,
              variant: variant ? (variant.id as number) : item.variant,
              quantity: item.quantity,
              priceAtPurchase: price / 100, // cents → decimal
              name: (product?.title as string) || undefined,
            }
          }) || []

        // Create order — prefer the customer stored on the transaction
        // (set during initiatePayment). If guest, this stays undefined;
        // the order keeps customerEmail. Never fall back to `req.user?.id`
        // — see CorvusPay adapter for the shared-computer rationale.
        const storedCustomerId =
          typeof transaction.customer === 'object' && transaction.customer !== null
            ? (transaction.customer as { id: number }).id
            : typeof transaction.customer === 'number'
              ? transaction.customer
              : undefined
        const orderData = {
          customer: storedCustomerId || undefined,
          customerEmail: transaction.customerEmail,
          items: orderItems,
          amount: transaction.amount,
          currency: transaction.currency,
          status: 'processing',
          paymentMethod: 'cod',
          pricingContext: orderPricingContext,
          paymentSurcharge: transaction.paymentSurcharge || surchargeAmount,
          // Copy additional data from transaction
          ...(transaction.discount ? { discount: transaction.discount } : {}),
          ...(transaction.shippingMethod ? { shippingMethod: transaction.shippingMethod } : {}),
          ...(transaction.subtotalBeforeDiscount
            ? { subtotalBeforeDiscount: transaction.subtotalBeforeDiscount }
            : {}),
          ...(transaction.shippingAddress ? { shippingAddress: transaction.shippingAddress } : {}),
          ...(transaction.billingAddress ? { billingAddress: transaction.billingAddress } : {}),
          // Pricing fields (flat from transaction)
          ...(transaction.subtotal != null ? { subtotal: transaction.subtotal } : {}),
          ...(transaction.discountAmount != null
            ? { discountAmount: transaction.discountAmount }
            : {}),
          ...(transaction.shippingCost != null ? { shippingCost: transaction.shippingCost } : {}),
          ...(transaction.grandTotal != null ? { grandTotal: transaction.grandTotal } : {}),
          ...(transaction.freeShipping != null ? { freeShipping: transaction.freeShipping } : {}),
          // Invoice
          ...(transaction.invoiceType ? { invoiceType: transaction.invoiceType } : {}),
          ...(transaction.taxNumber ? { taxNumber: transaction.taxNumber } : {}),
          // OSS VAT data
          ...(() => {
            const oss = (transaction as Record<string, unknown>).ossData as
              | { deliveryCountry?: string; vatRate?: number; vatAmount?: number; isOss?: boolean }
              | undefined
            if (!oss?.deliveryCountry) return {}
            return {
              ossDeliveryCountry: oss.deliveryCountry,
              ossVatRate: oss.vatRate,
              ossVatAmount: oss.vatAmount,
              isOssSale: oss.isOss ?? false,
            }
          })(),
        }

        const order = await payload.create({
          collection: ordersSlug as 'orders',
          overrideAccess: true,
          req,
          // The adapter is slug-agnostic — see the matching note in
          // payload-comgate-adapter for the full rationale. `JsonObject`
          // replaces the `as any` escape hatch without losing call-site
          // type checking for everything else inside `payload.create`.
          data: orderData as JsonObject,
        })

        payload.logger.info(`[COD] Order ${order.id} created from transaction ${transaction.id}`)

        // Mark cart as purchased AND detach it from the customer in the SAME
        // update — thread `req` for transaction atomicity. Detaching (customer:
        // null) is what makes repeat purchases work: the `users.cart` join only
        // returns active carts, so the ecommerce provider's mount effect stops
        // re-adopting this dead cart on the next page load. One update, no extra
        // hook, transaction-safe.
        if (transaction.cart?.id) {
          await payload.update({
            id: transaction.cart.id,
            collection: cartsSlug as 'carts',
            overrideAccess: true,
            req,
            data: { purchasedAt: new Date().toISOString(), customer: null },
          })
        }

        // Update transaction — link to order, keep status 'pending'
        // (payment not yet collected from courier).
        await payload.update({
          id: transaction.id,
          collection: transactionsSlug as 'transactions',
          overrideAccess: true,
          req,
          data: {
            order: order.id,
            // Status stays 'pending' — will be updated when courier collects payment
          },
        })

        return {
          message: 'COD order confirmed successfully',
          orderID: order.id as number,
          transactionID: transaction.id as number,
          customerEmail: transaction.customerEmail,
        }
      })
    } catch (error) {
      payload.logger.error(error, 'Error confirming COD order')
      if (error instanceof PaymentError) throw error
      throw new PaymentError(
        error instanceof Error ? error.message : 'Unknown error confirming COD order',
        { code: 'COD_CONFIRM_FAILED', cause: error },
      )
    }
  }

  // Define COD group field for transaction data
  const baseFields: Field[] = [
    {
      name: 'surchargeAmount',
      type: 'number',
      label: 'COD Surcharge',
      admin: { readOnly: true },
    },
  ]

  let finalFields: Field[] = baseFields

  if (groupOverrides?.fields) {
    if (typeof groupOverrides.fields === 'function') {
      finalFields = groupOverrides.fields({ defaultFields: baseFields })
    } else {
      finalFields = groupOverrides.fields
    }
  }

  const groupField: GroupField = {
    name: 'cod',
    type: 'group',
    admin: {
      condition: (data) => data?.paymentMethod === 'cod',
      ...(groupOverrides?.admin || {}),
    },
    fields: finalFields,
  }

  return {
    name: 'cod',
    label,
    initiatePayment,
    confirmOrder,
    group: groupField,
  }
}
