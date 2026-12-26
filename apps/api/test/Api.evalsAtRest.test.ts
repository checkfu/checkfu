import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"

interface Created {
	readonly id: string
}
interface EvalRun {
	readonly id: string
	readonly status: string
	readonly completed_at: string | null
	readonly summary: { readonly settled: number; readonly passed: number; readonly failed: number }
	readonly results: ReadonlyArray<{
		readonly session_id: string
		readonly run_status: string | null
		readonly passed: boolean | null
		readonly grades: ReadonlyArray<unknown>
	}>
}

describe("Eval runs in a workspace that starts no work", () => {
	it.live.each([
		{
			state: "paused",
			rest: ["", { admission: { new_work: "paused" } }],
			wake: ["", { admission: { new_work: "allowed" } }],
		},
		{ state: "archived", rest: ["/archive", undefined], wake: ["/restore", undefined] },
	] as const)(
		"a read of a run in a $state workspace asks, sends and stores nothing, and the run finishes afterwards",
		({ rest, wake }) => {
			const gate = Promise.withResolvers<void>()
			const ran: Array<string> = []
			let asked = 0
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model, context) => {
					ran.push(extractLastUserText(context))
					await gate.promise
					return makeAssistantReply(model, null, "yes", 1, 1)
				},
				{
					systemOneNetwork: async () => {
						asked += 1
						return Response.json({
							answers: { answer: { type: "noul", noul: 0.9 } },
							usage: { input_tokens: 9 },
						})
					},
					env: {
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
						TYPESAFE_API_KEY: "eval-fixture",
					},
				},
			)
			return Effect.gen(function* () {
				const tenants = yield* TenantClient
				let cut = false
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (workspace) => {
							const client = tenants.forTenant(workspace)
							return {
								...client,
								createEvalRun: (input, key) =>
									Effect.tap(client.createEvalRun(input, key), () =>
										cut ? Effect.die(new Error("The Worker was stopped")) : Effect.void,
									),
							}
						},
					}),
				)
				const request = <A>(
					method: string,
					path: string,
					body?: unknown,
					headers: Readonly<Record<string, string>> = {},
				) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, ...headers },
							...(body === undefined ? {} : { body }),
						})
						return {
							status: response.status,
							body: (yield* Effect.promise(() => response.json())) as A,
						}
					})
				const workspace = (yield* request<Created>("POST", "/v1/workspaces", { name: "Evals" }))
					.body.id
				const call = <A>(method: string, path: string, body?: unknown) =>
					request<A>(method, path, body, { "x-checkfu-workspace": workspace })
				const move = ([action, body]: typeof rest | typeof wake) =>
					Effect.gen(function* () {
						const moved = yield* request("POST", `/v1/workspaces/${workspace}${action}`, body)
						expect(moved.status).toBe(200)
					})
				const agent = (yield* call<Created>("POST", "/v1/agents", {
					name: "Diner",
					model: "gpt-4o-mini",
					replies_only: true,
				})).body.id
				const set = (yield* call<Created>("POST", "/v1/eval_sets", {
					name: "Manners",
					cases: [{ id: "a", input: "a" }],
					graders: [{ type: "rubric", rubric: "Does the reply ask politely?" }],
				})).body.id
				const start = call<EvalRun>("POST", "/v1/eval_runs", { eval_set_id: set, agent_id: agent })
				const runs = call<{ readonly data: ReadonlyArray<EvalRun> }>(
					"GET",
					`/v1/eval_sets/${set}/runs`,
				)
				const read = (id: string) => call<EvalRun>("GET", `/v1/eval_runs/${id}`)

				// One run's case answers while the workspace rests; the other's message was never sent.
				const answering = (yield* start).body
				for (let attempt = 0; attempt < 200 && ran.length === 0; attempt++) {
					yield* Effect.sleep("20 millis")
				}
				cut = true
				expect((yield* start).status).toBe(500)
				cut = false
				yield* move(rest)
				const stored = Effect.map(
					tenants.forTenant(workspace).listEvalRuns(workspace, set, { limit: 10 }),
					(rows) =>
						rows.map(({ id, cases_json, results_json }) => ({ id, cases_json, results_json })),
				)
				const before = yield* stored
				const unsent = before.find(({ id }) => id !== answering.id)?.id ?? "none"
				gate.resolve()
				const session = `/v1/sessions/${answering.results[0]?.session_id}`
				for (let attempt = 0; attempt < 200; attempt++) {
					if (
						(yield* call<{ readonly status: string }>("GET", session)).body.status !== "running"
					) {
						break
					}
					yield* Effect.sleep("20 millis")
				}
				yield* Effect.sleep("200 millis")

				expect.soft((yield* read(answering.id)).body).toMatchObject({
					status: "running",
					completed_at: null,
					results: [{ run_status: "completed", passed: null, grades: [] }],
				})
				expect.soft((yield* read(unsent)).body).toMatchObject({
					status: "running",
					completed_at: null,
					summary: { settled: 0, failed: 0 },
					results: [{ run_status: "queued", passed: null, grades: [] }],
				})
				expect
					.soft((yield* call("GET", `/v1/eval_runs/${unsent}/compare?with=${answering.id}`)).body)
					.toMatchObject({
						better: "undecided",
						cases: [{ base_passed: null, other_passed: null }],
					})
				expect
					.soft((yield* runs).body.data.map(({ status }) => status))
					.toEqual(["running", "running"])
				expect
					.soft(
						(yield* call("GET", `/v1/agents/${agent}/instruction_suggestions?eval_set_id=${set}`))
							.body,
					)
					.toMatchObject({ baseline: { eval_run_id: unsent, status: "running" } })
				expect.soft(asked).toBe(0)
				expect.soft(ran).toEqual(["a"])
				expect.soft(yield* stored).toEqual(before)

				yield* move(wake)
				for (const id of [answering.id, unsent]) {
					let run = (yield* read(id)).body
					for (let attempt = 0; attempt < 200 && run.status !== "completed"; attempt++) {
						yield* Effect.sleep("25 millis")
						run = (yield* read(id)).body
					}
					expect.soft(run).toMatchObject({ status: "completed", summary: { passed: 1, failed: 0 } })
				}
				expect.soft(ran).toEqual(["a", "a"])
				expect.soft(asked).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
		},
		30_000,
	)
})
