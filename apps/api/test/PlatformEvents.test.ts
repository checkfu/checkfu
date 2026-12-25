import { AUTOMATION_PLATFORM_EVENTS } from "@checkfu/sdk/AutomationTriggers"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { requireCredentialReconnect } from "../src/Connection/CredentialCustody.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { McpEventRunner } from "../src/Incoming/McpEventRunner.ts"
import { ModelRetirements } from "../src/Pi/PiCatalog.ts"
import {
	automationDrivers,
	SessionPlatformEvents,
	withRuntimeDrivers,
} from "../src/RuntimeDrivers.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { announceModelRetirements } from "../src/Webhooks/ModelRetirementNotices.ts"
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
			turn: (id: string) => sendAndSettle(apiFetch, id, ["Hello"], 1),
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
	"session.outputs_recorded": ({ apiFetch, session }) =>
		then(session, (id) => sendAndSettle(apiFetch, id, ["Hello"], 1)),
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
		},
	) => Effect.Effect<void, never, RuntimeContext | Layer.Success<Harness["layer"]>>,
) => {
	const published: Array<WebhookEventPublication> = []
	const sent: Array<string> = []
	const credentials = makeProviderCredentialTestStore()
	const harness = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 4, 2),
		{
			automationHttpNetwork: async () => new Response("", { status: 503 }),
			webhookPublicationCompleted: (publication) => void published.push(publication),
			webhookAutoDrain: true,
			webhookSender: {
				send: (request) =>
					Effect.sync(() => {
						const { data } = JSON.parse(request.body) as {
							readonly data: { readonly type: string; readonly id: string }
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
				yield* body(yield* makeWorld(fetch, harness), { published, sent })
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
				let announced = 0
				// Each round hands over what the round before published. One more than a loop needs to show.
				for (let round = 0; round < 4; round += 1) {
					const next = published.slice(announced)
					announced = published.length
					yield* announce(next)
					yield* Effect.sleep("500 millis")
				}
				const results = (automation: string) =>
					world
						.call<Listed>("GET", `/v1/automations/${automation}/runs`)
						.pipe(Effect.map(({ data }) => data.map(({ result }) => result)))
				expect(yield* results(followUp.id)).toEqual(["Sent"])
				expect(yield* results(observer.id)).toEqual([followUp.id, ""])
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
