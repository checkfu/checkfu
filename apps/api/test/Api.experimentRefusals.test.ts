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

interface Arm {
	readonly runs: number
	readonly completion_95: { readonly low: number; readonly high: number } | null
	readonly failure_95: { readonly low: number; readonly high: number } | null
}
interface Answer {
	readonly id: string
	readonly version: number
	readonly confirmation: string
	readonly candidate: Arm
	readonly baseline: Arm
	readonly error?: { readonly message: string }
}

it("says what stands in the way of a change to an experiment", { timeout: 30_000 }, async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async () => ({
								status: response.status,
								body: (await response.json()) as Answer,
							})),
					)
				const { body: agent } = yield* call("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
				})
				const path = `/v1/agents/${agent.id}`
				const url = `${path}/experiment`
				const draft = (name: string) => call("POST", path, { target: "draft", name })
				const plan = call("POST", url, { type: "plan", share: 99 })
				const change = (type: string) =>
					Effect.gen(function* () {
						const { body } = yield* call("GET", url)
						const answer = yield* call("POST", url, { type, confirmation: body.confirmation })
						return answer.status === 200
							? "ok"
							: `${answer.status} ${answer.body.error?.message ?? ""}`
					})

				expect((yield* plan).body.error?.message).toBe(
					'Save the change to try as a draft first: update the agent with target "draft".',
				)
				yield* draft("Second")
				expect((yield* plan).status).toBe(200)
				expect((yield* plan).body.error?.message).toBe(
					"The agent already has a planned experiment. Apply or discard it first.",
				)
				expect(yield* change("promote")).toBe(
					"409 Apply the planned experiment before you promote it.",
				)
				expect(yield* change("apply")).toBe("ok")
				expect(yield* change("apply")).toBe("409 This experiment is already running.")
				yield* draft("Third")
				expect((yield* plan).body.error?.message).toBe(
					"The agent already has a running experiment. Promote or discard it first.",
				)
				expect(yield* change("undo")).toBe("409 Only a promoted experiment can be undone.")
				expect((yield* call("POST", path, { name: "Fourth" })).body.error?.message).toBe(
					"The agent has a running experiment. Promote or discard it first.",
				)

				const { body: environment } = yield* call("POST", "/v1/environments", { name: "Env" })
				const sessions = yield* SessionClient
				for (let i = 0; i < 6; i++) {
					const { body } = yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }],
					})
					yield* waitForSession(
						fetch,
						body.id,
						({ status, turn }) => status === "idle" && turn === 1,
					)
					yield* sessions.forSession(body.id).flushTenantOutbox()
				}
				const { body: results } = yield* call("GET", url)
				const arms = [results.baseline, results.candidate].filter(({ runs }) => runs > 0)
				expect(arms.reduce((sum, { runs }) => sum + runs, 0)).toBe(6)
				for (const { failure_95, completion_95 } of arms) {
					expect([failure_95?.low, completion_95?.high]).toEqual([0, 1])
				}

				expect(yield* change("promote")).toBe("ok")
				expect(yield* change("promote")).toBe("409 This experiment is already promoted.")
				expect((yield* call("POST", `${path}/publish`, { version: 2 })).status).toBe(200)
				expect(yield* change("undo")).toBe(
					"409 Version 3 was published after the candidate. Roll back to version 1 instead.",
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
