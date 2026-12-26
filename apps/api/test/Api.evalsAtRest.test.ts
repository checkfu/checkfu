import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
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
		({ state, rest, wake }) => {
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
				const waiting_reason = `The workspace is ${state}.`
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
					results: [{ run_status: "completed", passed: null, waiting_reason, grades: [] }],
				})
				expect.soft((yield* read(unsent)).body).toMatchObject({
					status: "running",
					completed_at: null,
					summary: { settled: 0, failed: 0 },
					results: [{ run_status: "queued", passed: null, waiting_reason, grades: [] }],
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

	it.live(
		"shows a run as it is stored to a key with sessions:read, and finishes it for one with sessions:write",
		() => {
			const gate = Promise.withResolvers<void>()
			const ran: Array<string> = []
			let asked = 0
			const { layer, closeAll } = makePiDurableTestLayer(
				async (model, context) => {
					const text = extractLastUserText(context)
					ran.push(text)
					if (text === "slow") {
						await gate.promise
					}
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
				const call = <A>(method: string, path: string, body?: unknown, key = TEST_API_KEY) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, authorization: `Bearer ${key}` },
							...(body === undefined ? {} : { body }),
						})
						return {
							status: response.status,
							body: (yield* Effect.promise(() => response.json())) as A,
						}
					})
				const keyWith = (scopes: ReadonlyArray<string>) =>
					Effect.map(
						call<{ readonly secret: string }>("POST", "/v1/api_keys", {
							name: scopes.join(" "),
							workspace_id: DEFAULT_WORKSPACE_ID,
							scopes,
						}),
						({ body }) => body.secret,
					)
				const reader = yield* keyWith(["sessions:read"])
				const writer = yield* keyWith(["sessions:read", "sessions:write"])
				const agent = (yield* call<Created>("POST", "/v1/agents", {
					name: "Diner",
					model: "gpt-4o-mini",
					replies_only: true,
				})).body.id
				const set = (yield* call<Created>("POST", "/v1/eval_sets", {
					name: "Manners",
					cases: ["fast", "slow"].map((id) => ({ id, input: id })),
					graders: [{ type: "rubric", rubric: "Does the reply ask politely?" }],
				})).body.id
				const start = call<EvalRun>("POST", "/v1/eval_runs", { eval_set_id: set, agent_id: agent })
				const read = (id: string, key: string) =>
					call<EvalRun>("GET", `/v1/eval_runs/${id}`, undefined, key)
				const until = (done: () => boolean) =>
					Effect.sleep("20 millis").pipe(Effect.repeat({ times: 250, until: done }))

				// One run has a case that answered and one that still runs; the other's messages were never sent.
				const half = (yield* start).body.id
				yield* until(() => ran.length === 2)
				for (let attempt = 0; attempt < 200; attempt++) {
					if ((yield* read(half, reader)).body.results[0]?.run_status === "completed") {
						break
					}
					yield* Effect.sleep("20 millis")
				}
				cut = true
				expect((yield* start).status).toBe(500)
				cut = false
				const stored = Effect.map(
					tenants.forTenant(DEFAULT_WORKSPACE_ID).listEvalRuns(DEFAULT_WORKSPACE_ID, set, {
						limit: 10,
					}),
					(rows) =>
						rows.map(({ id, cases_json, results_json }) => ({ id, cases_json, results_json })),
				)
				const before = yield* stored
				const unsent = before.find(({ id }) => id !== half)?.id ?? "none"
				const askedBefore = asked

				expect.soft((yield* read(half, reader)).body).toMatchObject({
					status: "running",
					results: [
						{
							run_status: "completed",
							passed: null,
							waiting_reason:
								"The case has not been graded yet. It is graded when the last case ends, or when the run is read with sessions:write.",
							grades: [],
						},
						{ run_status: "running", passed: null, grades: [] },
					],
				})
				expect.soft((yield* read(unsent, reader)).body).toMatchObject({
					status: "running",
					completed_at: null,
					results: ["fast", "slow"].map((case_id) => ({
						case_id,
						run_status: "queued",
						waiting_reason:
							"The case has not been sent yet. It is sent when the run is read with sessions:write.",
					})),
				})
				for (const path of [
					`/v1/eval_sets/${set}/runs`,
					`/v1/eval_runs/${unsent}/compare?with=${half}`,
					`/v1/agents/${agent}/instruction_suggestions?eval_set_id=${set}`,
				]) {
					expect.soft((yield* call("GET", path, undefined, reader)).status).toBe(200)
				}
				yield* Effect.sleep("200 millis")
				expect.soft(ran).toHaveLength(2)
				expect.soft([askedBefore, asked]).toEqual([0, 0])
				expect.soft(yield* stored).toEqual(before)

				yield* read(half, writer)
				expect.soft(asked).toBe(1)
				gate.resolve()
				for (const id of [half, unsent]) {
					let run = (yield* read(id, writer)).body
					for (let attempt = 0; attempt < 200 && run.status !== "completed"; attempt++) {
						yield* Effect.sleep("25 millis")
						run = (yield* read(id, writer)).body
					}
					expect.soft(run).toMatchObject({ status: "completed", summary: { passed: 2, failed: 0 } })
					expect.soft((yield* read(id, reader)).body).toEqual(run)
				}
				expect.soft(ran).toHaveLength(4)
				expect.soft(asked).toBe(4)
			}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
		},
		30_000,
	)
})
