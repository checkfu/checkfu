import { FileId } from "@checkfu/domain/File"
import { AUTOMATION_PLATFORM_EVENTS } from "@checkfu/sdk/AutomationTriggers"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { vi } from "vitest"
import { requireCredentialReconnect } from "../src/Connection/CredentialCustody.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeStoreFile } from "../src/Files/StoreFile.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { McpEventRunner } from "../src/Incoming/McpEventRunner.ts"
import { ProducingRun, ResourceEvents } from "../src/ResourceEvents.ts"
import { ModelRetirements } from "../src/Pi/PiCatalog.ts"
import {
	automationDrivers,
	SessionPlatformEvents,
	withRuntimeDrivers,
} from "../src/RuntimeDrivers.ts"
import { sha256Hex } from "../src/Sha256Hex.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { announceModelRetirements } from "../src/Webhooks/ModelRetirementNotices.ts"
import { savedFilesOfTurn } from "../src/Workflow/AutomationPlatformEvents.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>
type Harness = ReturnType<typeof makePiDurableTestLayer>
type Event = (typeof WEBHOOK_EVENT_TYPES)[number]
interface Listed {
	readonly data: ReadonlyArray<{ readonly status: string; readonly result?: string }>
}

const OUTPUTS = "/mnt/session/outputs"

let keys = 0

const makeWorld = (apiFetch: ApiFetch, harness: Harness) =>
	Effect.gen(function* () {
		const call = <A = { readonly id: string }>(
			method: string,
			path: string,
			body?: Schema.JsonObject | string,
		) =>
			Effect.gen(function* () {
				const response = yield* sendRequest(apiFetch, {
					method,
					path,
					headers: {
						...AUTH_HEADERS,
						...(method === "POST" ? { "idempotency-key": `platform-events-${++keys}` } : {}),
						...(typeof body === "string"
							? { "content-type": "text/plain", "content-length": `${body.length}` }
							: {}),
					},
					...(typeof body === "string" ? { rawBody: body } : body === undefined ? {} : { body }),
				})
				const text = yield* Effect.promise(() => response.text())
				expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300)
				return JSON.parse(text) as A
			})
		const agent = yield* call("POST", "/v1/agents", { name: "Reporter", model: "gpt-4o-mini" })
		const environment = yield* call("POST", "/v1/environments", { name: "Cloud" })
		const automation = (
			name: string,
			nodes: Schema.JsonObject,
			triggers: ReadonlyArray<{ readonly event: string }> = [],
		) =>
			call("POST", "/v1/automations", {
				name,
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [{ type: "user.message", content: [{ type: "text", text: "Report." }] }],
				platform_triggers: triggers,
				start: "first",
				nodes,
			})
		const session = call("POST", "/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const runOf = (nodes: Schema.JsonObject) =>
			Effect.gen(function* () {
				const { id } = yield* automation("Producer", nodes)
				return (yield* call("POST", `/v1/automations/${id}/run`)).id
			})
		const artifact = call("POST", "/v1/artifacts", {
			name: "Report",
			files: [{ path: "report.txt", content: "first" }],
		})
		const memoryStore = call("POST", "/v1/memory_stores", { name: "Notes" })
		const file = call("POST", "/v1/files?filename=report.txt", "first")
		const vault = call("POST", "/v1/vaults", { display_name: "Tools" })
		const credential = Effect.gen(function* () {
			const { id: vaultId } = yield* vault
			const { id } = yield* call("POST", `/v1/vaults/${vaultId}/credentials`, {
				display_name: "Tools account",
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: "tok_fixture",
				},
			})
			return { id, vaultId, path: `/v1/vaults/${vaultId}/credentials/${id}` }
		})
		const quiet = automation("Quiet", { first: { type: "end" } })
		const twoTurns = session.pipe(
			Effect.tap(({ id }) => sendAndSettle(apiFetch, id, ["Hello"], 1)),
			Effect.tap(({ id }) => sendAndSettle(apiFetch, id, ["Again"], 2)),
		)
		/** A workspace budget, then one model call that costs 2500 micro-USD. */
		const spend = (soft_limit: number, hard_limit: number) =>
			Effect.gen(function* () {
				const { id } = yield* call("POST", "/v1/budgets", {
					name: "Watch",
					scope_kind: "workspace",
					metric: "total_spend_micro_usd",
					window_kind: "lifetime",
					soft_limit,
					hard_limit,
					action: "alert",
				})
				const key = yield* call("POST", "/v1/provider_credentials", {
					provider: "openrouter",
					display_name: "Workflow model",
					key: "sk-or-fixture",
				})
				yield* runOf({
					first: {
						type: "model",
						model: "lab/small",
						provider_credential_id: key.id,
						prompt: "Summarise the day.",
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				})
				return id
			})
		return {
			turn: (id: string, turn = 1) => sendAndSettle(apiFetch, id, ["Hello"], turn),
			agent,
			apiFetch,
			artifact,
			automation,
			call,
			credential,
			environment,
			file,
			harness,
			memoryStore,
			quiet,
			runOf,
			session,
			spend,
			twoTurns,
			vault,
		}
	})
type World = Effect.Success<ReturnType<typeof makeWorld>>

const idOf = ({ id }: { readonly id: string }) => id

const then = (
	made: World["vault"],
	...calls: ReadonlyArray<(id: string) => Effect.Effect<unknown>>
) =>
	made.pipe(
		Effect.tap(({ id }) => Effect.forEach(calls, (next) => next(id), { discard: true })),
		Effect.map(idOf),
	)

