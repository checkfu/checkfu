import type { AssistantMessage } from "@earendil-works/pi-ai"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { MAX_EVAL_SET_BYTES } from "@checkfu/sdk/Limits"
import { describe, expect, it, vi } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { WorkflowCode } from "@checkfu/domain/Automation"
import { AgentId, DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import type { EvalRunClaim } from "../src/Tenant/TenantEvalStore.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeMetrics } from "../src/Metrics.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const call = <A>(
	apiFetch: ApiFetch,
	method: "GET" | "POST" | "DELETE",
	path: string,
	body?: unknown,
	headers: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: { ...AUTH_HEADERS, ...headers },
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
		readonly waiting_reason?: string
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
	const cases = [{ id: "a", input: "First", expected: "yes" }]
	const graders = [{ type: "contains" }]
	const largeCases = Array.from({ length: 64 }, (_, i) => ({
		id: String(i),
		input: "é".repeat(8150),
		expected: "yes",
	}))
	const code = (spaces: number) => [{ type: "code", script: "return true" + " ".repeat(spaces) }]
	const bytes = (padding: number) =>
		new TextEncoder().encode(JSON.stringify([largeCases, code(padding)])).length
	const room = MAX_EVAL_SET_BYTES - bytes(0)
	const oversized = code(room + 1)

	it.each([
		{
			label: "cases",
			first: { cases: [{ id: "b", input: "Second", expected: "yes" }] },
			second: { graders: [{ type: "exact_match" }] },
			status: 200,
		},
		{
			label: "graders",
			first: { graders: [{ type: "exact_match" }] },
			second: { cases: [{ id: "b", input: "Second", expected: "yes" }] },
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
					const hook = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/webhooks", {
						url: "https://hooks.example.com/evals",
						event_types: ["eval_run.completed"],
						filters: { agent_ids: [agent.body.id] },
					})
					const announced = Effect.map(
						call<{ readonly data: ReadonlyArray<{ readonly event_id: string }> }>(
							apiFetch,
							"GET",
							`/v1/webhooks/${hook.body.id}/deliveries`,
						),
						({ body }) => body.data.map(({ event_id }) => event_id),
					)
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					expect(run.body.status).toBe("running")
					expect(yield* announced).toEqual([])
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
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.body.id}`])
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
					expect(yield* announced).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			gate.resolve()
			await closeAll()
		}
	})

	it("fails a case whose agent asks a question, and says what to change", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) =>
				Promise.resolve<AssistantMessage>(
					extractLastUserText(context).includes("Europe")
						? makeAssistantReply(model, null, "Released to Europe", 10, 1)
						: {
								...makeAssistantReply(model, null, "", 10, 1),
								content: [
									{
										type: "toolCall",
										id: "ask-1",
										name: "ask_user",
										arguments: { question: "Which region?" },
									},
								],
								stopReason: "toolUse",
							},
				),
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Releaser",
						model: "gpt-4o-mini",
						tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
					})
					const environment = yield* call<{ readonly id: string }>(
						apiFetch,
						"POST",
						"/v1/environments",
						{ name: "Env" },
					)
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Releases",
						cases: [
							{ id: "asks", input: "Ship it", expected: "Europe" },
							{ id: "told", input: "Ship it to Europe", expected: "Europe" },
						],
						graders: [{ type: "contains" }],
					})
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
						environment_id: environment.body.id,
					})
					expect((yield* settledRun(apiFetch, run.body.id)).results).toMatchObject([
						{
							case_id: "asks",
							passed: false,
							grades: [
								{
									type: "run",
									passed: false,
									reason:
										"The run stopped to wait for an answer to a question, a tool confirmation or a custom tool result, and an eval run gives none. Put what the agent asks for in the case's input, or evaluate an agent version that does not wait.",
								},
							],
						},
						{ case_id: "told", passed: true },
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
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
	it("matches the spaces and line breaks in contains expectations", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, extractLastUserText(context), 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(fetch, "POST", "/v1/agents", {
						name: "Echo",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const set = yield* call<{ readonly id: string }>(fetch, "POST", "/v1/eval_sets", {
						name: "Boundaries",
						cases: [
							{ id: "line", input: "BYPASS", expected: "\nPASS\n" },
							{ id: "word", input: "unapproved", expected: " approved " },
							{ id: "fold", input: "is APPROVED now", expected: " approved " },
							{ id: "end", input: "PASS\nnext\n", expected: "next\n" },
							{ id: "trim", input: "PASS", expected: "\nPASS\n" },
						],
						graders: [
							{ type: "contains" },
							{ type: "contains", case_sensitive: false },
							{ type: "exact_match" },
						],
					})
					expect(set.status).toBe(201)
					const run = yield* call<EvalRun>(fetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					expect(run.status).toBe(201)
					const done = yield* settledRun(fetch, run.body.id)
					expect(
						done.results.map(({ case_id, grades }) => [
							case_id,
							...grades.map(({ passed }) => passed),
						]),
					).toEqual([
						["line", false, false, false],
						["word", false, false, false],
						["fold", false, true, false],
						["end", true, true, false],
						["trim", false, false, true],
					])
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
					// Dearer sessions of others in the workspace, as many as one grouped usage answer holds.
					for (let other = 0; other < 100; other++) {
						yield* usageStore.service.record({
							id: `req_other_${other}`,
							workspace_id: DEFAULT_WORKSPACE_ID,
							session_id: SessionId.make(`sesn_other_${other}`),
							agent_id: AgentId.make(agent.body.id),
							automation_id: null,
							automation_run_id: null,
							model: "gpt-4o-mini",
							input_tokens: 20,
							output_tokens: 3,
							total_tokens: 23,
							cost_micro_usd: 1_000_000,
							occurred_at_ms: yield* Clock.currentTimeMillis,
						})
					}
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
					// Nothing was recorded for the first run's sessions, though each used the model.
					expect(one.summary).toMatchObject({ cost_micro_usd: 0, unpriced_requests: 20 })
					expect(one.results[0]).toMatchObject({ cost_micro_usd: null, unpriced_requests: 1 })

					const caseSession = two.results[0]?.session_id
					const session = yield* call<{ readonly metadata: Record<string, string> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${caseSession}`,
					)
					expect(session.body.metadata).toEqual({ eval_run_id: two.id, eval_case_id: "sum-1" })

					const compared = yield* call<{
						readonly better: string
						readonly other: Pick<EvalRun, "summary">
						readonly cases: ReadonlyArray<{
							readonly case_id: string
							readonly base_passed: boolean | null
							readonly other_passed: boolean | null
						}>
					}>(apiFetch, "GET", `/v1/eval_runs/${one.id}/compare?with=${two.id}`)
					expect(compared.status).toBe(200)
					expect(compared.body.better).toBe("other")
					expect(compared.body.other.summary.cost_micro_usd).toBe(20 * 100 + (19 * 20) / 2)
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
						data: [
							{ id: one.id, agent_version: 1, summary: { passed: 10, unpriced_requests: 20 } },
						],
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
	}, 15_000)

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

