import * as Cloudflare from "@alchemy.run/cloudflare"
import { InMemory } from "@alchemy.run/domain/InMemory"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { CreateWebhookEndpoint } from "@checkfu/domain/Webhook/CreateWebhookEndpoint.command"
import { WebhookEndpoint } from "@checkfu/domain/Webhook/WebhookEndpoint.aggregate"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { WebhookId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectState } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { hostObjectState } from "@alchemy.run/cloudflare/Workers/ObjectHost"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { WebhookListingQuery, WebhookListingQueryLive } from "../../src/Http/Listing.ts"
import { placedStub } from "../../src/Placement.ts"
import { webhookFanoutObject } from "../../src/Webhooks/WebhookFanout.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
} from "../../src/Webhooks/WebhookDeliveryStore.ts"
import type { WebhookDeliveryRecord } from "../../src/Webhooks/WebhookDeliveryStore.ts"
import { WebhookSubscriptionHistory } from "@checkfu/domain/Webhook/WebhookSubscriptionHistory.view"
import {
	WEBHOOK_FANOUT_LISTING_FILTER,
	WEBHOOK_FANOUT_PAGE_SIZE,
	fanoutWebhookPage,
} from "../../src/Webhooks/WebhookEventsLive.ts"

const eventId = "evt_fanout_retry_fixture"
const subscriberId = (index: number): WebhookId =>
	WebhookId.make(`whe_retry_fixture_${String(index).padStart(3, "0")}`)
const retrySubscriberId = subscriberId(WEBHOOK_FANOUT_PAGE_SIZE + 1)
const retrySubscriberCount = WEBHOOK_FANOUT_PAGE_SIZE * 2 + 1

interface DeliveryAttempt {
	readonly webhookId: WebhookId
	readonly deliveryId: string
	readonly eventType: string
	readonly payload: string
}

export interface FanoutStatus {
	readonly retrySubscriberId: WebhookId
	readonly subscriberCount: number
	readonly jobs: ReadonlyArray<{ readonly callback: string; readonly scheduled_at: number }>
	readonly attempts: ReadonlyArray<DeliveryAttempt>
	readonly deliveries: ReadonlyArray<DeliveryAttempt>
}

interface FixtureShape {
	readonly publish: () => Effect.Effect<void, never, RuntimeContext>
	readonly snapshot: () => Effect.Effect<FanoutStatus, never, RuntimeContext>
	readonly releaseRetry: () => Effect.Effect<void>
}

class FanoutFixture extends Cloudflare.DurableObject<FanoutFixture, FixtureShape>()(
	"FanoutFixture",
) {}

