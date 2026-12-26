import { unwrapWebhookEvent, verifyWebhookSignature } from "@checkfu/sdk"
import { WebhookEventEnvelope } from "@checkfu/sdk/WebhookVerification"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { callOnce, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	WEBHOOK_MAX_PENDING_DELIVERIES,
	makeWebhookDeliveryEngine,
} from "../src/Webhooks/WebhookDeliveryEngine.ts"
import {
	WebhookDeliveryStore,
	WebhookDeliveryStoreError,
	orStoreError,
} from "../src/Webhooks/WebhookDeliveryStore.ts"
import { STANDARD_WEBHOOK_HEADERS } from "../src/Webhooks/WebhookSigning.ts"
import { requireCredentialReconnect } from "../src/Connection/CredentialCustody.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface WebhookJson {
	readonly id: string
	readonly type: "webhook"
	readonly status: string
	readonly url: string
	readonly description: string
	readonly event_types: ReadonlyArray<string>
	readonly filters: {
		readonly agent_ids?: ReadonlyArray<string>
		readonly session_ids?: ReadonlyArray<string>
	}
	readonly definition_revision: number
	readonly secret_revision: number
	readonly previous_secret_expires_at: string | null
	readonly consecutive_failures: number
	readonly last_failure_at: string | null
	readonly signing_secret?: string
}

interface WebhookPage {
	readonly data: ReadonlyArray<{ readonly id: string; readonly url: string }>
}

interface WebhookDeliveryJson {
	readonly id: string
	readonly type: "webhook_delivery"
	readonly webhook_id: string
	readonly event_id: string
	readonly event_type: string
	readonly status: string
	readonly attempt_count: number
	readonly max_attempts: number
	readonly last_http_status: number | null
	readonly last_outcome: string | null
	readonly last_error: string | null
}

const decodeWebhookEvent = Schema.decodeUnknownSync(Schema.fromJsonString(WebhookEventEnvelope))