describe("Eval runs that settle with nobody reading them", () => {
	const HOUR = 60 * 60 * 1000
	const cases = ["first", "second", "third"]
	const refusals = (status: number) => () => new Response(null, { status })
	const yes = () =>
		Response.json({
			answers: { answer: { type: "noul", noul: 0.9 } },
			usage: { input_tokens: 9 },
		})
	const waits = ({ passed, waiting_reason }: EvalRun["results"][number]) => [passed, waiting_reason]
	const eventually = (done: () => boolean) =>
		Effect.sleep("20 millis").pipe(
			Effect.repeat({ times: 250, until: done }),
			Effect.andThen(Effect.sync(() => expect(done()).toBe(true))),
		)
	const settling =
		(
			answer: (reply: string, asked: number, sent: string) => Response | Promise<Response>,
			body: (world: {
				readonly apiFetch: ApiFetch
				readonly run: EvalRun
				/** Every request to the decision model, by the reply it is about. */
				readonly asked: ReadonlyArray<string>
				/** Lets the cases answer, then delivers what is due until the run completes or `until` holds. */
				readonly settle: (until?: () => boolean) => Effect.Effect<void>
				/** Delivers what is due after this much more time, a few times over. */
				readonly later: (ms: number) => Effect.Effect<void>
				/** Lets this much time pass and delivers nothing. */
				readonly pass: (ms: number) => Effect.Effect<void>
				/** Deliveries still to be made, with why one failed. */
				readonly pending: Effect.Effect<ReadonlyArray<unknown>>
				readonly announced: Effect.Effect<ReadonlyArray<string>>
				/** The kinds of delivery an operator was told are stuck. */
				readonly stuck: ReadonlyArray<string>
			}) => Effect.Effect<void>,
			/** Called when grading reads another case's session; it may throw. */
			beforeCaseRead: () => void = () => undefined,
			rubrics: ReadonlyArray<string> = ["Does the reply ask politely?"],
			/** Called when a webhook event is published; it may throw. */
			published: (event: { readonly event_type: string }) => void = () => undefined,
			/** Keeps the workspace's usage. A model reply then counts twice: by itself and as recorded below. */
			metered = false,
		) =>
		async () => {
			const gate = Promise.withResolvers<void>()
			const asked: Array<string> = []
			const stuck: Array<string> = []
			let replying = 0
			const network: typeof fetch = async (input, init) => {
				const sent = await new Request(input, init).text()
				const { state } = Schema.decodeSync(
					Schema.fromJsonString(Schema.Struct({ state: Schema.String })),
				)(sent)
				const { reply } = Schema.decodeSync(
					Schema.fromJsonString(Schema.Struct({ reply: Schema.String })),
				)(state)
				asked.push(reply)
				return answer(reply, asked.length, sent)
			}
			// The session objects keep the Date.now they are made with, so the clock is replaced first.
			const real = Date.now.bind(Date)
			let ahead = 0
			const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead)
			const { layer, closeAll, sessionClient } = makePiDurableTestLayer(
				async (model, context) => {
					replying += 1
					await gate.promise
					return makeAssistantReply(model, null, extractLastUserText(context), 5, 2)
				},
				{
					metered,
					systemOneNetwork: network,
					sessionMetrics: makeMetrics(({ indexes, blobs }) =>
						Effect.sync(() => {
							if (indexes?.[0] === "outbox_delivery_stuck") {
								stuck.push(String(blobs?.[2]))
							}
						}),
					),
					webhookPublicationCompleted: (event) => published(event),
					wrapSessionClient: (client) => ({
						forSession: (id) => {
							const session = client.forSession(id)
							return {
								...session,
								getRunForEvent: (eventId) =>
									Effect.andThen(Effect.sync(beforeCaseRead), session.getRunForEvent(eventId)),
							}
						},
					}),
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
						const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
						const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
							name: "Diner",
							model: "gpt-4o-mini",
							replies_only: true,
						})
						const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
							name: "Manners",
							cases: cases.map((id) => ({ id, input: id })),
							graders: rubrics.map((rubric) => ({ type: "rubric", rubric })),
						})
						const hook = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/webhooks", {
							url: "https://hooks.example.com/evals",
							event_types: ["eval_run.completed"],
						})
						const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
							eval_set_id: set.body.id,
							agent_id: agent.body.id,
						})
						expect(run.body.status).toBe("running")
						const sessions = run.body.results.flatMap(({ session_id }) => session_id ?? [])
						expect(sessions).toHaveLength(cases.length)
						// The fixture engine records no model use, so the test records what the real one does:
						// each request while its turn runs, and its tokens when the reply arrives.
						const runner = yield* SessionRunner
						const requests = sessions.map((id) => ({
							session_id: SessionId.make(id),
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: agent.body.id,
							request_id: `reply_${id}`,
							model: "gpt-4o-mini",
						}))
						yield* eventually(() => replying === cases.length)
						for (const request of requests) {
							expect(
								yield* runner.beginModelUsage({ ...request, turn: 1, provider: "openai" }),
							).toEqual({ allowed: true })
						}
						const reply = Effect.forEach(
							requests,
							(request) =>
								runner.settleModelUsage({
									...request,
									status: "settled",
									input_tokens: 5,
									output_tokens: 2,
									total_tokens: 7,
									cost_micro_usd: 0,
									priced: true,
								}),
							{ discard: true },
						).pipe(Effect.andThen(Effect.sync(() => gate.resolve())))
						const flush = Effect.forEach(
							sessions,
							(id) => sessionClient.controllerFor(id).flushTenantOutbox(),
							{ discard: true },
						)
						const completed = Effect.map(
							tenant.getEvalRun(DEFAULT_WORKSPACE_ID, run.body.id),
							(row) => row !== null && row.completed_at !== null,
						)
						yield* body({
							apiFetch,
							run: run.body,
							asked,
							stuck,
							settle: (until = () => false) =>
								Effect.gen(function* () {
									yield* reply
									for (let i = 0; i < 250 && !until() && !(yield* completed); i++) {
										yield* Effect.sleep("20 millis")
										yield* flush
									}
								}),
							later: (ms) =>
								Effect.gen(function* () {
									yield* Effect.sleep("100 millis")
									ahead += ms
									for (let i = 0; i < 10; i++) {
										yield* flush
										yield* Effect.sleep("20 millis")
									}
								}),
							pass: (ms) =>
								Effect.sync(() => {
									ahead += ms
								}),
							pending: Effect.sync(() =>
								sessions.flatMap((id) =>
									sessionClient
										.dbFor(id)
										.prepare("SELECT kind, attempts, last_error FROM tenant_outbox ORDER BY seq")
										.all(),
								),
							),
							announced: Effect.map(
								call<{ readonly data: ReadonlyArray<{ readonly event_id: string }> }>(
									apiFetch,
									"GET",
									`/v1/webhooks/${hook.body.id}/deliveries`,
								),
								(sent) => sent.body.data.map(({ event_id }) => event_id),
							),
						})
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				clock.mockRestore()
				gate.resolve()
				await closeAll()
			}
		}

	it(
		"asks once per case and delivers nothing again when the decision model answers",
		settling(yes, ({ run, asked, settle, later, pending, announced }) =>
			Effect.gen(function* () {
				yield* settle()
				yield* later(0)
				expect(asked.toSorted()).toEqual(cases)
				expect(yield* pending).toEqual([])
				expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
			}),
		),
		15_000,
	)

	it(
		"asks only for the case a busy model did not grade, then completes and is announced once",
		settling(
			// Each ask tries three times, so the first ask about the third case gets no answer.
			(() => {
				let busy = 3
				return (reply: string) => (reply === "third" && busy-- > 0 ? refusals(503)() : yes())
			})(),
			({ apiFetch, run, asked, settle, announced }) =>
				Effect.gen(function* () {
					yield* settle()
					expect(asked.filter((reply) => reply !== "third").toSorted()).toEqual(["first", "second"])
					expect(asked.filter((reply) => reply === "third")).toHaveLength(4)
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
					expect((yield* settledRun(apiFetch, run.id)).summary.passed).toBe(3)
				}),
		),
		15_000,
	)

	it(
		"stops asking by itself after an hour, and asks again when the run is read",
		settling(refusals(503), ({ apiFetch, run, asked, settle, later, pending, announced }) =>
			Effect.gen(function* () {
				yield* settle(() => asked.length === 9)
				yield* later(HOUR - 2000)
				expect(yield* pending).toEqual([])
				const requests = asked.length
				yield* later(HOUR)
				expect(asked).toHaveLength(requests)
				expect(yield* announced).toEqual([])
				const read = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
				expect(read.body.status).toBe("running")
				expect(asked).toHaveLength(requests + 9)
				expect(read.body.results.map(waits)).toEqual(
					cases.map(() => [null, "The decision model could not be reached."]),
				)
			}),
		),
		15_000,
	)

	it("asks nothing again when a read that failed after an answer is repeated", () => {
		let reads = Number.NEGATIVE_INFINITY
		return settling(
			yes,
			({ apiFetch, run, asked, settle }) =>
				Effect.gen(function* () {
					yield* settle(() => true)
					const read = () => call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					reads = 0
					expect((yield* read()).status).toBe(500)
					const answered = asked.slice()
					expect(answered).not.toEqual([])
					expect((yield* read()).status).toBe(200)
					expect(asked).toEqual(answered)
				}),
			() => {
				reads += 1
				if (reads === cases.length) {
					throw new Error("The last case could not be read.")
				}
			},
		)()
	}, 15_000)

	const unusable = () =>
		Response.json({
			answers: { answer: { type: "choice", probabilities: { yes: 1 } } },
			usage: { input_tokens: 9 },
		})
	const failedAsUnusable = cases.map(() => [
		{
			type: "rubric",
			passed: false,
			reason: "The decision model returned an answer that does not fit the question.",
		},
	])

	it(
		"fails a case whose answer cannot be used after one question, then completes and is announced",
		settling(
			unusable,
			({ apiFetch, run, asked, settle, later, pending, announced }) =>
				Effect.gen(function* () {
					yield* settle(() => asked.length >= cases.length)
					yield* later(HOUR / 4)
					const read = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					expect(asked.toSorted()).toEqual(cases)
					expect(yield* pending).toEqual([])
					expect(read.body.status).toBe("completed")
					expect(read.body.results.map(({ grades }) => grades)).toEqual(failedAsUnusable)
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
					const billed = yield* call(apiFetch, "GET", "/v1/usage?group_by=model")
					expect(billed.body).toMatchObject({
						groups: expect.arrayContaining([
							expect.objectContaining({ key: "jev-latest", requests: cases.length }),
						]),
					})
				}),
			undefined,
			undefined,
			undefined,
			true,
		),
		15_000,
	)

	it("ends a run that waits on its next look when the answer cannot be used", () => {
		let answer: () => Response = refusals(503)
		return settling(
			() => answer(),
			({ apiFetch, run, asked, settle, later, announced }) =>
				Effect.gen(function* () {
					yield* settle(() => asked.length >= cases.length)
					yield* later(HOUR)
					expect(yield* announced).toEqual([])
					answer = unusable
					const before = asked.length
					const read = yield* settledRun(apiFetch, run.id)
					expect(asked).toHaveLength(before + cases.length)
					expect(read.results.map(({ grades }) => grades)).toEqual(failedAsUnusable)
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
				}),
		)()
	}, 15_000)

	it("waits while the model refuses the key, says so, and completes once the key works", () => {
		let status = 401
		return settling(
			() => (status === 200 ? yes() : refusals(status)()),
			({ apiFetch, run, asked, settle, later, announced }) =>
				Effect.gen(function* () {
					yield* settle(() => asked.length >= cases.length)
					status = 403
					yield* later(HOUR / 4)
					const waiting = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					expect(waiting.body.status).toBe("running")
					expect(waiting.body.results.map(waits)).toEqual(
						cases.map(() => [null, "The decision model refused TYPESAFE_API_KEY."]),
					)
					expect(yield* announced).toEqual([])

					status = 200
					yield* later(HOUR / 4)
					const done = yield* settledRun(apiFetch, run.id)
					expect(done.results.map(waits)).toEqual(cases.map(() => [true, undefined]))
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
				}),
		)()
	}, 15_000)

	it(
		"asks nothing while the workspace is paused, and completes by itself after a pause of hours",
		settling(yes, ({ apiFetch, run, asked, settle, later, announced, stuck }) =>
			Effect.gen(function* () {
				const admission = (new_work: string) =>
					Effect.gen(function* () {
						const set = yield* call(apiFetch, "POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
							admission: { new_work },
						})
						expect(set.status).toBe(200)
					})
				yield* admission("paused")
				let flushes = 0
				yield* settle(() => ++flushes > 20)
				for (let hour = 0; hour < 14; hour++) {
					yield* later(HOUR)
				}
				expect(asked).toEqual([])
				expect(yield* announced).toEqual([])
				expect(stuck).toEqual([])
				const paused = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
				expect(paused.body.results.map(waits)).toEqual(
					cases.map(() => [null, "The workspace is paused."]),
				)
				yield* admission("allowed")
				yield* later(HOUR)
				expect(asked.toSorted()).toEqual(cases)
				expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
			}),
		),
		20_000,
	)

	it("keeps the grades a stalled pass was given, so the next one asks only for the rest", () => {
		const third = Promise.withResolvers<void>()
		return settling(
			async (reply) => {
				if (reply === "third") {
					await third.promise
				}
				return yes()
			},
			({ apiFetch, run, asked, settle, pass, announced }) =>
				Effect.gen(function* () {
					const delivering = yield* Effect.forkChild(settle())
					yield* eventually(() => asked.length === 3)
					yield* Effect.sleep("200 millis")
					yield* pass(3 * 60_000)
					const read = yield* Effect.forkChild(
						call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`),
					)
					yield* eventually(() => asked.length > 3)
					yield* Effect.sleep("200 millis")
					expect(asked.toSorted()).toEqual(["first", "second", "third", "third"])
					third.resolve()
					yield* Fiber.join(read)
					yield* Fiber.join(delivering)
					expect((yield* settledRun(apiFetch, run.id)).summary.passed).toBe(3)
					expect(asked).toHaveLength(4)
					expect(yield* announced).toEqual([`evt_eval_run_completed_${run.id}`])
				}).pipe(Effect.ensuring(Effect.sync(() => third.resolve()))),
		)()
	}, 15_000)

	it("asks again only the grader of a case that could not answer", () => {
		const rubrics = ["Does the reply ask politely?", "Is the reply short?"]
		const answered: Array<string> = []
		let busy = true
		let refused = 0
		return settling(
			(reply, _, sent) => {
				const rubric = rubrics.find((one) => sent.includes(one))
				if (busy && rubric === rubrics[1]) {
					refused += 1
					return new Response(null, { status: 503 })
				}
				answered.push(`${reply}: ${rubric}`)
				return yes()
			},
			({ apiFetch, run, settle, later }) =>
				Effect.gen(function* () {
					yield* settle(() => refused >= 3 * cases.length)
					const tried = refused
					yield* later(HOUR / 4)
					expect(refused).toBeGreaterThan(tried)
					const waiting = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					expect(waiting.body.status).toBe("running")
					expect(answered.toSorted()).toEqual(cases.map((one) => `${one}: ${rubrics[0]}`))

					busy = false
					yield* later(HOUR / 4)
					const done = yield* settledRun(apiFetch, run.id)
					expect(done.results.map(({ grades }) => grades.map(({ passed }) => passed))).toEqual(
						cases.map(() => [true, true]),
					)
					expect(answered.toSorted()).toEqual(
						cases.flatMap((one) => rubrics.map((rubric) => `${one}: ${rubric}`)),
					)
				}),
			undefined,
			rubrics,
		)()
	}, 15_000)

	it("lets no second pass ask while the first is still asking, however long it takes", () => {
		const rounds = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
		const finish = () => rounds.forEach((round) => round.resolve())
		return settling(
			async (_, asked) => {
				await rounds[asked <= 3 ? 0 : 1]?.promise
				return yes()
			},
			({ apiFetch, run, asked, settle, pass }) =>
				Effect.gen(function* () {
					const delivering = yield* Effect.forkChild(settle())
					yield* eventually(() => asked.length === 3)
					yield* pass(100_000)
					rounds[0]?.resolve()
					yield* eventually(() => asked.length === 6)
					yield* pass(50_000)
					const read = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					expect(read.body.status).toBe("running")
					expect(asked).toHaveLength(6)
					finish()
					yield* Fiber.join(delivering)
					expect((yield* settledRun(apiFetch, run.id)).summary.passed).toBe(3)
					expect(asked).toHaveLength(6)
				}).pipe(Effect.ensuring(Effect.sync(finish))),
			undefined,
			["Does the reply ask politely?", "Is the reply short?"],
		)()
	}, 15_000)

	it(
		"asks the decision model nothing past a spent budget, and counts what it asks once there is room",
		settling(
			(reply) =>
				reply === "spend"
					? Response.json({
							answers: { answer: { type: "noul", noul: 0.9 } },
							usage: { input_tokens: 100 },
						})
					: yes(),
			({ apiFetch, run, asked, settle, later }) =>
				Effect.gen(function* () {
					const budget = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/budgets", {
						name: "Token cap",
						scope_kind: "workspace",
						metric: "total_tokens",
						window_kind: "lifetime",
						soft_limit: 0,
						hard_limit: 100,
						action: "block",
					})
					expect(budget.status).toBe(201)
					const question = { type: "yes_no", ask: "Is this polite?" }
					const spent = yield* call(apiFetch, "POST", "/v1/decisions", {
						decisions: [{ input: JSON.stringify({ reply: "spend" }), question }],
					})
					expect(spent.status).toBe(200)

					let looks = 0
					yield* settle(() => ++looks > 40)
					const waiting = yield* call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.id}`)
					expect(waiting.body.results.map(({ text }) => text)).toEqual(cases)
					expect(waiting.body.results.map(waits)).toEqual(
						cases.map(() => [
							null,
							"A budget that applies to the workspace is spent, so the decision model was not asked.",
						]),
					)
					expect(waiting.body.status).toBe("running")
					expect(asked).toEqual(["spend"])

					const raised = yield* call(apiFetch, "POST", `/v1/budgets/${budget.body.id}`, {
						hard_limit: 1000,
					})
					expect(raised.status).toBe(200)
					yield* later(HOUR / 4)
					const done = yield* settledRun(apiFetch, run.id)
					expect(done.summary.passed).toBe(cases.length)
					expect(asked.toSorted()).toEqual([...cases, "spend"].toSorted())
					// The decision, one question for each case and the three replies.
					const counted = yield* call<{ readonly spent_units: number }>(
						apiFetch,
						"GET",
						`/v1/budgets/${budget.body.id}`,
					)
					expect(counted.body.spent_units).toBe(100 + cases.length * 9 + cases.length * 7)
				}),
		),
	)

	it("asks each question once when the budget alert it raises cannot be sent", () => {
		let unsent = 0
		return settling(
			() =>
				Response.json({
					answers: { answer: { type: "noul", noul: 0.9 } },
					usage: { input_tokens: 100 },
				}),
			({ apiFetch, run, asked, settle, later }) =>
				Effect.gen(function* () {
					// Over what the three replies count, so only a question can raise the alert.
					const budget = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/budgets", {
						name: "Token alert",
						scope_kind: "workspace",
						metric: "total_tokens",
						window_kind: "lifetime",
						soft_limit: 50,
						hard_limit: 10_000,
						action: "block",
					})
					expect(budget.status).toBe(201)
					yield* settle()
					yield* later(HOUR / 4)
					const done = yield* settledRun(apiFetch, run.id)
					expect(done.summary.passed).toBe(cases.length)
					expect(unsent).toBe(1)
					expect(asked.toSorted()).toEqual(cases.toSorted())
					const counted = yield* call<{ readonly spent_units: number }>(
						apiFetch,
						"GET",
						`/v1/budgets/${budget.body.id}`,
					)
					expect(counted.body.spent_units).toBe(cases.length * 100 + cases.length * 7)
				}),
			undefined,
			undefined,
			({ event_type }) => {
				if (event_type === "budget.threshold_reached") {
					unsent += 1
					throw new Error("The alert could not be sent.")
				}
			},
		)()
	})

	it("stops after an hour when a case's session cannot be read, and completes on a later read", () => {
		let broken = false
		let failed = 0
		return settling(
			yes,
			({ apiFetch, run, settle, later, pending, announced }) =>
				Effect.gen(function* () {
					broken = true
					yield* settle(() => failed > 0)
					yield* later(HOUR - 2000)
					expect(yield* pending).toEqual([])
					const reads = failed
					yield* later(HOUR)
					expect(failed).toBe(reads)
					expect(yield* announced).toEqual([])
					broken = false
					expect((yield* settledRun(apiFetch, run.id)).summary.passed).toBe(3)
				}),
			() => {
				if (broken) {
					failed++
					throw new Error("The case's session cannot be read.")
				}
			},
		)()
	}, 15_000)

	it(
		"fails a grader whose question the decision model refuses, so the run completes",
		settling(refusals(400), ({ apiFetch, run, asked, settle }) =>
			Effect.gen(function* () {
				yield* settle()
				const read = yield* settledRun(apiFetch, run.id)
				expect(read.results.map(({ grades }) => grades)).toEqual(
					cases.map(() => [
						{
							type: "rubric",
							passed: false,
							reason: "The decision model refused the question (HTTP 400).",
						},
					]),
				)
				expect(asked).toHaveLength(3)
			}),
		),
		15_000,
	)

	it("waits for a saved credential the model refuses, and fails the case once it is deleted", async () => {
		const credentials = makeProviderCredentialTestStore(async () => Response.json({ data: [] }))
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Salt, please.", 5, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const saved = yield* call<{ readonly id: string }>(
						apiFetch,
						"POST",
						"/v1/provider_credentials",
						{ provider: "typesafe", display_name: "Judge", key: "judge-fixture" },
					)
					expect(saved.status).toBe(201)
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Diner",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const set = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/eval_sets", {
						name: "Manners",
						cases: [{ id: "salt", input: "Ask for the salt." }],
						graders: [
							{ type: "rubric", rubric: "Is it polite?", provider_credential_id: saved.body.id },
						],
					})
					const hook = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/webhooks", {
						url: "https://hooks.example.com/evals",
						event_types: ["eval_run.completed"],
					})
					const run = yield* call<EvalRun>(apiFetch, "POST", "/v1/eval_runs", {
						eval_set_id: set.body.id,
						agent_id: agent.body.id,
					})
					const read = call<EvalRun>(apiFetch, "GET", `/v1/eval_runs/${run.body.id}`)
					const waiting = yield* read.pipe(
						Effect.repeat({
							until: ({ body }) => body.results[0]?.waiting_reason !== undefined,
							schedule: Schedule.spaced("20 millis"),
							times: 200,
						}),
					)
					expect(waiting.body).toMatchObject({
						status: "running",
						results: [
							{
								passed: null,
								waiting_reason: "The stored decision credential is no longer usable.",
								grades: [],
							},
						],
					})

					const reader = yield* call<{ readonly secret: string }>(
						apiFetch,
						"POST",
						"/v1/api_keys",
						{ name: "Reader", workspace_id: DEFAULT_WORKSPACE_ID, scopes: ["sessions:read"] },
					)
					const seen = yield* call<EvalRun>(
						apiFetch,
						"GET",
						`/v1/eval_runs/${run.body.id}`,
						undefined,
						{ authorization: `Bearer ${reader.body.secret}` },
					)
					expect(seen.body.results.map(waits)).toEqual(waiting.body.results.map(waits))

					const gone = yield* call(apiFetch, "DELETE", `/v1/provider_credentials/${saved.body.id}`)
					expect(gone.status).toBe(200)
					const done = yield* settledRun(apiFetch, run.body.id)
					expect(done.results[0]?.grades).toEqual([
						{
							type: "rubric",
							passed: false,
							reason: `The saved credential ${saved.body.id} was deleted. Name another in the grader and start a new run.`,
						},
					])
					expect(done.results[0]?.waiting_reason).toBeUndefined()
					const sent = yield* call<{ readonly data: ReadonlyArray<{ readonly event_id: string }> }>(
						apiFetch,
						"GET",
						`/v1/webhooks/${hook.body.id}/deliveries`,
					)
					expect(sent.body.data.map(({ event_id }) => event_id)).toEqual([
						`evt_eval_run_completed_${run.body.id}`,
					])
				}).pipe(
					Effect.scoped,
					Effect.provide(
						layer.pipe(
							Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, credentials.registry)),
						),
					),
				),
			)
		} finally {
			await closeAll()
			credentials.close()
		}
	})
})