const FixtureLive = FanoutFixture.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const listing = yield* ListingStore
			const webhooks = yield* WebhookEndpoint
			const subscriptions = yield* WebhookSubscriptionHistory
			const webhookListing = yield* WebhookListingQuery
			const digest = yield* Digest.Digest
			const release = yield* Deferred.make<void>()
			const attempts: Array<DeliveryAttempt> = []
			const deliveries = new Map<string, DeliveryAttempt>()
			let failedOnce = false
			const store: WebhookDeliveryStore["Service"] = {
				enqueue: (webhookId, input) =>
					Effect.gen(function* () {
						const attempt = {
							webhookId,
							deliveryId: input.delivery_id,
							eventType: input.event_type,
							payload: input.payload_json,
						}
						attempts.push(attempt)
						if (webhookId === retrySubscriberId) {
							if (!failedOnce) {
								failedOnce = true
								return yield* new WebhookDeliveryStoreError({ cause: "Fixture enqueue failure" })
							}
							yield* Deferred.await(release)
						}
						deliveries.set(input.delivery_id, attempt)
						const now = yield* Clock.currentTimeMillis
						return {
							id: input.delivery_id,
							webhook_id: webhookId,
							event_id: input.event_id,
							event_type: input.event_type,
							status: "pending",
							attempt_count: 0,
							max_attempts: 6,
							next_attempt_at: now,
							last_attempt_at: null,
							last_http_status: null,
							last_outcome: null,
							last_error: null,
							created_at: now,
							updated_at: now,
							completed_at: null,
						} satisfies WebhookDeliveryRecord
					}),
				listDeliveries: () => Effect.die(new Error("Unexpected delivery list in fan-out fixture")),
				getDelivery: () => Effect.die(new Error("Unexpected delivery read in fan-out fixture")),
				redeliver: () => Effect.die(new Error("Unexpected redelivery in fan-out fixture")),
				purge: () => Effect.die(new Error("Unexpected delivery purge in fan-out fixture")),
			}
			const object = yield* webhookFanoutObject.pipe(
				Effect.provideService(WebhookDeliveryStore, store),
			)
			const init = Effect.gen(function* () {
				const instance = yield* Cloudflare.DurableObjectState
				const runtime = yield* RuntimeContext
				return yield* object.pipe(
					Effect.provideService(ObjectState, hostObjectState(instance, runtime)),
					Effect.provide(Cloudflare.DurableObjectCallbacks),
				)
			})
			return {
				init,
				state,
				listing,
				webhooks,
				subscriptions,
				webhookListing,
				digest,
				store,
				attempts,
				deliveries,
				release,
			}
		}),
		({
			init,
			state,
			listing,
			webhooks,
			subscriptions,
			webhookListing,
			digest,
			store,
			attempts,
			deliveries,
			release,
		}) =>
			Effect.map(init, (fanout) => {
				let event: WebhookEventPublication | undefined
				return {
					publish: () =>
						Effect.gen(function* () {
							if (event === undefined) {
								for (let index = 0; index < retrySubscriberCount; index++) {
									const webhook_id = subscriberId(index)
									const receipt = yield* webhooks
										.send(
											new CreateWebhookEndpoint({
												webhook_id,
												url: "https://receiver.example.test/callback",
												description: "Fan-out fixture subscriber",
												event_types:
													webhook_id === retrySubscriberId ? "deployment_run.succeeded" : "*",
												secret_salt: "0123456789abcdef0123456789abcdef",
											}),
										)
										.pipe(Effect.orDie)
									yield* webhookListing.waitFor(receipt).pipe(Effect.orDie)
								}
								event = {
									event_id: eventId,
									event_type: "automation_run.succeeded",
									resource_type: "automation_run",
									resource_id: "arun_auto_fanout_retry_fixture_1",
									automation_id: "auto_fanout_retry_fixture",
									occurred_at: yield* Clock.currentTimeMillis,
								}
							}
							const page = yield* listing.page(WEBHOOK_FANOUT_LISTING_FILTER, {
								take: WEBHOOK_FANOUT_PAGE_SIZE,
								after: undefined,
							})
							if (page.entries.length !== WEBHOOK_FANOUT_PAGE_SIZE || page.cursor === null) {
								return yield* Effect.die(new Error("Fixture subscribers did not fill a page"))
							}
							const result = yield* fanoutWebhookPage(event, page.entries, {
								webhooks,
								subscriptions,
								deliveries: store,
								digest,
							})
							yield* fanout
								.enqueue(event, {
									afterCursor: page.cursor,
									retryWebhookIds: result.failedWebhookIds,
								})
								.pipe(Effect.orDie)
						}),
					snapshot: () =>
						Effect.sync(() => {
							const jobs = state.raw.storage.sql
								.exec<{ callback: string; scheduled_at: number }>(
									"SELECT callback, scheduled_at FROM alchemy_alarm_callbacks ORDER BY callback",
								)
								.toArray()
							return {
								retrySubscriberId,
								subscriberCount: retrySubscriberCount,
								jobs,
								attempts: [...attempts],
								deliveries: [...deliveries.values()],
							}
						}),
					releaseRetry: () => Deferred.succeed(release, undefined).pipe(Effect.asVoid),
				} satisfies FixtureShape
			}),
	),
)

const WebhooksLive = Webhooks.layer(WebhooksHandlersLive).pipe(
	Layer.provideMerge(ListingStore.memory),
	Layer.provide(InMemory),
)
const FixtureDependencies = WebhookListingQueryLive.pipe(Layer.provideMerge(WebhooksLive))

export class FanoutTestWorker extends Cloudflare.Worker<FanoutTestWorker, Record<never, never>>()(
	"FanoutTestWorker",
) {}

export default FanoutTestWorker.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE }, dev: { port: 1389 } },
	Effect.gen(function* () {
		const stub = placedStub(yield* FanoutFixture, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				const fixture = stub("fanout")
				if (request.method === "POST" && path === "/publish") {
					yield* fixture.publish()
				}
				if (request.method === "POST" && path === "/release") {
					yield* fixture.releaseRetry()
				}
				return path === "/status"
					? HttpServerResponse.jsonUnsafe(yield* fixture.snapshot())
					: HttpServerResponse.empty({ status: 200 })
			}),
		}
	}).pipe(
		Effect.provide(
			FixtureLive.pipe(
				Layer.provide(FixtureDependencies),
				Layer.provide(Digest.layerWebCrypto),
				Layer.provide(SecureRandom.layerWebCrypto),
			),
		),
	),
)
