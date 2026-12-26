import {
	decodeWebhookEventTypes,
	decodeWebhookFilters,
	encodeWebhookEventTypes,
	encodeWebhookFilters,
} from "@checkfu/domain/Webhook"
import {
	DEFAULT_WORKSPACE_ID,
	WebhookDeliveryId,
	WebhookEventId,
	WebhookId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { WebhookFilters } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { canonicalJson } from "@checkfu/sdk/Security"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantWebhookEndpointRecord } from "../Tenant/TenantStore.ts"
import {
	WEBHOOK_TEST_EVENT_TYPE,
	WebhookDeliveryStore,
	buildWebhookEventEnvelopeJson,
	isWebhookQueueFull,
} from "../Webhooks/WebhookDeliveryStore.ts"
import type {
	WebhookDeliveryRecord,
	WebhookDeliveryStoreError,
} from "../Webhooks/WebhookDeliveryStore.ts"
import {
	WebhookSigningMasterKey,
	deriveWebhookSigningSecret,
	newWebhookSecretSalt,
} from "../Webhooks/WebhookSigning.ts"
import { CheckfuApi } from "./Api.ts"
import {
	handled,
	idempotentCommandId,
	idempotentId,
	randomId,
	reject,
	reusedKey,
	sha256Json,
} from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const keyedWebhookId = (
	digest: Digest.Digest["Service"],
	idempotencyKey: string,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) =>
	Effect.map(
		idempotentId(
			digest,
			"whe",
			workspaceId === DEFAULT_WORKSPACE_ID
				? ["create", "webhook", "id", idempotencyKey]
				: ["create", "webhook", "id", workspaceId, idempotencyKey],
		),
		(id) => WebhookId.make(id.slice(0, "whe_".length + 24)),
	)

const dedupeEventTypes = (eventTypes: ReadonlyArray<string>): ReadonlyArray<string> => [
	...new Set(eventTypes),
]

const publicWebhookUrl = Effect.fnUntraced(function* (url: string) {
	const { parsePublicHttpsWebhookUrl } = yield* Effect.promise(
		() => import("@checkfu/sdk/WebhookUrl"),
	)
	return (
		parsePublicHttpsWebhookUrl(url) ??
		(yield* reject(
			400,
			"Webhook URL must be a public HTTPS URL without embedded credentials or fragments.",
		))
	)
})

const rejectUnstored = Effect.fnUntraced(function* (error: WebhookDeliveryStoreError) {
	if (isWebhookQueueFull(error)) {
		return yield* reject(
			429,
			"The webhook has as many deliveries waiting as it can hold. Send the request again after some of them are delivered.",
		)
	}
	yield* Effect.logError("Webhook delivery store failed", error)
	return yield* reject(503, "Webhook delivery storage is unavailable. Retry the request.")
})

const storedDelivery = <A, E extends { readonly _tag: string }, R>(
	effect: Effect.Effect<A, E | WebhookDeliveryStoreError, R>,
) => effect.pipe(Effect.catchTag("WebhookDeliveryStoreError", rejectUnstored))

/** The address an audit record names: without its query or a login, which can hold a secret. */
const auditedUrl = (url: string) => {
	const { origin, pathname } = new URL(url)
	return `${origin}${pathname}`
}

/** What a webhook sends and where: what an audit record names, never its secret. */
const webhookTarget = (state: TenantWebhookEndpointRecord) => ({
	url: auditedUrl(state.url),
	event_types: [...decodeWebhookEventTypes(state.event_types)],
	...(state.filters === "" ? {} : { filters: decodeWebhookFilters(state.filters) }),
	status: state.status,
})

const webhookResource = (state: TenantWebhookEndpointRecord) => ({
	id: WebhookId.make(state.id),
	type: "webhook" as const,
	status:
		state.status === "paused" ||
		state.status === "disabled_redirect" ||
		state.status === "disabled_sustained_failure"
			? state.status
			: ("active" as const),
	url: state.url,
	description: state.description,
	event_types: [...decodeWebhookEventTypes(state.event_types)],
	filters: decodeWebhookFilters(state.filters),
	definition_revision: state.definition_revision,
	secret_revision: state.secret_revision,
	previous_secret_expires_at:
		state.previous_secret_expires_at > 0
			? DateTime.makeUnsafe(state.previous_secret_expires_at)
			: null,
	consecutive_failures: state.consecutive_failures,
	last_failure_at: state.last_failure_at > 0 ? DateTime.makeUnsafe(state.last_failure_at) : null,
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
})

