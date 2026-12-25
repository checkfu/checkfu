import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Suggestions {
	readonly type: string
	readonly agent_id: string
	readonly set: null | {
		readonly name: string
		readonly cases: ReadonlyArray<{
			readonly id: string
			readonly input: string
			readonly expected?: string
		}>
		readonly graders: ReadonlyArray<{ readonly type: string }>
	}
	readonly sources: ReadonlyArray<{
		readonly case_id: string
		readonly type: string
		readonly error_type?: string | null
		readonly runs?: number
		readonly session_id: string
		readonly turn: number
	}>
}

it.live(
	"suggests eval cases from an agent's failed runs and the common shapes of its completed ones, ready to create as a set",
	() => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			if (text.includes("refund")) {
				throw new Error("The provider is down.")
			}
			return makeAssistantReply(model, null, `Answer: ${text.length}`, 10, 2)
		})
		return Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const call = <A>(method: string, path: string, body?: unknown) =>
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
			const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
				name: "Env",
			})
			const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
				name: "Desk",
				model: "gpt-4o-mini",
			})
			const empty = yield* call<Suggestions>("GET", `/v1/agents/${agent.body.id}/eval_suggestions`)
			expect(empty.status).toBe(200)
			expect(empty.body).toMatchObject({ set: null, sources: [] })

			const turns = new Map<string, number>()
			const say = (sessionId: string, text: string) =>
				Effect.gen(function* () {
					const turn = (turns.get(sessionId) ?? 0) + 1
					turns.set(sessionId, turn)
					yield* call("POST", `/v1/sessions/${sessionId}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text }] }],
					})
					yield* waitForSession(
						apiFetch,
						sessionId,
						(current) => current.status === "idle" && current.turn === turn,
						`turn ${turn} of ${sessionId} did not settle`,
					)
					yield* (yield* SessionClient).forSession(sessionId).flushTenantOutbox()
				})
			const session = yield* call<{ readonly id: string }>("POST", "/v1/sessions", {
				agent: agent.body.id,
				environment_id: environment.body.id,
			})
			const desk = session.body.id
			yield* say(desk, "Where is order 12?")
			yield* say(desk, "Where is order 345?")
			yield* say(desk, "Where is order 6789?")
			yield* say(desk, "What are your hours?")
			yield* say(desk, "I want a refund for order 12")
			yield* say(desk, "I want a refund for order 12")

			const suggested = yield* call<Suggestions>(
				"GET",
				`/v1/agents/${agent.body.id}/eval_suggestions`,
			)
			expect(suggested.status).toBe(200)
			expect(suggested.body.set?.graders).toEqual([expect.objectContaining({ type: "rubric" })])
			expect(suggested.body.set?.cases).toEqual([
				{ id: "failed-1", input: "I want a refund for order 12" },
				{ id: "common-2", input: "Where is order 6789?", expected: "Answer: 20" },
				{ id: "common-3", input: "What are your hours?", expected: "Answer: 20" },
			])
			expect(suggested.body.sources).toEqual([
				{
					case_id: "failed-1",
					type: "failed",
					error_type: expect.any(String),
					session_id: desk,
					turn: 6,
				},
				{ case_id: "common-2", type: "common", runs: 3, session_id: desk, turn: 3 },
				{ case_id: "common-3", type: "common", runs: 1, session_id: desk, turn: 4 },
			])

			const created = yield* call<{ readonly id: string; readonly version: number }>(
				"POST",
				"/v1/eval_sets",
				suggested.body.set,
			)
			expect(created.status).toBe(201)

			// Running the suggested cases feeds none of the eval's own case sessions back as suggestions.
			const tried = yield* call<{ readonly id: string }>("POST", "/v1/eval_sets", {
				...suggested.body.set,
				name: "Tried cases",
				cases: suggested.body.set?.cases.map((one) => ({ ...one, expected: "any" })),
				graders: [{ type: "exact_match" }],
			})
			expect(tried.status).toBe(201)
			const run = yield* call<{ readonly id: string }>("POST", "/v1/eval_runs", {
				eval_set_id: tried.body.id,
				agent_id: agent.body.id,
			})
			expect(run.status).toBe(201)
			let settled: ReadonlyArray<{ readonly session_id: string | null }> = []
			for (let attempt = 0; attempt < 400 && settled.length === 0; attempt++) {
				const read = yield* call<{
					readonly status: string
					readonly results: ReadonlyArray<{ readonly session_id: string | null }>
				}>("GET", `/v1/eval_runs/${run.body.id}`)
				if (read.body.status === "completed") {
					settled = read.body.results
				} else {
					yield* Effect.sleep("25 millis")
				}
			}
			expect(settled).toHaveLength(3)
			for (const { session_id } of settled) {
				if (session_id !== null) {
					yield* (yield* SessionClient).forSession(session_id).flushTenantOutbox()
				}
			}
			const again = yield* call<Suggestions>("GET", `/v1/agents/${agent.body.id}/eval_suggestions`)
			expect(again.body.set?.cases).toEqual(suggested.body.set?.cases)
			expect(again.body.sources).toEqual(suggested.body.sources)

			const missing = yield* call<{ readonly error: { readonly message: string } }>(
				"GET",
				"/v1/agents/agent_missing/eval_suggestions",
			)
			expect(missing.status).toBe(404)
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
)
