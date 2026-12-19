import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const BLANKS = ["   ", "\t", ""]

type Body = Readonly<Record<string, string | number | ReadonlyRecord>>
interface ReadonlyRecord {
	readonly [key: string]: never
}

describe("Names and titles", () => {
	it("refuse a name or title of nothing but white space on every create and update", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 4, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const post = (path: string, body: Body) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							const answer = (yield* Effect.promise(() => res.json())) as {
								readonly error?: { readonly message: string }
							}
							return [res.status, answer.error?.message.split("\n")[0]] as const
						})
					const cases: ReadonlyArray<readonly [string, string, (blank: string) => Body]> = [
						["/v1/agents", "Agent name", (name) => ({ name, model: "fake/fake-1" })],
						["/v1/agents/agent_missing", "Agent name", (name) => ({ version: 1, name })],
						["/v1/environments", "Environment name", (name) => ({ name })],
						["/v1/environments/env_missing", "Environment name", (name) => ({ name })],
						["/v1/memory_stores", "Memory store name", (name) => ({ name })],
						["/v1/memory_stores/memstore_missing", "Memory store name", (name) => ({ name })],
						["/v1/automations", "Automation name", (name) => ({ name, start: "a", nodes: {} })],
						["/v1/automations/auto_missing", "Automation name", (name) => ({ name })],
						["/v1/workspaces", "Workspace name", (name) => ({ name })],
						["/v1/workspaces/ws_missing", "Workspace name", (name) => ({ name })],
						["/v1/api_keys", "API key name", (name) => ({ name })],
						["/v1/budgets/budget_missing", "Budget name", (name) => ({ name })],
						[
							"/v1/budgets",
							"Budget name",
							(name) => ({
								name,
								metric: "total_spend_micro_usd",
								window_kind: "lifetime",
								hard_limit: 1,
							}),
						],
						["/v1/sessions", "Session title", (title) => ({ agent: "agent_x", title })],
						[`/v1/sessions/${session.id}`, "Session title", (title) => ({ title })],
					]
					for (const [path, label, body] of cases) {
						for (const blank of BLANKS) {
							expect([path, JSON.stringify(blank), ...(yield* post(path, body(blank)))]).toEqual([
								path,
								JSON.stringify(blank),
								400,
								blank === "" && !label.startsWith("Session")
									? expect.any(String)
									: `${label} must not be blank.`,
							])
						}
					}
					const titled = yield* post(`/v1/sessions/${session.id}`, { title: " Kept " })
					expect(titled[0]).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