/** The events whose sender needs the channel fixture: the two tests that start with "tells the workspace's webhooks" in Api.inboundWorkflow.test.ts run them. */
const SENT_BY_CHANNELS = [
	"inbound_channel.delivery_failed",
	"inbound_channel.identity_created",
] as const satisfies ReadonlyArray<Event>
type SentByChannels = (typeof SENT_BY_CHANNELS)[number]

/** What makes the product send each event. Answers the resource the event is about. */
const causes: Record<
	Exclude<Event, SentByChannels>,
	(
		world: World,
		webhook: string,
	) => Effect.Effect<string, never, RuntimeContext | Layer.Success<Harness["layer"]>>
> = {
	"agent.created": ({ call }) =>
		Effect.map(call("POST", "/v1/agents", { name: "New", model: "gpt-4o-mini" }), idOf),
	"agent.updated": ({ agent, call }) =>
		Effect.as(call("POST", `/v1/agents/${agent.id}`, { name: "Renamed" }), agent.id),
	"agent.archived": ({ agent, call }) =>
		Effect.as(call("POST", `/v1/agents/${agent.id}/archive`), agent.id),
	"model.retiring": ({ agent }) =>
		announceModelRetirements.pipe(
			Effect.provideService(ModelRetirements, [
				{
					provider: "openai",
					model: "gpt-4o-mini",
					replacedBy: "gpt-6-luna",
					retiresOn: new Date(Date.now() + 28 * 86_400_000).toISOString().slice(0, 10),
				},
			]),
			Effect.as(agent.id),
		),
	"environment.created": ({ call }) =>
		Effect.map(call("POST", "/v1/environments", { name: "New" }), idOf),
	"environment.updated": ({ environment, call }) =>
		Effect.as(
			call("POST", `/v1/environments/${environment.id}`, { name: "Renamed" }),
			environment.id,
		),
	"environment.archived": ({ environment, call }) =>
		Effect.as(call("POST", `/v1/environments/${environment.id}/archive`), environment.id),
	"environment.deleted": ({ environment, call }) =>
		Effect.as(call("DELETE", `/v1/environments/${environment.id}`), environment.id),
	"session.status_run_started": ({ apiFetch, session }) =>
		then(session, (id) => sendAndSettle(apiFetch, id, ["Hello"], 1)),
	"session.outputs_recorded": ({ apiFetch, harness, session }) =>
		then(session, (id) =>
			Effect.suspend(() => {
				harness.workspaceFiles(id).set(`${OUTPUTS}/report.txt`, "report")
				return sendAndSettle(apiFetch, id, ["Hello"], 1)
			}),
		),
	"session.forked": ({ call, session }) =>
		session.pipe(
			Effect.flatMap(({ id }) => call("POST", `/v1/sessions/${id}/fork`, {})),
			Effect.map(idOf),
		),
	"workspace.checkpoint": ({ twoTurns }) => Effect.map(twoTurns, idOf),
	"workspace.restored": ({ call, harness, twoTurns }) =>
		then(twoTurns, (id) =>
			Effect.gen(function* () {
				const meta = harness.sessionClient.storeFor(id).getMeta()
				const repo = harness.repoClient.storeFor(meta.lineageId)
				repo.ensureLineage(meta.tenantId, meta.lineageId)
				const { commit } = yield* Effect.promise(() =>
					repo.applyFileChanges({
						refName: meta.refName,
						author: "test",
						message: "first",
						writes: [{ path: "workspace/notes.txt", bytes: new TextEncoder().encode("one") }],
					}),
				)
				yield* call("POST", `/v1/sessions/${id}/workspace/restore`, {
					commit_id: commit.commitId,
				})
			}),
		),
	"automation.created": ({ quiet }) => Effect.map(quiet, idOf),
	"automation.updated": ({ call, quiet }) =>
		then(quiet, (id) => call("POST", `/v1/automations/${id}`, { name: "Renamed" })),
	"automation.paused": ({ call, quiet }) =>
		then(quiet, (id) => call("POST", `/v1/automations/${id}/pause`)),
	"automation.unpaused": ({ call, quiet }) =>
		then(
			quiet,
			(id) => call("POST", `/v1/automations/${id}/pause`),
			(id) => call("POST", `/v1/automations/${id}/unpause`),
		),
	"automation.archived": ({ call, quiet }) =>
		then(quiet, (id) => call("POST", `/v1/automations/${id}/archive`)),
	"automation_run.started": ({ runOf }) => runOf({ first: { type: "end" } }),
	"automation_run.waiting": ({ runOf }) =>
		runOf({
			first: {
				type: "approve",
				message: "Go on?",
				then: { approved: "done", declined: "done", timed_out: "done" },
			},
			done: { type: "end" },
		}),
	"eval_run.completed": ({ agent, call, harness }) =>
		Effect.gen(function* () {
			const set = yield* call("POST", "/v1/eval_sets", {
				name: "Answers",
				cases: [{ id: "one", input: "one", expected: "Done." }],
				graders: [{ type: "exact_match" }],
			})
			const run = yield* call<{
				readonly id: string
				readonly results: ReadonlyArray<{ readonly session_id: string | null }>
			}>("POST", "/v1/eval_runs", { eval_set_id: set.id, agent_id: agent.id })
			const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
			yield* Effect.forEach(run.results, ({ session_id }) =>
				session_id === null
					? Effect.void
					: harness.sessionClient.controllerFor(session_id).flushTenantOutbox(),
			).pipe(
				Effect.andThen(tenant.getEvalRun(DEFAULT_WORKSPACE_ID, run.id)),
				Effect.repeat({
					until: (row) => row !== null && row.completed_at !== null,
					schedule: Schedule.spaced("20 millis"),
					times: 100,
				}),
			)
			return run.id
		}),
	"vault.created": ({ vault }) => Effect.map(vault, idOf),
	"vault.archived": ({ call, vault }) =>
		then(vault, (id) => call("POST", `/v1/vaults/${id}/archive`)),
	"vault.deleted": ({ call, vault }) => then(vault, (id) => call("DELETE", `/v1/vaults/${id}`)),
	"vault_credential.created": ({ credential }) => Effect.map(credential, idOf),
	"vault_credential.archived": ({ call, credential }) =>
		credential.pipe(
			Effect.tap(({ path }) => call("POST", `${path}/archive`)),
			Effect.map(idOf),
		),
	"vault_credential.deleted": ({ call, credential }) =>
		credential.pipe(
			Effect.tap(({ path }) => call("DELETE", path)),
			Effect.map(idOf),
		),
	"vault_credential.reconnect_required": ({ credential }) =>
		credential.pipe(
			Effect.tap(({ id, vaultId }) => requireCredentialReconnect(vaultId, id, 1, "invalid_grant")),
			Effect.map(idOf),
		),
	"budget.threshold_reached": ({ spend }) => spend(2000, 6000),
	"budget.exceeded": ({ spend }) => spend(1000, 2000),
	"webhook.disabled": ({ call }) =>
		call("POST", "/v1/webhooks", {
			url: "https://hooks.example.com/moved",
			event_types: ["agent.created"],
		}).pipe(
			Effect.tap(({ id }) => call("POST", `/v1/webhooks/${id}/test`)),
			Effect.map(idOf),
		),
	"webhook.test": ({ call }, webhook) =>
		Effect.as(call("POST", `/v1/webhooks/${webhook}/test`), webhook),
	"session.status_idled": ({ apiFetch, session }) =>
		session.pipe(
			Effect.tap(({ id }) => sendAndSettle(apiFetch, id, ["Hello"], 1)),
			Effect.map(idOf),
		),
	"session.status_terminated": ({ call, session }) =>
		session.pipe(
			Effect.tap(({ id }) => call("POST", `/v1/sessions/${id}/archive`)),
			Effect.map(idOf),
		),
	"automation_run.succeeded": ({ runOf }) => runOf({ first: { type: "end" } }),
	"automation_run.failed": ({ runOf }) =>
		runOf({
			first: {
				type: "http",
				method: "GET",
				url: "https://example.com/unavailable",
				then: { out: "done", error: null },
			},
			done: { type: "end" },
		}),
	"automation_run.skipped": ({ runOf }) =>
		runOf({
			first: {
				type: "if",
				cases: [{ when: { all: [{ value: "a", op: "equals", to: "b" }] }, then: "done" }],
				else: null,
			},
			done: { type: "end" },
		}),
	"automation_run.cancelled": ({ call, runOf }) =>
		runOf({
			first: { type: "wait", for: 3600, then: { out: "done" } },
			done: { type: "end" },
		}).pipe(Effect.tap((id) => call("POST", `/v1/automation_runs/${id}/cancel`))),
	"artifact.created": ({ artifact }) => Effect.map(artifact, idOf),
	"artifact.version_added": ({ call, artifact }) =>
		artifact.pipe(
			Effect.tap(({ id }) =>
				call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "report.txt", content: "second" }],
				}),
			),
			Effect.map(idOf),
		),
	"artifact.deleted": ({ call, artifact }) =>
		artifact.pipe(
			Effect.tap(({ id }) => call("DELETE", `/v1/artifacts/${id}`)),
			Effect.map(idOf),
		),
	"memory_store.created": ({ memoryStore }) => Effect.map(memoryStore, idOf),
	"memory_store.archived": ({ call, memoryStore }) =>
		memoryStore.pipe(
			Effect.tap(({ id }) => call("POST", `/v1/memory_stores/${id}/archive`)),
			Effect.map(idOf),
		),
	"memory_store.deleted": ({ call, memoryStore }) =>
		memoryStore.pipe(
			Effect.tap(({ id }) => call("DELETE", `/v1/memory_stores/${id}`)),
			Effect.map(idOf),
		),
	"file.created": ({ file }) => Effect.map(file, idOf),
	"file.deleted": ({ call, file }) =>
		file.pipe(
			Effect.tap(({ id }) => call("DELETE", `/v1/files/${id}`)),
			Effect.map(idOf),
		),
}

