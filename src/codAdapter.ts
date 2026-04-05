import type { PaymentAdapter } from '@payloadcms/plugin-ecommerce/types'
import type { Field, GroupField } from 'payload'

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
      throw new Error('Currency is required.')
    }

    const cart = data.cart as
      | {
          id: string | number
          subtotal: number
          items: Array<{
            product: { title?: string; name?: string } | string | number
            quantity: number
          }>
        }
      | undefined

    const customerEmail =
      data.customerEmail || (req.user?.collection === 'users' ? req.user.email : undefined)

    if (!customerEmail) {
      throw new Error('Customer email is required.')
    }

    if (!cart || typeof cart.subtotal !== 'number') {
      throw new Error('Valid cart with subtotal is required.')
    }

    // Calculate total (same pattern as CorvusPay adapter)
    const additionalData = data as Record<string, unknown>
    const discount = additionalData.discount as { calculatedAmount?: number } | undefined
    const shippingMethod = additionalData.shippingMethod as { cost?: number } | undefined
    const shippingAddress = additionalData.shippingAddress as Record<string, unknown> | undefined
    const billingAddress = additionalData.billingAddress as Record<string, unknown> | undefined
    const pricing = additionalData.pricing as Record<string, unknown> | undefined

    const subtotalCents = cart.subtotal
    const discountCents = discount?.calculatedAmount || 0
    const shippingCents = Math.round((shippingMethod?.cost || 0) * 100)
    const surchargeCents = surchargeAmount * 100

    const cartTotalCents =
      Math.max(0, subtotalCents - discountCents) + shippingCents + surchargeCents
    const cartTotal = cartTotalCents / 100

    try {
      // Create transaction record
      const transaction = await payload.create({
        collection: transactionsSlug as 'transactions',
        data: {
          paymentMethod: 'cod' as const,
          status: 'pending' as const,
          amount: cartTotal,
          currency,
          cart: typeof cart.id === 'number' ? cart.id : undefined,
          customerEmail,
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
                ...(pricing.grandTotal != null ? { grandTotal: pricing.grandTotal } : {}),
                ...(pricing.freeShipping != null ? { freeShipping: pricing.freeShipping } : {}),
              }
            : {}),
          ...(additionalData.invoiceType ? { invoiceType: additionalData.invoiceType } : {}),
          ...(additionalData.taxNumber ? { taxNumber: additionalData.taxNumber } : {}),
          ...(discountCents > 0 ? { subtotalBeforeDiscount: subtotalCents / 100 } : {}),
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
    } catch (error) {
      payload.logger.error(error, 'Error initiating COD payment')
      throw new Error(
        error instanceof Error ? error.message : 'Unknown error initiating COD payment',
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
    const transactionId = data.transactionId as string | number

    if (!transactionId) {
      throw new Error('Transaction ID is required for COD confirmation')
    }

    try {
      // Find the transaction with populated cart
      const transactionsResults = await payload.find({
        collection: transactionsSlug as 'transactions',
        where: { id: { equals: transactionId } },
        depth: 2,
      })

      if (transactionsResults.docs.length === 0) {
        throw new Error('Transaction not found')
      }

      interface CodTransaction {
        id: string | number
        amount: number
        currency?: string
        customerEmail?: string
        paymentSurcharge?: number
        order?: { id: number } | number | null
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
      const transaction = transactionsResults.docs[0] as unknown as CodTransaction

      // Idempotency guard — if order already created, return it
      if (transaction.order) {
        const existingOrderId = typeof transaction.order === 'object' && transaction.order !== null
          ? (transaction.order as { id: number }).id
          : (transaction.order as number)
        return { message: 'Order already confirmed', orderID: existingOrderId, transactionID: transaction.id, customerEmail: transaction.customerEmail }
      }

      // Extract order items from cart with currency-specific prices
      const priceField = `priceIn${transaction.currency || 'EUR'}`
      const salePriceField = `salePriceIn${transaction.currency || 'EUR'}`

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
          const regularPrice = (source?.[priceField] as number) || 0
          const salePrice = source?.saleEnabled ? (source?.[salePriceField] as number) : null
          const price = salePrice && salePrice < regularPrice ? salePrice : regularPrice

          return {
            product: product ? (product.id as number) : item.product,
            variant: variant ? (variant.id as number) : item.variant,
            quantity: item.quantity,
            price,
            name: (product?.title as string) || undefined,
          }
        }) || []

      // Create order
      const orderData = {
        customer: req.user?.id || undefined,
        customerEmail: transaction.customerEmail,
        items: orderItems,
        amount: transaction.amount,
        currency: transaction.currency,
        status: 'processing',
        paymentMethod: 'cod',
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
      }

      const order = await payload.create({
        collection: ordersSlug as 'orders',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        data: orderData as any,
      })

      payload.logger.info(`[COD] Order ${order.id} created from transaction ${transaction.id}`)

      // Mark cart as purchased
      if (transaction.cart?.id) {
        await payload.update({
          id: transaction.cart.id,
          collection: cartsSlug as 'carts',
          data: { purchasedAt: new Date().toISOString() },
        })
      }

      // Update transaction — link to order, keep status 'pending' (payment not yet collected)
      await payload.update({
        id: transaction.id,
        collection: transactionsSlug as 'transactions',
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
    } catch (error) {
      payload.logger.error(error, 'Error confirming COD order')
      throw new Error(error instanceof Error ? error.message : 'Unknown error confirming COD order')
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