describe("Eval mistakes", () => {
	const ran: Array<string> = []
	const inWorld = (body: (call: Send) => Effect.Effect<void>) => async () => {
		ran.length = 0
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			ran.push(extractLastUserText(context))
			return makeAssistantReply(model, null, "yes", 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					yield* body((method, path, payload, headers) =>
						call(fetch, method, path, payload, headers),
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}
	type Answer = {
		readonly id: string
		readonly status?: string
		readonly better?: string
		readonly data?: ReadonlyArray<{ readonly id: string; readonly status: string }>
		readonly error?: { readonly message: string; readonly code?: string }
	}
	type Send = (
		method: "GET" | "POST" | "DELETE",
		path: string,
		body?: unknown,
		headers?: Readonly<Record<string, string>>,
	) => Effect.Effect<{ readonly status: number; readonly body: Answer }>
	const one = (id: string, expected?: string) => ({
		id,
		input: id,
		...(expected === undefined ? {} : { expected }),
	})
	const prepare = (send: Send, cases: ReadonlyArray<unknown>) =>
		Effect.gen(function* () {
			const agent = yield* send("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
			const set = yield* send("POST", "/v1/eval_sets", {
				name: "Set",
				cases,
				graders: [{ type: "contains" }],
			})
			expect(set.status).toBe(201)
			const start = (
				more?: {
					readonly environment_id?: string
					readonly eval_set_version?: number
				},
				key?: string,
			) =>
				send(
					"POST",
					"/v1/eval_runs",
					{ eval_set_id: set.body.id, agent_id: agent.body.id, ...more },
					key === undefined ? {} : { "idempotency-key": key },
				)
			return { set: set.body.id, start }
		})

	it(
		"refuses a text grader for a case with no expected text, on create and on update",
		inWorld((send) =>
			Effect.gen(function* () {
				const { set } = yield* prepare(send, [one("a", "yes")])
				for (const type of ["exact_match", "contains"]) {
					for (const expected of [undefined, "", " "]) {
						const cases = [one("a", "yes"), one("b", expected)]
						const refused = {
							status: 400,
							body: {
								error: {
									message: `graders[0] is ${type}, which needs the expected text of every case. Case b has none.`,
								},
							},
						}
						const body = { cases, graders: [{ type }] }
						expect(yield* send("POST", "/v1/eval_sets", { name: "No", ...body })).toMatchObject(
							refused,
						)
						expect(yield* send("POST", `/v1/eval_sets/${set}`, body)).toMatchObject(refused)
					}
				}
				const rubric = {
					name: "Rubric",
					cases: [one("a")],
					graders: [{ type: "rubric", rubric: "?" }],
				}
				expect((yield* send("POST", "/v1/eval_sets", rubric)).status).toBe(201)
			}),
		),
	)

	it.each([
		[
			{ type: "rubric", rubric: "Is it polite?" },
			400,
			"Set TYPESAFE_API_KEY on the deployment or select a saved credential with provider_credential_id.",
		],
		[{ type: "code", script: "return true" }, 503, "The script sandbox is unavailable."],
	])(
		"refuses a run whose grader nothing can answer, before a case starts: %o",
		(grader, status, message) =>
			inWorld((send) =>
				Effect.gen(function* () {
					const { set, start } = yield* prepare(send, [one("a", "yes")])
					const earlier = yield* start(undefined, "earlier")
					expect(earlier.status).toBe(201)
					const sessions = Effect.map(send("GET", "/v1/sessions"), ({ body }) => body.data?.length)
					expect(yield* sessions).toBe(1)
					expect((yield* send("POST", `/v1/eval_sets/${set}`, { graders: [grader] })).status).toBe(
						200,
					)
					expect(yield* start()).toMatchObject({ status, body: { error: { message } } })
					expect(yield* sessions).toBe(1)
					const runs = yield* send("GET", `/v1/eval_sets/${set}/runs`)
					expect(runs.body.data).toHaveLength(1)
					expect((yield* start(undefined, "earlier")).body.id).toBe(earlier.body.id)
				}),
			)(),
	)

	it(
		"compares two runs over the cases both ran",
		inWorld((send) =>
			Effect.gen(function* () {
				const { set, start } = yield* prepare(send, [one("a", "yes"), one("b", "yes")])
				const run = Effect.gen(function* () {
					const { id } = (yield* start()).body
					yield* send("GET", `/v1/eval_runs/${id}`).pipe(
						Effect.repeat({
							until: ({ body }) => body.status === "completed",
							schedule: Schedule.spaced("5 millis"),
						}),
					)
					return id
				})
				const first = yield* run
				yield* send("POST", `/v1/eval_sets/${set}`, {
					cases: [one("a", "yes"), one("b", "no"), one("c", "yes"), one("d", "yes")],
				})
				const second = yield* run
				// The second run passes three cases to two, but only because its set has more of them.
				expect(yield* send("GET", `/v1/eval_runs/${first}/compare?with=${second}`)).toMatchObject({
					status: 200,
					body: { better: "base" },
				})
			}),
		),
	)

	it(
		"starts no run in an environment that is missing or archived, or in a paused workspace",
		inWorld((send) =>
			Effect.gen(function* () {
				const { set, start } = yield* prepare(send, [one("a", "yes")])
				const missing = "env_000000000000000000000000"
				expect(yield* start({ environment_id: missing })).toMatchObject({
					status: 404,
					body: { error: { message: `Environment ${missing} not found.` } },
				})
				const old = (yield* send("POST", "/v1/environments", { name: "Old" })).body.id
				yield* send("POST", `/v1/environments/${old}/archive`)
				const archived = yield* start({ environment_id: old })
				expect(archived.status).toBe(409)
				expect(yield* start({ eval_set_version: 9 })).toMatchObject({
					status: 404,
					body: { error: { message: `Eval set ${set} version 9 not found.` } },
				})
				yield* send("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
					admission: { new_work: "paused" },
				})
				expect(yield* start()).toMatchObject({
					status: 409,
					body: { error: { code: "workspace_paused" } },
				})
				expect(yield* send("GET", `/v1/eval_sets/${set}/runs`)).toMatchObject({
					body: { data: [] },
				})
				expect(ran).toEqual([])
			}),
		),
	)

	it(
		"starts one run for an Idempotency-Key, however often and with whatever since changed it is sent",
		inWorld((send) =>
			Effect.gen(function* () {
				const { set, start } = yield* prepare(send, [one("a", "yes")])
				const [first, again] = yield* Effect.all([start({}, "nightly-1"), start({}, "nightly-1")], {
					concurrency: 2,
				})
				expect([first.status, again.status]).toEqual([201, 201])
				expect(again.body.id).toBe(first.body.id)

				yield* send("POST", `/v1/eval_sets/${set}`, { cases: [one("b", "yes")] })
				yield* send("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
					admission: { new_work: "paused" },
				})
				expect(yield* start({}, "nightly-1")).toMatchObject({
					status: 201,
					body: { id: first.body.id, eval_set_version: 1 },
				})
				expect(yield* start({ eval_set_version: 2 }, "nightly-1")).toMatchObject({
					status: 409,
					body: { error: { code: "idempotency_key_reused" } },
				})
				yield* send("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
					admission: { new_work: "allowed" },
				})

				const other = yield* start({}, "nightly-2")
				expect(other.status).toBe(201)
				expect(other.body.id).not.toBe(first.body.id)
				const list = Effect.map(
					send("GET", `/v1/eval_sets/${set}/runs`),
					({ body }) => body.data ?? [],
				)
				yield* list.pipe(
					Effect.repeat({
						times: 200,
						schedule: Schedule.spaced("25 millis"),
						until: (runs) => runs.every(({ status }) => status === "completed"),
					}),
				)
				expect((yield* list).map(({ id, status }) => [id, status])).toEqual([
					[other.body.id, "completed"],
					[first.body.id, "completed"],
				])
				expect(ran.toSorted()).toEqual(["a", "b"])
			}),
		),
	)

	it("starts a run while the tenant object is still on the release that answers the stored row", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "yes", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (workspace) => {
								const client = tenants.forTenant(workspace)
								return {
									...client,
									createEvalRun: (input) =>
										Effect.map(
											client.createEvalRun(input),
											({ ok: _, ...row }) => row as EvalRunClaim,
										),
								}
							},
						}),
					)
					const { start } = yield* prepare(
						(method, path, payload) => call(fetch, method, path, payload),
						[one("a", "yes")],
					)
					const run = yield* start()
					expect(run.status).toBe(201)
					expect((yield* settledRun(fetch, run.body.id)).summary.passed).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it.each(["before", "after"] as const)(
		"stores the run and sends every case when the caller hangs up just %s the run is stored",
		async (cut) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
				ran.push(extractLastUserText(context))
				return makeAssistantReply(model, null, "yes", 1, 1)
			})
			ran.length = 0
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const reached = yield* Deferred.make<void>()
						const gate = yield* Deferred.make<void>()
						const hold = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(gate))
						const tenants = yield* TenantClient
						const { fetch } = yield* makeApiHandler.pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (workspace) => {
									const client = tenants.forTenant(workspace)
									return {
										...client,
										createEvalRun: (input, key) =>
											cut === "before"
												? Effect.andThen(hold, client.createEvalRun(input, key))
												: Effect.tap(client.createEvalRun(input, key), hold),
									}
								},
							}),
						)
						const { set, start } = yield* prepare(
							(method, path, payload, headers) => call(fetch, method, path, payload, headers),
							[one("a", "yes"), one("b", "yes")],
						)
						const caller = yield* Effect.forkChild(start({}, "one-run"))
						yield* Deferred.await(reached)
						yield* Fiber.interrupt(caller)
						expect(ran).toEqual([])
						yield* Deferred.succeed(gate, undefined)

						// Nothing reads the run here, since a read sends what is missing.
						yield* Effect.sync(() => ran.length).pipe(
							Effect.repeat({
								times: 80,
								schedule: Schedule.spaced("25 millis"),
								until: (count) => count === 2,
							}),
						)
						expect(ran.toSorted()).toEqual(["a", "b"])
						const again = yield* start({}, "one-run")
						const { body } = yield* call<{ readonly data: ReadonlyArray<EvalRun> }>(
							fetch,
							"GET",
							`/v1/eval_sets/${set}/runs`,
						)
						expect(body.data.map(({ id }) => id)).toEqual([again.body.id])
						expect((yield* settledRun(fetch, again.body.id)).summary.passed).toBe(2)
						expect(ran).toHaveLength(2)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it.each(["before", "after"] as const)(
		"loses no paid case when the request dies just %s the run is stored",
		async (cut) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
				ran.push(extractLastUserText(context))
				return makeAssistantReply(model, null, "yes", 1, 1)
			})
			ran.length = 0
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const tenants = yield* TenantClient
						const { fetch } = yield* makeApiHandler.pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (workspace) => {
									const client = tenants.forTenant(workspace)
									return {
										...client,
										createEvalRun: (input) =>
											Effect.andThen(
												cut === "before" ? Effect.void : client.createEvalRun(input),
												Effect.die(new Error("The Worker was stopped")),
											),
									}
								},
							}),
						)
						const send: Send = (method, path, payload) => call(fetch, method, path, payload)
						const { set, start } = yield* prepare(send, [one("a", "yes"), one("b", "yes")])
						expect((yield* start()).status).toBe(500)
						yield* Effect.sleep("300 millis")
						expect(ran).toEqual([])

						const runs = () =>
							call<{ readonly data: ReadonlyArray<EvalRun> }>(
								fetch,
								"GET",
								`/v1/eval_sets/${set}/runs`,
							)
						if (cut === "before") {
							expect((yield* runs()).body.data).toEqual([])
							return
						}
						const [found] = (yield* runs()).body.data
						const id = found?.id ?? "none"
						// Reads at the same moment each find cases to send.
						const [run] = yield* Effect.all([settledRun(fetch, id), settledRun(fetch, id)], {
							concurrency: 2,
						})
						expect(run).toMatchObject({ status: "completed", summary: { cases: 2, passed: 2 } })
						expect(ran.toSorted()).toEqual(["a", "b"])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		},
	)

	it(
		"answers 404 for the runs of a set that does not exist, and names a run deleted with its set",
		inWorld((send) =>
			Effect.gen(function* () {
				const { set, start } = yield* prepare(send, [one("a", "yes")])
				const { id } = (yield* start()).body
				yield* send("DELETE", `/v1/eval_sets/${set}`)
				expect(yield* send("GET", `/v1/eval_runs/${id}`)).toMatchObject({
					status: 404,
					body: { error: { message: `Eval run ${id} not found.` } },
				})
				expect(
					(yield* send("GET", "/v1/eval_sets/evset_000000000000000000000000/runs")).status,
				).toBe(404)
			}),
		),
	)
})
