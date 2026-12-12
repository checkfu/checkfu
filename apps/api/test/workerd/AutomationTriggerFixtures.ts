import { createHmac } from "node:crypto"

export const upcomingAutomationFiring = () =>
	new Date(Math.ceil((Date.now() + 30_000) / 60_000) * 60_000)

export const automationCron = (at: Date) => `${at.getUTCMinutes()} ${at.getUTCHours()} * * *`

export const signedWebhookHeaders = (
	secret: string,
	delivery: string,
	timestamp: number,
	body: string,
) => ({
	"webhook-id": delivery,
	"webhook-timestamp": String(timestamp),
	"webhook-signature": `v1,${createHmac(
		"sha256",
		Buffer.from(secret.slice("whsec_".length), "base64"),
	)
		.update(`${delivery}.${timestamp}.${body}`)
		.digest("base64")}`,
})
