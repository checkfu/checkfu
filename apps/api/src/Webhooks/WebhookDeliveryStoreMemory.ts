import { RecordWebhookOutcome } from "@checkfu/domain/Webhook/RecordWebhookOutcome.command"
import { WebhookEndpoint } from "@checkfu/domain/Webhook/WebhookEndpoint.aggregate"
import { WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeMemoryObjectStorage } from "../MemoryObjectStorage.ts"
import { WEBHOOK_DELIVERY_KEY_PREFIX, makeWebhookDeliveryEngine } from "./WebhookDeliveryEngine.ts"
import type {
	WebhookDeliveryEngine,
	WebhookHttpRequest,
	WebhookHttpResult,
	WebhookHttpSender,
} from "./WebhookDeliveryEngine.ts"
import {
	WebhookAttemptSend,
	WebhookDeliveryStore,
	WebhookDispatchGuard,
} from "./WebhookDeliveryStore.ts"
import type {
	EnqueueWebhookDeliveryInput,
	WebhookDeliveryRecord,
	WebhookDeliveryStoreError,
} from "./WebhookDeliveryStore.ts"
import { WebhookSigningMasterKey } from "./WebhookSigning.ts"

export interface MemoryWebhookDeliveryOptions {
	readonly sender?: WebhookHttpSender
	readonly autoDrain?: boolean
}

interface EndpointEngineEntry {
	readonly storage: ReturnType<typeof makeMemoryObjectStorage>
	readonly engine: WebhookDeliveryEngine
}

const pendingRowCount = (entry: EndpointEngineEntry): number =>
	entry.storage.peek<number>(`${WEBHOOK_DELIVERY_KEY_PREFIX}n/pending`) ?? 0

