export { customWebhook } from "./CustomWebhook.ts"

export const catalogWebhookTiming = { timestampToleranceSeconds: 300 } as const
export const catalogWebhookSetupOptions = {
	...catalogWebhookTiming,
	acknowledgeProvisioning: true,
} as const
