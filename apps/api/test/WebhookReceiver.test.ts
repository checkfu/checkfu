import { WebhookId } from "@checkfu/sdk/Schemas"
import { verifyWebhookSignature } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as TestClock from "effect/testing/TestClock"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import type { WebhookHttpResult } from "../src/Webhooks/WebhookDeliveryEngine.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const T0 = Date.parse("2026-01-05T09:00:00.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

type Harness = ReturnType<typeof makePiDurableTestLayer>
interface Webhook {
	readonly id: string
	readonly status: string
	readonly signing_secret: string
}
interface Delivery {
	readonly id: string
	readonly event_id: string
	readonly status: string
	readonly attempt_count: number
}

const answers = (status: number): WebhookHttpResult => ({ kind: "response", status })

const makeReceiver = (harness: Harness) =>
	Effect.gen(function* () {
		yield* TestClock.setTime(T0)
		const { fetch } = yield* makeApiHandler
		const call = <A>(method: string, path: string, body?: unknown) =>
			Effect.gen(function* () {
				const response = yield* sendRequest(fetch, {
					method,
					path,
					headers: AUTH_HEADERS,
					...(body === undefined ? {} : { body }),
				})
				expect(response.status, `${method} ${path}`).toBeLessThan(300)
				return (yield* Effect.promise(() => response.json())) as A
			})
		const { id, signing_secret: secret } = yield* call<Webhook>("POST", "/v1/webhooks", {
			url: "https://hooks.example.com/events",
			event_types: ["agent.created"],
		})
		const { webhookDeliveries } = harness
		let answer = answers(200)
		webhookDeliveries.setSender({ send: () => Effect.sync(() => answer) })
		const path = `/v1/webhooks/${id}`
		return {
			secret,
			sent: webhookDeliveries.sentRequests,
			answerWith: (next: WebhookHttpResult) => {
				answer = next
			},
			event: call("POST", "/v1/agents", { name: "New", model: "gpt-4o-mini" }),
			post: <A>(action: string) => call<A>("POST", `${path}/${action}`),
			status: Effect.map(call<Webhook>("GET", path), (webhook) => webhook.status),
			/** Newest first. */
			deliveries: Effect.map(
				call<{ readonly data: ReadonlyArray<Delivery> }>("GET", `${path}/deliveries?limit=100`),
				({ data }) => data,
			),
			/** Runs every attempt that comes due up to a moment after T0, each at its own time. */
			runUntil: (after: number) =>
				Effect.gen(function* () {
					const webhookId = WebhookId.make(id)
					for (;;) {
						const due = webhookDeliveries.nextAlarmAt(webhookId)
						if (due === null || due > T0 + after) {
							break
						}
						yield* TestClock.setTime(due)
						yield* webhookDeliveries.drain(webhookId)
					}
					yield* TestClock.setTime(T0 + after)
				}),
		}
	})
type Receiver = Effect.Success<ReturnType<typeof makeReceiver>>

const withReceiver = async (
	body: (
		receiver: Receiver,
	) => Effect.Effect<void, never, RuntimeContext | Layer.Success<Harness["layer"]>>,
) => {
	const harness = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{ webhookAutoDrain: false },
	)
	try {
		await Effect.runPromise(
			Effect.flatMap(makeReceiver(harness), body).pipe(
				Effect.scoped,
				Effect.provide(Layer.merge(harness.layer, TestClock.layer())),
			),
		)
	} finally {
		await harness.closeAll()
	}
}

const idOf = (request: Receiver["sent"][number]) => request.headers["webhook-id"]

it("sends an event six times over about five hours, always with the same id and body and a new signature", () =>
	withReceiver(({ secret, sent, answerWith, event, runUntil, deliveries, status }) =>
		Effect.gen(function* () {
			yield* event
			for (const [answer, after] of [
				[answers(500), 0],
				[{ kind: "timeout" }, 30_000],
				[{ kind: "network_error", message: "refused" }, 150_000],
				[answers(404), 750_000],
				[answers(503), 4_350_000],
				[answers(500), 18_750_000],
			] as const) {
				answerWith(answer)
				yield* runUntil(after)
				const request = sent.at(-1)
				expect(request?.headers["webhook-timestamp"]).toBe(String((T0 + after) / 1000))
				expect(
					yield* Effect.promise(() =>
						verifyWebhookSignature(request?.body ?? "", request?.headers ?? {}, {
							secret,
							nowSeconds: (T0 + after) / 1000,
						}),
					),
				).toBe(true)
			}
			yield* runUntil(20 * HOUR)
			expect(sent).toHaveLength(6)
			const [delivery] = yield* deliveries
			expect(delivery).toMatchObject({ status: "failed", attempt_count: 6 })
			expect(new Set(sent.map(idOf))).toEqual(new Set([delivery?.event_id]))
			expect(new Set(sent.map(({ body }) => body)).size).toBe(1)
			expect(yield* status).toBe("active")
		}),
	))

