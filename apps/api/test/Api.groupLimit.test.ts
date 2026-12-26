import { AgentId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { TenantUsageStore } from "../src/Tenant/TenantDataStores.ts"
import { UsageStore } from "../src/Usage/UsageStore.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const AGENT = AgentId.make("agnt_desk")
const WORKSPACE = WorkspaceId.make("ws_default")

it.live(
	"says when a grouped read of runs or usage leaves out groups after the 100th",
	() => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done", 10, 5),
		)
		return Effect.gen(function* () {
			const { fetch } = yield* makeApiHandler
			const tenant = (yield* TenantClient).forTenant(WORKSPACE)
			const usage = yield* UsageStore
			const at = yield* Clock.currentTimeMillis
			const spend = (actor: string | null, cost_micro_usd: number) => {
				const counts = { input_tokens: 10, output_tokens: 5, cost_micro_usd }
				const owner = { workspace_id: WORKSPACE, agent_id: AGENT, actor }
				return Effect.all([
					tenant.recordRunIndex({
						...owner,
						...counts,
						id: `srun_${actor}`,
						session_id: `sess_${actor}`,
						agent_version: 1,
						turn: 1,
						status: "completed",
						stop_reason: "end_turn",
						error_type: null,
						tool_calls: 0,
						started_at: at - 1000,
						finished_at: at,
						first_token_ms: null,
						first_tool_ms: null,
						handoff_candidate: null,
					}),
					usage.record({
						...owner,
						...counts,
						id: `mreq_${actor}`,
						session_id: null,
						automation_id: null,
						automation_run_id: null,
						model: "lab/small",
						total_tokens: 15,
						occurred_at_ms: at,
					}),
				])
			}
			const read = (path: string) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
					const body = (yield* Effect.promise(() => response.json())) as {
						readonly groups?: ReadonlyArray<{ readonly key: string | null }>
						readonly groups_truncated?: true
					}
					return {
						status: response.status,
						groups: body.groups?.length,
						truncated: body.groups_truncated,
						last: body.groups?.at(-1)?.key,
					}
				})
			const person = (n: number) => `person-${String(n).padStart(3, "0")}`

			yield* Effect.forEach(
				Array.from({ length: 100 }, (_, n) => n),
				(n) => spend(person(n), 1000 - n),
			)
			for (const path of ["/v1/runs", "/v1/usage"]) {
				expect(yield* read(`${path}?group_by=actor`), path).toEqual({
					status: 200,
					groups: 100,
					truncated: undefined,
					last: person(99),
				})
			}

			yield* spend(person(100), 1)
			for (const path of ["/v1/runs", "/v1/usage"]) {
				expect(yield* read(`${path}?group_by=actor`), path).toEqual({
					status: 200,
					groups: 100,
					truncated: true,
					last: person(99),
				})
				expect(yield* read(path), path).toMatchObject({ groups: undefined, truncated: undefined })
			}
			// The person left out is still found by name.
			for (const path of ["/v1/runs", "/v1/usage"]) {
				expect(yield* read(`${path}?group_by=actor&actor=${person(100)}`), path).toEqual({
					status: 200,
					groups: 1,
					truncated: undefined,
					last: person(100),
				})
			}

			// Usage from before people were recorded names no person.
			yield* spend(null, 5000)
			const byPerson = yield* sendRequest(fetch, {
				method: "GET",
				path: "/v1/usage?group_by=actor",
				headers: AUTH_HEADERS,
			})
			const grouped = (yield* Effect.promise(() => byPerson.json())) as {
				readonly groups: ReadonlyArray<unknown>
			}
			expect(grouped.groups[0]).toMatchObject({ key: null, cost_micro_usd: 5000 })
			const ofPerson = yield* sendRequest(fetch, {
				method: "GET",
				path: `/v1/usage?actor=${person(100)}`,
				headers: AUTH_HEADERS,
			})
			expect(yield* Effect.promise(() => ofPerson.json())).toMatchObject({
				totals: { requests: 1, cost_micro_usd: 1 },
				machine: { duration_ms: 0 },
				agent: { duration_ms: 0 },
				storage: null,
				data: [{ id: `mreq_${person(100)}` }],
				next_page: null,
			})
			const byModel = yield* sendRequest(fetch, {
				method: "GET",
				path: `/v1/usage?actor=${person(100)}&group_by=model`,
				headers: AUTH_HEADERS,
			})
			expect(byModel.status).toBe(400)
			expect(yield* Effect.promise(() => byModel.json())).toMatchObject({
				error: {
					message:
						"group_by=model cannot be used with actor: daily totals are not kept per person and model.",
				},
			})
		}).pipe(
			Effect.scoped,
			Effect.provide(Layer.provideMerge(TenantUsageStore, layer)),
			Effect.ensuring(Effect.promise(closeAll)),
		)
	},
	60_000,
)
