import { AuditStore, makeAuditStoreMemory } from "../src/Audit/AuditStore.ts"
import { DEFAULT_WORKSPACE_ID, WebhookId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import type * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
} from "../src/Webhooks/WebhookDeliveryStore.ts"
import { makeWebhookOutcomes } from "../src/Webhooks/WebhookOutcomes.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeWebhooksTestSupport } from "./helpers/WebhookTestLayer.ts"

const inWorkspace = async (
	answer: (path: string) => number,
	body: (world: {
		readonly post: (path: string, body?: Schema.JsonObject) => Effect.Effect<string>
		readonly drain: (id: string) => Effect.Effect<unknown>
		readonly records: Effect.Effect<ReadonlyArray<string>>
		readonly sent: ReadonlyArray<string>
	}) => Effect.Effect<void>,
) => {
	const sent: Array<string> = []
	const harness = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 1, 1),
		{
			webhookAutoDrain: false,
			webhookSender: {
				send: (request) =>
					Effect.sync(() => {
						const { data } = JSON.parse(request.body) as {
							readonly data: {
								readonly type: string
								readonly id: string
								readonly reason?: string
							}
						}
						const path = new URL(request.url).pathname
						if (data.type === "webhook.disabled") {
							sent.push(`${path} ${data.id} ${data.reason}`)
						}
						return { kind: "response" as const, status: answer(path) }
					}),
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const audit = yield* AuditStore
				const services = yield* Effect.context<Layer.Success<typeof harness.layer>>()
				yield* body({
					sent,
					post: (path, payload) =>
						sendRequest(fetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							...(payload === undefined ? {} : { body: payload }),
						}).pipe(
							Effect.flatMap((response) =>
								Effect.promise(() => response.json() as Promise<{ readonly id: string }>),
							),
							Effect.map(({ id }) => id),
						),
					drain: (id) =>
						harness.webhookDeliveries
							.drain(WebhookId.make(id))
							.pipe(Effect.provideContext(services)),
					records: Effect.map(
						audit.list(DEFAULT_WORKSPACE_ID, { action: "webhook.disabled" }),
						({ records }) =>
							records.map(({ resource_id, detail_json }) => `${resource_id} ${detail_json}`),
					),
				})
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
}

it("records each webhook that turns itself off once and tells the others that are still on", () =>
	inWorkspace(
		(path) => (path === "/third" ? 200 : 302),
		({ post, drain, records, sent }) =>
			Effect.gen(function* () {
				const create = (name: string) =>
					post("/v1/webhooks", {
						url: `https://hooks.example.com/${name}`,
						event_types: ["webhook.disabled"],
					})
				const first = yield* create("first")
				const second = yield* create("second")
				const third = yield* create("third")
				const all = [first, second, third]
				yield* post(`/v1/webhooks/${first}/test`)
				for (let round = 0; round < 4; round += 1) {
					yield* Effect.forEach(all, drain, { discard: true })
				}
				expect(sent).toEqual([
					`/second ${first} redirect`,
					`/third ${first} redirect`,
					`/third ${second} redirect`,
				])
				expect((yield* records).toSorted()).toEqual(
					[`${first} {"reason":"redirect"}`, `${second} {"reason":"redirect"}`].toSorted(),
				)
			}),
	))

it("ends after one each when two webhooks turn off over each other's event", () =>
	inWorkspace(
		() => 302,
		({ post, drain, records, sent }) =>
			Effect.gen(function* () {
				const create = (name: string) =>
					post("/v1/webhooks", {
						url: `https://hooks.example.com/${name}`,
						event_types: ["webhook.disabled"],
					})
				const both = [yield* create("first"), yield* create("second")]
				yield* post(`/v1/webhooks/${both[0]}/test`)
				for (let round = 0; round < 4; round += 1) {
					yield* Effect.forEach(both, drain, { discard: true })
				}
				expect(sent).toEqual([`/second ${both[0]} redirect`])
				expect((yield* records).toSorted()).toEqual(
					both.map((id) => `${id} {"reason":"redirect"}`).toSorted(),
				)
			}),
	))

it("sends nothing when a person pauses a webhook that has deliveries waiting", () =>
	inWorkspace(
		(path) => (path === "/listener" ? 200 : 302),
		({ post, drain, records, sent }) =>
			Effect.gen(function* () {
				const listener = yield* post("/v1/webhooks", {
					url: "https://hooks.example.com/listener",
					event_types: ["*"],
				})
				const paused = yield* post("/v1/webhooks", {
					url: "https://hooks.example.com/paused",
					event_types: ["agent.created"],
				})
				yield* post(`/v1/webhooks/${paused}/test`)
				expect(yield* post(`/v1/webhooks/${paused}/pause`)).toBe(paused)
				yield* Effect.forEach([paused, listener, paused, listener], drain, { discard: true })
				expect(sent).toEqual([])
				expect(yield* records).toEqual([])
			}),
	))

it.live("fails until the others can be told, says it once, and gives up after a day", () => {
	const audit = makeAuditStoreMemory()
	const { layer } = makeWebhooksTestSupport(undefined, { autoDrain: false }, audit.layer)
	return Effect.gen(function* () {
		const tenants = yield* TenantClient
		const deliveries = yield* WebhookDeliveryStore
		const record = yield* makeWebhookOutcomes
		const now = yield* Clock.currentTimeMillis
		const create = Effect.fnUntraced(function* (name: string) {
			const id = WebhookId.make(`whe_${name}`)
			yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).createWebhookEndpoint({
				id,
				workspace_id: DEFAULT_WORKSPACE_ID,
				url: `https://receiver.example.test/${name}`,
				description: "",
				event_types: "webhook.disabled",
				secret_salt: "0123456789abcdef0123456789abcdef",
				now_ms: now - 3 * 86_400_000,
			})
			yield* tenants.directory.registerWebhookDirectory(id, DEFAULT_WORKSPACE_ID)
			return id
		})
		const other = yield* create("other")
		const full = {
			...deliveries,
			enqueue: () => Effect.fail(new WebhookDeliveryStoreError({ cause: "queue is full" })),
		}
		const redirect = (observed_at: number) => ({
			outcome_id: "one",
			definition_revision: 1,
			outcome: "redirect" as const,
			observed_at,
		})
		const heard = Effect.map(deliveries.listDeliveries(other, {}), ({ data }) =>
			data.map(({ event_type }) => event_type),
		)

		const fresh = yield* create("fresh")
		expect(Exit.isFailure(yield* Effect.exit(record(fresh, redirect(now), full)))).toBe(true)
		expect(yield* heard).toEqual([])
		yield* record(fresh, redirect(now), deliveries)
		yield* record(fresh, redirect(now), deliveries)
		expect(yield* heard).toEqual(["webhook.disabled"])

		const old = yield* create("old")
		expect(yield* record(old, redirect(now - 2 * 86_400_000), full)).toMatchObject({
			status: "disabled_redirect",
		})
		expect([...audit.rows.values()].map(({ resource_id }) => resource_id)).toEqual([fresh, old])
	}).pipe(
		Effect.scoped,
		Effect.provide([layer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto, audit.layer]),
	)
})