const deliveryResource = (record: WebhookDeliveryRecord) => ({
	id: record.id,
	type: "webhook_delivery" as const,
	webhook_id: record.webhook_id,
	event_id: record.event_id,
	event_type: record.event_type,
	status: record.status,
	attempt_count: record.attempt_count,
	max_attempts: record.max_attempts,
	next_attempt_at:
		record.next_attempt_at === null ? null : DateTime.makeUnsafe(record.next_attempt_at),
	last_attempt_at:
		record.last_attempt_at === null ? null : DateTime.makeUnsafe(record.last_attempt_at),
	last_http_status: record.last_http_status,
	last_outcome: record.last_outcome,
	last_error: record.last_error,
	created_at: DateTime.makeUnsafe(record.created_at),
	updated_at: DateTime.makeUnsafe(record.updated_at),
	completed_at: record.completed_at === null ? null : DateTime.makeUnsafe(record.completed_at),
})

const requireOwned = (
	workspaceId: WorkspaceId,
	key: string,
	what: string,
	ids: ReadonlyArray<string> | undefined,
	owner: (id: string) => Effect.Effect<string | null>,
) =>
	Effect.flatMap(
		Effect.findFirst(ids ?? [], (id) => Effect.map(owner(id), (found) => found !== workspaceId)),
		(unknown) =>
			Option.isNone(unknown)
				? Effect.void
				: reject(
						400,
						`filters.${key} names ${unknown.value}, which is not ${what} of this workspace.`,
					),
	)

