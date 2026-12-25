import { AUTOMATION_PLATFORM_EVENTS } from "@checkfu/sdk/AutomationTriggers"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { expect, it } from "@effect/vitest"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { McpEventRunner } from "../src/Incoming/McpEventRunner.ts"
import {
	automationDrivers,
	SessionPlatformEvents,
	withRuntimeDrivers,
} from "../src/RuntimeDrivers.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>
interface Listed {
	readonly data: ReadonlyArray<{ readonly status: string; readonly result?: string }>
}

let keys = 0

const makeWorld = (apiFetch: ApiFetch) =>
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
		return { apiFetch, call, automation, session, runOf, artifact, memoryStore, file }
	})
type World = Effect.Success<ReturnType<typeof makeWorld>>

const idOf = ({ id }: { readonly id: string }) => id

/** What a caller of the API does to cause each event. Answers the resource the event is about. */
const causes: Record<
	(typeof AUTOMATION_PLATFORM_EVENTS)[number],
	(world: World) => Effect.Effect<string, never, RuntimeContext>
> = {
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

it.for(AUTOMATION_PLATFORM_EVENTS)(
	"starts one run of an Automation that waits for %s",
	{ timeout: 30_000 },
	async (event) => {
		const published: Array<WebhookEventPublication> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done.", 4, 2),
			{
				automationHttpNetwork: async () => new Response("", { status: 503 }),
				webhookPublicationCompleted: (publication) => void published.push(publication),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const world = yield* makeWorld(fetch)
					const observer = yield* world.automation(
						"Observer",
						{
							first: { type: "end", result: "{{trigger.body.type}} {{trigger.body.resource.id}}" },
						},
						[{ event }],
					)
					const cause = causes[event]
					expect(cause, `Nothing a caller does sends ${event}`).toBeDefined()
					const resource = yield* cause(world)
					if (event.startsWith("session.")) {
						// The API Worker hands a session's published events to this same service.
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
					}
					const runs = world
						.call<Listed>("GET", `/v1/automations/${observer.id}/runs`)
						.pipe(Effect.map(({ data }) => data.map(({ status, result }) => ({ status, result }))))
					const once = [{ status: "succeeded", result: `${event} ${resource}` }]
					yield* runs.pipe(
						Effect.repeat({
							until: (listed) => listed.length > 0 && listed.every((r) => r.status === "succeeded"),
							schedule: Schedule.spaced("50 millis"),
							times: 100,
						}),
					)
					yield* Effect.sleep("200 millis")
					expect(yield* runs).toEqual(once)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
