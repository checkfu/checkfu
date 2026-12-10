import { RecordWebhookOutcome } from "@checkfu/domain/Webhook/RecordWebhookOutcome.command"
import { WebhookEndpoint } from "@checkfu/domain/Webhook/WebhookEndpoint.aggregate"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { WebhookDeliveryId, WebhookId } from "@checkfu/sdk/Schemas"
import * as Alchemy from "alchemy"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { callPlacedObject } from "../Placement.ts"
import type { RetainedWebhookRows } from "./RetainedWebhookSql.ts"
import type * as WebhookDeliveryEngineModule from "./WebhookDeliveryEngine.ts"
import type { WebhookDeliveryEngine, WebhookHttpSender } from "./WebhookDeliveryEngine.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
	WebhookAttemptSend,
	WebhookDispatchGuard,
} from "./WebhookDeliveryStore.ts"
import type {
	EnqueueWebhookDeliveryInput,
	ListWebhookDeliveriesQuery,
	WebhookDispatchGuardFn,
} from "./WebhookDeliveryStore.ts"

export { WebhookDispatchGuard }
export type { WebhookDispatchGuardFn }
import type * as WebhookEgressModule from "./WebhookEgress.ts"
import { WebhookSigningMasterKey } from "./WebhookSigning.ts"

export const WEBHOOK_DELIVERER_CLASS = "WebhookDeliverer"

export const WebhookDeliveryRequiresProxy = Context.Reference(
	"@checkfu/api/Webhooks/DeliveryRequiresProxy",
	{ defaultValue: () => false },
)

const storeError = (cause: unknown) => new WebhookDeliveryStoreError({ cause })

const randomJitterFraction = (
	random: SecureRandom.SecureRandom["Service"],
): Effect.Effect<number> =>
	Effect.map(random.randomBytes(2), (bytes) => {
		const value = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0)
		return (value / 65_535) * 0.2 - 0.1
	})

const call = <A, E, R>(effect: Effect.Effect<A, E, R>) => reportDefects(Effect.orDie(effect))

const DELIVER_CALLBACK = "deliver"
const DELIVER_JOB_ID = "deliver"

interface DeliverCallbackSlot {
	current: Alchemy.Callback<WebhookId> | undefined
}

const RetainedQueue = Context.Reference<(() => RetainedWebhookRows) | undefined>(
	"Checkfu/Webhooks/RetainedQueue",
	{ defaultValue: () => undefined },
)

