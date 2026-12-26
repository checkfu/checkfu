import type { RuntimeContext } from "alchemy/RuntimeContext"
import { AutomationDelivery, AutomationId } from "@checkfu/domain/Automation"
import { LISTED, ListingStore } from "@checkfu/domain/Listing"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { idempotentId, sha256Json } from "../Http/HttpHelpers.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	AUTOMATION_AT_CAPACITY,
	AutomationRunExecutor,
} from "../Workflow/AutomationRunExecutorService.ts"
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
	const tenants = yield* TenantClient
	const executor = yield* AutomationRunExecutor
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
		const binding = yield* tenants.getMcpEventSubscriptionById(id)
		if (
			binding === null ||
			binding.status === "revoked" ||
			binding.status === "erased" ||
			binding.configuration === null
		) {
			return missing
		}
		const { configuration, lease } = binding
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
			const current = yield* tenants.getMcpEventSubscriptionById(id)
			return current === null || current.status === "revoked" || current.status === "erased"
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
		const authorized = yield* tenants.authorizeMcpEventDeliveryById({
			subscription_id: id,
			remote_id: lease.remote_id,
			event: verified.event,
			event_id: receiptId,
			delivery_digest: deliveryDigest,
			credential_id: configuration.credential_id,
			vault_id: configuration.vault_id,
			credential_revision: revision,
		})
		if (authorized.status === "missing") {
			return missing
		}
		if (authorized.status === "conflict") {
			return conflict
		}
		const workspaceId = WorkspaceId.make(authorized.workspace_id)
		const automationId = AutomationId.make(authorized.automation_id)
		const outcome = yield* executor.fireMcpEvent({
			receipt_id: receiptId,
			subscription_id: id,
			automation_id: automationId,
			workspace_id: workspaceId,
			delivery_digest: deliveryDigest,
			delivery,
		})
		const fired: InboundReply =
			outcome.status === "not_found"
				? missing
				: outcome.status === "conflict"
					? conflict
					: outcome.status === "at_capacity" || outcome.status === "starting"
						? {
								status: 429,
								body: {
									error:
										outcome.status === "at_capacity"
											? AUTOMATION_AT_CAPACITY
											: "The run for this event is still starting.",
								},
								retry_at: outcome.retry_at_ms,
							}
						: outcome.run_id === null
							? missing
							: {
									status: 200,
									body: { run_id: outcome.run_id },
								}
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