const inWorld = async (
	body: (
		world: World,
		seen: {
			readonly published: ReadonlyArray<WebhookEventPublication>
			readonly sent: ReadonlyArray<string>
			readonly refused: ReadonlyArray<WebhookEventPublication>
		},
	) => Effect.Effect<void, never, RuntimeContext | Layer.Success<Harness["layer"]>>,
	unsent?: Event,
	times = Number.POSITIVE_INFINITY,
) => {
	const refused: Array<WebhookEventPublication> = []
	const published: Array<WebhookEventPublication> = []
	const sent: Array<string> = []
	const credentials = makeProviderCredentialTestStore()
	const harness = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 4, 2),
		{
			automationHttpNetwork: async () => new Response("", { status: 503 }),
			webhookPublicationCompleted: (publication) => {
				if (publication.event_type === unsent && refused.length < times) {
					refused.push(publication)
					throw new Error("The delivery queue is down")
				}
				published.push(publication)
			},
			webhookAutoDrain: true,
			webhookSender: {
				send: (request) =>
					Effect.sync(() => {
						const { data } = JSON.parse(request.body) as {
							readonly data: { readonly type: string; readonly id: string }
						}
						if (request.url.endsWith("/moved")) {
							return { kind: "response" as const, status: 302 }
						}
						sent.push(`${data.type} ${data.id}`)
						return { kind: "response" as const, status: 200 }
					}),
			},
			workflowModelDispatch: () =>
				Effect.succeed({
					status: 200,
					text: JSON.stringify({
						choices: [{ finish_reason: "stop", message: { content: "Summary" } }],
						usage: { prompt_tokens: 8, completion_tokens: 3, cost: 0.0025, is_byok: false },
					}),
				}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				yield* body(yield* makeWorld(fetch, harness), { published, sent, refused })
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.merge(
						harness.layer,
						Layer.succeed(ProviderCredentialRegistry, credentials.registry),
					),
				),
			),
		)
	} finally {
		credentials.close()
		await harness.closeAll()
	}
}

