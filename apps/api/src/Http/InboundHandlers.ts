import * as ByteSize from "effect/ByteSize"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { Inbound, MAX_INBOUND_BYTES } from "../Incoming/Inbound.ts"
import { CheckfuApi } from "./Api.ts"
import { randomId, reject } from "./HttpHelpers.ts"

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
				.handle("create", ({ payload }) =>
					Effect.gen(function* () {
						const inbound = yield* service
						const binding = yield* inbound.create(yield* randomId(random, "inb"), payload)
						return binding === null ? yield* reject(404, "Active deployment not found.") : binding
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
	"x-signature-ed25519",
	"x-signature-timestamp",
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
				return HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })
			}),
		),
)
