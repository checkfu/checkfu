import { WebhookId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Struct from "effect/Struct"
import { OAuthClientRegistry } from "../Connection/OAuthClientRegistry.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { Inbound } from "../Incoming/Inbound.ts"
import { McpEventIngress } from "../Incoming/McpEventIngress.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { WebhookDeliveryStore } from "../Webhooks/WebhookDeliveryStore.ts"

const PAGE_SIZE = 25

interface Position {
	readonly id: string
	readonly created_at: number
}
/** Where the store's next page starts, or null once it holds nothing more to erase. */
type NextPage = { readonly after: Position | null } | null

const again = (erased: number): NextPage => (erased > 0 ? { after: null } : null)

/** Asks a vendor once. Whatever it answers, the deletion goes on. */
const askVendor = <A, R>(
	what: string,
	id: string,
	call: Effect.Effect<A, never, R>,
	confirmed: (answer: A) => boolean,
) =>
	call.pipe(
		Effect.map(confirmed),
		Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }),
		Effect.catchDefect(() => Effect.succeed(false)),
		Effect.tap((removed) =>
			removed
				? Effect.void
				: Effect.logWarning(`The vendor did not confirm that it removed the ${what}.`, { id }),
		),
	)

const endpoints = Effect.fnUntraced(function* (workspaceId: WorkspaceId) {
	const inbound = yield* Inbound
	if (inbound === null) {
		return null
	}
	const { data } = yield* inbound.list(undefined, workspaceId)
	yield* Effect.forEach(
		data,
		({ id }) =>
			// The first call erases our side before it asks the vendor. The second only makes sure of that.
			askVendor(
				"incoming webhook",
				id,
				inbound.revoke(id, workspaceId),
				(revoked) => revoked?.subscription_cleanup !== "uncertain",
			).pipe(
				Effect.flatMap((removed) =>
					removed ? Effect.void : Effect.asVoid(inbound.revoke(id, workspaceId)),
				),
			),
		{ concurrency: 4, discard: true },
	)
	return again(data.length)
})

const subscriptions = Effect.fnUntraced(function* (
	workspaceId: WorkspaceId,
	after: Position | null,
) {
	const ingress = yield* McpEventIngress
	if (ingress === null) {
		return null
	}
	const listed = yield* (yield* TenantClient)
		.forTenant(workspaceId)
		.listMcpEventSubscriptions({ workspace_id: workspaceId })
	const page = listed
		.toReversed()
		.filter(
			({ id, created_at }) =>
				after === null ||
				created_at > after.created_at ||
				(created_at === after.created_at && id > after.id),
		)
		.slice(0, PAGE_SIZE)
	yield* Effect.forEach(
		page,
		({ id }) =>
			askVendor("event subscription", id, ingress.end(workspaceId, id), (removed) => removed),
		{ concurrency: 4, discard: true },
	)
	const last = page.at(-1)
	return page.length < PAGE_SIZE || last === undefined
		? null
		: { after: { id: last.id, created_at: last.created_at } }
})

const oauthClients = Effect.fnUntraced(function* (workspaceId: WorkspaceId) {
	const registry = yield* OAuthClientRegistry
	return again(registry === null ? 0 : yield* registry.eraseOAuthClients(workspaceId, PAGE_SIZE))
})

const providerKeys = Effect.fnUntraced(function* (workspaceId: WorkspaceId) {
	const registry = yield* ProviderCredentialRegistry
	return again(
		registry === null ? 0 : yield* registry.eraseProviderCredentials(workspaceId, PAGE_SIZE),
	)
})

/** A delivery queued after the purge goes when the queue next looks, since its endpoint is gone. */
const webhookDeliveries = Effect.fnUntraced(function* (workspaceId: WorkspaceId) {
	const tenant = (yield* TenantClient).forTenant(workspaceId)
	const deliveries = yield* WebhookDeliveryStore
	const { data } = yield* tenant.listWebhookEndpoints({
		workspace_id: workspaceId,
		limit: PAGE_SIZE,
	})
	yield* Effect.forEach(
		data,
		({ id }) =>
			Effect.andThen(
				Effect.orDie(deliveries.purge(WebhookId.make(id))),
				tenant.deleteWebhookEndpoint(id, workspaceId),
			),
		{ concurrency: 4, discard: true },
	)
	return again(data.length)
})

/**
 * What a workspace keeps in objects that it shares with others, or that only its records can name.
 * The deletion erases these in this order, each until it answers null, while the vaults still hold
 * the credentials that end a registration at its vendor.
 */
export const SHARED_STORES = {
	endpoints,
	subscriptions,
	oauth_clients: oauthClients,
	provider_keys: providerKeys,
	webhook_deliveries: webhookDeliveries,
}
export const SHARED_PHASES = Struct.keys(SHARED_STORES)
