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

			// Three turns past the deadline open an issue; the turn deadline is too long to wait for here.
			const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
			for (const turn of [1, 2, 3]) {
				yield* tenant.recordRunIndex({
					id: `srun_sesn_slow_${turn}`,
					workspace_id: DEFAULT_WORKSPACE_ID,
					session_id: "sesn_slow",
					agent_id: agent.body.id,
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
			const tested = yield* call<Suggestions>("POST", `${path}/test`, {
				eval_set_id: set.body.id,
				environment_id: environment.body.id,
			})
			expect(tested.status).toBe(202)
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
