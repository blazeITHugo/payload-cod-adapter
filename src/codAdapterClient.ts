import type { PaymentAdapterClient } from '@payloadcms/plugin-ecommerce/types'

export interface CodAdapterClientArgs {
  /** Label shown in payment method selection */
  label?: string
}

/**
 * Client-side COD adapter for PayloadCMS ecommerce plugin
 *
 * @example
 * ```typescript
 * import { codAdapterClient } from 'payload-cod-adapter/client'
 *
 * <EcommerceProvider
 *   paymentMethods={[
 *     codAdapterClient({ label: 'Pouzeće' }),
 *   ]}
 * >
 * ```
 */
export const codAdapterClient = (
  config?: CodAdapterClientArgs,
): PaymentAdapterClient => {
  const { label = 'Pouzeće' } = config || {}

  return {
    name: 'cod',
    label,
    initiatePayment: true,
    confirmOrder: true,
  }
}
