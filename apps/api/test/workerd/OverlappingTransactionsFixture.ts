import * as Cloudflare from "@alchemy.run/cloudflare"
import { hostObjectState } from "@alchemy.run/cloudflare/Workers/ObjectHost"
import { WebhookDeliveryId, WebhookEventId, WebhookId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { placedStub } from "../../src/Placement.ts"
import { makeWebhookDeliveryEngine } from "../../src/Webhooks/WebhookDeliveryEngine.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

const delivery = (name: string) => ({
	delivery_id: WebhookDeliveryId.make(`wdel_${name}`),
	event_id: WebhookEventId.make(`evt_${name}`),
	event_type: "agent.created",
	dedupe_key: `evt_${name}`,
	payload_json: "{}",
})

const visit = (url: string) => fetch(url)

const ending = <A, E>(effect: Effect.Effect<A, E>) =>
	Effect.map(Effect.exit(effect), (exit) =>
		Exit.isSuccess(exit)
			? { committed: true, failure: null }
			: { committed: false, failure: Cause.pretty(exit.cause) },
	)

class OverlappingTransactionsObject extends Cloudflare.DurableObject<OverlappingTransactionsObject>()(
	"OverlappingTransactionsObject",
	Effect.succeed(
		Effect.gen(function* () {
			const runtime = yield* RuntimeContext
			// The storage an object of the product is given.
			const { storage } = hostObjectState(yield* Cloudflare.DurableObjectState, runtime)
			const engine = makeWebhookDeliveryEngine(WebhookId.make("whe_overlapping"), storage)
			const enqueue = (name: string) =>
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					storage.transaction(engine.enqueue(delivery(name), now)),
				)
			// True from the first transaction's write until that transaction has ended.
			let open = false
			return {
				/** Enqueues in a transaction that waits for `hold` to answer and then fails. */
				first: (hold: string) =>
					ending(
						storage
							.transaction(
								Effect.gen(function* () {
									yield* enqueue("first")
									open = true
									yield* Effect.promise(() => visit(hold))
									return yield* Effect.fail("fixture rollback")
								}),
							)
							.pipe(
								Effect.ensuring(
									Effect.sync(() => {
										open = false
									}),
								),
							),
					).pipe(Effect.provideService(RuntimeContext, runtime)),
				/** Enqueues in a transaction of its own, and says whether the first one was open when it began. */
				second: () =>
					Effect.suspend(() => {
						const began_while_first_open = open
						return Effect.map(ending(enqueue("second")), (ended) => ({
							began_while_first_open,
							...ended,
						}))
					}).pipe(Effect.provideService(RuntimeContext, runtime)),
				again: () => ending(enqueue("first")).pipe(Effect.provideService(RuntimeContext, runtime)),
				deliveries: () =>
					storage
						.transaction(
							Effect.gen(function* () {
								const page = yield* engine.listDeliveries({ limit: 50 })
								const first = yield* engine.getDelivery(delivery("first").delivery_id)
								return {
									listed: page.data.map(({ id }) => id).toSorted(),
									first: first !== null,
								}
							}),
						)
						.pipe(Effect.orDie, Effect.provideService(RuntimeContext, runtime)),
			}
		}),
	),
) {}

export class OverlappingTransactionsWorker extends Cloudflare.Worker<
	OverlappingTransactionsWorker,
	WorkerFixture
>()("OverlappingTransactionsWorker") {}

export default OverlappingTransactionsWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_507 },
	},
	Effect.gen(function* () {
		const object = placedStub(yield* OverlappingTransactionsObject, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")
				switch (url.pathname) {
					case "/health":
						return HttpServerResponse.empty({ status: 200 })
					case "/first":
						return HttpServerResponse.jsonUnsafe(
							yield* object("deliveries").first(url.searchParams.get("hold") ?? ""),
						)
					case "/second":
						return HttpServerResponse.jsonUnsafe(yield* object("deliveries").second())
					case "/again":
						return HttpServerResponse.jsonUnsafe(yield* object("deliveries").again())
					case "/deliveries":
						return HttpServerResponse.jsonUnsafe(yield* object("deliveries").deliveries())
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}).pipe(Effect.orDie),
		}
	}),
)
