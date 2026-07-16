/**
 * Re-export the shared, secure `resolveCustomerId` — guest checkouts
 * return null, they DO NOT look up by email. This was the Comgate
 * behaviour; COD + CorvusPay used to do the opposite, which meant a
 * guest checkout with someone else's email silently linked the order
 * to that other user's account.
 */
export { resolveCustomerId } from 'payload-payment-shared'
