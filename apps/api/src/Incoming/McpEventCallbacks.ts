import type { RuntimeContext } from "alchemy/RuntimeContext"
import { automationRunId } from "@checkfu/domain/Automation/Automation.id"
import {
	AuthorizeMcpEventDelivery,
	AuthorizeMcpEventDeliveryDecision,
} from "@checkfu/domain/Automation/AuthorizeMcpEventDelivery.decision"
import {
	FireAuthorizedMcpEvent,
	FireAuthorizedMcpEventDecision,
} from "@checkfu/domain/Automation/FireAuthorizedMcpEvent.decision"
import { AutomationDelivery } from "@checkfu/domain/Automation/Graph"
import { McpEventSubscription } from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import { LISTED, ListingStore } from "@checkfu/domain/Listing"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { idempotentCommandId, idempotentId, sha256Json } from "../Http/HttpHelpers.ts"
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
const conflict = { status: 409, body: { error: "The MCP event identity was already used." } }
const pending = { status: 503, body: { error: "The MCP event subscription is not confirmed." } }
const tooLarge = { status: 413, body: { error: "MCP event callback is too large." } }
const acceptsDelivery = Schema.is(AutomationDelivery)

export const makeMcpEventCallbacks = Effect.fnUntraced(function* (ports: McpEventCallbackPorts) {
	const subscriptions = yield* McpEventSubscription
	const authorize = yield* AuthorizeMcpEventDeliveryDecision
	const fire = yield* FireAuthorizedMcpEventDecision
	const digest = yield* Digest.Digest
	const listing = Option.getOrUndefined(yield* Effect.serviceOption(ListingStore))
	return Effect.fnUntraced(function* (
		id: string,
		headers: Headers,
		bytes: Uint8Array,
	): Effect.fn.Return<InboundReply, never, RuntimeContext> {
		if (bytes.byteLength > MAX_INBOUND_BYTES) {
			return tooLarge
		}
		const binding = yield* subscriptions.get(id)
		const { configuration, lease } = binding
		if (binding.status === "revoked" || binding.status === "erased" || configuration === null) {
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
			source: "mcp" as const,
			event: verified.event,
			body: canonicalJson(verified.payload),
		}
		if (!acceptsDelivery(delivery)) {
			return tooLarge
		}
		const receiptId = yield* idempotentId(digest, "mcp_event", [id, verified.id])
		const deliveryDigest = yield* sha256Json(digest, delivery)
		const commandId = yield* idempotentCommandId(digest, "mcp-event-authorize", [
			receiptId,
			deliveryDigest,
			lease.refresh_before,
		])
		const received = yield* authorize.send(
			new AuthorizeMcpEventDelivery({
				subscription_id: id,
				remote_id: lease.remote_id,
				event: verified.event,
				event_id: receiptId,
				delivery_digest: deliveryDigest,
				credential_id: configuration.credential_id,
				vault_id: configuration.vault_id,
				credential_revision: revision,
			}),
			{ commandId },
		)
		const granted = received.events.find(
			(event) => event._tag === "mcp_event_subscription.delivery_authorized",
		)
		if (granted === undefined) {
			return missing
		}
		if (granted.event_id !== receiptId || granted.delivery_digest !== deliveryDigest) {
			return conflict
		}
		const workspaceId = granted.workspace_id
		const automationId = granted.automation_id
		const fired = yield* fire
			.send(
				new FireAuthorizedMcpEvent({
					receipt_id: receiptId,
					automation_id: automationId,
					workspace_id: workspaceId,
					delivery_digest: deliveryDigest,
					delivery,
				}),
			)
			.pipe(
				Effect.map(({ reply: { run } }): InboundReply =>
					run === null
						? missing
						: {
								status: 200,
								body: { run_id: automationRunId(automationId, run) },
							},
				),
				Effect.catchTags({
					AutomationNotFound: () => Effect.succeed(missing),
					McpEventFiringConflict: () => Effect.succeed(conflict),
					AutomationFiringLimitReached: ({ retry_at }) =>
						Effect.succeed({
							status: 429,
							body: { error: "This automation reached its firing limit." },
							...(retry_at === undefined ? {} : { retry_at }),
						}),
				}),
			)
		if (fired.status === 200 && listing !== undefined) {
			yield* listing.record([
				{
					kind: "mcp_event_firing",
					id: receiptId,
					workspace_id: workspaceId,
					created_at: yield* Clock.currentTimeMillis,
					agent_id: automationId,
					status: LISTED,
				},
			])
		}
		return fired
	})
})
