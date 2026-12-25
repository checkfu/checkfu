import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const SMALL_STEPS = "Work in small steps"

interface TestRun {
	readonly eval_run_id: string
	readonly status: string
	readonly summary: { readonly passed: number; readonly cases: number }
}
interface Suggestions {
	readonly agent_version: number
	readonly eval_set_id: string | null
	readonly baseline: TestRun | null
	readonly data: ReadonlyArray<{
		readonly issue_id: string
		readonly error_type: string
		readonly change: string
		readonly system: string
		readonly test: (TestRun & { readonly better: string }) | null
	}>
}

const seedTimeout = (agentId: string) =>
	Effect.gen(function* () {
		// Three turns past the deadline open an issue; the turn deadline is too long to wait for here.
		const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
		for (const turn of [1, 2, 3]) {
			yield* tenant.recordRunIndex({
				id: `srun_sesn_slow_${turn}`,
				workspace_id: DEFAULT_WORKSPACE_ID,
				session_id: "sesn_slow",
				agent_id: agentId,
				agent_version: 1,
				turn,
				status: "failed",
				stop_reason: "retries_exhausted",
				error_type: "model_request_timeout",
				actor: null,
				cost_micro_usd: 0,
				input_tokens: 0,
				output_tokens: 0,
				tool_calls: 0,
				started_at: null,
				finished_at: Date.UTC(2026, 11, 19, 12, turn),
				first_token_ms: null,
				first_tool_ms: null,
				handoff_candidate: null,
			})
		}
	})

it.live(
	"suggests an instruction change for an open issue, tests it on an eval set without saving a version, and stops once applied",
	() => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(
				model,
				null,
				extractSystemText(context).includes(SMALL_STEPS) ? "Done." : "Still thinking.",
				10,
				2,
			),
		)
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
				name: "Slow desk",
				model: "gpt-4o-mini",
				system: "Help the person.",
			})
			const path = `/v1/agents/${agent.body.id}/instruction_suggestions`
			expect((yield* call<Suggestions>("GET", path)).body).toMatchObject({
				agent_version: 1,
				eval_set_id: null,
				baseline: null,
				data: [],
			})

			yield* seedTimeout(agent.body.id)
			const [issue] = (yield* call<{
				readonly data: ReadonlyArray<{ readonly id: string; readonly error_type: string }>
			}>("GET", `/v1/issues?agent_id=${agent.body.id}`)).body.data
			expect(issue?.error_type).toBe("model_request_timeout")

			const suggested = (yield* call<Suggestions>("GET", path)).body
			expect(suggested.data).toEqual([
				{
					issue_id: issue?.id,
					error_type: "model_request_timeout",
					change: expect.stringContaining(SMALL_STEPS),
					system: expect.stringMatching(/^Help the person\.\n\nWork in small steps/u),
					test: null,
				},
			])

			const set = yield* call<{ readonly id: string }>("POST", "/v1/eval_sets", {
				name: "Questions",
				cases: [1, 2].map((n) => ({
					id: `quiet-${n}`,
					input: `Question ${n}`,
					expected: "Done.",
				})),
				graders: [{ type: "contains" }],
			})
			// Two people ask for the tests at once.
			const press = call<Suggestions>("POST", `${path}/test`, {
				eval_set_id: set.body.id,
				environment_id: environment.body.id,
			})
			const [tested, other] = yield* Effect.all([press, press], { concurrency: 2 })
			expect([tested.status, other.status]).toEqual([202, 202])
			expect(other.body.baseline?.eval_run_id).toBe(tested.body.baseline?.eval_run_id)
			expect(other.body.data[0]?.test?.eval_run_id).toBe(tested.body.data[0]?.test?.eval_run_id)
			const runs = call<{ readonly data: ReadonlyArray<unknown> }>(
				"GET",
				`/v1/eval_sets/${set.body.id}/runs`,
			)
			expect((yield* runs).body.data).toHaveLength(2)
			expect(tested.body.baseline).not.toBeNull()
			expect(tested.body.data[0]?.test).not.toBeNull()
			const again = yield* call<Suggestions>("POST", `${path}/test`, {
				eval_set_id: set.body.id,
				environment_id: environment.body.id,
			})
			expect(again.body.baseline?.eval_run_id).toBe(tested.body.baseline?.eval_run_id)

			let settled = tested.body
			for (let attempt = 0; attempt < 200; attempt++) {
				settled = (yield* call<Suggestions>("GET", `${path}?eval_set_id=${set.body.id}`)).body
				if (
					settled.baseline?.status === "completed" &&
					settled.data[0]?.test?.status === "completed"
				) {
					break
				}
				yield* Effect.sleep("25 millis")
			}
			expect(settled.baseline).toMatchObject({
				status: "completed",
				summary: { passed: 0, cases: 2 },
			})
			// Running the same test again on purpose is an eval run of its own.
			const repeated = yield* call<{ readonly id: string }>("POST", "/v1/eval_runs", {
				eval_set_id: set.body.id,
				eval_set_version: 1,
				agent_id: agent.body.id,
				agent_version: 1,
				environment_id: environment.body.id,
			})
			expect(repeated.status).toBe(201)
			expect(repeated.body.id).not.toBe(tested.body.baseline?.eval_run_id)
			expect((yield* runs).body.data).toHaveLength(3)
			expect(settled.data[0]?.test).toMatchObject({
				status: "completed",
				summary: { passed: 2, cases: 2 },
				better: "suggestion",
			})
			const unchanged = yield* call<{ readonly version: number }>(
				"GET",
				`/v1/agents/${agent.body.id}`,
			)
			expect(unchanged.body.version).toBe(1)

			const applied = yield* call<{ readonly version: number }>(
				"POST",
				`/v1/agents/${agent.body.id}`,
				{
					version: 1,
					system: settled.data[0]?.system,
				},
			)
			expect(applied.body.version).toBe(2)
			expect((yield* call<Suggestions>("GET", path)).body).toMatchObject({
				agent_version: 2,
				data: [],
			})

			const missingSet = yield* call<unknown>(
				"GET",
				`${path}?eval_set_id=evset_000000000000000000000000`,
			)
			expect(missingSet.status).toBe(404)
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
)

