import { SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { TenantUsageStore } from "../src/Tenant/TenantDataStores.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Named {
	readonly id: string
}
interface Run {
	readonly turn: number
	readonly status: string
	readonly actor: string | null
}
interface Usage {
	readonly totals: { readonly requests: number }
	readonly groups: ReadonlyArray<{ readonly key: string | null; readonly requests: number }>
}

it("counts what a subagent used for the person whose turn gave it the message, in usage only", async () => {
	let onParentTurn = (_prompt: string): Promise<void> => Promise.resolve()
	const { layer, closeAll, tenantClient } = makePiDurableTestLayer(
		async (model, context) => {
			await onParentTurn(extractLastUserText(context))
			return makeAssistantReply(model, null, "Done", 10, 5)
		},
		{ metered: true },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const runner = yield* SessionRunner
				const call = <A>(method: "GET" | "POST", path: string, body?: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						const text = yield* Effect.promise(() => response.text())
						expect(response.ok, text).toBe(true)
						return JSON.parse(text) as A
					})
				const agent = yield* call<Named>("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: {},
				})
				const { id: parent } = yield* call<Named>("POST", "/v1/sessions", { agent: agent.id })
				const run = Effect.runPromiseWith(
					yield* Effect.context<Effect.Services<ReturnType<typeof sessionSubagent>>>(),
				)
				let child = ""
				let turn = 0
				onParentTurn = async (prompt) => {
					if (!prompt.startsWith("Delegate")) {
						return
					}
					turn += 1
					const request =
						child === ""
							? { op: "start", task: "Weigh it." }
							: { op: "message", subagent_id: child, text: "Weigh it again." }
					const reply = await run(sessionSubagent(parent, turn, 0, JSON.stringify(request)))
					expect(reply.is_error, reply.text).toBe(false)
					child = reply.subagent_session_id ?? child
				}
				const settled = (session: string, count: number) =>
					call<{ readonly data: ReadonlyArray<Run> }>(
						"GET",
						`/v1/sessions/${session}/runs?order=asc`,
					).pipe(
						Effect.map(({ data }) => data),
						Effect.repeat({
							until: (runs) =>
								runs.length === count && runs.every(({ status }) => status === "completed"),
							schedule: Schedule.spaced("20 millis"),
							times: 300,
						}),
					)
				const ask = (session: string, text: string, actor?: string) =>
					call("POST", `/v1/sessions/${session}/events`, {
						events: [
							{
								type: "user.message",
								content: [{ type: "text", text }],
								...(actor === undefined ? {} : { actor }),
							},
						],
					})

				yield* ask(parent, "Delegate the weighing.", "alice")
				yield* settled(parent, 1)
				yield* settled(child, 1)
				yield* ask(parent, "Delegate it once more.", "bob")
				yield* settled(parent, 2)
				yield* settled(child, 2)
				yield* ask(child, "And in pounds?", "carol")
				yield* settled(child, 3)
				// As an API from before this field sends a task.
				yield* runner.sendUserMessage({
					session_id: SessionId.make(child),
					workspace_id: WorkspaceId.make("ws_default"),
					text: "Weigh the box.",
				})
				const runs = yield* settled(child, 4)

				const usage = yield* call<Usage>("GET", "/v1/usage?group_by=actor").pipe(
					Effect.repeat({
						until: ({ totals }) => totals.requests === 6,
						schedule: Schedule.spaced("20 millis"),
						times: 300,
					}),
				)
				expect(
					Object.fromEntries(usage.groups.map(({ key, requests }) => [key, requests])),
				).toEqual({ alice: 2, bob: 2, carol: 1, null: 1 })
				const alice = yield* call<Usage>("GET", "/v1/usage?actor=alice")
				expect(alice.totals.requests).toBe(2)

				// A run still names who wrote its message, and nothing shows who the task was counted for.
				expect(runs.map(({ actor }) => actor)).toEqual([null, null, "carol", null])
				const events = JSON.stringify(yield* call("GET", `/v1/sessions/${child}/events?limit=100`))
				expect(events).toContain("Weigh it again.")
				expect(events).not.toMatch(/alice|bob|started_for/u)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.merge(layer, TenantUsageStore.pipe(Layer.provide(tenantClient.layer))),
				),
			),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
