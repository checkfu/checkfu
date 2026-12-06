import { webhooks } from "@checkfu/integrations/webhooks"
import { isEndpointWebhookSource } from "@checkfu/sdk/InboundSources"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { Inbound, MAX_INBOUND_BYTES } from "../Incoming/Inbound.ts"
import { CheckfuApi } from "./Api.ts"
import { RetryHint, randomId, reject, retryAfterSeconds } from "./HttpHelpers.ts"

const service = Effect.gen(function* () {
	const inbound = yield* Inbound
	return inbound === null ? yield* reject(503, "Inbound integrations are unavailable.") : inbound
})

export const InboundBindingsLive = HttpApiBuilder.group(
	CheckfuApi,
	"inbound_bindings",
	(handlers) =>
		Effect.gen(function* () {
			const random = yield* SecureRandom.SecureRandom
			return handlers
				.handle("list", ({ query }) =>
					Effect.flatMap(service, (inbound) => inbound.list(query.page)),
				)
				.handle("create", ({ payload }) =>
					Effect.gen(function* () {
						const inbound = yield* service
						if ("event" in payload && isEndpointWebhookSource(payload.type)) {
							const events: ReadonlyArray<string> = webhooks[payload.type].events
							if (!events.includes(payload.event)) {
								return yield* reject(
									400,
									"Choose an event supported by the selected webhook source.",
								)
							}
						}
						const binding = yield* inbound.create(yield* randomId(random, "inb"), payload)
						return binding === null ? yield* reject(404, "Active deployment not found.") : binding
					}),
				)
				.handle("setup", ({ params }) =>
					Effect.gen(function* () {
						const inbound = yield* service
						const setup = yield* inbound.setup(params.binding_id)
						return setup === null ? yield* reject(404, "Setup not found.") : setup
					}),
				)
				.handle("confirm", ({ params, payload }) =>
					Effect.gen(function* () {
						const inbound = yield* service
						if (
							!(yield* inbound.confirm(
								params.binding_id,
								Redacted.value(payload.verification_token),
							))
						) {
							return yield* reject(409, "The verification token is unavailable or does not match.")
						}
					}),
				)
				.handle("set_signing_secret", ({ params, payload }) =>
					Effect.gen(function* () {
						const inbound = yield* service
						const saved = yield* inbound.setSigningSecret(
							params.binding_id,
							Redacted.value(payload.signing_secret),
						)
						if (saved === "invalid") {
							return yield* reject(
								400,
								"Use the signing secret from the settings of the selected webhook endpoint.",
							)
						}
						if (!saved) {
							return yield* reject(404, "Incoming endpoint not found.")
						}
					}),
				)
				.handle("revoke", ({ params }) =>
					Effect.flatMap(service, (inbound) => inbound.revoke(params.binding_id)),
				)
		}),
)

const signatureHeaders = [
	"webhook-id",
	"webhook-timestamp",
	"webhook-signature",
	"svix-id",
	"svix-timestamp",
	"svix-signature",
	"stripe-signature",
	"paddle-signature",
	"x-signature-ed25519",
	"x-signature-timestamp",
	"x-hub-signature-256",
	"linear-signature",
	"x-notion-signature",
] as const

export const InboundDeliveriesLive = HttpApiBuilder.group(
	CheckfuApi,
	"inbound_deliveries",
	(handlers) =>
		handlers.handleRaw("receive", ({ params, request }) =>
			Effect.gen(function* () {
				const inbound = yield* service
				const buffer = yield* request.arrayBuffer.pipe(
					Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_INBOUND_BYTES)),
					Effect.orDie,
				)
				const headers: Record<string, string> = {}
				for (const name of signatureHeaders) {
					const value = request.headers[name]
					if (value !== undefined) {
						headers[name] = value
					}
				}
				const reply = yield* inbound.receive(params.binding_id, headers, new Uint8Array(buffer))
				if (reply.retry_at !== undefined) {
					const hint = yield* RetryHint
					hint.after = retryAfterSeconds(reply.retry_at, yield* Clock.currentTimeMillis)
				}
				return HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })
			}),
		),
)
