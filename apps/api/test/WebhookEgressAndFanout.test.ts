import * as http from "node:http"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WebhookId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import {
	WEBHOOK_EGRESS_TARGET_HEADER,
	WEBHOOK_EGRESS_TIMEOUT_HEADER,
} from "../src/Webhooks/WebhookEgressConfig.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
	buildWebhookEventEnvelopeJson,
} from "../src/Webhooks/WebhookDeliveryStore.ts"
import {
	MAX_EGRESS_REPORT_BYTES,
	WEBHOOK_EGRESS_URL_ENV,
	WEBHOOK_LOCAL_RUNTIME_ENV,
	WEBHOOK_LOCAL_RUNTIME_VALUE,
	apiWorkerWebhookEgressProps,
	makeConfiguredWebhookHttpSender,
	parseWebhookEgressUrl,
	readWebhookEgressConfig,
} from "../src/Webhooks/WebhookEgress.ts"
import {
	WebhookFanoutContinuation,
	enqueueWebhookSubscriber,
	fanoutWebhookPage,
	makeWebhookEventsLive,
	readTenantWebhookPage,
} from "../src/Webhooks/WebhookEventsLive.ts"
import type {
	AnyWebhookEventPublication,
	WebhookFanoutWork,
} from "../src/Webhooks/WebhookEventsLive.ts"
import { WEBHOOK_FANOUT_SHARD_COUNT, webhookFanoutShardId } from "../src/Webhooks/WebhookFanout.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"
import { makeWebhooksTestSupport } from "./helpers/WebhookTestLayer.ts"

const sampleEvent: WebhookEventPublication = {
	event_id: "evt_agent_agt_1_1",
	event_type: "agent.created",
	resource_type: "agent",
	resource_id: "agt_1",
	occurred_at: Date.parse("2026-01-01T00:00:00.000Z"),
}

