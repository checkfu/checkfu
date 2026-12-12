import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"

export class McpEventSigning extends Context.Service<
	McpEventSigning,
	(subscriptionId: string) => Effect.Effect<Redacted.Redacted<string>>
>()("@checkfu/api/Incoming/McpEventSigning") {}

export const McpEventSigningLive = Layer.effect(
	McpEventSigning,
	Effect.gen(function* () {
		const mac = yield* Mac.Mac
		const { key } = yield* WebhookSigningMasterKey
		return Effect.fnUntraced(function* (subscriptionId: string) {
			const secret = yield* deriveWebhookSigningSecret(mac, yield* key, {
				webhookId: `mcp-event:${subscriptionId}`,
				secretRevision: 1,
				secretSalt: "mcp-event-callback",
			})
			return Redacted.make(secret)
		})
	}),
)
