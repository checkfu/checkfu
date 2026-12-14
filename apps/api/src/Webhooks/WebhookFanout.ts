import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WebhookId } from "@checkfu/sdk/Schemas"
import * as Alchemy from "alchemy"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { callPlacedObject } from "../Placement.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	WorkspaceDeletionContinuation,
	WorkspaceDeletionDriver,
} from "../Workspaces/WorkspaceDeletion.ts"
import type { WorkspaceDeletionStep } from "../Workspaces/WorkspaceDeletion.ts"
import { WorkspaceStopContinuation, WorkspaceStopDriver } from "../Workspaces/WorkspaceStop.ts"
import type { WorkspaceStopStep } from "../Workspaces/WorkspaceStop.ts"
import {
	FANOUT_PAGE_CALLBACK,
	RETRY_SUBSCRIBER_CALLBACK,
	WORKSPACE_DELETION_CALLBACK,
	WORKSPACE_STOP_CALLBACK,
} from "./FanoutPayloads.ts"
import type { FanoutPagePayload, RetrySubscriberPayload } from "./FanoutPayloads.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
	buildWebhookEventEnvelopeJson,
} from "./WebhookDeliveryStore.ts"
import {
	WEBHOOK_FANOUT_PAGE_SIZE,
	WebhookFanoutContinuation,
	enqueueWebhookSubscriber,
	fanoutWebhookPage,
	readTenantWebhookPage,
} from "./WebhookEventsLive.ts"
import type { AnyWebhookEventPublication, WebhookFanoutWork } from "./WebhookEventsLive.ts"

const storeError = (cause: unknown) => new WebhookDeliveryStoreError({ cause })

export const WEBHOOK_FANOUT_MAX_RETRY_AGE_MS = 14 * 24 * 60 * 60 * 1000
export const WEBHOOK_FANOUT_SHARD_COUNT = 16

export const webhookFanoutShardId = (eventId: string): string => {
	let hash = 2_166_136_261
	for (let index = 0; index < eventId.length; index++) {
		hash ^= eventId.charCodeAt(index)
		hash = Math.imul(hash, 16_777_619)
	}
	hash ^= hash >>> 16
	hash = Math.imul(hash, 2_246_822_507)
	hash ^= hash >>> 13
	return `shard_${(hash >>> 0) % WEBHOOK_FANOUT_SHARD_COUNT}`
}

export const WEBHOOK_FANOUT_CLASS = "WebhookFanout"

const scanJobId = (eventId: string) => `scan:${eventId}`
const retryJobId = (eventId: string, webhookId: WebhookId) => `retry:${eventId}:${webhookId}`