it("signs a delivery that waited through a secret change with the new secret and the old one", () =>
	withReceiver(({ secret, sent, answerWith, event, post, runUntil }) =>
		Effect.gen(function* () {
			answerWith(answers(500))
			yield* event
			yield* runUntil(0)
			const { signing_secret: next } = yield* post<Webhook>("rotate_secret")
			yield* runUntil(MINUTE)
			expect(sent).toHaveLength(2)
			const accepted = (request: Receiver["sent"][number] | undefined, by: string, at: number) =>
				Effect.promise(() =>
					verifyWebhookSignature(request?.body ?? "", request?.headers ?? {}, {
						secret: by,
						nowSeconds: at / 1000,
					}),
				)
			expect(yield* accepted(sent[0], next, T0)).toBe(false)
			expect(yield* accepted(sent[1], next, T0 + 30_000)).toBe(true)
			expect(yield* accepted(sent[1], secret, T0 + 30_000)).toBe(true)
		}),
	))

it("turns a webhook off after a day of failures, and redelivers what failed or waited once it is resumed", () =>
	withReceiver(({ sent, answerWith, event, post, runUntil, deliveries, status }) =>
		Effect.gen(function* () {
			answerWith(answers(503))
			for (let hour = 0; hour < 24; hour++) {
				yield* runUntil(hour * HOUR)
				yield* event
			}
			yield* runUntil(24 * HOUR - 1)
			expect(yield* status).toBe("active")
			yield* runUntil(25 * HOUR)
			expect(yield* status).toBe("disabled_sustained_failure")
			const missed = yield* deliveries
			expect(missed).toHaveLength(24)
			expect(new Set(missed.map((delivery) => delivery.status))).toEqual(
				new Set(["failed", "skipped"]),
			)
			yield* event
			expect(yield* deliveries).toHaveLength(24)

			answerWith(answers(204))
			yield* post("resume")
			const before = sent.length
			for (const { id } of missed) {
				yield* post(`deliveries/${id}/redeliver`)
			}
			yield* runUntil(25 * HOUR + MINUTE)
			const resent = sent.slice(before).map(idOf)
			expect(resent).toHaveLength(24)
			expect(new Set(resent)).toEqual(new Set(missed.map((delivery) => delivery.event_id)))
		}),
	))

it("retries an event whose first attempt fails days after an earlier failure", () =>
	withReceiver(({ answerWith, event, runUntil, deliveries, status }) =>
		Effect.gen(function* () {
			answerWith(answers(500))
			yield* event
			yield* runUntil(72 * HOUR)
			yield* event
			yield* runUntil(72 * HOUR + 1000)
			expect(yield* status).toBe("active")
			answerWith(answers(200))
			yield* runUntil(73 * HOUR)
			expect((yield* deliveries).map((delivery) => delivery.status)).toEqual([
				"succeeded",
				"failed",
			])
		}),
	))

it("skips a waiting delivery when its next attempt comes due during a pause, not before", () =>
	withReceiver(({ answerWith, event, post, runUntil, deliveries }) =>
		Effect.gen(function* () {
			const latest = Effect.map(deliveries, ([delivery]) => delivery?.status)
			answerWith(answers(500))
			yield* event
			yield* runUntil(1000)
			yield* post("pause")
			expect(yield* latest).toBe("pending")
			yield* post("resume")
			answerWith(answers(200))
			yield* runUntil(MINUTE)
			expect(yield* latest).toBe("succeeded")

			answerWith(answers(500))
			yield* event
			yield* runUntil(MINUTE + 1000)
			yield* post("pause")
			yield* runUntil(2 * MINUTE)
			expect(yield* latest).toBe("skipped")
		}),
	))