const webhookDelivererObject = Effect.map(
	Effect.gen(function* () {
		const webhooks = yield* WebhookEndpoint
		const mac = yield* Mac.Mac
		const random = yield* SecureRandom.SecureRandom
		const masterKey = yield* WebhookSigningMasterKey
		const requireProxy = yield* WebhookDeliveryRequiresProxy
		const dispatchGuard = yield* WebhookDispatchGuard
		const sendAttempt = yield* WebhookAttemptSend
		return { webhooks, mac, random, masterKey, requireProxy, dispatchGuard, sendAttempt }
	}),
	({ webhooks, mac, random, masterKey, requireProxy, dispatchGuard, sendAttempt }) =>
		Effect.gen(function* () {
			const { storage } = yield* ObjectState
			const readRetained = yield* RetainedQueue
			let cachedEngine:
				| { readonly id: WebhookId; readonly engine: WebhookDeliveryEngine }
				| undefined
			let cachedEngineModule: Promise<typeof WebhookDeliveryEngineModule> | undefined
			let cachedEgressModule: Promise<typeof WebhookEgressModule> | undefined
			let cachedSender: WebhookHttpSender | undefined

			const engineFor = (webhookId: WebhookId): Effect.Effect<WebhookDeliveryEngine> =>
				Effect.map(
					Effect.promise(() => {
						cachedEngineModule ??= import("./WebhookDeliveryEngine.ts")
						return cachedEngineModule
					}),
					(mod) => {
						if (cachedEngine !== undefined && cachedEngine.id === webhookId) {
							return cachedEngine.engine
						}
						const engine = mod.makeWebhookDeliveryEngine(webhookId, storage)
						cachedEngine = { id: webhookId, engine }
						return engine
					},
				)

			const readyEngine = (
				webhookId: WebhookId,
				arm: (nextAlarmAt: number | null) => Effect.Effect<void, never, RuntimeContext> = (
					nextAlarmAt,
				) => scheduleAt(webhookId, nextAlarmAt),
			): Effect.Effect<WebhookDeliveryEngine, never, RuntimeContext> =>
				readRetained === undefined
					? engineFor(webhookId)
					: Effect.tap(engineFor(webhookId), (engine) =>
							engine.restoreRetained(readRetained, arm).pipe(Effect.orDie),
						)

			const sender: Effect.Effect<WebhookHttpSender> = Effect.gen(function* () {
				if (cachedSender !== undefined) {
					return cachedSender
				}
				const mod = yield* Effect.promise(() => {
					cachedEgressModule ??= import("./WebhookEgress.ts")
					return cachedEgressModule
				})
				cachedSender = yield* mod.makeDefaultWebhookHttpSender(yield* mod.readWebhookEgressConfig, {
					requireProxy,
				})
				return cachedSender
			})

			const callbackRef: DeliverCallbackSlot = { current: undefined }
			const onDeliver = yield* Alchemy.makeCallback(
				DELIVER_CALLBACK,
				Effect.fn(function* (webhookId: WebhookId) {
					const engine = yield* readyEngine(webhookId, () => Effect.void)
					const result = yield* engine
						.drainDue({
							readEndpoint: webhooks.get(webhookId),
							recordOutcome: (input) =>
								Effect.andThen(
									webhooks
										.send(
											new RecordWebhookOutcome({
												webhook_id: webhookId,
												definition_revision: input.definition_revision,
												outcome: input.outcome,
												observed_at: input.observed_at,
											}),
											{ commandId: `webhook-health:${input.outcome_id}` },
										)
										.pipe(Effect.catchTag("CommandIdReused", Effect.die)),
									webhooks.get(webhookId),
								),
							mac,
							masterKey: masterKey.key,
							resolveSecret: masterKey.resolveSecret,
							sendAttempt,
							sender: yield* sender,
							canDispatch: (endpoint) => dispatchGuard(WorkspaceId.make(endpoint.workspace_id)),
							jitterFraction: randomJitterFraction(random),
						})
						.pipe(Effect.orDie)
					const callback = callbackRef.current
					if (result.purged || callback === undefined) {
						return
					}
					yield* storage
						.transaction(
							Effect.gen(function* () {
								const nextAlarmAt = yield* engine.nextAlarmAt
								if (nextAlarmAt === null) {
									return
								}
								const status = yield* callback.getStatus(DELIVER_JOB_ID)
								yield* callback.schedule(DELIVER_JOB_ID, {
									at: Math.max(1, nextAlarmAt),
									payload: webhookId,
									progress: (status?.progress ?? 0) + 1,
								})
							}),
						)
						.pipe(Effect.orDie)
				}),
			)
			callbackRef.current = onDeliver

			const scheduleAt = (
				webhookId: WebhookId,
				nextAlarmAt: number | null,
			): Effect.Effect<void, never, RuntimeContext> =>
				nextAlarmAt === null
					? Effect.void
					: onDeliver
							.schedule(DELIVER_JOB_ID, {
								at: Math.max(1, nextAlarmAt),
								payload: webhookId,
							})
							.pipe(Effect.orDie)

			return {
				importRetained: (webhookId: WebhookId, rows: ReadonlyArray<unknown>, hold?: boolean) =>
					call(
						Effect.flatMap(
							hold === true ? readyEngine(webhookId, () => Effect.void) : readyEngine(webhookId),
							(engine) =>
								engine.importRetained(
									rows,
									(nextAlarmAt) => scheduleAt(webhookId, nextAlarmAt),
									hold,
								),
						),
					),
				activateRetained: (webhookId: WebhookId) =>
					call(
						Effect.flatMap(engineFor(webhookId), (engine) =>
							engine.activateRetained((nextAlarmAt) => scheduleAt(webhookId, nextAlarmAt)),
						),
					),
				verifyRetainedImport: (webhookId: WebhookId, rows: ReadonlyArray<unknown>) =>
					call(
						Effect.flatMap(readyEngine(webhookId), (engine) => engine.verifyRetainedImport(rows)),
					),
				enqueue: (webhookId: WebhookId, input: EnqueueWebhookDeliveryInput) =>
					call(
						Effect.gen(function* () {
							const nowMillis = yield* Clock.currentTimeMillis
							const engine = yield* readyEngine(webhookId)
							return yield* storage.transaction(
								Effect.gen(function* () {
									const { record, nextAlarmAt } = yield* engine.enqueue(input, nowMillis)
									yield* scheduleAt(webhookId, nextAlarmAt)
									return record
								}),
							)
						}),
					),
				listDeliveries: (webhookId: WebhookId, query: ListWebhookDeliveriesQuery) =>
					call(
						Effect.gen(function* () {
							const nowMillis = yield* Clock.currentTimeMillis
							const engine = yield* readyEngine(webhookId)
							return yield* storage.transaction(engine.listDeliveries(query, nowMillis))
						}),
					),
				getDelivery: (webhookId: WebhookId, deliveryId: WebhookDeliveryId) =>
					call(
						Effect.gen(function* () {
							const nowMillis = yield* Clock.currentTimeMillis
							const engine = yield* readyEngine(webhookId)
							return yield* storage.transaction(engine.getDelivery(deliveryId, nowMillis))
						}),
					),
				redeliver: (
					webhookId: WebhookId,
					deliveryId: WebhookDeliveryId,
					newDeliveryId: WebhookDeliveryId,
				) =>
					call(
						Effect.gen(function* () {
							const nowMillis = yield* Clock.currentTimeMillis
							const engine = yield* readyEngine(webhookId)
							return yield* storage.transaction(
								Effect.gen(function* () {
									const result = yield* engine.redeliver(deliveryId, newDeliveryId, nowMillis)
									if (result === null) {
										return null
									}
									yield* scheduleAt(webhookId, result.nextAlarmAt)
									return result.record
								}),
							)
						}),
					),
				purge: (webhookId: WebhookId) =>
					call(
						Effect.gen(function* () {
							const engine = yield* readyEngine(webhookId, () => Effect.void)
							yield* storage.transaction(
								Effect.gen(function* () {
									yield* engine.purge
									yield* onDeliver.cancel(DELIVER_JOB_ID)
								}),
							)
							cachedEngine = undefined
						}),
					),
			}
		}),
)