export const makeWebhookDeliveryStoreMemory = (options: MemoryWebhookDeliveryOptions = {}) => {
	const engines = new Map<string, EndpointEngineEntry>()
	const sentRequests: Array<WebhookHttpRequest> = []
	let activeSender: WebhookHttpSender = options.sender ?? {
		send: () => Effect.succeed<WebhookHttpResult>({ kind: "response", status: 200 }),
	}
	const autoDrain = options.autoDrain ?? true

	const entryFor = (webhookId: WebhookId): EndpointEngineEntry => {
		const existing = engines.get(webhookId)
		if (existing !== undefined) {
			return existing
		}
		const storage = makeMemoryObjectStorage()
		const engine = makeWebhookDeliveryEngine(webhookId, storage)
		const entry = { storage, engine }
		engines.set(webhookId, entry)
		return entry
	}

	const recordingSender: WebhookHttpSender = {
		send: (request) =>
			Effect.suspend(() => {
				sentRequests.push(request)
				return activeSender.send(request)
			}),
	}

	const drainEndpoint = (
		webhookId: WebhookId,
		webhooks: WebhookEndpoint["Service"],
		mac: Mac.Mac["Service"],
		masterKeyService: WebhookSigningMasterKey["Service"],
	): Effect.Effect<number> =>
		Effect.gen(function* () {
			const entry = engines.get(webhookId)
			if (entry === undefined) {
				return 0
			}
			const dispatchGuard = yield* WebhookDispatchGuard
			const sendAttempt = yield* WebhookAttemptSend
			const result = yield* entry.engine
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
					masterKey: masterKeyService.key,
					resolveSecret: masterKeyService.resolveSecret,
					sendAttempt,
					sender: recordingSender,
					canDispatch: (endpoint) => dispatchGuard(WorkspaceId.make(endpoint.workspace_id)),
				})
				.pipe(Effect.orDie)
			if (result.purged) {
				engines.delete(webhookId)
			}
			return result.processed
		})

	const enqueueImpl = (
		webhookId: WebhookId,
		input: EnqueueWebhookDeliveryInput,
		webhooks: WebhookEndpoint["Service"],
		mac: Mac.Mac["Service"],
		masterKeyService: WebhookSigningMasterKey["Service"],
	): Effect.Effect<WebhookDeliveryRecord, WebhookDeliveryStoreError> =>
		Effect.gen(function* () {
			const nowMillis = yield* Clock.currentTimeMillis
			const { engine, storage } = entryFor(webhookId)
			const { record } = yield* storage.transaction(engine.enqueue(input, nowMillis))
			if (autoDrain) {
				yield* drainEndpoint(webhookId, webhooks, mac, masterKeyService)
			}
			const latest = engines.get(webhookId)?.engine
			return latest === undefined
				? record
				: ((yield* latest.getDelivery(record.id, nowMillis)) ?? record)
		})

	const layer = Layer.effect(
		WebhookDeliveryStore,
		Effect.gen(function* () {
			const webhooks = yield* WebhookEndpoint
			const mac = yield* Mac.Mac
			const masterKeyService = yield* WebhookSigningMasterKey
			return {
				enqueue: (webhookId, input) =>
					enqueueImpl(webhookId, input, webhooks, mac, masterKeyService),
				listDeliveries: (webhookId, query) =>
					Effect.gen(function* () {
						const entry = engines.get(webhookId)
						if (entry === undefined) {
							return { data: [], next_page: null }
						}
						const nowMillis = yield* Clock.currentTimeMillis
						return yield* entry.engine.listDeliveries(query, nowMillis)
					}),
				getDelivery: (webhookId, deliveryId) =>
					Effect.gen(function* () {
						const entry = engines.get(webhookId)
						if (entry === undefined) {
							return null
						}
						const nowMillis = yield* Clock.currentTimeMillis
						return yield* entry.engine.getDelivery(deliveryId, nowMillis)
					}),
				redeliver: (webhookId, deliveryId, newDeliveryId) =>
					Effect.gen(function* () {
						const entry = engines.get(webhookId)
						if (entry === undefined) {
							return null
						}
						const nowMillis = yield* Clock.currentTimeMillis
						const res = yield* entry.storage.transaction(
							entry.engine.redeliver(deliveryId, newDeliveryId, nowMillis),
						)
						if (res === null) {
							return null
						}
						if (autoDrain) {
							yield* drainEndpoint(webhookId, webhooks, mac, masterKeyService)
						}
						const latest = engines.get(webhookId)?.engine
						return latest === undefined
							? res.record
							: ((yield* latest.getDelivery(res.record.id, nowMillis)) ?? res.record)
					}),
				purge: (webhookId) =>
					Effect.suspend(() => {
						const entry = engines.get(webhookId)
						engines.delete(webhookId)
						return entry === undefined ? Effect.void : entry.engine.purge
					}),
			}
		}),
	)

	return {
		layer,
		sentRequests,
		drain: (webhookId: WebhookId) =>
			Effect.gen(function* () {
				const webhooks = yield* WebhookEndpoint
				const mac = yield* Mac.Mac
				const masterKeyService = yield* WebhookSigningMasterKey
				return yield* drainEndpoint(webhookId, webhooks, mac, masterKeyService)
			}),
		drainAll: () =>
			Effect.gen(function* () {
				const webhooks = yield* WebhookEndpoint
				const mac = yield* Mac.Mac
				const masterKeyService = yield* WebhookSigningMasterKey
				let total = 0
				for (const id of Array.from(engines.keys())) {
					total += yield* drainEndpoint(WebhookId.make(id), webhooks, mac, masterKeyService)
				}
				return total
			}),
		setSender: (sender: WebhookHttpSender) => {
			activeSender = sender
		},
		pendingCount: (webhookId?: WebhookId) => {
			if (webhookId !== undefined) {
				const entry = engines.get(webhookId)
				return entry === undefined ? 0 : pendingRowCount(entry)
			}
			let total = 0
			for (const entry of engines.values()) {
				total += pendingRowCount(entry)
			}
			return total
		},
		nextAlarmAt: (webhookId: WebhookId): number | null => {
			const entry = engines.get(webhookId)
			return entry === undefined ? null : Effect.runSync(Effect.orDie(entry.engine.nextAlarmAt))
		},
	}
}