export const webhookFanoutObject = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const deliveries = yield* WebhookDeliveryStore
	const digest = yield* Digest.Digest
	const stops = yield* Effect.serviceOption(WorkspaceStopDriver)
	const deletions = yield* Effect.serviceOption(WorkspaceDeletionDriver)
	return { tenants, deliveries, digest, stops, deletions }
}).pipe(
	Effect.map(({ tenants, deliveries, digest, stops, deletions }) =>
		Effect.gen(function* () {
			const state = yield* ObjectState
			const onRetrySubscriber = yield* Alchemy.makeCallback(
				RETRY_SUBSCRIBER_CALLBACK,
				Effect.fn(function* (payload: RetrySubscriberPayload) {
					const now = yield* Clock.currentTimeMillis
					if (now - payload.event.occurred_at >= WEBHOOK_FANOUT_MAX_RETRY_AGE_MS) {
						yield* Effect.logWarning(
							"Dropping webhook fan-out subscriber retry past retention window",
							{
								webhook_id: payload.webhookId,
								event_id: payload.event.event_id,
							},
						)
						return
					}

					const payloadJson = buildWebhookEventEnvelopeJson(payload.event)
					yield* enqueueWebhookSubscriber(payload.event, payload.webhookId, payloadJson, {
						tenants,
						deliveries,
						digest,
					}).pipe(Effect.orDie)
				}),
			)

			const scheduleRetries = Effect.fn(function* (
				event: AnyWebhookEventPublication,
				webhookIds: ReadonlyArray<WebhookId>,
			) {
				for (const webhookId of webhookIds) {
					const id = retryJobId(event.event_id, webhookId)
					if ((yield* onRetrySubscriber.getStatus(id)) === undefined) {
						yield* onRetrySubscriber.schedule(id, {
							after: "2 seconds",
							payload: { event, webhookId },
						})
					}
				}
			})
			const schedulePage = (event: AnyWebhookEventPublication, cursor: string, step: number) =>
				onPage.schedule(scanJobId(event.event_id), {
					after: "0 seconds",
					payload: { event, cursor, step },
					progress: step,
				})

			const onPage: Alchemy.Callback<FanoutPagePayload> = yield* Alchemy.makeCallback(
				FANOUT_PAGE_CALLBACK,
				Effect.fn(function* (payload: FanoutPagePayload) {
					const workspaceId = payload.event.workspace_id ?? DEFAULT_WORKSPACE_ID
					const page = yield* readTenantWebhookPage(tenants, workspaceId, {
						take: WEBHOOK_FANOUT_PAGE_SIZE,
						after: payload.cursor,
					})
					const result = yield* fanoutWebhookPage(payload.event, page.entries, {
						tenants,
						deliveries,
						digest,
					})
					const nextCursor = result.reachedEventTimeBound ? null : page.cursor
					yield* state.storage
						.transaction(
							Effect.gen(function* () {
								yield* scheduleRetries(payload.event, result.failedWebhookIds)
								if (nextCursor !== null) {
									yield* schedulePage(payload.event, nextCursor, payload.step + 1)
								}
							}),
						)
						.pipe(Effect.orDie)
				}),
			)

			// A workspace's stop walks its listings a page at a time from the object named for it.
			const scheduleStop = (step: WorkspaceStopStep, at: number | undefined) =>
				onWorkspaceStop.schedule(`stop:${step.requested_at}`, {
					...(at === undefined ? { after: "0 seconds" } : { at }),
					payload: step,
					progress: step.step,
				})
			const onWorkspaceStop: Alchemy.Callback<WorkspaceStopStep> = yield* Alchemy.makeCallback(
				WORKSPACE_STOP_CALLBACK,
				Effect.fn(function* (step: WorkspaceStopStep) {
					if (Option.isNone(stops)) {
						return yield* Effect.die(new Error("No driver runs workspace stops here."))
					}
					const next = yield* stops.value.step(step)
					if (next !== null) {
						yield* state.storage.transaction(scheduleStop(next, undefined)).pipe(Effect.orDie)
					}
				}),
			)

			// A deleted workspace's purge walks the same way, from the same object.
			const scheduleDeletion = (step: WorkspaceDeletionStep) =>
				onWorkspaceDeletion.schedule("deletion", {
					after: "0 seconds",
					payload: step,
					progress: step.step,
				})
			const onWorkspaceDeletion: Alchemy.Callback<WorkspaceDeletionStep> =
				yield* Alchemy.makeCallback(
					WORKSPACE_DELETION_CALLBACK,
					Effect.fn(function* (step: WorkspaceDeletionStep) {
						if (Option.isNone(deletions)) {
							return yield* Effect.die(new Error("No driver runs workspace deletions here."))
						}
						const next = yield* deletions.value.step(step)
						if (next !== null) {
							yield* state.storage.transaction(scheduleDeletion(next)).pipe(Effect.orDie)
						}
					}),
				)

			return {
				startWorkspaceDeletion: (step: WorkspaceDeletionStep) =>
					reportDefects(scheduleDeletion(step).pipe(Effect.orDie)),
				startWorkspaceStop: (step: WorkspaceStopStep) =>
					reportDefects(scheduleStop(step, step.not_before).pipe(Effect.orDie)),
				enqueue: (event: AnyWebhookEventPublication, work: WebhookFanoutWork) =>
					reportDefects(
						state.storage
							.transaction(
								Effect.gen(function* () {
									yield* scheduleRetries(event, work.retryWebhookIds)
									if (work.afterCursor !== null) {
										yield* schedulePage(event, work.afterCursor, 1)
									}
								}),
							)
							.pipe(Effect.orDie),
					),
			}
		}),
	),
)

export const WebhookFanoutContinuationObjects = Layer.effectContext(
	Effect.gen(function* () {
		const host = yield* ObjectHost
		const fanouts = yield* host.declare(WEBHOOK_FANOUT_CLASS, yield* webhookFanoutObject)
		const stop = WorkspaceStopContinuation.of({
			start: (step) =>
				callPlacedObject<void>(
					fanouts,
					`workspace:${step.workspace_id}`,
					"startWorkspaceStop",
					step,
				).pipe(Effect.orDie),
		})
		const deletion = WorkspaceDeletionContinuation.of({
			start: (step) =>
				callPlacedObject<void>(
					fanouts,
					`workspace:${step.workspace_id}`,
					"startWorkspaceDeletion",
					step,
				).pipe(Effect.orDie),
		})
		const fanout = WebhookFanoutContinuation.of({
			continueFanout: (event, work) =>
				callPlacedObject<void>(
					fanouts,
					webhookFanoutShardId(event.event_id),
					"enqueue",
					event,
					work,
				).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.fail(storeError(Cause.squash(cause))),
					),
				),
		})
		return Context.make(WebhookFanoutContinuation, fanout).pipe(
			Context.add(WorkspaceStopContinuation, stop),
			Context.add(WorkspaceDeletionContinuation, deletion),
		)
	}),
)
