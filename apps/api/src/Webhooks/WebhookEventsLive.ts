import {
	WebhookEvents,
	decodeWebhookEventTypes,
	decodeDeliveryFilters,
	matchesWebhookFilters,
	matchesWebhookSubscription,
	webhookEventSubjects,
} from "@checkfu/domain/Webhook"
import type {
	CustomWebhookEventPublication,
	WebhookEventPublication,
} from "@checkfu/domain/Webhook"
import {
	DEFAULT_WORKSPACE_ID,
	WebhookDeliveryId,
	WebhookEventId,
	WebhookId,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
	WebhookDispatchGuard,
	buildWebhookEventEnvelopeJson,
} from "./WebhookDeliveryStore.ts"

const WEBHOOK_FANOUT_CONCURRENCY = 10
export const WEBHOOK_FANOUT_PAGE_SIZE = 15

const utf8 = new TextEncoder()

const deterministicDeliveryId = (
	digest: Digest.Digest["Service"],
	webhookId: WebhookId,
	eventId: string,
): Effect.Effect<WebhookDeliveryId> =>
	Effect.map(digest.digestHex(Digest.sha256, utf8.encode(`wdel:${webhookId}:${eventId}`)), (hash) =>
		WebhookDeliveryId.make(`wdel_${hash.slice(0, 24)}`),
	)

export interface WebhookFanoutWork {
	readonly afterCursor: string | null
	readonly retryWebhookIds: ReadonlyArray<WebhookId>
}

export type AnyWebhookEventPublication = WebhookEventPublication | CustomWebhookEventPublication

export interface WebhookFanoutContinuationService {
	readonly continueFanout: (
		event: AnyWebhookEventPublication,
		work: WebhookFanoutWork,
	) => Effect.Effect<void, WebhookDeliveryStoreError>
}

export class WebhookFanoutContinuation extends Context.Service<
	WebhookFanoutContinuation,
	WebhookFanoutContinuationService
>()("@checkfu/api/WebhookFanoutContinuation") {}

export interface WebhookFanoutEntry {
	readonly id: string
	readonly created_at: number
}

export interface WebhookFanoutPage {
	readonly entries: ReadonlyArray<WebhookFanoutEntry>
	readonly cursor: string | null
}

export interface PreloadedWebhookFirstPageValue {
	readonly workspaceId: WorkspaceId
	readonly pageSize: number
	readonly page: WebhookFanoutPage
}

export const PreloadedWebhookFirstPage = Context.Reference<
	PreloadedWebhookFirstPageValue | undefined
>("@checkfu/api/PreloadedWebhookFirstPage", {
	defaultValue: () => undefined,
})

/** Receives the first page a publication used, which a second event of the same moment can be given as `PreloadedWebhookFirstPage`. */
export const WebhookFirstPageUsed = Context.Reference<
	((page: PreloadedWebhookFirstPageValue) => void) | undefined
>("@checkfu/api/WebhookFirstPageUsed", {
	defaultValue: () => undefined,
})

export type ReadWebhookFanoutPage = (
	workspaceId: WorkspaceId,
	page: { readonly take: number; readonly after: string | undefined },
) => Effect.Effect<WebhookFanoutPage>

export interface FanoutWebhookPageDeps {
	readonly tenants: TenantClientService
	readonly deliveries: WebhookDeliveryStore["Service"]
	readonly digest: Digest.Digest["Service"]
}

export interface FanoutWebhookPageResult {
	readonly failedWebhookIds: ReadonlyArray<WebhookId>
	readonly reachedEventTimeBound: boolean
}

export const readTenantWebhookPage = (
	tenants: TenantClientService,
	workspaceId: WorkspaceId,
	page: { readonly take: number; readonly after: string | undefined },
): Effect.Effect<WebhookFanoutPage> =>
	Effect.map(
		tenants.forTenant(workspaceId).listWebhookEndpoints({
			workspace_id: workspaceId,
			order: "asc",
			limit: page.take,
			...(page.after === undefined ? {} : { cursor: page.after }),
		}),
		(res) => ({
			entries: res.data.map((wh) => ({ id: wh.id, created_at: wh.created_at })),
			cursor: res.next_cursor,
		}),
	)