describe("Webhook egress", () => {
	it.effect(
		"disables direct delivery in EVERY local runtime even when stage is production, while keeping loopback HTTP disallowed in production",
		() =>
			Effect.gen(function* () {
				const devProdProps = yield* apiWorkerWebhookEgressProps.pipe(
					Effect.provide([
						Layer.succeed(AlchemyContext, { dev: true } as unknown as AlchemyContext["Service"]),
						Layer.succeed(Stage, "production"),
						ConfigProvider.layer(ConfigProvider.fromUnknown({})),
					]),
				)
				expect(devProdProps.env?.[WEBHOOK_LOCAL_RUNTIME_ENV]).toBe(WEBHOOK_LOCAL_RUNTIME_VALUE)

				const runtimeConfig = yield* readWebhookEgressConfig.pipe(
					Effect.provide(
						ConfigProvider.layer(
							ConfigProvider.fromUnknown({
								ALCHEMY_STAGE: "production",
								[WEBHOOK_LOCAL_RUNTIME_ENV]: WEBHOOK_LOCAL_RUNTIME_VALUE,
							}),
						),
					),
				)
				expect(runtimeConfig.localRuntime).toBe(true)
				expect(runtimeConfig.egressUrl).toBeNull()

				const exitHttp = yield* Effect.exit(
					apiWorkerWebhookEgressProps.pipe(
						Effect.provide([
							Layer.succeed(AlchemyContext, {
								dev: true,
							} as unknown as AlchemyContext["Service"]),
							Layer.succeed(Stage, "production"),
							ConfigProvider.layer(
								ConfigProvider.fromUnknown({
									[WEBHOOK_EGRESS_URL_ENV]: "http://127.0.0.1:9999/egress",
								}),
							),
						]),
					),
				)
				expect(exitHttp._tag).toBe("Failure")

				const httpsInLocalProd = yield* apiWorkerWebhookEgressProps.pipe(
					Effect.provide([
						Layer.succeed(AlchemyContext, { dev: true } as unknown as AlchemyContext["Service"]),
						Layer.succeed(Stage, "production"),
						ConfigProvider.layer(
							ConfigProvider.fromUnknown({
								[WEBHOOK_EGRESS_URL_ENV]: "https://egress.example.com/hook",
							}),
						),
					]),
				)
				expect(httpsInLocalProd.env?.[WEBHOOK_LOCAL_RUNTIME_ENV]).toBe(WEBHOOK_LOCAL_RUNTIME_VALUE)
				expect(httpsInLocalProd.env?.[WEBHOOK_EGRESS_URL_ENV]).toBe(
					"https://egress.example.com/hook",
				)
			}),
	)

	it("reports a throttled receiver's Retry-After on both egress paths", async () => {
		for (const egressUrl of [null, "https://relay.example.com/egress"]) {
			const headers = { "retry-after": "120" }
			const client = HttpClient.make((request) =>
				Effect.succeed(
					HttpClientResponse.fromWeb(
						request,
						egressUrl === null
							? new Response(null, { status: 429, headers })
							: Response.json({ kind: "response", status: 429, retry_after: "120" }, { headers }),
					),
				),
			)
			const send = makeConfiguredWebhookHttpSender(client, {
				egressUrl,
				egressToken: null,
				localRuntime: false,
			})
			expect(
				await Effect.runPromise(
					send.send({
						url: "https://hooks.example.com/hook",
						headers: {},
						body: "{}",
						timeoutMs: 50,
					}),
				),
			).toEqual({ kind: "response", status: 429, retryAfter: "120" })
		}
	})

	it("bounds and validates an egress report before treating it as a receiver response", async () => {
		const send = (report: Response) =>
			Effect.runPromise(
				makeConfiguredWebhookHttpSender(
					HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, report))),
					{ egressUrl: "https://relay.example.com/egress", egressToken: null, localRuntime: true },
				).send({ url: "https://hooks.example.com/hook", headers: {}, body: "{}", timeoutMs: 50 }),
			)
		for (const status of [200, 299, 400, 599]) {
			const json = JSON.stringify({ kind: "response", status })
			const exact = json.padEnd(MAX_EGRESS_REPORT_BYTES, " ")
			expect(await send(new Response(exact))).toEqual({ kind: "response", status })
		}
		for (const bad of [
			JSON.stringify({ kind: "response", status: 199 }),
			JSON.stringify({ kind: "response", status: 600 }),
			JSON.stringify({ kind: "response", status: 201.5 }),
			JSON.stringify({ kind: "response", status: "204" }),
			"{",
			new Uint8Array([0xff]),
			'{"kind":"timeout"}'.padEnd(MAX_EGRESS_REPORT_BYTES + 1, " "),
		]) {
			expect(await send(new Response(bad))).toMatchObject({ kind: "egress_error" })
		}

		const encoder = new TextEncoder()
		const bytes = encoder.encode('{"kind":"network_error","message":"é"}')
		const split = bytes.indexOf(0xc3) + 1
		const chunks = new ReadableStream<Uint8Array>({
			start: (controller) => {
				controller.enqueue(bytes.subarray(0, split))
				controller.enqueue(bytes.subarray(split))
				controller.close()
			},
		})
		expect(await send(new Response(chunks))).toEqual({ kind: "network_error", message: "é" })

		for (const declared of [false, true]) {
			let pulls = 0
			let cancelled = 0
			const body = new ReadableStream<Uint8Array>(
				{
					pull: (controller) => {
						pulls += 1
						controller.enqueue(new Uint8Array(MAX_EGRESS_REPORT_BYTES + 1))
					},
					cancel: () => {
						cancelled += 1
						return new Promise<void>(() => {})
					},
				},
				{ highWaterMark: 0 },
			)
			const headers = declared ? { "content-length": String(MAX_EGRESS_REPORT_BYTES + 1) } : {}
			expect(await send(new Response(body, { headers }))).toMatchObject({ kind: "egress_error" })
			expect(pulls).toBe(declared ? 0 : 1)
			expect(cancelled).toBe(1)
			expect(body.locked).toBe(false)
		}
	})

	it("preserves direct response headers when unused body cancellation stalls or rejects", async () => {
		const send = (client: HttpClient.HttpClient) =>
			Effect.runPromise(
				makeConfiguredWebhookHttpSender(client, {
					egressUrl: null,
					egressToken: null,
					localRuntime: false,
				}).send({ url: "https://hooks.example.com/hook", headers: {}, body: "{}", timeoutMs: 50 }),
			)
		const cleanup = Promise.withResolvers<void>()
		try {
			for (const status of [202, 302, 503]) {
				let pulls = 0
				let cancelled = 0
				const body = new ReadableStream<Uint8Array>(
					{
						pull: () => {
							pulls += 1
						},
						cancel: () => {
							cancelled += 1
							return status === 202
								? cleanup.promise
								: Promise.reject(new Error("Cancellation failed"))
						},
					},
					{ highWaterMark: 0 },
				)
				const response = new Response(body, { status })
				const client = HttpClient.make((request) =>
					Effect.succeed(HttpClientResponse.fromWeb(request, response)),
				)
				expect(await send(client)).toEqual({ kind: "response", status })
				expect(pulls).toBe(0)
				expect(cancelled).toBe(1)
				expect(body.locked).toBe(false)
			}
			expect(await send(HttpClient.make(() => Effect.never))).toEqual({ kind: "timeout" })
		} finally {
			cleanup.resolve()
		}
	})

	it.effect("refuses delivery in a runtime that requires an unconfigured proxy", () =>
		Effect.gen(function* () {
			const sender = makeConfiguredWebhookHttpSender(
				HttpClient.make(() => Effect.die(new Error("Unexpected outbound request."))),
				{ egressUrl: null, egressToken: null, localRuntime: false },
				{ requireProxy: true },
			)
			expect(
				yield* sender.send({
					url: "https://checkfu-cluster.invalid/hook",
					headers: {},
					body: "{}",
					timeoutMs: 50,
				}),
			).toMatchObject({ kind: "egress_unconfigured" })
		}),
	)

	it("fails closed without local egress and keeps the relay request and failure contract", async () => {
		const target = "https://hooks.example.com/hook"
		const seen: Array<{
			readonly target: string | undefined
			readonly timeout: string | undefined
			readonly eventId: string | undefined
			readonly body: string
		}> = []
		const relay = http.createServer((request, response) => {
			if (request.headers.authorization !== "Bearer egress-secret-token") {
				response.writeHead(401).end()
				return
			}
			let body = ""
			request.setEncoding("utf8")
			request.on("data", (chunk: string) => {
				body += chunk
			})
			request.on("end", () => {
				seen.push({
					target: request.headers[WEBHOOK_EGRESS_TARGET_HEADER]?.toString(),
					timeout: request.headers[WEBHOOK_EGRESS_TIMEOUT_HEADER]?.toString(),
					eventId: request.headers["webhook-id"]?.toString(),
					body,
				})
				response.writeHead(200, { "content-type": "application/json" })
				response.end(
					JSON.stringify({ kind: "invalid_destination", message: "Destination refused." }),
				)
			})
		})
		try {
			await new Promise<void>((resolve, reject) => {
				relay.once("error", reject)
				relay.listen(0, "127.0.0.1", resolve)
			})
			const address = relay.address()
			if (address === null || typeof address === "string") {
				throw new Error("Expected a local relay port.")
			}
			const egressUrl = `http://127.0.0.1:${address.port}/egress`
			expect(() => parseWebhookEgressUrl(egressUrl, { allowLoopbackHttp: false })).toThrow(
				/must use https:\/\//,
			)
			expect(parseWebhookEgressUrl(egressUrl, { allowLoopbackHttp: true })).toBe(egressUrl)

			await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* HttpClient.HttpClient
					const request = {
						url: target,
						headers: { "webhook-id": "evt_1" },
						body: "{}",
						timeoutMs: 2000,
					}
					const local = makeConfiguredWebhookHttpSender(client, {
						egressUrl: null,
						egressToken: null,
						localRuntime: true,
					})
					expect((yield* local.send(request)).kind).toBe("egress_unconfigured")
					expect(seen).toEqual([])

					const enabled = (token: string) =>
						makeConfiguredWebhookHttpSender(client, {
							egressUrl,
							egressToken: Redacted.make(token),
							localRuntime: true,
						})
					expect((yield* enabled("egress-secret-token").send(request)).kind).toBe(
						"invalid_destination",
					)
					expect((yield* enabled("wrong-token").send(request)).kind).toBe("egress_error")
					expect(seen).toEqual([{ target, timeout: "2000", eventId: "evt_1", body: "{}" }])
				}).pipe(Effect.provide(FetchHttpClient.layer)),
			)
		} finally {
			relay.closeAllConnections()
			await new Promise<void>((resolve) => {
				relay.close(() => resolve())
			})
		}
	})
})