export const makeWebhookDeliveryStoreObjects = (
	retainedRows: Effect.Effect<(() => RetainedWebhookRows) | undefined> = Effect.undefined,
) =>
	Layer.effect(
		WebhookDeliveryStore,
		Effect.gen(function* () {
			const host = yield* ObjectHost
			const instance = yield* webhookDelivererObject
			const deliverers = yield* host.declare(
				WEBHOOK_DELIVERER_CLASS,
				instance.pipe(Effect.provideServiceEffect(RetainedQueue, retainedRows)),
			)
			const call = <A>(webhookId: WebhookId, method: string, ...args: ReadonlyArray<unknown>) =>
				callPlacedObject<A>(deliverers, webhookId, method, webhookId, ...args).pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.fail(storeError(Cause.squash(cause))),
					),
				)
			return {
				importRetained: (webhookId, rows, hold) =>
					hold === undefined
						? call(webhookId, "importRetained", rows)
						: call(webhookId, "importRetained", rows, hold),
				activateRetained: (webhookId) => call(webhookId, "activateRetained"),
				verifyRetainedImport: (webhookId, rows) => call(webhookId, "verifyRetainedImport", rows),
				enqueue: (webhookId, input) => call(webhookId, "enqueue", input),
				listDeliveries: (webhookId, query) => call(webhookId, "listDeliveries", query),
				getDelivery: (webhookId, deliveryId) => call(webhookId, "getDelivery", deliveryId),
				redeliver: (webhookId, deliveryId, newDeliveryId) =>
					call(webhookId, "redeliver", deliveryId, newDeliveryId),
				purge: (webhookId) => call(webhookId, "purge"),
			}
		}),
	)

export const WebhookDeliveryStoreObjects = makeWebhookDeliveryStoreObjects()