export const enqueueWebhookSubscriber = (
	event: AnyWebhookEventPublication,
	webhookId: WebhookId,
	payloadJson: string,
	deps: FanoutWebhookPageDeps,
): Effect.Effect<void, WebhookDeliveryStoreError> =>
	Effect.gen(function* () {
		const eventWorkspace = event.workspace_id ?? DEFAULT_WORKSPACE_ID
		const tenant = deps.tenants.forTenant(eventWorkspace)
		const endpoint = yield* tenant.getWebhookEndpoint(webhookId)
		if (
			endpoint === null ||
			endpoint.status !== "active" ||
			endpoint.workspace_id !== eventWorkspace ||
			endpoint.created_at > event.occurred_at ||
			!matchesWebhookSubscription(endpoint.event_types, event.event_type)
		) {
			return
		}
		const subscription = yield* tenant.getWebhookSubscriptionAt(webhookId, event.occurred_at)
		if (subscription === null || !subscription.active) {
			return
		}
		const subscribed = decodeWebhookEventTypes(subscription.event_types)
		if (
			!matchesWebhookSubscription(subscribed, event.event_type) ||
			!matchesWebhookSubscription(endpoint.event_types, event.event_type)
		) {
			return
		}
		const current = decodeDeliveryFilters(endpoint.filters)
		const historical = decodeDeliveryFilters(subscription.filters)
		if (Result.isFailure(current) || Result.isFailure(historical)) {
			if (
				![current, historical].some(
					(result) => Result.isFailure(result) && result.failure === "malformed",
				)
			) {
				return yield* new WebhookDeliveryStoreError({
					cause: "Unsupported webhook subscription restriction",
				})
			}
			return yield* Effect.logWarning(
				"Skipped webhook delivery because subscription filters could not be read",
				{ webhookId },
			)
		}
		const filters = [current.success, historical.success]
		const named = webhookEventSubjects(event)
		// A session's events name the session; the agent is read from the listing only for an endpoint that filters by agent.
		const subjects =
			named.agent_id === undefined &&
			named.session_id !== undefined &&
			filters.some((filter) => (filter.agent_ids?.length ?? 0) > 0)
				? {
						...named,
						agent_id:
							(yield* tenant.getListingAgentId(named.session_id, eventWorkspace)) ?? undefined,
					}
				: named
		if (!filters.every((filter) => matchesWebhookFilters(filter, subjects))) {
			return
		}
		const deliveryId = yield* deterministicDeliveryId(deps.digest, webhookId, event.event_id)
		yield* deps.deliveries.enqueue(webhookId, {
			delivery_id: deliveryId,
			event_id: WebhookEventId.make(event.event_id),
			event_type: event.event_type,
			dedupe_key: event.event_id,
			payload_json: payloadJson,
		})
	})

export const fanoutWebhookPage = (
	event: AnyWebhookEventPublication,
	entries: ReadonlyArray<WebhookFanoutEntry>,
	deps: FanoutWebhookPageDeps,
): Effect.Effect<FanoutWebhookPageResult> => {
	if (entries.length === 0) {
		return Effect.succeed({ failedWebhookIds: [], reachedEventTimeBound: false })
	}
	const eligible = entries.filter((entry) => entry.created_at <= event.occurred_at)
	const reachedEventTimeBound = eligible.length < entries.length
	if (eligible.length === 0) {
		return Effect.succeed({ failedWebhookIds: [], reachedEventTimeBound })
	}
	const payloadJson = buildWebhookEventEnvelopeJson(event)
	const failedWebhookIds: Array<WebhookId> = []
	return Stream.fromIterable(eligible).pipe(
		Stream.mapEffect(
			(entry) =>
				Effect.gen(function* () {
					const webhookId = WebhookId.make(entry.id)
					const outcome = yield* Effect.exit(
						enqueueWebhookSubscriber(event, webhookId, payloadJson, deps),
					)
					if (Exit.isFailure(outcome)) {
						if (Cause.hasInterruptsOnly(outcome.cause)) {
							return yield* Effect.interrupt
						}
						yield* Effect.logError(
							"Failed to enqueue webhook delivery; scheduling isolated retry",
							{
								webhook_id: webhookId,
								event_id: event.event_id,
								cause: Cause.squash(outcome.cause),
							},
						)
						failedWebhookIds.push(webhookId)
					}
				}),
			{ concurrency: WEBHOOK_FANOUT_CONCURRENCY },
		),
		Stream.runDrain,
		Effect.as({ failedWebhookIds, reachedEventTimeBound }),
	)
}