describe("WebhookEventsLive isolation, event-time bounds, and resumable batched fan-out", () => {
	it.live("delivers one scheduled result in the name selected by each subscription", () => {
		const { layer, tenantClient } = makeWebhooksTestSupport(undefined, { autoDrain: false })
		return Effect.gen(function* () {
			const tenants = yield* TenantClient
			const deliveries = yield* WebhookDeliveryStore
			const digest = yield* Digest.Digest
			const event: WebhookEventPublication = {
				event_id: "evt_automation_auto_report_2",
				event_type: "automation_run.succeeded",
				resource_type: "automation_run",
				resource_id: "arun_auto_report_1",
				automation_id: "auto_report",
				occurred_at: sampleEvent.occurred_at,
			}
			const payloads = new Map<string, string>()
			const deps = {
				tenants,
				digest,
				deliveries: {
					...deliveries,
					enqueue: (id, input) =>
						deliveries.enqueue(id, input).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									payloads.set(id, input.payload_json)
								}),
							),
						),
				},
			} satisfies Parameters<typeof enqueueWebhookSubscriber>[3]
			const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
			for (const subscription of [
				{
					id: "whe_wildcard",
					types: "*",
					expected: "automation_run.succeeded",
					parent: "automation_id",
				},
				{
					id: "whe_explicit",
					types: "automation_run.succeeded",
					expected: "automation_run.succeeded",
					parent: "automation_id",
				},
			]) {
				const id = WebhookId.make(subscription.id)
				yield* tenant.createWebhookEndpoint({
					id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					url: "https://receiver.example.test/callback",
					description: "",
					event_types: subscription.types,
					secret_salt: "0123456789abcdef0123456789abcdef",
					now_ms: event.occurred_at - 1,
				})
				yield* tenants.directory.registerWebhookDirectory(id, DEFAULT_WORKSPACE_ID)
				const enqueue = enqueueWebhookSubscriber(
					event,
					id,
					buildWebhookEventEnvelopeJson(event),
					deps,
				)
				yield* enqueue
				yield* enqueue
				const page = yield* deliveries.listDeliveries(id, { limit: 10 })
				expect(page.data.map(({ event_id, event_type }) => [event_id, event_type])).toEqual([
					[event.event_id, subscription.expected],
				])
				expect(JSON.parse(payloads.get(id) ?? "null")).toMatchObject({
					id: event.event_id,
					data: {
						type: subscription.expected,
						id: event.resource_id,
						[subscription.parent]: event.automation_id,
					},
				})
			}
		}).pipe(
			Effect.ensuring(Effect.sync(() => tenantClient?.close())),
			Effect.provide([layer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
		)
	})

	it.live("withholds delivery for unreadable current or historical restrictions", () => {
		const { layer, tenantClient } = makeWebhooksTestSupport(undefined, { autoDrain: false })
		const logs: Array<unknown> = []
		return Effect.gen(function* () {
			const tenants = yield* TenantClient
			const deliveries = yield* WebhookDeliveryStore
			const digest = yield* Digest.Digest
			const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
			const event = sampleEvent
			const workspace_id = DEFAULT_WORKSPACE_ID
			let index = 0
			for (const [restriction, allowed] of [
				["{invalid", false],
				['{"agent_ids":["agt_1"],"future_ids":["private-value"]}', false],
				['{"agent_ids":["other"]}', false],
				['{"agent_ids":[]}', true],
				["", true],
			] as const) {
				for (const historical of [false, true]) {
					const id = WebhookId.make("whe_filters_" + index++)
					const endpoint = {
						id,
						workspace_id,
						url: "https://receiver.example.test/callback",
						description: "",
						event_types: "*",
					}
					yield* tenant.createWebhookEndpoint({
						...endpoint,
						filters: historical ? restriction : "",
						secret_salt: "0123456789abcdef0123456789abcdef",
						now_ms: event.occurred_at - 1,
					})
					yield* tenants.directory.registerWebhookDirectory(id, workspace_id)
					yield* tenant.updateWebhookEndpoint({
						...endpoint,
						filters: historical ? "" : restriction,
						reactivate: false,
						now_ms: event.occurred_at + 1,
					})
					const deps = { tenants, deliveries, digest }
					const healthy = WebhookId.make("whe_ok_" + index)
					yield* tenant.createWebhookEndpoint({
						...endpoint,
						id: healthy,
						filters: "",
						secret_salt: "0123456789abcdef0123456789abcdef",
						now_ms: event.occurred_at - 1,
					})
					yield* tenants.directory.registerWebhookDirectory(healthy, workspace_id)
					const result = yield* fanoutWebhookPage(
						event,
						[id, healthy].map((id) => ({ id, created_at: event.occurred_at - 1 })),
						deps,
					)
					expect((yield* deliveries.listDeliveries(healthy, { limit: 10 })).data).toHaveLength(1)
					const future = restriction.includes("future_ids")
					expect(result.failedWebhookIds).toEqual(future ? [id] : [])
					expect((yield* deliveries.listDeliveries(id, { limit: 10 })).data).toHaveLength(
						allowed ? 1 : 0,
					)
					if (future && !historical) {
						yield* tenant.updateWebhookEndpoint({
							...endpoint,
							filters: "",
							reactivate: false,
							now_ms: event.occurred_at + 2,
						})
						yield* enqueueWebhookSubscriber(event, id, buildWebhookEventEnvelopeJson(event), deps)
						expect((yield* deliveries.listDeliveries(id, { limit: 10 })).data).toHaveLength(1)
					}
				}
			}
			const diagnostic = JSON.stringify(logs)
			expect(diagnostic).toContain("Skipped webhook delivery")
			expect(diagnostic).toContain("scheduling isolated retry")
			for (const sensitive of [
				"private-value",
				"{invalid",
				"0123456789abcdef",
				buildWebhookEventEnvelopeJson(event),
			]) {
				expect(diagnostic).not.toContain(sensitive)
			}
		}).pipe(
			Effect.provide(
				Logger.layer([
					Logger.make(({ message, cause }) => {
						logs.push(message, String(cause))
					}),
				]),
			),
			Effect.ensuring(Effect.sync(() => tenantClient?.close())),
			Effect.provide([layer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
		)
	})

	it.live(
		"uses the subscription effective at occurrence when edits and retries arrive later",
		() => {
			const { layer, tenantClient } = makeWebhooksTestSupport(undefined, { autoDrain: false })
			return Effect.gen(function* () {
				const tenants = yield* TenantClient
				const deliveries = yield* WebhookDeliveryStore
				const digest = yield* Digest.Digest
				const deps = { tenants, deliveries, digest }
				const id = WebhookId.make("whe_occurrence")
				const start = sampleEvent.occurred_at
				const enqueue = (suffix: string, occurred_at: number) => {
					const event = { ...sampleEvent, event_id: `evt_agent_occurrence_${suffix}`, occurred_at }
					return enqueueWebhookSubscriber(event, id, buildWebhookEventEnvelopeJson(event), deps)
				}
				const url = "https://receiver.example.test/callback"
				const description = "Occurrence test subscriber"
				const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
				yield* tenant.createWebhookEndpoint({
					id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					url,
					description,
					event_types: "agent.updated",
					secret_salt: "0123456789abcdef0123456789abcdef",
					now_ms: start,
				})
				yield* tenants.directory.registerWebhookDirectory(id, DEFAULT_WORKSPACE_ID)
				yield* tenant.updateWebhookEndpoint({
					id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					url,
					description,
					event_types: "agent.created",
					reactivate: false,
					now_ms: start + 200,
				})
				yield* tenant.pauseWebhookEndpoint(id, DEFAULT_WORKSPACE_ID, start + 400)
				yield* tenant.resumeWebhookEndpoint(id, DEFAULT_WORKSPACE_ID, start + 600)

				const history = yield* tenant.listWebhookSubscriptionHistory(id)
				expect(history.map((entry) => [entry.occurred_at, entry.active])).toEqual([
					[start, true],
					[start + 200, true],
					[start + 400, false],
					[start + 600, true],
				])

				yield* enqueue("before_edit", start + 100)
				yield* enqueue("during_pause", start + 400)
				for (const _attempt of [1, 2]) {
					yield* enqueue("before_pause", start + 300)
					yield* enqueue("after_resume", start + 600)
				}
				const listed = yield* deliveries.listDeliveries(id, { limit: 10 })
				expect(listed.data.map((delivery) => delivery.event_id).toSorted()).toEqual([
					"evt_agent_occurrence_after_resume",
					"evt_agent_occurrence_before_pause",
				])
			}).pipe(
				Effect.ensuring(Effect.sync(() => tenantClient?.close())),
				Effect.provide([layer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
			)
		},
	)

	it.effect(
		"isolates saturated subscribers so later pages still receive events, and bounds fan-out to endpoints registered at or before event.occurred_at",
		() =>
			Effect.gen(function* () {
				const tenantClient = makeTenantClientMemory()
				const enqueued = new Map<string, string>()
				const fullQueues = new Set<string>()
				const deliveriesLayer = Layer.succeed(WebhookDeliveryStore, {
					enqueue: (webhookId, input) =>
						Effect.suspend(() => {
							if (fullQueues.has(webhookId)) {
								return Effect.fail(
									new WebhookDeliveryStoreError({ cause: "pending delivery queue is full (1000)" }),
								)
							}
							enqueued.set(webhookId, input.delivery_id)
							return Effect.succeed({
								id: input.delivery_id,
								webhook_id: webhookId,
								event_id: input.event_id,
								event_type: input.event_type,
								status: "pending" as const,
								attempt_count: 0,
								max_attempts: 6,
								next_attempt_at: sampleEvent.occurred_at,
								last_attempt_at: null,
								last_http_status: null,
								last_outcome: null,
								last_error: null,
								created_at: sampleEvent.occurred_at,
								updated_at: sampleEvent.occurred_at,
								completed_at: null,
							})
						}),
					listDeliveries: () => Effect.succeed({ data: [], next_page: null }),
					getDelivery: () => Effect.succeed(null),
					redeliver: () => Effect.succeed(null),
					purge: () => Effect.void,
				})

				const queuedContinuations: Array<{
					readonly event: AnyWebhookEventPublication
					readonly work: WebhookFanoutWork
				}> = []
				const continuationLayer = Layer.succeed(WebhookFanoutContinuation, {
					continueFanout: (event, work) =>
						Effect.sync(() => {
							queuedContinuations.push({ event, work })
						}),
				})

				const eventsLayer = makeWebhookEventsLive(undefined, { pageSize: 4 }).pipe(
					Layer.provide(tenantClient.layer),
					Layer.provide(deliveriesLayer),
					Layer.provide(continuationLayer),
					Layer.provide(Digest.layerWebCrypto),
				)

				const testLayer = Layer.mergeAll(
					tenantClient.layer,
					deliveriesLayer,
					eventsLayer,
					WebhookSigningMasterKeyTest,
					Digest.layerWebCrypto,
					Mac.layerWebCrypto,
				).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

				yield* Effect.gen(function* () {
					const tenants = yield* TenantClient
					const events = yield* WebhookEvents
					const deliveries = yield* WebhookDeliveryStore
					const digest = yield* Digest.Digest
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

					// Register 10 webhooks before the event occurs (spans 3 pages of 4: 4 + 4 + 2).
					const ids: Array<WebhookId> = []
					let latestCreatedAt = sampleEvent.occurred_at
					for (let i = 0; i < 10; i++) {
						const id = WebhookId.make(`whe_fanout_${String(i).padStart(2, "0")}`)
						ids.push(id)
						const createdAt = sampleEvent.occurred_at + i
						yield* tenant.createWebhookEndpoint({
							id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							url: `https://hooks.example.com/sub/${i}`,
							description: `Subscriber ${i}`,
							event_types: "*",
							secret_salt: "0123456789abcdef0123456789abcdef",
							now_ms: createdAt,
						})
						latestCreatedAt = Math.max(latestCreatedAt, createdAt)
					}

					const boundedEvent: WebhookEventPublication = {
						...sampleEvent,
						occurred_at: latestCreatedAt,
					}

					const lateId = WebhookId.make("whe_fanout_late_99")
					yield* tenant.createWebhookEndpoint({
						id: lateId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						url: "https://hooks.example.com/sub/late",
						description: "Latecomer",
						event_types: "*",
						secret_salt: "0123456789abcdef0123456789abcdef",
						now_ms: latestCreatedAt + 1000,
					})
					const laterStillId = WebhookId.make("whe_fanout_late_100")
					yield* tenant.createWebhookEndpoint({
						id: laterStillId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						url: "https://hooks.example.com/sub/later",
						description: "Later still",
						event_types: "*",
						secret_salt: "0123456789abcdef0123456789abcdef",
						now_ms: latestCreatedAt + 5000,
					})

					fullQueues.add(ids[2]!)
					yield* events.publish(boundedEvent)
					expect(enqueued.size).toBe(3)
					expect(enqueued.has(ids[2]!)).toBe(false)
					expect(queuedContinuations).toHaveLength(1)
					expect(queuedContinuations[0]!.work.retryWebhookIds).toEqual([ids[2]!])
					expect(queuedContinuations[0]!.work.afterCursor).not.toBeNull()

					fullQueues.add(ids[6]!)
					const page2 = yield* readTenantWebhookPage(tenants, DEFAULT_WORKSPACE_ID, {
						take: 4,
						after: queuedContinuations[0]!.work.afterCursor!,
					})
					const page2Result = yield* fanoutWebhookPage(boundedEvent, page2.entries, {
						tenants,
						deliveries,
						digest,
					})
					expect(page2Result.failedWebhookIds).toEqual([ids[6]!])
					expect(page2Result.reachedEventTimeBound).toBe(false)
					expect(enqueued.size).toBe(6)

					const page3 = yield* readTenantWebhookPage(tenants, DEFAULT_WORKSPACE_ID, {
						take: 4,
						after: page2.cursor!,
					})
					const page3Result = yield* fanoutWebhookPage(boundedEvent, page3.entries, {
						tenants,
						deliveries,
						digest,
					})
					expect(page3Result.failedWebhookIds).toEqual([])
					expect(page3Result.reachedEventTimeBound).toBe(true)
					expect(enqueued.has(laterStillId)).toBe(false)
					expect(enqueued.size).toBe(8)
					expect(enqueued.has(ids[8]!)).toBe(true)
					expect(enqueued.has(ids[9]!)).toBe(true)
				}).pipe(Effect.ensuring(Effect.sync(() => tenantClient.close())), Effect.provide(testLayer))
			}),
	)

	it("routes fan-out continuations deterministically onto a bounded shard pool", () => {
		const shards = new Set<string>()
		for (let i = 0; i < 200; i++) {
			const eventId = `evt_agent_agt_${i}_${i + 1}`
			const shard = webhookFanoutShardId(eventId)
			expect(shard).toBe(webhookFanoutShardId(eventId))
			expect(shard).toMatch(/^shard_\d+$/u)
			const index = Number(shard.slice("shard_".length))
			expect(index).toBeGreaterThanOrEqual(0)
			expect(index).toBeLessThan(WEBHOOK_FANOUT_SHARD_COUNT)
			shards.add(shard)
		}
		expect(shards.size).toBe(WEBHOOK_FANOUT_SHARD_COUNT)
	})
})