describe("Webhooks HTTP API", () => {
	const redirectRecovery = { tags: ["acceptance"] }
	it("checks the webhook lifecycle and redirect recovery", redirectRecovery, async () => {
		let nextStatus = 200
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 5, 3),
			{
				webhookSender: {
					send: () => Effect.succeed({ kind: "response", status: nextStatus }),
				},
			},
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const unauthRes = yield* sendRequest(apiFetch, { method: "GET", path: "/v1/webhooks" })
					expect(unauthRes.status).toBe(401)

					for (const badUrl of [
						"http://hooks.example.com/events",
						"https://localhost/events",
						"https://127.0.0.1/events",
						"https://169.254.169.254/latest/meta-data/",
						"https://user:pass@hooks.example.com/events",
						"https://hooks.example.com/events#frag",
						`https://hooks.example.com/${"é".repeat(400)}`,
					]) {
						const badRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/webhooks",
							headers: AUTH_HEADERS,
							body: { url: badUrl, event_types: ["*"] },
						})
						expect(badRes.status, badUrl).toBe(400)
					}

					const createRes1 = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: { ...AUTH_HEADERS, "idempotency-key": "idem-wh-1" },
						body: {
							url: "https://hooks.example.com/checkfu?env=prod",
							description: "Primary sink",
							event_types: ["session.status_idled", "session.status_idled"],
						},
					})
					expect(createRes1.status).toBe(201)
					const created1 = (yield* Effect.promise(() => createRes1.json())) as WebhookJson
					expect(created1.id.startsWith("whe_")).toBe(true)
					expect(created1.status).toBe("active")
					expect(created1.event_types).toEqual(["session.status_idled"])
					expect(created1.signing_secret?.startsWith("whsec_")).toBe(true)
					const originalSecret = created1.signing_secret ?? ""

					const createReplay = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: { ...AUTH_HEADERS, "idempotency-key": "idem-wh-1" },
						body: {
							url: "https://hooks.example.com/checkfu?env=prod",
							description: "Primary sink",
							event_types: ["session.status_idled"],
						},
					})
					expect(createReplay.status).toBe(201)
					const replayed = (yield* Effect.promise(() => createReplay.json())) as WebhookJson
					expect(replayed.id).toBe(created1.id)
					expect(replayed.signing_secret).toBe(originalSecret)

					const createConflict = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: { ...AUTH_HEADERS, "idempotency-key": "idem-wh-1" },
						body: {
							url: "https://hooks.example.com/other",
							event_types: ["*"],
						},
					})
					expect(createConflict.status).toBe(409)
					expect(yield* Effect.promise(() => createConflict.json())).toMatchObject({
						error: { code: "idempotency_key_reused" },
					})

					const getRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(getRes.status).toBe(200)
					const fetched = (yield* Effect.promise(() => getRes.json())) as WebhookJson
					expect("signing_secret" in fetched).toBe(false)

					const listRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
					})
					expect(listRes.status).toBe(200)
					const listed = (yield* Effect.promise(() => listRes.json())) as {
						readonly data: ReadonlyArray<WebhookJson>
					}
					expect(listed.data.map((w) => w.id)).toEqual([created1.id])
					expect(listed.data.every((w) => !("signing_secret" in w))).toBe(true)

					const rotateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/rotate_secret`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "idem-rot-1" },
					})
					expect(rotateRes.status).toBe(200)
					const rotated = (yield* Effect.promise(() => rotateRes.json())) as WebhookJson
					expect(rotated.secret_revision).toBe(2)
					expect(rotated.previous_secret_expires_at).not.toBeNull()
					expect(rotated.signing_secret?.startsWith("whsec_")).toBe(true)
					const rotatedSecret = rotated.signing_secret ?? ""
					expect(rotatedSecret).not.toBe(originalSecret)

					const testRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/test`,
						headers: AUTH_HEADERS,
					})
					expect(testRes.status).toBe(201)
					const testDelivery = (yield* Effect.promise(() => testRes.json())) as WebhookDeliveryJson
					expect(testDelivery.status).toBe("succeeded")
					expect(testDelivery.event_type).toBe("webhook.test")
					expect(testDelivery.last_http_status).toBe(200)

					const sent = harness.webhookDeliveries.sentRequests.at(-1)
					expect(sent).toBeDefined()
					const deliveryIdHeader = sent?.headers[STANDARD_WEBHOOK_HEADERS.id] ?? ""
					expect(deliveryIdHeader).toBe(testDelivery.event_id)
					expect(JSON.parse(sent?.body ?? "{}")).toEqual({
						type: "event",
						id: testDelivery.event_id,
						created_at: expect.any(String),
						data: { type: "webhook.test", id: created1.id },
					})
					const signatures = yield* Effect.forEach([originalSecret, rotatedSecret], (secret) =>
						Effect.promise(() =>
							verifyWebhookSignature(sent?.body ?? "", sent?.headers ?? {}, { secret }),
						),
					)
					expect(signatures).toEqual([true, true])

					const pauseRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/pause`,
						headers: AUTH_HEADERS,
					})
					expect(pauseRes.status).toBe(200)
					expect(((yield* Effect.promise(() => pauseRes.json())) as WebhookJson).status).toBe(
						"paused",
					)

					const pausedTestRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/test`,
						headers: AUTH_HEADERS,
					})
					expect(pausedTestRes.status).toBe(409)

					const resumeRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/resume`,
						headers: AUTH_HEADERS,
					})
					expect(resumeRes.status).toBe(200)
					expect(((yield* Effect.promise(() => resumeRes.json())) as WebhookJson).status).toBe(
						"active",
					)

					nextStatus = 302
					const redirectTestRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/test`,
						headers: AUTH_HEADERS,
					})
					expect(redirectTestRes.status).toBe(201)
					const failedDelivery = (yield* Effect.promise(() =>
						redirectTestRes.json(),
					)) as WebhookDeliveryJson
					expect(failedDelivery.status).toBe("failed")
					expect(failedDelivery.last_outcome).toBe("http_redirect")

					const disabledRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(((yield* Effect.promise(() => disabledRes.json())) as WebhookJson).status).toBe(
						"disabled_redirect",
					)

					nextStatus = 200
					const updateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}`,
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/checkfu-v2",
							reactivate: true,
						},
					})
					expect(updateRes.status).toBe(200)
					const reactivated = (yield* Effect.promise(() => updateRes.json())) as WebhookJson
					expect(reactivated.status).toBe("active")
					expect(reactivated.url).toBe("https://hooks.example.com/checkfu-v2")
					expect(reactivated.id).toBe(created1.id)
					expect(reactivated.secret_revision).toBe(rotated.secret_revision)
					expect(reactivated.event_types).toEqual(created1.event_types)

					const redeliverRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created1.id}/deliveries/${failedDelivery.id}/redeliver`,
						headers: AUTH_HEADERS,
					})
					expect(redeliverRes.status).toBe(201)
					const redelivered = (yield* Effect.promise(() =>
						redeliverRes.json(),
					)) as WebhookDeliveryJson
					expect(redelivered.id).not.toBe(failedDelivery.id)
					expect(redelivered.event_id).toBe(failedDelivery.event_id)
					expect(redelivered.status).toBe("succeeded")
					expect(harness.webhookDeliveries.sentRequests.at(-1)?.url).toBe(reactivated.url)

					const deliveriesRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created1.id}/deliveries`,
						headers: AUTH_HEADERS,
					})
					expect(deliveriesRes.status).toBe(200)
					const deliveriesList = (yield* Effect.promise(() => deliveriesRes.json())) as {
						readonly data: ReadonlyArray<WebhookDeliveryJson>
					}
					expect(deliveriesList.data.length).toBeGreaterThanOrEqual(3)

					const getDeliveryRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created1.id}/deliveries/${redelivered.id}`,
						headers: AUTH_HEADERS,
					})
					expect(getDeliveryRes.status).toBe(200)

					const deleteRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/webhooks/${created1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleteRes.status).toBe(200)
					expect(yield* Effect.promise(() => deleteRes.json())).toEqual({
						id: created1.id,
						type: "webhook_deleted",
					})

					const afterDeleteGet = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(afterDeleteGet.status).toBe(404)

					const afterDeleteList = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
					})
					const afterDeleteListed = (yield* Effect.promise(() => afterDeleteList.json())) as {
						readonly data: ReadonlyArray<WebhookJson>
					}
					expect(afterDeleteListed.data).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("publishes one creation for a keyed artifact and a distinct event for its next version", async () => {
		const creationFanout = Promise.withResolvers<void>()
		const versionFanout = Promise.withResolvers<void>()
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 5, 3),
			{
				webhookPublicationCompleted: ({ event_type }) => {
					if (event_type === "artifact.created") {
						creationFanout.resolve()
					}
					if (event_type === "artifact.version_added") {
						versionFanout.resolve()
					}
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const register = (name: string, eventTypes: ReadonlyArray<string>) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method: "POST",
								path: "/v1/webhooks",
								headers: AUTH_HEADERS,
								body: { url: `https://hooks.example.com/${name}`, event_types: eventTypes },
							})
							expect(response.status).toBe(201)
							return (yield* Effect.promise(() => response.json())) as WebhookJson
						})
					const wildcard = yield* register("all-artifact-events", ["*"])
					const creationOnly = yield* register("artifact-creation", ["artifact.created"])
					const deliveries = (id: string) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/webhooks/${id}/deliveries`,
								headers: AUTH_HEADERS,
							})
							expect(response.status).toBe(200)
							const { data } = (yield* Effect.promise(() => response.json())) as {
								readonly data: ReadonlyArray<WebhookDeliveryJson>
							}
							return data.map(({ event_id, event_type }) => ({ event_id, event_type }))
						})

					const create = sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/artifacts",
						headers: { ...AUTH_HEADERS, "idempotency-key": "keyed-upload" },
						body: { name: "Report", files: [{ path: "report.txt", content: "Draft" }] },
					})
					const response = yield* create
					expect(response.status).toBe(201)
					const artifact = (yield* Effect.promise(() => response.json())) as {
						readonly id: string
						readonly version: number
					}
					expect(artifact.version).toBe(1)
					const opened = {
						event_id: `evt_artifact_${artifact.id}_1`,
						event_type: "artifact.created",
					}
					yield* Effect.promise(() => creationFanout.promise).pipe(Effect.timeout("2 seconds"))
					expect(yield* deliveries(wildcard.id)).toEqual([opened])
					expect(yield* deliveries(creationOnly.id)).toEqual([opened])

					const replay = yield* create
					expect(replay.status).toBe(201)
					expect(yield* Effect.promise(() => replay.json())).toMatchObject(artifact)
					const version = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/artifacts/${artifact.id}/versions`,
						headers: AUTH_HEADERS,
						body: { version: 1, files: [{ path: "report.txt", content: "Ready" }] },
					})
					expect(version.status).toBe(201)
					expect(yield* Effect.promise(() => version.json())).toMatchObject({
						artifact_id: artifact.id,
						version: 2,
					})
					const added = {
						event_id: `evt_artifact_${artifact.id}_2`,
						event_type: "artifact.version_added",
					}
					yield* Effect.promise(() => versionFanout.promise).pipe(Effect.timeout("2 seconds"))
					const lifecycle = yield* deliveries(wildcard.id)
					expect(lifecycle).toHaveLength(2)
					expect(lifecycle).toEqual(expect.arrayContaining([opened, added]))
					expect(yield* deliveries(creationOnly.id)).toEqual([opened])
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("fans out signed Checkfu lifecycle events to matching webhooks", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Hello webhook!", 8, 4),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const wildcardRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: { url: "https://hooks.example.com/all", event_types: ["*"] },
					})
					const wildcard = (yield* Effect.promise(() => wildcardRes.json())) as WebhookJson

					const filteredRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/only-failures",
							event_types: ["automation_run.failed"],
						},
					})
					const filtered = (yield* Effect.promise(() => filteredRes.json())) as WebhookJson

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Webhook Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Webhook Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }
					yield* sendAndSettle(apiFetch, session.id, ["ping"], 1)

					const artRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/artifacts",
						headers: AUTH_HEADERS,
						body: {
							name: "Report",
							files: [{ path: "index.html", content: "<h1>Hi</h1>" }],
						},
					})
					expect(artRes.status).toBe(201)

					let deliveredEvents: Array<string> = []
					for (let attempt = 0; attempt < 100; attempt++) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks/${wildcard.id}/deliveries`,
							headers: AUTH_HEADERS,
						})
						const list = (yield* Effect.promise(() => res.json())) as {
							readonly data: ReadonlyArray<WebhookDeliveryJson>
						}
						deliveredEvents = list.data.map((d) => d.event_type)
						if (
							deliveredEvents.includes("session.status_idled") &&
							deliveredEvents.includes("artifact.created")
						) {
							break
						}
						yield* Effect.sleep("10 millis")
					}

					expect(deliveredEvents).toContain("agent.created")
					expect(deliveredEvents).toContain("environment.created")
					expect(deliveredEvents).not.toContain("session.created")
					expect(deliveredEvents).toContain("session.status_run_started")
					expect(deliveredEvents).toContain("session.status_idled")
					expect(deliveredEvents).toContain("artifact.created")

					const filteredDeliveriesRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${filtered.id}/deliveries`,
						headers: AUTH_HEADERS,
					})
					const filteredDeliveries = (yield* Effect.promise(() =>
						filteredDeliveriesRes.json(),
					)) as { readonly data: ReadonlyArray<WebhookDeliveryJson> }
					expect(filteredDeliveries.data).toEqual([])

					for (const req of harness.webhookDeliveries.sentRequests) {
						const delivery = JSON.parse(req.body) as {
							readonly id: string
							readonly data: { readonly type: string; readonly id: string }
						}
						expect(delivery).toEqual({
							type: "event",
							id: req.headers[STANDARD_WEBHOOK_HEADERS.id],
							created_at: expect.any(String),
							data: delivery.data.type.startsWith("session.")
								? { type: expect.any(String), id: session.id, turn: 1 }
								: { type: expect.any(String), id: expect.any(String) },
						})
						const valid = yield* Effect.promise(() =>
							verifyWebhookSignature(req.body, req.headers, {
								secret: wildcard.signing_secret ?? "",
							}),
						)
						expect(valid).toBe(true)
					}
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("names the turn in each event a session's turn sends", async () => {
		const bodies = new Set<string>()
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done.", 8, 4),
			{
				webhookSender: {
					send: ({ body }) =>
						Effect.sync(() => {
							bodies.add(body)
							return { kind: "response", status: 204 }
						}),
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const create = (path: string, body: unknown) =>
						sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }).pipe(
							Effect.flatMap((res) =>
								Effect.promise(() => res.json() as Promise<{ readonly id: string }>),
							),
						)
					yield* create("/v1/webhooks", {
						url: "https://hooks.example.com/turns",
						event_types: [
							"session.status_run_started",
							"session.status_idled",
							"session.outputs_recorded",
						],
					})
					const agent = yield* create("/v1/agents", { name: "Turns", model: "gpt-4o-mini" })
					const session = yield* create("/v1/sessions", { agent: agent.id })
					yield* sendAndSettle(apiFetch, session.id, ["one"], 1)
					yield* sendAndSettle(apiFetch, session.id, ["two"], 2)
					for (let tries = 0; bodies.size < 6 && tries < 400; tries++) {
						yield* Effect.sleep("5 millis")
					}
					const sent = [...bodies].map((body) => decodeWebhookEvent(body).data)
					expect(sent.map(({ type, turn }) => `${type} ${turn}`).toSorted()).toEqual([
						"session.outputs_recorded 1",
						"session.outputs_recorded 2",
						"session.status_idled 1",
						"session.status_idled 2",
						"session.status_run_started 1",
						"session.status_run_started 2",
					])
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("limits a webhook to the agents, sessions and automations its filters name, and clears them when they are updated to none", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Hello webhook!", 8, 4),
		)
		const make = (name: string) =>
			sendRequest(apiFetch, {
				method: "POST",
				path: "/v1/agents",
				headers: AUTH_HEADERS,
				body: { name, model: "gpt-4o-mini" },
			})
		let apiFetch!: Parameters<typeof sendRequest>[0]
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					apiFetch = (yield* makeApiHandler).fetch
					const json = <A>(res: Response) => Effect.promise(() => res.json() as Promise<A>)
					const agentA = yield* json<{ id: string }>(yield* make("Scoped A"))
					const agentB = yield* json<{ id: string }>(yield* make("Scoped B"))
					const env = yield* json<{ id: string }>(
						yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/environments",
							headers: AUTH_HEADERS,
							body: { name: "Scoped Env" },
						}),
					)
					const create = (filters: unknown) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/webhooks",
							headers: AUTH_HEADERS,
							body: { url: "https://hooks.example.com/x", event_types: ["*"], filters },
						}).pipe(Effect.flatMap((res) => json<WebhookJson>(res)))
					const wildcard = yield* create(undefined)
					const scoped = yield* create({ agent_ids: [agentA.id] })
					expect(scoped.filters).toEqual({ agent_ids: [agentA.id] })
					expect(wildcard.filters).toEqual({})
					const startSession = (agent: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent, environment_id: env.id },
						}).pipe(Effect.flatMap((res) => json<{ id: string }>(res)))
					const sessionA = yield* startSession(agentA.id)
					const sessionB = yield* startSession(agentB.id)
					yield* sendAndSettle(apiFetch, sessionA.id, ["ping"], 1)
					yield* sendAndSettle(apiFetch, sessionB.id, ["ping"], 1)
					const deliveries = (webhook: WebhookJson) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks/${webhook.id}/deliveries`,
							headers: AUTH_HEADERS,
						}).pipe(
							Effect.flatMap((res) =>
								json<{ readonly data: ReadonlyArray<WebhookDeliveryJson> }>(res),
							),
							Effect.map(({ data }) => data.map((d) => `${d.event_type} ${d.event_id}`)),
						)
					const idledFor = (sessionId: string) => (events: ReadonlyArray<string>) =>
						events.some(
							(event) =>
								event.startsWith("session.status_idled") && event.includes(`_${sessionId}_`),
						)
					let all: ReadonlyArray<string> = []
					for (let attempt = 0; attempt < 100; attempt++) {
						all = yield* deliveries(wildcard)
						if (idledFor(sessionA.id)(all) && idledFor(sessionB.id)(all)) {
							break
						}
						yield* Effect.sleep("10 millis")
					}
					expect(idledFor(sessionB.id)(all)).toBe(true)
					const onlyA = yield* deliveries(scoped)
					expect(idledFor(sessionA.id)(onlyA)).toBe(true)
					expect(onlyA.filter((event) => event.includes(sessionB.id))).toEqual([])
					expect(onlyA.some((event) => event.startsWith("environment."))).toBe(false)

					const cleared = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${scoped.id}`,
						headers: AUTH_HEADERS,
						body: { filters: {} },
					}).pipe(Effect.flatMap((res) => json<WebhookJson>(res)))
					expect(cleared.filters).toEqual({})

					const refused = (path: string, filters: unknown) =>
						sendRequest(apiFetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body:
								path === "/v1/webhooks"
									? { url: "https://hooks.example.com/x", event_types: ["*"], filters }
									: { filters },
						}).pipe(
							Effect.flatMap((res) =>
								Effect.map(
									json<{ readonly error?: { readonly message?: string } }>(res),
									(body) => [res.status, body.error?.message] as const,
								),
							),
						)
					expect(yield* refused("/v1/webhooks", { agent_ids: [agentA.id, "agent_nope"] })).toEqual([
						400,
						"filters.agent_ids names agent_nope, which is not an agent of this workspace.",
					])
					expect(
						yield* refused(`/v1/webhooks/${scoped.id}`, { session_ids: ["bogus id"] }),
					).toEqual([
						400,
						"filters.session_ids names bogus id, which is not a session of this workspace.",
					])
					expect(
						yield* refused(`/v1/webhooks/${scoped.id}`, { automation_ids: ["auto_nope"] }),
					).toEqual([
						400,
						"filters.automation_ids names auto_nope, which is not an automation of this workspace.",
					])
					const kept = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${scoped.id}`,
						headers: AUTH_HEADERS,
						body: { filters: { agent_ids: [agentB.id], session_ids: [sessionB.id] } },
					}).pipe(Effect.flatMap((res) => json<WebhookJson>(res)))
					expect(kept.filters).toEqual({ agent_ids: [agentB.id], session_ids: [sessionB.id] })
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("delivers an automation's lifecycle and its runs' outcomes to subscribed webhooks", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = <T>(response: Response) =>
						Effect.promise(() => response.json() as Promise<T>)
					const send = (method: string, path: string, body?: unknown) =>
						sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const hook = yield* json<WebhookJson>(
						yield* send("POST", "/v1/webhooks", {
							url: "https://hooks.example.com/automations",
							event_types: [
								"automation.created",
								"automation.updated",
								"automation.paused",
								"automation.unpaused",
								"automation.archived",
								"automation_run.started",
								"automation_run.waiting",
								"automation_run.succeeded",
							],
						}),
					)
					const automation = yield* json<{ readonly id: string }>(
						yield* send("POST", "/v1/automations", {
							name: "Nightly check",
							start: "done",
							nodes: { done: { type: "end", result: "Finished" } },
						}),
					)
					const queued = yield* json<{ readonly id: string }>(
						yield* send("POST", `/v1/automations/${automation.id}/run`),
					)
					const delivered = (wanted: ReadonlyArray<string>) =>
						Effect.gen(function* () {
							let deliveries: ReadonlyArray<WebhookDeliveryJson> = []
							for (let attempt = 0; attempt < 200; attempt++) {
								deliveries = (yield* json<{
									readonly data: ReadonlyArray<WebhookDeliveryJson>
								}>(yield* send("GET", `/v1/webhooks/${hook.id}/deliveries`))).data
								if (wanted.every((type) => deliveries.some((d) => d.event_type === type))) {
									break
								}
								yield* Effect.sleep("10 millis")
							}
							return deliveries
						})
					const runEvents = yield* delivered([
						"automation.created",
						"automation_run.started",
						"automation_run.succeeded",
					])
					expect(
						runEvents
							.filter((d) => d.event_type.startsWith("automation_run."))
							.map((d) => d.event_id)
							.toSorted(),
					).toEqual([`evt_${queued.id}_started`, `evt_${queued.id}_succeeded`])
					const updated = yield* send("POST", `/v1/automations/${automation.id}`, {
						name: "Weekly check",
					})
					expect(updated.status, yield* Effect.promise(() => updated.clone().text())).toBe(200)
					expect((yield* send("POST", `/v1/automations/${automation.id}/pause`)).status).toBe(200)
					expect((yield* send("POST", `/v1/automations/${automation.id}/unpause`)).status).toBe(200)
					expect((yield* send("POST", `/v1/automations/${automation.id}/archive`)).status).toBe(200)
					const lifecycle = yield* delivered([
						"automation.updated",
						"automation.paused",
						"automation.unpaused",
						"automation.archived",
					])
					for (const type of [
						"automation.created",
						"automation.updated",
						"automation.paused",
						"automation.unpaused",
						"automation.archived",
					]) {
						const events = lifecycle.filter((d) => d.event_type === type)
						expect(events, type).toHaveLength(1)
						expect(events[0]?.event_id, type).toMatch(`evt_automation_${automation.id}_`)
					}
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("subscribes a webhook by the session event names the event stream uses", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/stream-names",
							event_types: ["session.status_idle", "session.status_running"],
						},
					})
					expect(created.status).toBe(201)
					const webhook = (yield* Effect.promise(() => created.json())) as WebhookJson
					expect(webhook.event_types).toEqual([
						"session.status_idled",
						"session.status_run_started",
					])
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("delivers to every listed webhook of a workspace after creates that were cut off and sent again", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					let cut = false
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							directory: {
								...tenants.directory,
								registerWebhookDirectory: (...args) =>
									Effect.suspend(() => {
										if (cut) {
											cut = false
											return Effect.die("connection lost")
										}
										return tenants.directory.registerWebhookDirectory(...args)
									}),
							},
						}),
					)
					const call = (
						method: string,
						path: string,
						body?: unknown,
						headers: Readonly<Record<string, string>> = {},
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, ...headers },
								...(body === undefined ? {} : { body }),
							})
							const json = yield* Effect.promise(() => response.json())
							return { status: response.status, body: json as WebhookJson & WebhookPage }
						})
					const workspace = {
						[WORKSPACE_HEADER]: (yield* call("POST", "/v1/workspaces", { name: "Team" })).body.id,
					}

					for (const [name, key] of [
						["plain", {}],
						["keyed", { "idempotency-key": "cut-create" }],
					] as const) {
						const create = call(
							"POST",
							"/v1/webhooks",
							{ url: `https://hooks.example.com/${name}`, event_types: ["*"] },
							{ ...workspace, ...key },
						)
						cut = true
						expect((yield* create).status).toBe(500)
						expect((yield* create).status).toBe(201)
					}

					const listed = (yield* call("GET", "/v1/webhooks", undefined, workspace)).body.data
					for (const { id } of listed) {
						const path = `/v1/webhooks/${id}`
						expect((yield* call("POST", `${path}/test`, undefined, workspace)).status).toBe(201)
					}
					expect(harness.webhookDeliveries.sentRequests.map(({ url }) => url).toSorted()).toEqual(
						listed.map(({ url }) => url).toSorted(),
					)
					expect(listed.map(({ url }) => url).toSorted()).toEqual([
						"https://hooks.example.com/keyed",
						"https://hooks.example.com/plain",
					])
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("records one pause when two arrive at the same moment", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const both = yield* Deferred.make<void>()
					let pauses = 0
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (workspace) => {
								const client = tenants.forTenant(workspace)
								return {
									...client,
									// Neither pause is stored until both requests have read the webhook as active.
									pauseWebhookEndpoint: (...args) =>
										Effect.gen(function* () {
											pauses += 1
											if (pauses === 2) {
												yield* Deferred.succeed(both, undefined)
											}
											yield* Deferred.await(both)
											return yield* client.pauseWebhookEndpoint(...args)
										}),
								}
							},
						}),
					)
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const created = yield* call("POST", "/v1/webhooks", {
						url: "https://hooks.example.com/all",
						event_types: ["*"],
					})
					const { id } = yield* Effect.promise(
						async () => (await created.json()) as { readonly id: string },
					)
					const pause = call("POST", `/v1/webhooks/${id}/pause`)
					const answers = yield* Effect.all([pause, pause], { concurrency: 2 })
					expect(answers.map(({ status }) => status)).toEqual([200, 200])
					const audit = yield* call("GET", "/v1/audit?limit=100")
					const { data } = yield* Effect.promise(
						async () =>
							(await audit.json()) as { readonly data: ReadonlyArray<{ readonly action: string }> },
					)
					expect(data.filter(({ action }) => action === "webhook.updated")).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("records a webhook's creation, real changes, pauses, secret rotation and deletion in the audit log, never its secret", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown, key?: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, {
								method,
								path,
								headers:
									key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "idempotency-key": key },
								...(body === undefined ? {} : { body }),
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as WebhookJson,
								})),
						)
					const create = { url: "https://hooks.example.com/all?key=first", event_types: ["*"] }
					const created = yield* call("POST", "/v1/webhooks", create, "audit-webhook")
					expect(created.status).toBe(201)
					expect((yield* call("POST", "/v1/webhooks", create, "audit-webhook")).status).toBe(201)
					const path = `/v1/webhooks/${created.body.id}`
					expect(
						(yield* call("POST", path, { url: "https://hooks.example.com/other?key=second" }))
							.status,
					).toBe(200)
					expect(
						(yield* call("POST", path, { url: "https://hooks.example.com/other?key=second" }))
							.status,
					).toBe(200)
					expect(
						(yield* call("POST", path, { url: "https://hooks.example.com/other?key=third" }))
							.status,
					).toBe(200)
					for (const step of ["pause", "pause", "resume", "resume"]) {
						expect((yield* call("POST", `${path}/${step}`)).status).toBe(200)
					}
					const rotated = yield* call("POST", `${path}/rotate_secret`)
					expect(rotated.status).toBe(200)
					expect((yield* call("GET", path)).body).toMatchObject({
						url: "https://hooks.example.com/other?key=third",
					})
					expect((yield* call("DELETE", path)).status).toBe(200)
					expect((yield* call("DELETE", path)).status).toBe(200)

					const audit = yield* sendRequest(apiFetch, {
						method: "GET",
						path: "/v1/audit?limit=100",
						headers: AUTH_HEADERS,
					})
					const text = yield* Effect.promise(() => audit.text())
					const records = (
						JSON.parse(text) as {
							readonly data: ReadonlyArray<{
								readonly action: string
								readonly resource_id: string
								readonly detail: unknown
							}>
						}
					).data.filter((record) => record.resource_id === created.body.id)
					const all = "https://hooks.example.com/all"
					const other = { url: "https://hooks.example.com/other", event_types: ["*"] }
					expect(records.map(({ action, detail }) => ({ action, detail })).toReversed()).toEqual([
						{
							action: "webhook.created",
							detail: { url: all, event_types: ["*"], status: "active" },
						},
						{
							action: "webhook.updated",
							detail: {
								from: { url: all, event_types: ["*"], status: "active" },
								to: { ...other, status: "active" },
							},
						},
						{
							action: "webhook.updated",
							detail: { from: { ...other, status: "active" }, to: { ...other, status: "active" } },
						},
						{
							action: "webhook.updated",
							detail: { from: { ...other, status: "active" }, to: { ...other, status: "paused" } },
						},
						{
							action: "webhook.updated",
							detail: { from: { ...other, status: "paused" }, to: { ...other, status: "active" } },
						},
						{ action: "webhook.secret_rotated", detail: { secret_revision: 2 } },
						{ action: "webhook.deleted", detail: { url: "https://hooks.example.com/other" } },
					])
					expect(text).not.toContain("key=")
					expect(text).not.toContain(created.body.signing_secret ?? "no secret")
					expect(text).not.toContain(rotated.body.signing_secret ?? "no secret")
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("applies partial updates atomically and makes deletion cleanup retryable after tombstoning", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		let failPurge = true
		let purgeCalls = 0
		const FlakyPurgeDeliveries = Layer.effect(
			WebhookDeliveryStore,
			Effect.map(WebhookDeliveryStore, (store) => ({
				...store,
				purge: (webhookId) =>
					Effect.suspend(() => {
						purgeCalls += 1
						if (failPurge) {
							return Effect.fail(new WebhookDeliveryStoreError({ cause: "transient purge outage" }))
						}
						return store.purge(webhookId)
					}),
			})),
		)
		const testLayer = FlakyPurgeDeliveries.pipe(Layer.provideMerge(harness.layer))

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const createRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/initial",
							description: "Initial desc",
							event_types: ["agent.created"],
						},
					})
					expect(createRes.status).toBe(201)
					const created = (yield* Effect.promise(() => createRes.json())) as WebhookJson

					const [urlRes, descRes] = yield* Effect.all(
						[
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/webhooks/${created.id}`,
								headers: AUTH_HEADERS,
								body: { url: "https://hooks.example.com/updated" },
							}),
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/webhooks/${created.id}`,
								headers: AUTH_HEADERS,
								body: { description: "Updated desc" },
							}),
						],
						{ concurrency: 2 },
					)
					expect(urlRes.status).toBe(200)
					expect(descRes.status).toBe(200)

					const afterUpdatesRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/webhooks/${created.id}`,
						headers: AUTH_HEADERS,
					})
					expect(afterUpdatesRes.status).toBe(200)
					const afterUpdates = (yield* Effect.promise(() => afterUpdatesRes.json())) as WebhookJson
					expect(afterUpdates.url).toBe("https://hooks.example.com/updated")
					expect(afterUpdates.description).toBe("Updated desc")
					expect(afterUpdates.event_types).toEqual(["agent.created"])

					const testRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/webhooks/${created.id}/test`,
						headers: AUTH_HEADERS,
					})
					expect(testRes.status).toBe(201)

					const deleteFailRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/webhooks/${created.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleteFailRes.status).toBe(503)
					expect(purgeCalls).toBe(1)

					failPurge = false
					const deleteRetryRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/webhooks/${created.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleteRetryRes.status).toBe(200)
					expect(purgeCalls).toBe(2)

					const missingDeleteRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: "/v1/webhooks/whe_does_not_exist_000000",
						headers: AUTH_HEADERS,
					})
					expect(missingDeleteRes.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(testLayer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("isolates concurrent unkeyed secret rotations and fans out vault/credential lifecycle events", async () => {
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 5, 3),
			{
				webhookSender: {
					send: () => Effect.succeed({ kind: "response", status: 200 }),
				},
				webhookAutoDrain: true,
			},
		)
		const testLayer = harness.layer

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const createdRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/vault-sink",
							description: "Vault listener",
							event_types: ["*"],
						},
					})
					expect(createdRes.status).toBe(201)
					const createdBody = (yield* Effect.promise(() => createdRes.json())) as {
						readonly id: string
						readonly type: string
						readonly url: string
						readonly signing_secret: string
					}
					expect(createdBody.id.startsWith("whe_")).toBe(true)
					expect(createdBody.type).toBe("webhook")
					expect(createdBody.url).toBe("https://hooks.example.com/vault-sink")
					expect(createdBody.signing_secret.startsWith("whsec_")).toBe(true)

					const defectRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/webhooks",
						headers: AUTH_HEADERS,
						body: {
							url: "https://hooks.example.com/defect-sink",
							description: "Defect listener",
							event_types: ["agent.created"],
						},
					})
					expect(defectRes.status).toBe(201)
					const defectBody = (yield* Effect.promise(() => defectRes.json())) as {
						readonly id: string
						readonly type: string
						readonly signing_secret: string
					}
					expect(defectBody.id.startsWith("whe_")).toBe(true)
					expect(defectBody.type).toBe("webhook")
					expect(defectBody.signing_secret.startsWith("whsec_")).toBe(true)
					expect(
						(yield* sendRequest(apiFetch, {
							method: "DELETE",
							path: `/v1/webhooks/${defectBody.id}`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)

					const [rotA, rotB] = yield* Effect.all(
						[
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/webhooks/${createdBody.id}/rotate_secret`,
								headers: AUTH_HEADERS,
							}),
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/webhooks/${createdBody.id}/rotate_secret`,
								headers: AUTH_HEADERS,
							}),
						],
						{ concurrency: 2 },
					)
					expect([rotA.status, rotB.status].toSorted((a, b) => a - b)).toEqual([200, 409])
					const winningRes = rotA.status === 200 ? rotA : rotB
					const winningBody = (yield* Effect.promise(() => winningRes.json())) as WebhookJson
					expect(winningBody.secret_revision).toBe(2)
					expect(winningBody.signing_secret?.startsWith("whsec_")).toBe(true)
					expect(winningBody.signing_secret).not.toBe(createdBody.signing_secret)
					const activeSecret = winningBody.signing_secret ?? ""

					let listedPending = false
					for (let attempt = 0; attempt < 100; attempt++) {
						const listRes = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks?id=${createdBody.id}&limit=1`,
							headers: AUTH_HEADERS,
						})
						const listed = (yield* Effect.promise(() => listRes.json())) as {
							readonly data: ReadonlyArray<WebhookJson>
						}
						if (listed.data.length === 1 && listed.data[0]?.id === createdBody.id) {
							listedPending = true
							break
						}
						yield* Effect.sleep("25 millis")
					}
					expect(listedPending).toBe(true)

					const vaultCreateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/vaults",
						headers: AUTH_HEADERS,
						body: { display_name: "Prod Secrets" },
					})
					expect(vaultCreateRes.status).toBe(201)
					const vault = (yield* Effect.promise(() => vaultCreateRes.json())) as {
						readonly id: string
					}

					const credCreateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/vaults/${vault.id}/credentials`,
						headers: AUTH_HEADERS,
						body: {
							display_name: "GitHub MCP",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: ["https://mcp.example.com/github"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: "tok_secret_never_in_webhook_12345",
							},
						},
					})
					expect(credCreateRes.status).toBe(201)
					const credential = (yield* Effect.promise(() => credCreateRes.json())) as {
						readonly id: string
					}

					const vaultArchiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/vaults/${vault.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(vaultArchiveRes.status).toBe(200)

					for (let attempt = 0; attempt < 100; attempt++) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks/${createdBody.id}/deliveries?limit=50`,
							headers: AUTH_HEADERS,
						})
						const list = (yield* Effect.promise(() => res.json())) as {
							readonly data: ReadonlyArray<WebhookDeliveryJson>
						}
						if (list.data.some((d) => d.event_type === "vault_credential.archived")) {
							break
						}
						yield* Effect.sleep("25 millis")
					}

					const vaultDeleteRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/vaults/${vault.id}`,
						headers: AUTH_HEADERS,
					})
					expect(vaultDeleteRes.status).toBe(200)

					let deliveredTypes: Array<string> = []
					for (let attempt = 0; attempt < 100; attempt++) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks/${createdBody.id}/deliveries?limit=50`,
							headers: AUTH_HEADERS,
						})
						const list = (yield* Effect.promise(() => res.json())) as {
							readonly data: ReadonlyArray<WebhookDeliveryJson>
						}
						deliveredTypes = list.data.map((d) => d.event_type)
						if (
							deliveredTypes.includes("vault.deleted") &&
							deliveredTypes.includes("vault_credential.deleted")
						) {
							break
						}
						yield* Effect.sleep("25 millis")
					}
					expect(deliveredTypes).toEqual(
						expect.arrayContaining([
							"vault.created",
							"vault_credential.created",
							"vault.archived",
							"vault_credential.archived",
							"vault.deleted",
							"vault_credential.deleted",
						]),
					)

					for (const req of harness.webhookDeliveries.sentRequests) {
						expect(req.body).not.toContain("tok_secret_never_in_webhook_12345")
						const unwrapped = yield* Effect.promise(() =>
							unwrapWebhookEvent(req.body, req.headers, { secret: activeSecret }),
						)
						expect(unwrapped.type).toBe("event")
						if (unwrapped.data.type.startsWith("vault_credential.")) {
							expect(unwrapped.data.id).toBe(credential.id)
							expect(unwrapped.data.vault_id).toBe(vault.id)
						}
					}
				}).pipe(Effect.scoped, Effect.provide(testLayer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("lists the deliveries of one status", async () => {
		let reachable = true
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 5, 3),
			{
				webhookSender: {
					send: () =>
						Effect.sync(() =>
							reachable
								? { kind: "response", status: 200 }
								: { kind: "egress_unconfigured", message: "blocked" },
						),
				},
				webhookAutoDrain: true,
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = <A>(method: string, path: string, body?: Schema.JsonObject) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as A,
							}
						})
					const webhook = yield* call<{ readonly id: string }>("POST", "/v1/webhooks", {
						url: "https://hooks.example.com/status",
						event_types: ["agent.created"],
					})
					expect(webhook.status).toBe(201)
					const path = `/v1/webhooks/${webhook.body.id}`
					const sent: Array<string> = []
					for (const works of [true, false, true, false, true]) {
						reachable = works
						const test = yield* call<{ readonly id: string }>("POST", `${path}/test`)
						sent.push(test.body.id)
						yield* call<{ readonly status: string }>(
							"GET",
							`${path}/deliveries/${test.body.id}`,
						).pipe(
							Effect.repeat({
								until: ({ body }) => body.status !== "pending",
								schedule: Schedule.spaced("10 millis"),
								times: 200,
							}),
						)
					}
					const listed = (query: string) =>
						Effect.map(
							call<{
								readonly data: ReadonlyArray<{ readonly id: string }>
								readonly next_page: string | null
							}>("GET", `${path}/deliveries?${query}`),
							({ body }) => ({ ids: body.data.map(({ id }) => id), next: body.next_page }),
						)
					expect(yield* listed("status=failed")).toEqual({ ids: [sent[3], sent[1]], next: null })
					expect(yield* listed("status=skipped")).toEqual({ ids: [], next: null })
					const first = yield* listed("status=succeeded&limit=2")
					expect(first.ids).toEqual([sent[4], sent[2]])
					expect(yield* listed(`status=succeeded&limit=2&page=${first.next}`)).toEqual({
						ids: [sent[0]],
						next: null,
					})
					expect((yield* call("GET", `${path}/deliveries?status=lost`)).status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("publishes one reconnect-required event per ended grant epoch and none for an archived credential", async () => {
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 5, 3),
			{
				webhookSender: { send: () => Effect.succeed({ kind: "response", status: 200 }) },
				webhookAutoDrain: true,
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const webhook = yield* json<{ readonly id: string }>(
						yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/webhooks",
							headers: AUTH_HEADERS,
							body: {
								url: "https://hooks.example.com/reconnect",
								event_types: ["vault_credential.reconnect_required"],
							},
						}),
					)
					const vault = yield* json<{ readonly id: string }>(
						yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/vaults",
							headers: AUTH_HEADERS,
							body: { display_name: "Tools" },
						}),
					)
					const create = (target: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/vaults/${vault.id}/credentials`,
								headers: AUTH_HEADERS,
								body: {
									display_name: target,
									auth: {
										type: "static_secret",
										scope: { match: "exact", targets: [target] },
										send: { type: "header", name: "Authorization", value: "Bearer {token}" },
										token: "tok_reconnect_fixture",
									},
								},
							}),
							(response) => json<{ readonly id: string }>(response),
						)
					const live = yield* create("https://mcp.example.com/live")
					const archived = yield* create("https://mcp.example.com/archived")
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/vaults/${vault.id}/credentials/${archived.id}/archive`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)

					expect(yield* requireCredentialReconnect(vault.id, live.id, 4, "invalid_grant")).toBe(
						true,
					)
					expect(yield* requireCredentialReconnect(vault.id, live.id, 4, "invalid_grant")).toBe(
						true,
					)
					expect(yield* requireCredentialReconnect(vault.id, archived.id, 4, "invalid_grant")).toBe(
						true,
					)
					expect(yield* requireCredentialReconnect(vault.id, live.id, 6, "token_revoked")).toBe(
						true,
					)

					let delivered: ReadonlyArray<WebhookDeliveryJson> = []
					for (let attempt = 0; attempt < 100 && delivered.length < 2; attempt++) {
						delivered = (yield* json<{ readonly data: ReadonlyArray<WebhookDeliveryJson> }>(
							yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/webhooks/${webhook.id}/deliveries?limit=50`,
								headers: AUTH_HEADERS,
							}),
						)).data
						yield* Effect.sleep("25 millis")
					}
					yield* Effect.sleep("200 millis")
					delivered = (yield* json<{ readonly data: ReadonlyArray<WebhookDeliveryJson> }>(
						yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/webhooks/${webhook.id}/deliveries?limit=50`,
							headers: AUTH_HEADERS,
						}),
					)).data
					expect(delivered.map((delivery) => delivery.event_type)).toEqual([
						"vault_credential.reconnect_required",
						"vault_credential.reconnect_required",
					])
					for (const request of harness.webhookDeliveries.sentRequests) {
						expect(request.body).toContain(live.id)
						expect(request.body).not.toContain(archived.id)
						expect(request.body).not.toContain("tok_reconnect_fixture")
					}
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})

	it("says that a webhook's queue is full, as its object answers it", async () => {
		const harness = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 5, 3),
		)
		const engines = new Map<string, ReturnType<typeof makeWebhookDeliveryEngine>>()
		const engineOf = (id: Parameters<typeof makeWebhookDeliveryEngine>[0]) => {
			const engine = engines.get(id) ?? makeWebhookDeliveryEngine(id, makeMemoryObjectStorage())
			engines.set(id, engine)
			return engine
		}
		const calls = <A>(answer: Effect.Effect<A, WebhookDeliveryStoreError>) =>
			orStoreError(callOnce<A>(reportDefects(Effect.orDie(answer))))
		const ObjectDeliveries = Layer.effect(
			WebhookDeliveryStore,
			Effect.map(WebhookDeliveryStore, (store) => ({
				...store,
				enqueue: (webhookId, input) =>
					calls(Effect.map(engineOf(webhookId).enqueue(input, 1), ({ record }) => record)),
				redeliver: (webhookId, deliveryId, newDeliveryId) =>
					calls(
						Effect.map(
							engineOf(webhookId).redeliver(deliveryId, newDeliveryId, 1),
							(result) => result?.record ?? null,
						),
					),
			})),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const post = (path: string, body?: Schema.JsonObject) =>
						sendRequest(apiFetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const webhook = yield* Effect.flatMap(
						post("/v1/webhooks", {
							url: "https://hooks.example.com/full",
							event_types: ["agent.created"],
						}),
						(response) => json<WebhookJson>(response),
					)
					const first = yield* Effect.flatMap(post(`/v1/webhooks/${webhook.id}/test`), (response) =>
						json<WebhookDeliveryJson>(response),
					)
					yield* Effect.repeat(post(`/v1/webhooks/${webhook.id}/test`), {
						times: WEBHOOK_MAX_PENDING_DELIVERIES - 2,
					})
					for (const path of ["test", `deliveries/${first.id}/redeliver`]) {
						const refused = yield* post(`/v1/webhooks/${webhook.id}/${path}`)
						expect(yield* json(refused)).toMatchObject({
							error: {
								type: "rate_limit_error",
								message:
									"The webhook has as many deliveries waiting as it can hold. Send the request again after some of them are delivered.",
							},
						})
						expect(refused.status).toBe(429)
					}
				}).pipe(
					Effect.scoped,
					Effect.provide(ObjectDeliveries.pipe(Layer.provideMerge(harness.layer))),
				),
			)
		} finally {
			await harness.closeAll()
		}
	}, 60_000)
})