export const makeInlineWebhookFanoutContinuation = (
	readPage?: ReadWebhookFanoutPage,
	pageSize: number = WEBHOOK_FANOUT_PAGE_SIZE,
) =>
	Layer.effect(
		WebhookFanoutContinuation,
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const deliveries = yield* WebhookDeliveryStore
			const digest = yield* Digest.Digest
			const deps: FanoutWebhookPageDeps = { tenants, deliveries, digest }
			const pageReader: ReadWebhookFanoutPage =
				readPage ?? ((wsId, page) => readTenantWebhookPage(tenants, wsId, page))
			return {
				continueFanout: (event, work) =>
					Effect.gen(function* () {
						const failed = new Set<WebhookId>(work.retryWebhookIds)
						let after: string | null = work.afterCursor
						const workspaceId = event.workspace_id ?? DEFAULT_WORKSPACE_ID
						while (after !== null) {
							const page = yield* pageReader(workspaceId, {
								take: pageSize,
								after,
							})
							const result = yield* fanoutWebhookPage(event, page.entries, deps)
							for (const id of result.failedWebhookIds) {
								failed.add(id)
							}
							after = result.reachedEventTimeBound ? null : page.cursor
						}
						if (failed.size > 0) {
							const payloadJson = buildWebhookEventEnvelopeJson(event)
							let firstError: WebhookDeliveryStoreError | undefined
							for (const webhookId of failed) {
								const retryExit = yield* Effect.exit(
									enqueueWebhookSubscriber(event, webhookId, payloadJson, deps),
								)
								if (Exit.isFailure(retryExit) && firstError === undefined) {
									if (Cause.hasInterruptsOnly(retryExit.cause)) {
										return yield* Effect.interrupt
									}
									firstError = new WebhookDeliveryStoreError({
										cause: Cause.squash(retryExit.cause),
									})
								}
							}
							if (firstError !== undefined) {
								return yield* firstError
							}
						}
					}),
			}
		}),
	)

export const makeWebhookEventsLive = (
	readPage?: ReadWebhookFanoutPage,
	options?: { readonly pageSize?: number },
) => {
	const pageSize = options?.pageSize ?? WEBHOOK_FANOUT_PAGE_SIZE
	return Layer.effect(
		WebhookEvents,
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const deliveries = yield* WebhookDeliveryStore
			const digest = yield* Digest.Digest
			const continuation = yield* WebhookFanoutContinuation
			const dispatchGuard = yield* WebhookDispatchGuard
			const deps: FanoutWebhookPageDeps = { tenants, deliveries, digest }
			const pageReader: ReadWebhookFanoutPage =
				readPage ?? ((wsId, page) => readTenantWebhookPage(tenants, wsId, page))
			const publishAny = (event: AnyWebhookEventPublication) =>
				Effect.gen(function* () {
					const workspaceId = event.workspace_id ?? DEFAULT_WORKSPACE_ID
					if (!(yield* dispatchGuard(workspaceId))) {
						return
					}
					const preloaded = readPage === undefined ? yield* PreloadedWebhookFirstPage : undefined
					const firstPage =
						preloaded !== undefined &&
						preloaded.workspaceId === workspaceId &&
						preloaded.pageSize === pageSize
							? preloaded.page
							: yield* pageReader(workspaceId, {
									take: pageSize,
									after: undefined,
								})
					const used = yield* WebhookFirstPageUsed
					used?.({ workspaceId, pageSize, page: firstPage })
					if (firstPage.entries.length === 0) {
						return
					}
					const result = yield* fanoutWebhookPage(event, firstPage.entries, deps)
					const nextCursor = result.reachedEventTimeBound ? null : firstPage.cursor
					if (nextCursor !== null || result.failedWebhookIds.length > 0) {
						yield* continuation.continueFanout(event, {
							afterCursor: nextCursor,
							retryWebhookIds: result.failedWebhookIds,
						})
					}
				}).pipe(Effect.orDie)
			return {
				publish: publishAny,
				publishCustom: publishAny,
			}
		}),
	)
}

export const WebhookEventsLive = makeWebhookEventsLive()
