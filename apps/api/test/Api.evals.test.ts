import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { MAX_EVAL_SET_BYTES } from "@checkfu/sdk/Limits"
import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { WorkflowCode } from "@checkfu/domain/Automation"
import { AgentId, DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const call = <A>(
	apiFetch: ApiFetch,
	method: "GET" | "POST" | "DELETE",
	path: string,
	body?: unknown,
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: AUTH_HEADERS,
			...(body === undefined ? {} : { body }),
		})
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

interface EvalRun {
	readonly id: string
	readonly status: string
	readonly agent_version: number
	readonly system: string | null
	readonly summary: {
		readonly cases: number
		readonly settled: number
		readonly passed: number
		readonly failed: number
		readonly pass_rate: number | null
		readonly input_tokens: number
		readonly cost_micro_usd: number
		readonly unpriced_requests: number
		readonly p50_latency_ms: number | null
	}
	readonly results: ReadonlyArray<{
		readonly case_id: string
		readonly session_id: string | null
		readonly passed: boolean | null
		readonly grades: ReadonlyArray<{ readonly type: string; readonly passed: boolean }>
		readonly text: string | null
		readonly cost_micro_usd: number | null
		readonly unpriced_requests: number
	}>
}

const settledRun = (apiFetch: ApiFetch, id: string) =>
	Effect.gen(function* () {
		for (let attempt = 0; attempt < 200; attempt++) {
			const run = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${id}`)
			if (run.body.status === "completed") {
				return run.body
			}
			yield* Effect.sleep("25 millis")
		}
		return yield* Effect.die(new Error(`Eval run ${id} did not settle.`))
	})

// The careful version adds every sum right; the first one gets the odd ones wrong.
const addingModel = (system: string, prompt: string): string => {
	const n = Number(/What is (\d+) plus \1\?/.exec(prompt)?.[1] ?? "0")
	return system.includes("Add carefully.") || n % 2 === 0 ? `${n + n}` : `${n + n + 1}`
}

describe("Eval set updates", () => {
	const cases = [{ id: "a", input: "First" }]
	const graders = [{ type: "contains" }]
	const largeCases = Array.from({ length: 64 }, (_, i) => ({
		id: String(i),
		input: "é".repeat(8170),
	}))
	const code = (spaces: number) => [{ type: "code", script: "return true" + " ".repeat(spaces) }]
	const bytes = (padding: number) =>
		new TextEncoder().encode(JSON.stringify([largeCases, code(padding)])).length
	const room = MAX_EVAL_SET_BYTES - bytes(0)
	const oversized = code(room + 1)

	it.each([
		{
			label: "cases",
			first: { cases: [{ id: "b", input: "Second" }] },
			second: { graders: [{ type: "exact_match" }] },
			status: 200,
		},
		{
			label: "graders",
			first: { graders: [{ type: "exact_match" }] },
			second: { cases: [{ id: "b", input: "Second" }] },
			status: 200,
		},
		{
			label: "cases that exceed the merged limit",
			first: { cases: largeCases },
			second: { graders: oversized },
			status: 400,
		},
	] as const)(
		"merges against the current set after a concurrent edit to $label",
		async ({ first, second, status }) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "unused", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const tenants = yield* TenantClient
						const entered = yield* Deferred.make<void>()
						const resume = yield* Deferred.make<void>()
						const { fetch } = yield* makeApiHandler.pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (workspace) => {
									const tenant = tenants.forTenant(workspace)
									return {
										...tenant,
										getEvalSet: (...args) =>
											Effect.gen(function* () {
												const row = yield* tenant.getEvalSet(...args)
												if (yield* Deferred.succeed(entered, undefined)) {
													yield* Deferred.await(resume)
												}
												return row
											}),
									}
								},
							}),
						)
						const initial = { name: "Original", cases, graders }
						const created = yield* call<{ id: string }>(fetch, "POST", "/v1/eval_sets", initial)
						const path = "/v1/eval_sets/" + created.body.id
						const pending = yield* Effect.forkChild(call(fetch, "POST", path, second))
						const edit = { name: "Renamed", ...first }
						yield* Effect.gen(function* () {
							yield* Deferred.await(entered).pipe(Effect.timeout("3 seconds"), Effect.orDie)
							expect((yield* call(fetch, "POST", path, edit)).status).toBe(200)
						}).pipe(Effect.ensuring(Deferred.succeed(resume, undefined)))
						expect((yield* Fiber.join(pending)).status).toBe(status)
						const head = yield* call(fetch, "GET", path)
						const v2 = { ...initial, ...edit, version: 2 }
						expect(head.body).toMatchObject(status === 400 ? v2 : { ...v2, ...second, version: 3 })
						expect((yield* call(fetch, "GET", path + "?version=1")).body).toMatchObject({
							cases,
							graders,
							version: 1,
						})
						expect((yield* call(fetch, "GET", path + "?version=2")).body).toMatchObject(v2)
						expect((yield* call(fetch, "GET", path + "?version=3")).status).toBe(
							status === 400 ? 404 : 200,
						)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it("enforces the combined UTF-8 limit on either partial update before changing the name or version", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					expect(bytes(room)).toBe(MAX_EVAL_SET_BYTES)
					expect(
						(yield* call(fetch, "POST", "/v1/eval_sets", {
							name: "Too big",
							cases: largeCases,
							graders: oversized,
						})).status,
					).toBe(400)
					for (const [initial, patch] of [
						[{ cases: largeCases, graders }, { graders: oversized }],
						[{ cases, graders: oversized }, { cases: largeCases }],
					] as const) {
						const created = yield* call<{ id: string }>(fetch, "POST", "/v1/eval_sets", {
							name: "Original",
							...initial,
						})
						expect(created.status).toBe(201)
						const path = "/v1/eval_sets/" + created.body.id
						expect((yield* call(fetch, "POST", path, { name: "Changed", ...patch })).status).toBe(
							400,
						)
						expect((yield* call(fetch, "GET", path)).body).toEqual(created.body)
						expect((yield* call(fetch, "GET", path + "?version=2")).status).toBe(404)
						const valid = yield* call(fetch, "POST", path, {
							cases: largeCases,
							graders: code(room),
						})
						expect(valid.status).toBe(200)
						expect(valid.body).toMatchObject({ version: 2, name: "Original" })
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Evals", () => {
	it("completes on the last case's idle before anyone reads the eval", async () => {
		const gate = Promise.withResolvers<void>()
		const { layer, closeAll, sessionClient } = makePiDurableTestLayer(async (model, context) => {
			if (extractLastUserText(context).includes("slow")) {
				await gate.promise
			}
			return makeAssistantReply(model, null, "yes", 10, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Answer",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Waiting",
						cases: ["fast", "slow"].map((id) => ({ id, input: id, expected: "yes" })),
						graders: [{ type: "exact_match" }],
					})
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					expect(run.body.status).toBe("running")
					gate.resolve()
					const read = tenant.getEvalRun(DEFAULT_WORKSPACE_ID, run.body.id)
					let row = yield* read
					for (let i = 0; i < 100 && row?.completed_at === null; i++) {
						yield* Effect.sleep("20 millis")
						for (const result of run.body.results) {
							if (result.session_id !== null) {
								yield* sessionClient.controllerFor(result.session_id).flushTenantOutbox()
							}
						}
						row = yield* read
					}
					const listed = yield* call<{ readonly data: ReadonlyArray<EvalRun> }>(
						apiFetch,
						"GET",
						`/v1/eval_sets/${set.body.id}/runs?limit=1`,
					)
					expect(listed.body.data).toMatchObject([
						{ id: run.body.id, status: "completed", summary: { passed: 2 } },
					])
					const times = yield* Effect.forEach(run.body.results, (result) =>
						Effect.gen(function* () {
							const runs = yield* call<{
								readonly data: ReadonlyArray<{ readonly completed_at: string }>
							}>(apiFetch, "GET", `/v1/sessions/${result.session_id}/runs`)
							return Date.parse(runs.body.data[0]?.completed_at ?? "")
						}),
					)
					expect(row?.completed_at).toBe(Math.max(...times))
					expect(listed.body.data[0]).toMatchObject({
						completed_at: DateTime.formatIso(DateTime.makeUnsafe(Math.max(...times))),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			gate.resolve()
			await closeAll()
		}
	})
	it("deletes a set with its versions and results, and still knows its cases' sessions", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "a private reply", 10, 1)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Answer",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Copied",
						cases: [{ id: "one", input: "a private message", expected: "yes" }],
						graders: [{ type: "exact_match" }],
					})
					const path = `/v1/eval_sets/${set.body.id}`
					yield* call(apiFetch, "POST", path, { graders: [{ type: "contains" }] })
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					yield* settledRun(apiFetch, run.body.id)

					expect(yield* call(apiFetch, "DELETE", path)).toEqual({
						status: 200,
						body: { id: set.body.id, type: "eval_set_deleted" },
					})
					for (const gone of [path, `${path}/runs`, `/v1/eval_runs/${run.body.id}`]) {
						expect((yield* call(apiFetch, "GET", gone)).status, gone).toBe(404)
					}
					expect((yield* call(apiFetch, "DELETE", path)).status).toBe(404)
					const suggested = yield* call<{ readonly set: unknown }>(
						apiFetch,
						"GET",
						`/v1/agents/${agent.body.id}/eval_suggestions`,
					)
					expect(suggested.body.set).toBeNull()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("runs twenty cases against two agent versions and says which did better and what each cost", async () => {
		const { layer, closeAll, usageStore } = makePiDurableTestLayer((model, context) =>
			Promise.resolve(
				makeAssistantReply(
					model,
					null,
					addingModel(extractSystemText(context), extractLastUserText(context)),
					20,
					3,
				),
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Adder",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const careful = yield* call<{ readonly version: number }>(
						apiFetch,
						"POST",
						`/v1/agents/${agent.body.id}`,
						{ version: 1, system: "Add carefully." },
					)
					expect(careful.body.version).toBe(2)

					const cases = Array.from({ length: 20 }, (_, i) => ({
						id: `sum-${i + 1}`,
						input: `What is ${i + 1} plus ${i + 1}?`,
						expected: `${2 * (i + 1)}`,
					}))
					const set = yield* call<{ readonly id: string; readonly version: number }>(
						apiFetch,
						"POST",
						"/v1/eval_sets",
						{ name: "Doubling", cases, graders: [{ type: "exact_match" }] },
					)
					expect(set.status).toBe(201)
					expect(set.body.version).toBe(1)

					const first = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
						agent_version: 1,
					})
					expect(first.status).toBe(201)
					expect(first.body.summary.cases).toBe(20)
					const second = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					expect(second.body.agent_version).toBe(2)

					const one = yield* settledRun(apiFetch, first.body.id)
					const two = yield* settledRun(apiFetch, second.body.id)
					expect(one.summary).toMatchObject({
						cases: 20,
						settled: 20,
						passed: 10,
						failed: 10,
						pass_rate: 0.5,
					})
					expect(two.summary).toMatchObject({
						cases: 20,
						settled: 20,
						passed: 20,
						failed: 0,
						pass_rate: 1,
					})
					expect(one.results.find((result) => result.case_id === "sum-3")).toMatchObject({
						passed: false,
						text: "7",
						grades: [{ type: "exact_match", passed: false }],
					})
					expect(two.summary.input_tokens).toBe(20 * 20)
					expect(two.summary.p50_latency_ms).not.toBeNull()
					// The harness keeps no usage ledger of its own, so each case's model spend is recorded here.
					for (const [index, result] of two.results.entries()) {
						yield* usageStore.service.record({
							id: `req_${index}`,
							workspace_id: DEFAULT_WORKSPACE_ID,
							session_id: SessionId.make(result.session_id ?? ""),
							agent_id: AgentId.make(agent.body.id),
							automation_id: null,
							automation_run_id: null,
							model: "gpt-4o-mini",
							input_tokens: 20,
							output_tokens: 3,
							total_tokens: 23,
							cost_micro_usd: 100 + index,
							occurred_at_ms: yield* Clock.currentTimeMillis,
						})
					}
					yield* usageStore.service.record({
						id: "req_unpriced",
						workspace_id: DEFAULT_WORKSPACE_ID,
						session_id: SessionId.make(two.results[3]?.session_id ?? ""),
						agent_id: AgentId.make(agent.body.id),
						automation_id: null,
						automation_run_id: null,
						model: "unlisted-model",
						input_tokens: 20,
						output_tokens: 3,
						total_tokens: 23,
						cost_micro_usd: 0,
						unpriced: true,
						occurred_at_ms: yield* Clock.currentTimeMillis,
					})
					const costed = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${two.id}`)
					expect(costed.body.results[3]).toMatchObject({
						cost_micro_usd: 103,
						unpriced_requests: 1,
					})
					expect(costed.body.results[4]?.unpriced_requests).toBe(0)
					expect(costed.body.summary).toMatchObject({
						cost_micro_usd: 20 * 100 + (19 * 20) / 2,
						unpriced_requests: 1,
					})
					expect(one.summary.cost_micro_usd).toBe(0)

					const caseSession = two.results[0]?.session_id
					const session = yield* call<{ readonly metadata: Record<string, string> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${caseSession}`,
					)
					expect(session.body.metadata).toEqual({ eval_run_id: two.id, eval_case_id: "sum-1" })

					const compared = yield* call<{
						readonly better: string
						readonly cases: ReadonlyArray<{
							readonly case_id: string
							readonly base_passed: boolean | null
							readonly other_passed: boolean | null
						}>
					}>(apiFetch, "GET", `/v1/eval_runs/${one.id}/compare?with=${two.id}`)
					expect(compared.status).toBe(200)
					expect(compared.body.better).toBe("other")
					expect(compared.body.cases).toHaveLength(20)
					expect(compared.body.cases.find((row) => row.case_id === "sum-3")).toEqual({
						case_id: "sum-3",
						base_passed: false,
						other_passed: true,
					})

					const listed = yield* call<{
						readonly data: ReadonlyArray<{
							readonly id: string
							readonly agent_version: number
							readonly status: string
							readonly summary: { readonly passed: number; readonly cost_micro_usd: number } | null
						}>
						readonly next_page: string | null
					}>(apiFetch, "GET", `/v1/eval_sets/${set.body.id}/runs?limit=1`)
					expect(listed.status).toBe(200)
					expect(listed.body.data).toMatchObject([
						{
							id: two.id,
							agent_version: 2,
							status: "completed",
							summary: {
								passed: 20,
								cost_micro_usd: 20 * 100 + (19 * 20) / 2,
								unpriced_requests: 1,
							},
						},
					])
					const older = yield* call<typeof listed.body>(
						apiFetch,
						"GET",
						`/v1/eval_sets/${set.body.id}/runs?limit=1&page=${listed.body.next_page ?? ""}`,
					)
					expect(older.body).toMatchObject({
						data: [{ id: one.id, agent_version: 1, summary: { passed: 10 } }],
						next_page: null,
					})
					const badPage = yield* call<unknown>(
						apiFetch,
						"GET",
						`/v1/eval_sets/${set.body.id}/runs?page=evrun_nope`,
					)
					expect(badPage.status).toBe(400)

					const trial = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
						agent_version: 1,
						system: "Add carefully.",
					})
					expect(trial.status).toBe(201)
					expect(trial.body).toMatchObject({ agent_version: 1, system: "Add carefully." })
					expect(one.system).toBeNull()
					const tried = yield* settledRun(apiFetch, trial.body.id)
					expect(tried.summary).toMatchObject({ passed: 20, pass_rate: 1 })
					const agentNow = yield* call<{
						readonly version: number
						readonly system: string | null
					}>(apiFetch, "GET", `/v1/agents/${agent.body.id}`)
					expect(agentNow.body).toMatchObject({ version: 2 })
					const versusTrial = yield* call<{
						readonly better: string
						readonly base: { readonly system: string | null }
						readonly other: { readonly system: string | null }
					}>(apiFetch, "GET", `/v1/eval_runs/${one.id}/compare?with=${trial.body.id}`)
					expect(versusTrial.body).toMatchObject({
						better: "other",
						base: { system: null },
						other: { system: "Add carefully." },
					})
					const newest = yield* call<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly system: string | null }>
					}>(apiFetch, "GET", `/v1/eval_sets/${set.body.id}/runs?limit=2`)
					expect(newest.body.data.map(({ id, system }) => [id, system])).toEqual([
						[trial.body.id, "Add carefully."],
						[two.id, null],
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps each set version, grades JSON replies against a schema, and refuses what it cannot run", async () => {
		const { layer, closeAll } = makePiDurableTestLayer((model, context) =>
			Promise.resolve(
				makeAssistantReply(
					model,
					null,
					extractLastUserText(context).includes("cat") ? '{"kind":"cat"}' : "not json",
					5,
					2,
				),
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Labeler",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const schema = {
						type: "object",
						properties: { kind: { type: "string" } },
						required: ["kind"],
					}
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Labels",
						cases: [{ id: "cat", input: "Label the cat." }],
						graders: [{ type: "json_schema", schema }],
					})
					const renamed = yield* call<{ readonly version: number; readonly name: string }>(
						apiFetch,
						"POST",
						`/v1/eval_sets/${set.body.id}`,
						{ name: "Animal labels" },
					)
					expect(renamed.body).toMatchObject({ version: 1, name: "Animal labels" })
					const grown = yield* call<{ readonly version: number }>(
						apiFetch,
						"POST",
						`/v1/eval_sets/${set.body.id}`,
						{
							cases: [
								{ id: "cat", input: "Label the cat." },
								{ id: "dog", input: "Label the dog." },
							],
						},
					)
					expect(grown.body.version).toBe(2)
					const v1 = yield* call<{ readonly cases: ReadonlyArray<unknown> }>(
						apiFetch,
						"GET",
						`/v1/eval_sets/${set.body.id}?version=1`,
					)
					expect(v1.body.cases).toHaveLength(1)
					const listed = yield* call<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly case_count: number }>
					}>(apiFetch, "GET", "/v1/eval_sets")
					expect(listed.body.data).toEqual([
						expect.objectContaining({ id: set.body.id, case_count: 2 }),
					])

					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					const settled = yield* settledRun(apiFetch, run.body.id)
					expect(settled.results.map((result) => [result.case_id, result.passed])).toEqual([
						["cat", true],
						["dog", false],
					])
					expect(settled.results[1]?.grades).toEqual([
						{ type: "json_schema", passed: false, reason: "The reply is not valid JSON." },
					])

					const unusable = yield* call<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"POST",
						"/v1/eval_sets",
						{
							name: "Broken",
							cases: [{ id: "a", input: "x" }],
							graders: [{ type: "json_schema", schema: { $ref: "#/missing" } }],
						},
					)
					expect(unusable.status).toBe(400)
					const bogus = yield* call<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"POST",
						"/v1/eval_sets",
						{
							name: "Bogus",
							cases: [{ id: "a", input: "x" }],
							graders: [{ type: "json_schema", schema: { type: "bogus" } }],
						},
					)
					expect([bogus.status, bogus.body.error.message]).toEqual([
						400,
						expect.stringContaining(
							'graders[0].schema is not a usable JSON Schema: /type is "bogus"',
						),
					])
					const twice = yield* call(apiFetch, "POST", "/v1/eval_sets", {
						name: "Twice",
						cases: [
							{ id: "a", input: "x" },
							{ id: "a", input: "y" },
						],
						graders: [{ type: "exact_match" }],
					})
					expect(twice.status).toBe(400)
					const missingAgent = yield* call(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: "agent_missing",
					})
					expect(missingAgent.status).toBe(404)
					const missingVersion = yield* call(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
						agent_version: 9,
					})
					expect(missingVersion.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("grades with a rubric the decision model answers and a script, each once, and asks a busy model again", async () => {
		const judged: Array<{ readonly reply: string }> = []
		let busy = 1
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const body = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await request.json(),
			)
			const state = Schema.decodeSync(
				Schema.fromJsonString(Schema.Struct({ reply: Schema.String })),
			)(body.state)
			if (state.reply.includes("busy") && busy > 0) {
				busy -= 1
				return new Response(null, { status: 503 })
			}
			judged.push(state)
			return Response.json({
				answers: { answer: { type: "noul", noul: state.reply.includes("please") ? 0.9 : 0.1 } },
				usage: { input_tokens: 9 },
			})
		}
		const scripts: Array<unknown> = []
		const sandbox = Layer.succeed(WorkflowCode, {
			run: ({ request }) =>
				Effect.sync(() => {
					scripts.push(request.input)
					const reply = String(
						(request.input["trigger"] as { readonly reply?: unknown } | undefined)?.reply,
					)
					return {
						output: reply.length <= 40 ? true : { passed: false, reason: "Too long." },
					}
				}),
		})
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const prompt = extractLastUserText(context)
				return Promise.resolve(
					makeAssistantReply(
						model,
						null,
						prompt.includes("polite")
							? "Pass the salt, please."
							: prompt.includes("busy")
								? "A busy but polite reply, please, that runs on for far too long."
								: "Salt.",
						5,
						2,
					),
				)
			},
			{
				systemOneNetwork: network,
				env: {
					CHECKFU_API_KEY: TEST_API_KEY,
					OPENAI_API_KEY: "sk-openai-test",
					TYPESAFE_API_KEY: "eval-fixture",
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Diner",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Manners",
						cases: [
							{ id: "polite", input: "Ask for the salt, polite." },
							{ id: "curt", input: "Ask for the salt." },
							{ id: "busy", input: "Ask for the salt while busy." },
						],
						graders: [
							{ type: "rubric", rubric: "Does the reply ask politely?" },
							{ type: "code", script: "return trigger.reply.length <= 40" },
						],
					})
					expect(set.status).toBe(201)
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					const [settled, list] = yield* Effect.all(
						[
							settledRun(apiFetch, run.body.id),
							call(apiFetch, "GET", `/v1/eval_sets/${set.body.id}/runs`),
						],
						{ concurrency: 2 },
					)
					expect(list.status).toBe(200)
					expect(
						settled.results.map((result) => [result.case_id, result.passed, result.grades]),
					).toEqual([
						[
							"polite",
							true,
							[
								{ type: "rubric", passed: true, reason: null },
								{ type: "code", passed: true, reason: null },
							],
						],
						[
							"curt",
							false,
							[
								{
									type: "rubric",
									passed: false,
									reason: "The decision model answered no (yes at 0.10).",
								},
								{ type: "code", passed: true, reason: null },
							],
						],
						[
							"busy",
							false,
							[
								{ type: "rubric", passed: true, reason: null },
								{ type: "code", passed: false, reason: "Too long." },
							],
						],
					])
					expect(busy).toBe(0)
					expect(scripts).toContainEqual({
						trigger: {
							input: "Ask for the salt, polite.",
							expected: null,
							reply: "Pass the salt, please.",
						},
						nodes: {},
					})
					const asked = judged.length
					const ran = scripts.length
					yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.body.id}`)
					expect(judged).toHaveLength(asked)
					expect(scripts).toHaveLength(ran)
					expect(asked).toBe(3)
				}).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, sandbox))),
			)
		} finally {
			await closeAll()
		}
	})
})