const isCaused = (event: Event): event is Exclude<Event, SentByChannels> =>
	!SENT_BY_CHANNELS.some((sent) => sent === event)

it.for(WEBHOOK_EVENT_TYPES.filter(isCaused))(
	"sends %s once to a webhook that subscribes to it",
	{ timeout: 30_000 },
	(event) =>
		inWorld((world, { sent }) =>
			Effect.gen(function* () {
				const { id } = yield* world.call("POST", "/v1/webhooks", {
					url: "https://hooks.example.com/events",
					event_types: [event],
				})
				const resource = yield* causes[event](world, id)
				yield* Effect.sync(() => sent.length).pipe(
					Effect.repeat({
						until: (count) => count > 0,
						schedule: Schedule.spaced("50 millis"),
						times: 100,
					}),
				)
				yield* Effect.sleep("200 millis")
				expect(sent).toEqual([`${event} ${resource}`])
			}),
		),
)

/**
 * These fail with their event. Its client has to repeat the creation of a File, an Artifact or a version and a fork
 * that has a key, the credential's object asks again for a new sign-in, and the webhook's object says again that
 * it turned off, as WebhookDisabledEvent.test.ts shows.
 */
const FAILS_UNANNOUNCED = new Set([
	"file.created",
	"artifact.created",
	"artifact.version_added",
	"session.forked",
	"vault_credential.reconnect_required",
	"webhook.disabled",
])

it.for(
	WEBHOOK_EVENT_TYPES.filter(isCaused).filter(
		(event) => event !== "webhook.test" && !FAILS_UNANNOUNCED.has(event),
	),
)("answers a saved change as saved when %s cannot be sent", { timeout: 30_000 }, (event) =>
	inWorld(
		(world, { refused }) =>
			Effect.gen(function* () {
				yield* causes[event](world, "")
				yield* Effect.sync(() => refused.length).pipe(
					Effect.repeat({
						until: (count) => count > 0,
						schedule: Schedule.spaced("20 millis"),
						times: 100,
					}),
				)
				expect(refused.length).toBeGreaterThan(0)
			}),
		event,
	),
)

it.for([
	["with a key fails until its repeat sends the event", { "idempotency-key": "fork-once" }],
	["without a key is answered as saved", {}],
] as const)("a fork whose event cannot be sent %s", { timeout: 30_000 }, ([, key]) =>
	inWorld(
		({ apiFetch, session }, { published, refused }) =>
			Effect.gen(function* () {
				const { id } = yield* session
				const fork = sendRequest(apiFetch, {
					method: "POST",
					path: `/v1/sessions/${id}/fork`,
					headers: { ...AUTH_HEADERS, ...key },
					body: {},
				})
				const first = yield* fork
				const keyed = "idempotency-key" in key
				expect(first.status).toBe(keyed ? 500 : 201)
				const answer = keyed ? yield* fork : first
				expect(answer.status).toBe(201)
				const forked = yield* Effect.promise(
					() => answer.json() as Promise<{ readonly id: string }>,
				)
				const eventId = `evt_session_forked_${forked.id}`
				expect(refused.map(({ event_id }) => event_id)).toEqual([eventId])
				expect(
					published
						.filter(({ event_type }) => event_type === "session.forked")
						.map(({ event_id }) => event_id),
				).toEqual(keyed ? [eventId] : [])
			}),
		"session.forked",
		1,
	),
)

const creations = [
	["upload", "file.created"],
	["multipart completion", "file.created"],
	["artifact", "artifact.created"],
	["version", "artifact.version_added"],
] as const

