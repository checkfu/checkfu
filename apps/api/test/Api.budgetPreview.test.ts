import { expect, it } from "@effect/vitest"
import { AgentId, DEFAULT_WORKSPACE_ID, SessionId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { UsageStore } from "../src/Usage/UsageStore.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

interface Answer {
	readonly id: string
	readonly secret?: string
	readonly hard_limit: number
	readonly spent_units: number
	readonly effect?: {
		readonly daily_average_units: number
		readonly reaches_limit_at: string | null
		readonly blocks_now: boolean
		readonly running_sessions: ReadonlyArray<string>
	}
	readonly data: ReadonlyArray<{ readonly action: string; readonly detail: unknown }>
}

it("previews a budget change without saving it, and keeps the reason of a saved one", async () => {
	const resume = Promise.withResolvers<void>()
	const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
		if (extractLastUserText(context) === "slow") {
			await resume.promise
		}
		return makeAssistantReply(model, null, "Done", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (
					method: string,
					path: string,
					body?: unknown,
					headers: Readonly<Record<string, string>> = AUTH_HEADERS,
				) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: { ...headers },
							...(body === undefined ? {} : { body }),
						})
						const answer = (yield* Effect.promise(() => response.json())) as Answer
						return { ...answer, status: response.status }
					})
				const created = yield* call("POST", "/v1/budgets", {
					name: "Team",
					metric: "total_tokens",
					window_kind: "lifetime",
					hard_limit: 1_000_000,
					action: "block",
				})
				const path = `/v1/budgets/${created.id}`
				const { id } = yield* createIdleSession(fetch)
				const send = (text: string) =>
					call("POST", `/v1/sessions/${id}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text }] }],
					})
				const now = yield* Clock.currentTimeMillis
				const row = {
					id: "usage_1",
					workspace_id: DEFAULT_WORKSPACE_ID,
					session_id: SessionId.make(id),
					agent_id: AgentId.make("agent_1"),
					model: "gpt-4o-mini",
					input_tokens: 400,
					output_tokens: 300,
					total_tokens: 700,
					cost_micro_usd: 1,
					occurred_at_ms: now,
				}
				const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
				yield* tenant.recordUsageSettlement(row)
				const usage = yield* UsageStore
				const recordAt = (usageId: string, daysAgo: number) =>
					usage.record({
						...row,
						id: usageId,
						occurred_at_ms: now - daysAgo * 86_400_000,
						automation_id: null,
						automation_run_id: null,
					})
				yield* recordAt("usage_1", 0)
				expect((yield* call("GET", path)).spent_units).toBe(700)

				const proposal = {
					name: "Proposed",
					metric: "total_tokens",
					window_kind: "lifetime",
					hard_limit: 1400,
					action: "block",
				}
				const planned = yield* call(
					"POST",
					"/v1/budgets",
					{ ...proposal, dry_run: true },
					{ ...AUTH_HEADERS, "idempotency-key": "trial" },
				)
				expect(planned.status).toBe(201)
				expect((yield* call("GET", "/v1/budgets/" + planned.id)).status).toBe(404)
				expect(planned).toMatchObject({
					spent_units: 0,
					effect: { blocks_now: false, daily_average_units: 700 },
				})
				const raise = call("POST", path, { hard_limit: 1400, dry_run: true })
				const higher = yield* raise
				expect(higher.effect).toMatchObject({
					daily_average_units: 700,
					blocks_now: false,
					running_sessions: [],
				})
				const days = (Date.parse(higher.effect?.reaches_limit_at ?? "") - now) / 86_400_000
				expect(days).toBeCloseTo(1, 1)
				yield* recordAt("usage_2", 2)
				expect((yield* raise).effect?.daily_average_units).toBe(Math.round(1400 / 3))
				// Use before the seven days only says that the scope is not new.
				yield* recordAt("usage_3", 20)
				expect((yield* raise).effect?.daily_average_units).toBe(200)
				expect((yield* call("GET", path)).hard_limit).toBe(1_000_000)

				yield* send("slow")
				yield* waitForSession(fetch, id, ({ status }) => status === "running")
				// The objects' alarms, which this world does not fire, list a running session and run.
				const listed = {
					workspace_id: DEFAULT_WORKSPACE_ID,
					created_at: now,
					agent_id: null,
					status: 0,
					resource_created_at: null,
					resource_name_search: null,
					resource_name_version: null,
					session_agent_version: null,
					session_title_search: null,
					file_name_search: null,
					file_session_id: null,
					deployment_id: null,
					run_trigger: null,
					run_has_error: null,
					run_status: null,
					session_status: null,
					session_status_seq: null,
					session_requires_action: 0,
				} as const
				yield* tenant.recordListingRows(
					[
						{
							...listed,
							kind: "session",
							id,
							session_status: "running",
							session_status_seq: now,
						},
						{ ...listed, kind: "deployment_run", id: "arun_1", run_status: "running" },
						{ ...listed, kind: "deployment_run", id: "arun_2", run_status: "completed" },
					],
					[],
				)
				const lower = { hard_limit: 500 }
				const preview = yield* call("POST", path, { ...lower, dry_run: true })
				expect([preview.status, preview.hard_limit]).toEqual([200, 500])
				expect(preview.effect).toMatchObject({
					reaches_limit_at: null,
					blocks_now: true,
					running_sessions: [id],
					running_automation_runs: ["arun_1"],
				})
				const key = yield* call("POST", "/v1/api_keys", {
					name: "Budgets only",
					scopes: ["budgets:write"],
				})
				const limited = yield* call(
					"POST",
					path,
					{ ...lower, dry_run: true },
					{ authorization: `Bearer ${key.secret ?? ""}` },
				)
				expect(limited.effect).toEqual({
					blocks_now: true,
					running_session_count: 1,
					running_automation_run_count: 1,
				})
				expect((yield* call("GET", path)).hard_limit).toBe(1_000_000)

				const refused = yield* call("POST", path, { ...lower, reason: "Not approved" })
				expect(refused).toMatchObject({
					status: 409,
					error: {
						resource_id: created.id,
						budget_effect: {
							blocks_now: true,
							running_sessions: [id],
							running_automation_runs: ["arun_1"],
						},
					},
				})
				const masked = yield* call("POST", path, lower, {
					authorization: `Bearer ${key.secret ?? ""}`,
				})
				expect(masked).toMatchObject({ status: 409, error: { budget_effect: limited.effect } })
				expect(JSON.stringify(masked)).not.toContain(id)
				expect(JSON.stringify(masked)).not.toContain("arun_1")
				expect((yield* call("POST", path, { ...lower, confirm: true })).status).toBe(409)
				expect((yield* call("GET", path)).hard_limit).toBe(1_000_000)
				const saved = yield* call("POST", path, { ...lower, confirm: true, reason: "Over plan" })
				expect([saved.status, saved.hard_limit, saved.effect]).toEqual([200, 500, undefined])
				const admitted = yield* (yield* SessionRunner).beginModelUsage({
					session_id: SessionId.make(id),
					workspace_id: DEFAULT_WORKSPACE_ID,
					request_id: "next",
					turn: 1,
					provider: "openai",
					model: "gpt-4o-mini",
				})
				expect(admitted).toEqual({ allowed: false, reason: "budget_reached" })
				const audit = yield* call("GET", "/v1/audit?limit=20")
				expect(JSON.stringify(audit)).toContain("Over plan")
				expect(JSON.stringify(audit)).not.toContain("Not approved")
				expect(JSON.stringify(audit)).not.toContain(planned.id)
				const savedProposal = yield* call(
					"POST",
					"/v1/budgets",
					{ ...proposal, hard_limit: 2000 },
					{ ...AUTH_HEADERS, "idempotency-key": "trial" },
				)
				expect(savedProposal.status).toBe(201)
				expect(savedProposal.id).not.toBe(planned.id)
			}).pipe(
				Effect.ensuring(Effect.sync(() => resume.resolve())),
				Effect.scoped,
				Effect.provide(layer),
			),
		)
	} finally {
		await closeAll()
	}
}, 20_000)
