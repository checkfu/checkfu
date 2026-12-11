import { automationRunId } from "@checkfu/domain/Automation/Automation.id"
import {
	DeliverMcpEvent,
	DeliverMcpEventDecision,
} from "@checkfu/domain/Automation/DeliverMcpEvent.decision"
import { AutomationDelivery } from "@checkfu/domain/Automation/Graph"
import { McpEventSubscription } from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { idempotentCommandId } from "../Http/HttpHelpers.ts"
import { MAX_INBOUND_BYTES } from "./Inbound.ts"
import type { InboundReply } from "./Inbound.ts"

type VerifiedCallback =
	| { readonly type: "challenge"; readonly challenge: string }
	| { readonly type: "pending" }
	| {
			readonly type: "event"
			readonly id: string
			readonly event: string
			readonly payload: Schema.JsonObject
	  }

export interface McpEventCallbackPorts {
	readonly secrets: (bindingId: string) => Effect.Effect<ReadonlyArray<Redacted.Redacted<string>>>
	readonly authorization: (vaultId: string, credentialId: string) => Effect.Effect<string | null>
	readonly verify: (input: {
		readonly bytes: Uint8Array
		readonly headers: Headers
		readonly secrets: ReadonlyArray<Redacted.Redacted<string>>
		readonly nowMs: number
		readonly expectedEvent: string
		readonly expectedRemoteId: string | null
	}) => Effect.Effect<VerifiedCallback | null>
}

const missing = { status: 404, body: { error: "MCP event subscription not found." } }
const unauthorized = { status: 401, body: { error: "MCP event callback was not verified." } }
const pending = { status: 503, body: { error: "The MCP event subscription is not confirmed." } }
const tooLarge = { status: 413, body: { error: "MCP event callback is too large." } }
const acceptsDelivery = Schema.is(AutomationDelivery)

export const makeMcpEventCallbacks = Effect.fnUntraced(function* (ports: McpEventCallbackPorts) {
	const subscriptions = yield* McpEventSubscription
	const deliver = yield* DeliverMcpEventDecision
	const digest = yield* Digest.Digest
	return Effect.fnUntraced(function* (
		id: string,
		headers: Headers,
		bytes: Uint8Array,
	): Effect.fn.Return<InboundReply> {
		if (bytes.byteLength > MAX_INBOUND_BYTES) {
			return tooLarge
		}
		const binding = yield* subscriptions.get(id)
		const { configuration, lease } = binding
		if (binding.status === "revoked" || configuration === null) {
			return missing
		}
		const secrets = yield* ports.secrets(id)
		if (secrets.length === 0) {
			return unauthorized
		}
		const verified = yield* ports.verify({
			bytes,
			headers,
			secrets,
			nowMs: yield* Clock.currentTimeMillis,
			expectedEvent: configuration.event,
			expectedRemoteId: lease?.remote_id ?? null,
		})
		if (verified === null) {
			return unauthorized
		}
		if (verified.type === "pending") {
			return pending
		}
		if (verified.type === "challenge") {
			const current = yield* subscriptions.get(id)
			return current.status === "revoked"
				? missing
				: { status: 200, body: { challenge: verified.challenge } }
		}
		if (lease === null) {
			return pending
		}
		const revision = yield* ports.authorization(configuration.vault_id, configuration.credential_id)
		if (revision !== configuration.credential_revision) {
			return unauthorized
		}
		const delivery = {
			source: "mcp",
			event: verified.event,
			body: JSON.stringify(verified.payload),
		}
		if (!acceptsDelivery(delivery)) {
			return tooLarge
		}
		const commandId = yield* idempotentCommandId(digest, "mcp-event", [id, verified.id])
		return yield* deliver
			.send(
				new DeliverMcpEvent({
					subscription_id: id,
					remote_id: lease.remote_id,
					workspace_id: configuration.workspace_id,
					automation_id: configuration.automation_id,
					credential_id: configuration.credential_id,
					vault_id: configuration.vault_id,
					credential_revision: revision,
					delivery,
				}),
				{ commandId },
			)
			.pipe(
				Effect.map((receipt) => {
					const firing = receipt.events.find((event) => event._tag === "automation.fired")
					return firing === undefined
						? missing
						: {
								status: 200,
								body: {
									run_id: automationRunId(configuration.automation_id, firing.run),
								},
							}
				}),
				Effect.catchTag("AutomationFiringLimitReached", ({ retry_at }) =>
					Effect.succeed({
						status: 429,
						body: { error: "This automation reached its firing limit." },
						...(retry_at === undefined ? {} : { retry_at }),
					}),
				),
			)
	})
})