const creationRequest = (
	{ apiFetch, artifact, call }: World,
	kind: (typeof creations)[number][0],
	keyed = true,
) =>
	Effect.gen(function* () {
		const headers = keyed ? { ...AUTH_HEADERS, "idempotency-key": "publish-once" } : AUTH_HEADERS
		const file = { path: "report.txt", content: "first" }
		let options: Parameters<typeof sendRequest>[1]
		const post = (path: string, body: Schema.JsonObject) => ({
			method: "POST",
			path,
			headers,
			body,
		})
		switch (kind) {
			case "multipart completion": {
				const upload = yield* call("POST", "/v1/files/uploads", {
					filename: file.path,
					size: file.content.length,
				})
				yield* call("PUT", `/v1/files/${upload.id}/parts/1`, file.content)
				options = post(`/v1/files/${upload.id}/complete`, {
					sha256: yield* Effect.promise(() => sha256Hex(file.content)),
				})
				break
			}
			case "upload":
				options = {
					method: "POST",
					path: "/v1/files?filename=report.txt",
					headers: {
						...headers,
						"content-type": "text/plain",
						"content-length": String(file.content.length),
					},
					rawBody: file.content,
				}
				break
			case "version":
				options = post(`/v1/artifacts/${(yield* artifact).id}/versions`, {
					version: 1,
					files: [{ ...file, content: "second" }],
				})
				break
			case "artifact":
				options = post("/v1/artifacts", { name: "Report", files: [file] })
		}

		return { request: sendRequest(apiFetch, options) }
	})

it.for(creations)(
	"an identical %s retries only a refused publication",
	{ timeout: 30_000 },
	([kind, event]) =>
		inWorld(
			(world, { published, refused }) =>
				Effect.gen(function* () {
					const { request } = yield* creationRequest(world, kind)
					expect((yield* request).status).toBe(500)
					expect(refused).toHaveLength(1)
					expect((yield* request).status).toBe(201)
					expect((yield* request).status).toBe(201)
					expect(published.filter((p) => p.event_type === event)).toEqual(refused)
				}),
			event,
			1,
		),
)

const failFirstPlatformPage = ({ harness }: World) =>
	vi
		.spyOn(harness.tenantClient.storeFor(DEFAULT_WORKSPACE_ID), "platformPage")
		.mockImplementationOnce(() => {
			throw new Error("Workspace unavailable before automation handoff")
		})

it.for(creations)(
	"an identical %s recovers a failed automation handoff after webhook acceptance",
	{ timeout: 30_000 },
	([kind, event]) =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const { request } = yield* creationRequest(world, kind)
				const observer = yield* world.automation(
					"Observer",
					{ first: { type: "end", result: "{{trigger.body.id}}" } },
					[{ event }],
				)
				const subscribe = (name: string) =>
					world.call("POST", "/v1/webhooks", {
						url: `https://hooks.example.com/${name}`,
						event_types: [event],
					})
				const deliveries = (id: string) =>
					world.call<{ data: ReadonlyArray<{ event_id: string }> }>(
						"GET",
						`/v1/webhooks/${id}/deliveries`,
					)
				const first = yield* subscribe("first")
				const down = failFirstPlatformPage(world)
				expect((yield* request).status).toBe(500)
				expect(down).toHaveBeenCalledTimes(1)
				down.mockRestore()
				const publications = () => published.filter((p) => p.event_type === event)
				const original = publications()
				expect(original).toHaveLength(1)
				expect((yield* deliveries(first.id)).data.map((d) => d.event_id)).toEqual(
					original.map((p) => p.event_id),
				)
				expect(yield* resultsOf(world, observer.id)).toEqual([])
				yield* Effect.sleep("2 millis")
				const late = yield* subscribe("late")
				expect((yield* request).status).toBe(201)
				expect((yield* request).status).toBe(201)
				const runs = resultsOf(world, observer.id)
				yield* runs.pipe(
					Effect.repeat({
						until: (rows) => rows[0] !== undefined,
						schedule: Schedule.spaced("50 millis"),
						times: 100,
					}),
				)
				expect(yield* runs).toEqual(original.map((p) => p.event_id))
				expect(publications()).toEqual([...original, ...original])
				expect((yield* deliveries(first.id)).data.map((d) => d.event_id)).toEqual(
					original.map((p) => p.event_id),
				)
				expect((yield* deliveries(late.id)).data).toEqual([])
			}),
		),
)

it.for(["upload", "artifact"] as const)(
	"a non-keyed %s still succeeds when automation handoff fails",
	(kind) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { request } = yield* creationRequest(world, kind, false)
				const down = failFirstPlatformPage(world)
				expect((yield* request).status).toBe(201)
				expect(down).toHaveBeenCalledTimes(1)
				down.mockRestore()
			}),
		),
)

it("racing file retries share the queued delivery and skip a later subscriber", () =>
	inWorld(
		({ apiFetch, call }, { refused }) =>
			Effect.gen(function* () {
				const subscribe = (name: string) =>
					call("POST", "/v1/webhooks", {
						url: `https://hooks.example.com/${name}`,
						event_types: ["file.created"],
					})
				const deliveries = (id: string) =>
					call<{ data: ReadonlyArray<{ event_id: string }> }>(
						"GET",
						`/v1/webhooks/${id}/deliveries`,
					)
				const first = yield* subscribe("first")
				const upload = sendRequest(apiFetch, {
					method: "POST",
					path: "/v1/files?filename=report.txt",
					headers: {
						...AUTH_HEADERS,
						"idempotency-key": "racing",
						"content-type": "text/plain",
						"content-length": "5",
					},
					rawBody: "first",
				})
				expect((yield* upload).status).toBe(500)
				yield* Effect.sleep("2 millis")
				const later = yield* subscribe("later")
				const responses = yield* Effect.all([upload, upload], { concurrency: 2 })
				expect(responses.map(({ status }) => status)).toEqual([201, 201])
				expect((yield* deliveries(first.id)).data.map((d) => d.event_id)).toEqual(
					refused.map((p) => p.event_id),
				)
				expect((yield* deliveries(later.id)).data).toEqual([])
			}),
		"file.created",
		1,
	))

