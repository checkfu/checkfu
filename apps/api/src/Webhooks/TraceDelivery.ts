import { ExportHeaders } from "@checkfu/sdk/Traces"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { readWebhookEgressConfig, makeDefaultWebhookHttpSender } from "./WebhookEgress.ts"
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ExportHeaders))
export const sendTrace = (url: string, encoded: string, body: string) =>
	Effect.gen(function* () {
		const headers = decode(encoded)
		const config = yield* readWebhookEgressConfig
		if (
			config.egressUrl !== null &&
			config.egressToken !== null &&
			headers["authorization"] !== undefined
		) {
			return null
		}
		const sender = yield* makeDefaultWebhookHttpSender(config)
		const result = yield* sender.send({ url, headers, body, timeoutMs: 5000 })
		return result.kind === "response" ? result.status : null
	})