export const WebhooksLive = HttpApiBuilder.group(CheckfuApi, "webhooks", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const deliveries = yield* WebhookDeliveryStore
		const mac = yield* Mac.Mac
		const masterKeyService = yield* WebhookSigningMasterKey
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom

		const requireLive = (id: WebhookId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const state = yield* tenants.forTenant(workspaceId).getWebhookEndpoint(id)
				if (state === null || state.status === "deleted" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Webhook ${id} not found.`, { resource_id: id })
				}
				return state
			})

		const deriveCurrentSecret = (id: WebhookId, state: TenantWebhookEndpointRecord) =>
			Effect.flatMap(masterKeyService.key, (masterKey) =>
				deriveWebhookSigningSecret(mac, masterKey, {
					webhookId: id,
					secretRevision: state.secret_revision,
					secretSalt: state.secret_salt,
				}),
			)

		const auditChange = Effect.fnUntraced(function* (
			before: TenantWebhookEndpointRecord,
			after: TenantWebhookEndpointRecord,
		) {
			const from = webhookTarget(before)
			const to = webhookTarget(after)
			if (before.url !== after.url || canonicalJson(from) !== canonicalJson(to)) {
				yield* appendWorkspaceAudit({
					workspace_id: yield* CurrentWorkspace,
					action: "webhook.updated",
					resource_id: after.id,
					detail: { from, to },
				})
			}
		})

		const retrieve = (id: WebhookId) => Effect.map(requireLive(id), webhookResource)

		// A filter naming nothing of the workspace would silently mute the endpoint.
		const requireKnownFilterIds = (workspaceId: WorkspaceId, filters: WebhookFilters) =>
			Effect.all([
				requireOwned(
					workspaceId,
					"agent_ids",
					"an agent",
					filters.agent_ids,
					tenants.directory.lookupAgentWorkspace,
				),
				requireOwned(workspaceId, "session_ids", "a session", filters.session_ids, (id) =>
					Effect.map(tenants.directory.lookupSessionDirectory(id), (row) =>
						row === null ? null : row.workspace_id,
					),
				),
				requireOwned(
					workspaceId,
					"automation_ids",
					"an automation",
					filters.automation_ids,
					tenants.directory.lookupAutomationWorkspace,
				),
			])

		return handlers
			.handle("create", ({ headers, payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const canonicalUrl = yield* publicWebhookUrl(payload.url)
						const description = payload.description ?? ""
						const eventTypes = dedupeEventTypes(payload.event_types)
						const encodedEventTypes = encodeWebhookEventTypes(eventTypes)
						yield* requireKnownFilterIds(workspaceId, payload.filters ?? {})
						const encodedFilters = encodeWebhookFilters(payload.filters ?? {})
						const idempotencyKey = headers["idempotency-key"]
						const webhookId =
							idempotencyKey === undefined
								? WebhookId.make(yield* randomId(random, "whe"))
								: yield* keyedWebhookId(digest, idempotencyKey, workspaceId)
						const keyHash =
							idempotencyKey === undefined
								? undefined
								: yield* sha256Json(digest, ["webhook-create-key", workspaceId, idempotencyKey])
						const fingerprint =
							idempotencyKey === undefined
								? undefined
								: yield* sha256Json(digest, {
										operation: "create",
										url: canonicalUrl,
										description,
										event_types: eventTypes,
										filters: encodedFilters,
									})
						const commandId =
							idempotencyKey === undefined
								? `create-webhook:${webhookId}`
								: yield* idempotentCommandId(digest, "create-webhook", [
										"create",
										"webhook",
										webhookId,
										idempotencyKey,
										fingerprint ?? "",
									])
						const secretSalt =
							idempotencyKey === undefined
								? yield* newWebhookSecretSalt(random)
								: (yield* sha256Json(digest, ["webhook-secret-salt", commandId])).slice(0, 32)

						// Deliveries find the webhook through this row, so it is written before the webhook is.
						yield* tenants.directory.registerWebhookDirectory(webhookId, workspaceId)
						const created = yield* tenants.forTenant(workspaceId).createWebhookEndpoint({
							id: webhookId,
							workspace_id: workspaceId,
							url: canonicalUrl,
							description,
							event_types: encodedEventTypes,
							filters: encodedFilters,
							secret_salt: secretSalt,
							...(keyHash === undefined ? {} : { idempotency_key_hash: keyHash }),
							...(fingerprint === undefined ? {} : { fingerprint }),
						})
						if (!created.ok) {
							if (created.error === "invalid_url") {
								return yield* reject(
									400,
									"Webhook URL must be a public HTTPS URL without embedded credentials or fragments.",
								)
							}
							return yield* reusedKey
						}
						if (created.created) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "webhook.created",
								resource_id: webhookId,
								detail: webhookTarget(created.webhook),
							})
						}
						const state = created.webhook
						if (state.status === "deleted") {
							return yield* reject(404, `Webhook ${webhookId} not found.`, {
								resource_id: webhookId,
							})
						}
						if (idempotencyKey !== undefined && state.secret_revision !== 1) {
							return yield* reject(
								409,
								"This webhook's signing secret has already been rotated since the original create request.",
							)
						}
						const signingSecret = yield* deriveCurrentSecret(webhookId, state)
						return { ...webhookResource(state), signing_secret: signingSecret }
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const page = yield* tenants.forTenant(workspaceId).listWebhookEndpoints({
							workspace_id: workspaceId,
							order: query.order ?? "desc",
							limit: query.limit ?? 50,
							...(query.id === undefined ? {} : { id: query.id }),
							...(query.page === undefined ? {} : { cursor: query.page }),
						})
						return {
							data: page.data.map(webhookResource),
							next_page: page.next_cursor,
						}
					}),
				),
			)
			.handle("get", ({ params }) => handled(retrieve(params.webhook_id)))
			.handle("update", ({ params, payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const before = yield* requireLive(params.webhook_id)
						let nextUrl: string | null = null
						if (payload.url !== undefined) {
							nextUrl = yield* publicWebhookUrl(payload.url)
						}
						if (payload.filters !== undefined) {
							yield* requireKnownFilterIds(workspaceId, payload.filters)
						}
						const nextDescription = payload.description ?? null
						const nextEventTypes =
							payload.event_types === undefined
								? null
								: encodeWebhookEventTypes(dedupeEventTypes(payload.event_types))
						const updated = yield* tenants.forTenant(workspaceId).updateWebhookEndpoint({
							id: params.webhook_id,
							workspace_id: workspaceId,
							url: nextUrl,
							description: nextDescription,
							event_types: nextEventTypes,
							filters: payload.filters === undefined ? null : encodeWebhookFilters(payload.filters),
							reactivate: payload.reactivate === true,
						})
						if (!updated.ok) {
							if (updated.error === "invalid_url") {
								return yield* reject(
									400,
									"Webhook URL must be a public HTTPS URL without embedded credentials or fragments.",
								)
							}
							return yield* reject(404, `Webhook ${params.webhook_id} not found.`, {
								resource_id: params.webhook_id,
							})
						}
						yield* auditChange(updated.previous ?? before, updated.webhook)
						return webhookResource(updated.webhook)
					}),
				),
			)
			.handle("pause", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const before = yield* requireLive(params.webhook_id)
						const result = yield* tenants
							.forTenant(workspaceId)
							.pauseWebhookEndpoint(params.webhook_id, workspaceId)
						if (!result.ok) {
							return yield* reject(404, `Webhook ${params.webhook_id} not found.`, {
								resource_id: params.webhook_id,
							})
						}
						yield* auditChange(result.previous ?? before, result.webhook)
						return webhookResource(result.webhook)
					}),
				),
			)
			.handle("resume", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const before = yield* requireLive(params.webhook_id)
						const result = yield* tenants
							.forTenant(workspaceId)
							.resumeWebhookEndpoint(params.webhook_id, workspaceId)
						if (!result.ok) {
							return yield* reject(404, `Webhook ${params.webhook_id} not found.`, {
								resource_id: params.webhook_id,
							})
						}
						yield* auditChange(result.previous ?? before, result.webhook)
						return webhookResource(result.webhook)
					}),
				),
			)
			.handle("rotateSecret", ({ params, headers }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const before = yield* requireLive(params.webhook_id)
						const nowMillis = yield* Clock.currentTimeMillis
						const nextSalt = yield* newWebhookSecretSalt(random)
						const idempotencyKey = headers["idempotency-key"]
						const keyHash =
							idempotencyKey === undefined
								? undefined
								: yield* sha256Json(digest, [
										"rotate-webhook-secret",
										params.webhook_id,
										idempotencyKey,
									])
						const fingerprint =
							idempotencyKey === undefined
								? undefined
								: yield* sha256Json(digest, {
										operation: "rotate-secret",
										webhook_id: params.webhook_id,
									})
						const rotated = yield* tenants.forTenant(workspaceId).rotateWebhookSecret({
							id: params.webhook_id,
							workspace_id: workspaceId,
							next_secret_salt: nextSalt,
							rotated_at: nowMillis,
							...(keyHash === undefined ? {} : { idempotency_key_hash: keyHash }),
							...(fingerprint === undefined ? {} : { fingerprint }),
						})
						if (!rotated.ok) {
							if (rotated.error === "idempotency_reused") {
								return yield* reusedKey
							}
							if (rotated.error === "rotation_in_progress") {
								return yield* reject(
									409,
									`A previous signing secret is still active until ${DateTime.formatIso(DateTime.makeUnsafe(rotated.previous_secret_expires_at ?? nowMillis))}; wait until its grace period expires before rotating again.`,
								)
							}
							return yield* reject(404, `Webhook ${params.webhook_id} not found.`, {
								resource_id: params.webhook_id,
							})
						}
						if (
							idempotencyKey !== undefined &&
							rotated.webhook.secret_revision !== rotated.rotated_revision
						) {
							return yield* reject(
								409,
								"This webhook's signing secret has already been rotated again since this request.",
							)
						}
						if (before.secret_revision < rotated.rotated_revision) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "webhook.secret_rotated",
								resource_id: params.webhook_id,
								detail: { secret_revision: rotated.rotated_revision },
							})
						}
						const masterKey = yield* masterKeyService.key
						const signingSecret = yield* deriveWebhookSigningSecret(mac, masterKey, {
							webhookId: params.webhook_id,
							secretRevision: rotated.rotated_revision,
							secretSalt: rotated.rotated_salt,
						})
						return {
							...webhookResource(rotated.webhook),
							secret_revision: rotated.rotated_revision,
							previous_secret_expires_at: DateTime.makeUnsafe(rotated.rotated_previous_expires_at),
							signing_secret: signingSecret,
						}
					}),
				),
			)
			.handle("test", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const state = yield* requireLive(params.webhook_id)
						if (state.status !== "active") {
							return yield* reject(
								409,
								`Webhook ${params.webhook_id} is ${state.status}; resume or reactivate it before sending a test delivery.`,
							)
						}
						const nowMillis = yield* Clock.currentTimeMillis
						const eventId = WebhookEventId.make(yield* randomId(random, "evt"))
						const deliveryId = WebhookDeliveryId.make(yield* randomId(random, "wdel"))
						const payloadJson = buildWebhookEventEnvelopeJson({
							event_id: eventId,
							event_type: WEBHOOK_TEST_EVENT_TYPE,
							resource_type: "webhook",
							resource_id: params.webhook_id,
							occurred_at: nowMillis,
							workspace_id: WorkspaceId.make(state.workspace_id),
						})
						const record = yield* storedDelivery(
							deliveries.enqueue(params.webhook_id, {
								delivery_id: deliveryId,
								event_id: eventId,
								event_type: WEBHOOK_TEST_EVENT_TYPE,
								dedupe_key: eventId,
								payload_json: payloadJson,
							}),
						)
						return deliveryResource(record)
					}),
				),
			)
			.handle("delete", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const state = yield* tenants
							.forTenant(workspaceId)
							.getWebhookEndpoint(params.webhook_id)
						if (state === null || state.workspace_id !== workspaceId) {
							return yield* reject(404, `Webhook ${params.webhook_id} not found.`, {
								resource_id: params.webhook_id,
							})
						}
						if (state.status !== "deleted") {
							yield* tenants
								.forTenant(workspaceId)
								.deleteWebhookEndpoint(params.webhook_id, workspaceId)
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "webhook.deleted",
								resource_id: params.webhook_id,
								detail: { url: auditedUrl(state.url) },
							})
						}
						yield* storedDelivery(deliveries.purge(params.webhook_id))
						return { id: params.webhook_id, type: "webhook_deleted" as const }
					}),
				),
			)
			.handle("listDeliveries", ({ params, query }) =>
				handled(
					Effect.gen(function* () {
						yield* requireLive(params.webhook_id)
						const page = yield* storedDelivery(
							deliveries.listDeliveries(params.webhook_id, {
								page: query.page,
								limit: query.limit,
								status: query.status,
							}),
						)
						// A webhook object of an earlier release ignores the filter.
						const asked = page.data.filter(
							({ status }) => query.status === undefined || status === query.status,
						)
						return { data: asked.map(deliveryResource), next_page: page.next_page }
					}),
				),
			)
			.handle("getDelivery", ({ params }) =>
				handled(
					Effect.gen(function* () {
						yield* requireLive(params.webhook_id)
						const record = yield* storedDelivery(
							deliveries.getDelivery(params.webhook_id, params.delivery_id),
						)
						if (record === null) {
							return yield* reject(404, `Webhook delivery ${params.delivery_id} not found.`, {
								resource_id: params.delivery_id,
							})
						}
						return deliveryResource(record)
					}),
				),
			)
			.handle("redeliver", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const state = yield* requireLive(params.webhook_id)
						if (state.status !== "active") {
							return yield* reject(
								409,
								`Webhook ${params.webhook_id} is ${state.status}; resume or reactivate it before redelivering.`,
							)
						}
						const newDeliveryId = WebhookDeliveryId.make(yield* randomId(random, "wdel"))
						const record = yield* storedDelivery(
							deliveries.redeliver(params.webhook_id, params.delivery_id, newDeliveryId),
						)
						if (record === null) {
							return yield* reject(404, `Webhook delivery ${params.delivery_id} not found.`, {
								resource_id: params.delivery_id,
							})
						}
						return deliveryResource(record)
					}),
				),
			)
	}),
)