it("publishes a pending creation before its first update without repeating it on a retry", () =>
	inWorld(
		(world, { published, refused }) =>
			Effect.gen(function* () {
				const { request } = yield* creationRequest(world, "artifact")
				expect((yield* request).status).toBe(500)
				const id = refused[0]?.resource_id
				yield* world.call("POST", `/v1/artifacts/${id}/versions`, {
					version: 1,
					files: [{ path: "report.txt", content: "second" }],
				})
				expect((yield* request).status).toBe(201)
				expect(published.filter((p) => p.resource_id === id)).toEqual([
					refused[0],
					expect.objectContaining({ event_id: `evt_artifact_${id}_2` }),
				])
			}),
		"artifact.created",
		1,
	))

it("publishes a pending version before committing the next version", () =>
	inWorld(
		({ apiFetch, artifact }, { published, refused }) =>
			Effect.gen(function* () {
				const { id } = yield* artifact
				const add = (version: number) =>
					sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/artifacts/${id}/versions`,
						headers: AUTH_HEADERS,
						body: { version, files: [{ path: "report.txt", content: String(version + 1) }] },
					})
				expect((yield* add(1)).status).toBe(500)
				expect((yield* add(2)).status).toBe(201)
				expect((yield* add(1)).status).toBe(409)
				expect(published.filter((p) => p.event_type === "artifact.version_added")).toEqual([
					refused[0],
					expect.objectContaining({ event_id: `evt_artifact_${id}_3` }),
				])
			}),
		"artifact.version_added",
		1,
	))

it("a file retry keeps its producing run through a conflict and a change of caller", () =>
	inWorld(() =>
		Effect.gen(function* () {
			const origins: Array<unknown> = []
			const store = yield* makeStoreFile.pipe(
				Effect.provideService(ResourceEvents, (_, origin) => {
					origins.push(origin)
					return origins.length === 1 ? Effect.die(new Error("publication refused")) : Effect.void
				}),
			)
			const save = (text: string) =>
				store({
					id: FileId.make("file_retry_creator_00000001"),
					filename: "report.txt",
					content_type: "text/plain",
					origin: null,
					body: Stream.make(new TextEncoder().encode(text)),
					size: text.length,
				}).pipe(Effect.orDie)
			const producer = { automation_id: "auto_report", run_id: "run_report" }
			const first = yield* Effect.exit(
				save("one").pipe(Effect.provideService(ProducingRun, producer)),
			)
			expect(first._tag).toBe("Failure")
			expect((yield* save("two"))._tag).toBe("Taken")
			expect(origins).toEqual([producer])
			expect((yield* save("one"))._tag).toBe("Stored")
			expect((yield* save("one"))._tag).toBe("Stored")
			expect(origins).toEqual([producer, producer])
		}),
	))

/** Hands published events to Automations, as the API Worker does with those of a Session. */
const announce = (published: ReadonlyArray<WebhookEventPublication>) =>
	Effect.gen(function* () {
		const executor = yield* AutomationRunExecutor
		const services = withRuntimeDrivers(
			Layer.mergeAll(
				Layer.effect(SessionPlatformEvents, SessionPlatformEvents),
				Layer.succeed(AutomationRunExecutor, executor),
				Layer.mock(McpEventRunner, {}),
			),
			automationDrivers,
		)
		yield* Effect.gen(function* () {
			const dispatch = yield* SessionPlatformEvents
			yield* Effect.forEach(published, dispatch, { discard: true })
		}).pipe(Effect.provide(services))
	})

/** Each round hands over what the round before published: one more than a loop needs to show. */
const announceRounds = (published: ReadonlyArray<WebhookEventPublication>, from = 0) =>
	Effect.gen(function* () {
		let announced = from
		for (let round = 0; round < 4; round += 1) {
			const next = published.slice(announced)
			announced = published.length
			yield* announce(next)
			yield* Effect.sleep("500 millis")
		}
		return announced
	})

const resultsOf = (world: World, automation: string) =>
	world
		.call<Listed>("GET", `/v1/automations/${automation}/runs`)
		.pipe(Effect.map(({ data }) => data.map(({ result }) => result)))

it.for(AUTOMATION_PLATFORM_EVENTS)(
	"starts one run of an Automation that waits for %s",
	{ timeout: 30_000 },
	(event) =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const observer = yield* world.automation(
					"Observer",
					{ first: { type: "end", result: "{{trigger.body.type}} {{trigger.body.resource.id}}" } },
					[{ event }],
				)
				const resource = yield* causes[event](world, "")
				if (event.startsWith("session.")) {
					yield* Effect.sync(() => published.some(({ event_type }) => event_type === event)).pipe(
						Effect.repeat({
							until: (sent) => sent,
							schedule: Schedule.spaced("20 millis"),
							times: 100,
						}),
					)
					yield* announce(published)
				}
				const runs = world
					.call<Listed>("GET", `/v1/automations/${observer.id}/runs`)
					.pipe(Effect.map(({ data }) => data.map(({ status, result }) => ({ status, result }))))
				yield* runs.pipe(
					Effect.repeat({
						until: (listed) => listed.length > 0 && listed.every((r) => r.status === "succeeded"),
						schedule: Schedule.spaced("50 millis"),
						times: 100,
					}),
				)
				yield* Effect.sleep("200 millis")
				expect(yield* runs).toEqual([{ status: "succeeded", result: `${event} ${resource}` }])
			}),
		),
)

it(
	"starts an Automation once when its message makes the Session idle again",
	{ timeout: 60_000 },
	() =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const { id } = yield* world.session
				const followUp = yield* world.automation(
					"Follow up",
					{
						first: {
							type: "message",
							session_id: id,
							text: "Anything left?",
							then: { out: "end", error: null },
						},
						end: { type: "end", result: "Sent" },
					},
					[{ event: "session.status_idled" }],
				)
				const observer = yield* world.automation(
					"Observer",
					{ first: { type: "end", result: "{{trigger.body.automation_id}}" } },
					[{ event: "session.status_idled" }],
				)
				yield* world.turn(id)
				yield* announceRounds(published)
				expect(yield* resultsOf(world, followUp.id)).toEqual(["Sent"])
				expect(yield* resultsOf(world, observer.id)).toEqual([followUp.id, ""])
			}),
		),
)

it(
	"starts one run for each file, or one for a turn that reads all its files",
	{ timeout: 60_000 },
	() =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const perFile = yield* world.automation(
					"Per file",
					{ first: { type: "end", result: "{{trigger.body.session_id}} {{trigger.body.turn}}" } },
					[{ event: "file.created" }],
				)
				const perTurn = yield* world.automation(
					"Per turn",
					{
						first: {
							type: "each",
							items: "{{trigger.body.files}}",
							do: { type: "file", action: "read", file_id: "{{trigger.item.id}}" },
							then: { out: "end", error: null },
						},
						end: {
							type: "end",
							result:
								"{{nodes.first.output}} {{trigger.body.file_count}} {{trigger.body.files_truncated}}",
						},
					},
					[{ event: "session.outputs_recorded" }],
				)
				const read = Effect.map(resultsOf(world, perTurn.id), (results) =>
					results.map((result = "") => ({
						contents: Array.from(result.matchAll(/"content":"(\w)"/gu), ([, content]) => content),
						rest: result.slice(result.lastIndexOf("]") + 1),
					})),
				)
				const first = { contents: ["a", "b", "c"], rest: " 3 false" }
				const { id } = yield* world.session
				const files = world.harness.workspaceFiles(id)
				yield* world.turn(id, 1)
				let announced = yield* announceRounds(published)
				expect(yield* resultsOf(world, perTurn.id)).toEqual([])
				for (const name of ["a", "b", "c"]) {
					files.set(`${OUTPUTS}/${name}.txt`, name)
				}
				yield* world.turn(id, 2)
				announced = yield* announceRounds(published, announced)
				expect(yield* resultsOf(world, perFile.id)).toEqual([`${id} 2`, `${id} 2`, `${id} 2`])
				expect(yield* read).toEqual([first])
				// The files are still there and unchanged, so this turn saves none.
				yield* world.turn(id, 3)
				announced = yield* announceRounds(published, announced)
				expect(yield* resultsOf(world, perTurn.id)).toHaveLength(1)
				files.set(`${OUTPUTS}/b.txt`, "B")
				yield* world.turn(id, 4)
				yield* announceRounds(published, announced)
				expect(yield* read).toEqual([{ contents: ["B"], rest: " 1 false" }, first])
			}),
		),
)

it(
	"does not start an Automation from the files its own Session saves in a turn",
	{
		timeout: 60_000,
	},
	() =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				world.harness.setBeforeOutputsList((sessionId) => {
					world.harness.workspaceFiles(sessionId).set(`${OUTPUTS}/report.txt`, sessionId)
				})
				const writer = yield* world.automation(
					"Writer",
					{
						first: { type: "agent", then: { done: "end", needs_action: null, error: null } },
						end: { type: "end", result: "Written" },
					},
					[{ event: "session.outputs_recorded" }],
				)
				const observer = yield* world.automation(
					"Observer",
					{ first: { type: "end", result: "{{trigger.body.automation_id}}" } },
					[{ event: "session.outputs_recorded" }],
				)
				const { id } = yield* world.session
				yield* world.turn(id)
				yield* announceRounds(published)
				expect(yield* resultsOf(world, writer.id)).toEqual(["Written"])
				expect(yield* resultsOf(world, observer.id)).toEqual([writer.id, ""])
			}),
		),
)

it("lists as many of a turn's files as a delivery can hold, and counts them all", () => {
	const saved = (count: number, path: (index: number) => string) =>
		JSON.stringify(
			Array.from({ length: count }, (_, index) => ({
				path: path(index),
				file_id: `file_${String(index).padStart(32, "0")}`,
				size: 1,
				sha256: "0".repeat(64),
				content_type: "text/plain",
				turn: index === 0 ? 1 : 2,
			})),
		)
	const many = savedFilesOfTurn(
		2,
		saved(61, (index) => `${index}.txt`),
	)
	expect(many).toMatchObject({ turn: 2, file_count: 60, files_truncated: true })
	expect(many.files).toHaveLength(50)
	expect(many.files[0]).toEqual({ id: `file_${"1".padStart(32, "0")}`, path: "1.txt" })
	const long = savedFilesOfTurn(
		2,
		saved(41, (index) => `${index}${"\u754c".repeat(1000)}`),
	)
	expect(long).toMatchObject({ file_count: 40, files_truncated: true })
	expect(new TextEncoder().encode(JSON.stringify(long)).byteLength).toBeLessThan(40 * 1024)
	expect(long.files.length).toBeGreaterThan(5)
})

it(
	"does not start an Automation on the end of a Session that its own message ended",
	{ timeout: 60_000 },
	() =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const provider = yield* world.call("POST", "/v1/provider_credentials", {
					provider: "acme",
					display_name: "Acme",
					key: "sk-acme-test-0001",
					definition: {
						name: "Acme",
						base_url: "https://models.acme.example/v1",
						format: "openai-completions",
						auth: { type: "header", name: "x-acme-key" },
					},
				})
				const agent = yield* world.call("POST", "/v1/agents", {
					name: "Writer",
					model: "acme/writer-1",
				})
				const environment = yield* world.call("POST", "/v1/environments", { name: "Acme" })
				const { id } = yield* world.call("POST", "/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				// Without its provider the model is unknown, which ends the Session with the turn.
				yield* world.call("DELETE", `/v1/provider_credentials/${provider.id}`)
				const ended = [{ event: "session.status_terminated" }]
				const messenger = yield* world.automation(
					"Messenger",
					{
						first: {
							type: "message",
							session_id: id,
							text: "Anything left?",
							then: { out: "end", error: null },
						},
						end: { type: "end", result: "Sent" },
					},
					ended,
				)
				const observer = yield* world.automation(
					"Observer",
					{ first: { type: "end", result: "{{trigger.body.automation_id}}" } },
					ended,
				)
				yield* world.call("POST", `/v1/automations/${messenger.id}/run`)
				const sends = Effect.sync(() =>
					published.filter(({ event_type }) => event_type === "session.status_terminated"),
				)
				const sent = (count: number) =>
					sends.pipe(
						Effect.repeat({
							until: (events) => events.length >= count,
							schedule: Schedule.spaced("20 millis"),
							times: 250,
						}),
					)
				yield* sent(1)
				// The object sends the event again from its alarm.
				const later = (yield* Clock.currentTimeMillis) + 180_000
				yield* Effect.promise(() => world.harness.sessionClient.controllerFor(id).fireAlarm(later))
				const events = yield* sent(2)
				expect(events.map(({ event_id }) => event_id)).toEqual([
					events[0]?.event_id,
					events[0]?.event_id,
				])
				yield* announce(events)
				yield* Effect.sleep("1 second")
				expect({
					messenger: yield* resultsOf(world, messenger.id),
					observer: yield* resultsOf(world, observer.id),
				}).toEqual({ messenger: ["Sent"], observer: [messenger.id] })
			}),
		),
)

it(
	"starts an Automation when a person archives a Session after its message's turn",
	{ timeout: 60_000 },
	() =>
		inWorld((world, { published }) =>
			Effect.gen(function* () {
				const { id } = yield* world.session
				const messenger = yield* world.automation(
					"Messenger",
					{
						first: {
							type: "if",
							cases: [
								{
									when: {
										all: [
											{
												value: "{{trigger.body.type}}",
												op: "equals",
												to: "session.status_terminated",
											},
										],
									},
									then: "end",
								},
							],
							else: "send",
						},
						send: {
							type: "message",
							session_id: id,
							text: "Anything left?",
							then: { out: "end", error: null },
						},
						end: { type: "end", result: "{{trigger.body.type}}" },
					},
					[{ event: "session.status_idled" }, { event: "session.status_terminated" }],
				)
				yield* world.turn(id)
				yield* announce(published)
				yield* Effect.sleep("500 millis")
				const announced = published.length
				yield* world.call("POST", `/v1/sessions/${id}/archive`)
				yield* announce(published.slice(announced))
				yield* Effect.sleep("500 millis")
				const { data } = yield* world.call<Listed>("GET", `/v1/automations/${messenger.id}/runs`)
				expect(data.map(({ result }) => result)).toEqual([
					"session.status_terminated",
					"session.status_idled",
				])
			}),
		),
)

const callsHelper = {
	directly: (helper: string) => ({ type: "run", automation_id: helper }),
	"in a parallel branch": (helper: string, quiet: string) => ({
		type: "parallel",
		branches: { helper: { automation_id: helper }, quiet: { automation_id: quiet } },
	}),
} as const

it.for(Object.entries(callsHelper))(
	"ends a chain of Automations that run the same helper %s",
	{ timeout: 60_000 },
	([, step]) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const quiet = yield* world.quiet
				const helper = yield* world.automation("Helper", {
					first: {
						type: "http",
						method: "GET",
						url: "https://example.com/unavailable",
						then: { out: "end", error: null },
					},
					end: { type: "end" },
				})
				const nodes = {
					first: { ...step(helper.id, quiet.id), then: { out: "end", error: "end" } },
					end: { type: "end" },
				}
				const event = [{ event: "automation_run.failed" }]
				const first = yield* world.automation("First", nodes, event)
				const second = yield* world.automation("Second", nodes, event)
				yield* world.call("POST", `/v1/automations/${first.id}/run`)
				yield* Effect.sleep("4 seconds")
				for (const { id } of [first, second]) {
					yield* world.call("POST", `/v1/automations/${id}/pause`)
				}
				expect(yield* resultsOf(world, second.id)).toHaveLength(1)
				expect(yield* resultsOf(world, first.id)).toHaveLength(1)
			}),
		),
)