it.live(
	"reuses only the newest test per system for this Agent and this exact set version",
	() => {
		const gate = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(async (model) => {
			await gate.promise
			return makeAssistantReply(model, null, "Done.", 2, 1)
		})
		return Effect.gen(function* () {
			const tenants = yield* TenantClient
			const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
			let changeDuringLaunch = false
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspace) => {
						const client = tenants.forTenant(workspace)
						return {
							...client,
							createEvalRun: (input, key) =>
								Effect.gen(function* () {
									const result = yield* client.createEvalRun(input, key)
									if (changeDuringLaunch) {
										changeDuringLaunch = false
										const body = {
											expected_version: input.eval_set_version,
											case_count: 1,
											body_json: JSON.stringify({
												cases: [{ id: "later", input: "later" }],
												graders: [{ type: "contains" }],
											}),
										}
										yield* client.updateEvalSet({
											workspace_id: workspace,
											id: input.eval_set_id,
											body,
										})
									}
									return result
								}),
						}
					},
				}),
			)
			const call = <A>(method: string, path: string, body?: unknown) =>
				Effect.gen(function* () {
					const res = yield* sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
					expect(res.ok).toBe(true)
					return (yield* Effect.promise(() => res.json())) as A
				})
			const create = (name: string) =>
				call<{ id: string }>("POST", "/v1/agents", {
					name,
					model: "gpt-4o-mini",
					system: "Help.",
					replies_only: true,
				})
			const agent = yield* create("First")
			const other = yield* create("Second")
			yield* seedTimeout(agent.id)
			const path = `/v1/agents/${agent.id}/instruction_suggestions`
			const set = yield* call<{ id: string }>("POST", "/v1/eval_sets", {
				name: "Shared",
				cases: [{ id: "a", input: "A", expected: "Done." }],
				graders: [{ type: "contains" }],
			})
			const edit = (patch: unknown) => call("POST", "/v1/eval_sets/" + set.id, patch)
			const get = call<Suggestions>("GET", path + "?eval_set_id=" + set.id)
			const test = call<Suggestions>("POST", path + "/test", { eval_set_id: set.id })
			const system = (yield* get).data[0]?.system
			expect(system).toContain(SMALL_STEPS)
			const launch = (agent_id: string, override?: string) =>
				call<{ id: string }>("POST", "/v1/eval_runs", {
					agent_id,
					eval_set_id: set.id,
					...(override === undefined ? {} : { system: override }),
				})
			yield* launch(other.id)
			yield* launch(other.id, system)
			expect(yield* get).toMatchObject({ baseline: null, data: [{ test: null }] })
			const ids = (s: Suggestions) => [s.baseline?.eval_run_id, s.data[0]?.test?.eval_run_id]
			const first = yield* test
			expect(first.baseline?.status).toBe("running")
			expect(first.data[0]?.test?.better).toBe("undecided")
			expect(first).not.toHaveProperty("eval_set_version")
			for (const [i, id] of ids(first).entries()) {
				expect(yield* call("GET", "/v1/eval_runs/" + id)).toMatchObject({
					agent_id: agent.id,
					agent_version: 1,
					eval_set_id: set.id,
					eval_set_version: 1,
					system: i === 0 ? null : system,
				})
			}
			expect(ids(yield* test)).toEqual(ids(first))
			gate.resolve()
			yield* edit({ name: "Renamed" })
			expect(ids(yield* test)).toEqual(ids(first))
			const rows = () => tenant.listEvalRuns(DEFAULT_WORKSPACE_ID, set.id, { limit: 100 })
			const template = (yield* rows()).find((r) => r.id === first.baseline?.eval_run_id)
			if (!template) {
				return yield* Effect.die("Missing baseline")
			}
			const now = template.created_at + 100_000
			const seed = (i: number, override: string | null) => {
				const id = "evrun_" + i.toString(16).padStart(24, "0")
				return tenant
					.createEvalRun({
						...template,
						workspace_id: DEFAULT_WORKSPACE_ID,
						id,
						created_at: now,
						system_override: override,
					})
					.pipe(Effect.as(id))
			}
			for (let i = 1; i <= 50; i++) {
				yield* seed(i, "Unrelated " + i)
			}
			expect(ids(yield* test)).toEqual(ids(first))
			expect(yield* rows()).toHaveLength(54)
			yield* seed(51, null)
			const newest = yield* seed(52, null)
			expect(ids(yield* get)).toEqual([newest, first.data[0]?.test?.eval_run_id])
			yield* edit({ cases: [{ id: "b", input: "B", expected: "Other" }] })
			const trial = yield* launch(agent.id, system)
			expect(yield* get).toMatchObject({
				baseline: null,
				data: [{ test: { eval_run_id: trial.id, better: "undecided" } }],
			})
			const changed = yield* test
			expect(changed.baseline?.eval_run_id).not.toBe(newest)
			expect(changed.data[0]?.test?.eval_run_id).toBe(trial.id)
			yield* edit({ graders: [{ type: "exact_match" }] })
			expect(yield* get).toMatchObject({ baseline: null, data: [{ test: null }] })
			changeDuringLaunch = true
			expect(yield* test).toMatchObject({ baseline: null, data: [{ test: null }] })
			expect(
				(yield* rows()).filter((r) => r.eval_set_version === 3).map((r) => r.system_override),
			).toEqual(expect.arrayContaining([null, system]))
			expect((yield* rows()).filter((r) => r.eval_set_version === 4)).toHaveLength(0)
			yield* call("POST", "/v1/agents/" + agent.id, { version: 1, system: "Completely different." })
			expect(yield* get).toMatchObject({ agent_version: 2, baseline: null, data: [] })
		}).pipe(
			Effect.ensuring(Effect.sync(() => gate.resolve())),
			Effect.scoped,
			Effect.provide(layer),
			Effect.ensuring(Effect.promise(closeAll)),
		)
	},
	60_000,
)
