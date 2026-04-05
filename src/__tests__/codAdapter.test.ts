import { describe, it, expect, vi, beforeEach } from 'vitest'
import { codAdapter } from '../codAdapter'

// --- Mock helpers ---

function createMockPayload() {
  return {
    create: vi.fn(),
    find: vi.fn(),
    findByID: vi.fn(),
    update: vi.fn(),
    logger: {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    },
  }
}

function createMockReq(payloadMock: ReturnType<typeof createMockPayload>, user?: unknown) {
  return {
    payload: payloadMock,
    user: user ?? undefined,
  }
}

function makeCart(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    subtotal: 200000, // 2000.00 in cents
    items: [
      {
        product: { id: 10, title: 'Protein Bar' },
        quantity: 2,
      },
    ],
    ...overrides,
  }
}

// --- Tests ---

describe('codAdapter', () => {
  let adapter: ReturnType<typeof codAdapter>
  let payload: ReturnType<typeof createMockPayload>

  beforeEach(() => {
    adapter = codAdapter({ surchargeAmount: 200 })
    payload = createMockPayload()
  })

  describe('initiatePayment', () => {
    it('creates transaction with correct surcharge and returns transactionID', async () => {
      const cart = makeCart()
      payload.create.mockResolvedValueOnce({ id: 42 })

      const result = await adapter.initiatePayment({
        data: {
          currency: 'RSD',
          customerEmail: 'test@example.com',
          cart,
        },
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
      } as never)

      // Verify transaction was created
      expect(payload.create).toHaveBeenCalledOnce()
      const createCall = payload.create.mock.calls[0][0]
      expect(createCall.collection).toBe('transactions')
      expect(createCall.data.paymentMethod).toBe('cod')
      expect(createCall.data.status).toBe('pending')
      expect(createCall.data.currency).toBe('RSD')
      expect(createCall.data.customerEmail).toBe('test@example.com')
      expect(createCall.data.paymentSurcharge).toBe(200)

      // Total: (200000 cents subtotal - 0 discount + 0 shipping + 20000 surcharge) / 100 = 2200
      expect(createCall.data.amount).toBe(2200)

      // Returns transactionID, no redirect URL (COD has no gateway)
      expect(result.transactionID).toBe(42)
      expect(result.message).toBe('COD payment initiated')
      expect(result).not.toHaveProperty('redirect')
    })

    it('calculates total with discount and shipping', async () => {
      const cart = makeCart({ subtotal: 500000 }) // 5000 in cents
      payload.create.mockResolvedValueOnce({ id: 99 })

      await adapter.initiatePayment({
        data: {
          currency: 'RSD',
          customerEmail: 'test@example.com',
          cart,
          discount: { calculatedAmount: 50000 }, // 500 in cents
          shippingMethod: { cost: 350 }, // full currency units
        },
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
      } as never)

      const createCall = payload.create.mock.calls[0][0]
      // Total: max(0, 500000 - 50000) + 35000 + 20000 = 505000 cents => 5050
      expect(createCall.data.amount).toBe(5050)
    })

    it('rejects missing currency', async () => {
      await expect(
        adapter.initiatePayment({
          data: {
            customerEmail: 'test@example.com',
            cart: makeCart(),
          },
          req: createMockReq(payload),
          transactionsSlug: 'transactions',
        } as never),
      ).rejects.toThrow('Currency is required.')
    })

    it('rejects missing email', async () => {
      await expect(
        adapter.initiatePayment({
          data: {
            currency: 'RSD',
            cart: makeCart(),
          },
          req: createMockReq(payload),
          transactionsSlug: 'transactions',
        } as never),
      ).rejects.toThrow('Customer email is required.')
    })

    it('falls back to user email when customerEmail is missing', async () => {
      const cart = makeCart()
      payload.create.mockResolvedValueOnce({ id: 55 })

      const result = await adapter.initiatePayment({
        data: { currency: 'RSD', cart },
        req: createMockReq(payload, { collection: 'users', email: 'user@example.com' }),
        transactionsSlug: 'transactions',
      } as never)

      const createCall = payload.create.mock.calls[0][0]
      expect(createCall.data.customerEmail).toBe('user@example.com')
      expect(result.transactionID).toBe(55)
    })

    it('rejects missing cart', async () => {
      await expect(
        adapter.initiatePayment({
          data: {
            currency: 'RSD',
            customerEmail: 'test@example.com',
          },
          req: createMockReq(payload),
          transactionsSlug: 'transactions',
        } as never),
      ).rejects.toThrow('Valid cart with subtotal is required.')
    })

    it('stores pricing and address data on transaction', async () => {
      payload.create.mockResolvedValueOnce({ id: 77 })

      await adapter.initiatePayment({
        data: {
          currency: 'RSD',
          customerEmail: 'test@example.com',
          cart: makeCart(),
          shippingAddress: { city: 'Beograd', postalCode: '11000' },
          billingAddress: { city: 'Novi Sad', postalCode: '21000' },
          pricing: { subtotal: 2000, grandTotal: 2200, shippingCost: 0 },
        },
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
      } as never)

      const createCall = payload.create.mock.calls[0][0]
      expect(createCall.data.shippingAddress).toEqual({ city: 'Beograd', postalCode: '11000' })
      expect(createCall.data.billingAddress).toEqual({ city: 'Novi Sad', postalCode: '21000' })
      expect(createCall.data.subtotal).toBe(2000)
      expect(createCall.data.grandTotal).toBe(2200)
    })
  })

  describe('confirmOrder', () => {
    const mockTransaction = {
      id: 42,
      amount: 2200,
      currency: 'RSD',
      customerEmail: 'test@example.com',
      paymentSurcharge: 200,
      cart: {
        id: 1,
        items: [
          {
            product: { id: 10, title: 'Protein Bar', priceInRSD: 100000 },
            quantity: 2,
          },
        ],
      },
    }

    it('creates order from transaction', async () => {
      payload.find.mockResolvedValueOnce({ docs: [mockTransaction] })
      payload.create.mockResolvedValueOnce({ id: 100 })
      payload.update.mockResolvedValue({})

      const result = await adapter.confirmOrder({
        data: { transactionId: 42 },
        ordersSlug: 'orders',
        req: createMockReq(payload, { id: 5 }),
        transactionsSlug: 'transactions',
        cartsSlug: 'carts',
      } as never)

      // Verify find was called to look up transaction
      expect(payload.find).toHaveBeenCalledWith({
        collection: 'transactions',
        where: { id: { equals: 42 } },
        depth: 2,
      })

      // Verify order was created
      expect(payload.create).toHaveBeenCalledOnce()
      const orderCall = payload.create.mock.calls[0][0]
      expect(orderCall.collection).toBe('orders')
      expect(orderCall.data.status).toBe('processing')
      expect(orderCall.data.paymentMethod).toBe('cod')
      expect(orderCall.data.amount).toBe(2200)
      expect(orderCall.data.currency).toBe('RSD')
      expect(orderCall.data.customerEmail).toBe('test@example.com')
      expect(orderCall.data.paymentSurcharge).toBe(200)
      expect(orderCall.data.customer).toBe(5)

      // Order items mapped from cart
      expect(orderCall.data.items).toHaveLength(1)
      expect(orderCall.data.items[0].product).toBe(10)
      expect(orderCall.data.items[0].quantity).toBe(2)

      // Cart marked as purchased
      expect(payload.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 1,
          collection: 'carts',
          data: { purchasedAt: expect.any(String) },
        }),
      )

      // Transaction linked to order
      expect(payload.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 42,
          collection: 'transactions',
          data: { order: 100 },
        }),
      )

      expect(result.orderID).toBe(100)
      expect(result.transactionID).toBe(42)
      expect(result.customerEmail).toBe('test@example.com')
    })

    it('returns existing order if already confirmed (idempotency guard)', async () => {
      payload.find.mockResolvedValueOnce({
        docs: [{ ...mockTransaction, order: { id: 100 } }],
      })

      const result = await adapter.confirmOrder({
        data: { transactionId: 42 },
        ordersSlug: 'orders',
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
        cartsSlug: 'carts',
      } as never)

      // Should NOT create a new order
      expect(payload.create).not.toHaveBeenCalled()
      expect(result.message).toBe('Order already confirmed')
      expect(result.orderID).toBe(100)
      expect(result.transactionID).toBe(42)
    })

    it('handles idempotency with order as plain number', async () => {
      payload.find.mockResolvedValueOnce({
        docs: [{ ...mockTransaction, order: 100 }],
      })

      const result = await adapter.confirmOrder({
        data: { transactionId: 42 },
        ordersSlug: 'orders',
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
        cartsSlug: 'carts',
      } as never)

      expect(payload.create).not.toHaveBeenCalled()
      expect(result.orderID).toBe(100)
    })

    it('rejects when transaction not found', async () => {
      payload.find.mockResolvedValueOnce({ docs: [] })

      await expect(
        adapter.confirmOrder({
          data: { transactionId: 999 },
          ordersSlug: 'orders',
          req: createMockReq(payload),
          transactionsSlug: 'transactions',
          cartsSlug: 'carts',
        } as never),
      ).rejects.toThrow('Transaction not found')
    })

    it('rejects when transactionId is missing', async () => {
      await expect(
        adapter.confirmOrder({
          data: {},
          ordersSlug: 'orders',
          req: createMockReq(payload),
          transactionsSlug: 'transactions',
          cartsSlug: 'carts',
        } as never),
      ).rejects.toThrow('Transaction ID is required for COD confirmation')
    })

    it('copies pricing fields from transaction to order', async () => {
      const transactionWithPricing = {
        ...mockTransaction,
        subtotal: 2000,
        discountAmount: 200,
        shippingCost: 350,
        grandTotal: 2350,
        freeShipping: false,
        shippingAddress: { city: 'Beograd' },
        billingAddress: { city: 'Novi Sad' },
        invoiceType: 'b2c_invoice',
        taxNumber: '12345',
      }
      payload.find.mockResolvedValueOnce({ docs: [transactionWithPricing] })
      payload.create.mockResolvedValueOnce({ id: 200 })
      payload.update.mockResolvedValue({})

      await adapter.confirmOrder({
        data: { transactionId: 42 },
        ordersSlug: 'orders',
        req: createMockReq(payload),
        transactionsSlug: 'transactions',
        cartsSlug: 'carts',
      } as never)

      const orderData = payload.create.mock.calls[0][0].data
      expect(orderData.subtotal).toBe(2000)
      expect(orderData.discountAmount).toBe(200)
      expect(orderData.shippingCost).toBe(350)
      expect(orderData.grandTotal).toBe(2350)
      expect(orderData.freeShipping).toBe(false)
      expect(orderData.shippingAddress).toEqual({ city: 'Beograd' })
      expect(orderData.billingAddress).toEqual({ city: 'Novi Sad' })
      expect(orderData.invoiceType).toBe('b2c_invoice')
      expect(orderData.taxNumber).toBe('12345')
    })
  })

  describe('adapter shape', () => {
    it('returns correct adapter name and label', () => {
      expect(adapter.name).toBe('cod')
      expect(adapter.label).toBe('Pouze\u0107e')
    })

    it('allows custom label', () => {
      const custom = codAdapter({ label: 'Cash on Delivery' })
      expect(custom.label).toBe('Cash on Delivery')
    })

    it('has group field with condition on paymentMethod', () => {
      expect((adapter.group as { name: string }).name).toBe('cod')
      expect(adapter.group.type).toBe('group')
      expect(adapter.group.admin?.condition?.({ paymentMethod: 'cod' }, {} as never, {} as never)).toBe(true)
      expect(adapter.group.admin?.condition?.({ paymentMethod: 'comgate' }, {} as never, {} as never)).toBe(false)
    })
  })
})
