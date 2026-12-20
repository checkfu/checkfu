import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeAutomationRunObjectController } from "../src/Workflow/AutomationRun.do.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

interface RunBody {
	readonly id: string
	readonly status: string
	readonly result?: string
	readonly steps?: ReadonlyArray<AutomationRunStep>
}

const modelNode = (credential: string, prompt: string, out: string) => ({
	type: "model",
	model: "lab/small",
	provider_credential_id: credential,
	prompt,
	then: { out, error: "refused" },
})
const ends = {
	done: { type: "end", result: "answered" },
	refused: { type: "end", result: "refused" },
}

it(
	"records an automation run's model calls as usage, debits budgets with them, alerts on their limits and refuses calls a budget rules out",
	{ timeout: 60_000 },
	async () => {
		const prompts: Array<string> = []
		const alerts: Array<string> = []
		const { layer, closeAll, tenantClient } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				webhookAutoDrain: true,
				webhookSender: {
					send: ({ body }) =>
						Effect.sync(() => {
							alerts.push(body)
							return { kind: "response" as const, status: 200 }
						}),
				},
				workflowModelDispatch: (_workspace, _credential, body) =>
					Effect.sync(() => {
						prompts.push(body)
						return {
							status: 200,
							text: JSON.stringify({
								choices: [{ finish_reason: "stop", message: { content: "Summary" } }],
								usage: {
									prompt_tokens: 8,
									completion_tokens: 3,
									...(body.includes("unpriced")
										? {}
										: { cost: body.includes("costly") ? 0.0095 : 0.0025, is_byok: false }),
								},
							}),
						}
					}),
			},
		)
		const credentials = makeProviderCredentialTestStore()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					let keys = 0
					const call = <A>(method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, "idempotency-key": `spend-${++keys}` },
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as A,
							}
						})
					const runOnce = (automationId: string) =>
						Effect.gen(function* () {
							const queued = yield* call<RunBody>("POST", `/v1/automations/${automationId}/run`)
							expect(queued.status).toBe(201)
							const settled = yield* call<RunBody>(
								"GET",
								`/v1/automation_runs/${queued.body.id}`,
							).pipe(
								Effect.repeat({
									while: ({ body }) => body.status === "queued" || body.status === "running",
									schedule: Schedule.spaced("50 millis"),
									times: 40,
								}),
							)
							return settled.body
						})
					const budget = (hard_limit: number) =>
						call<{ readonly id: string; readonly spent_units: number }>("POST", "/v1/budgets", {
							name: `Cap ${hard_limit}`,
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "lifetime",
							soft_limit: 0,
							hard_limit,
							action: "block",
						})
					const spent = (id: string) =>
						Effect.map(
							call<{ readonly spent_units: number }>("GET", `/v1/budgets/${id}`),
							({ body }) => body.spent_units,
						)
					const ledger = () =>
						tenantClient
							.storeFor(DEFAULT_WORKSPACE_ID)
							.listUsageLedgerRows({ workspace_id: DEFAULT_WORKSPACE_ID })

					const credential = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/provider_credentials",
						{ provider: "openrouter", display_name: "Workflow model", key: "sk-or-fixture" },
					)
					expect(credential).toMatchObject({ status: 201 })
					const model = (prompt: string, out: string) => modelNode(credential.body.id, prompt, out)
					const hook = yield* call("POST", "/v1/webhooks", {
						url: "https://hooks.example.com/budgets",
						event_types: ["budget.threshold_reached", "budget.exceeded"],
					})
					expect(hook.status).toBe(201)
					const watch = yield* call<{ readonly id: string }>("POST", "/v1/budgets", {
						name: "Watch",
						scope_kind: "workspace",
						metric: "total_spend_micro_usd",
						window_kind: "lifetime",
						soft_limit: 2000,
						hard_limit: 6000,
						action: "alert",
					})
					expect(watch.status).toBe(201)

					const single = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Summarise",
						start: "summarise",
						nodes: { summarise: model("Summarise the day.", "done"), ...ends },
					})
					expect(single).toMatchObject({ status: 201 })

					const first = yield* runOnce(single.body.id)
					expect(first).toMatchObject({ status: "succeeded", result: "answered" })
					expect(ledger().entries).toMatchObject([
						{
							session_id: "",
							agent_id: "",
							automation_id: single.body.id,
							automation_run_id: first.id,
							model: "lab/small",
							input_tokens: 8,
							output_tokens: 3,
							total_tokens: 11,
							cost_micro_usd: 2500,
						},
					])

					const cap = yield* budget(4000)
					expect(cap.status).toBe(201)
					expect(yield* runOnce(single.body.id)).toMatchObject({ result: "answered" })
					expect(yield* spent(cap.body.id)).toBe(2500)
					expect(yield* runOnce(single.body.id)).toMatchObject({ result: "answered" })
					expect(yield* spent(cap.body.id)).toBe(5000)
					expect(prompts).toHaveLength(3)

					const refused = yield* runOnce(single.body.id)
					expect(refused).toMatchObject({
						result: "refused",
						steps: [{ node: "summarise", exit: "error", error: { type: "budget_reached" } }, {}],
					})
					expect(prompts).toHaveLength(3)
					expect(ledger().totals).toMatchObject({
						requests: 3,
						unpriced_requests: 0,
						cost_micro_usd: 7500,
					})

					expect((yield* call("POST", `/v1/budgets/${cap.body.id}/archive`)).status).toBe(200)
					const wide = yield* budget(1_000_000)
					const chain = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Two calls of unknown price",
						start: "one",
						nodes: {
							one: model("An unpriced call.", "two"),
							two: model("A second unpriced call.", "done"),
							...ends,
						},
					})
					expect(chain.status).toBe(201)
					const stopped = yield* runOnce(chain.body.id)
					expect(stopped).toMatchObject({
						result: "refused",
						steps: [
							{ node: "one", exit: "out" },
							{ node: "two", exit: "error", error: { type: "budget_unavailable" } },
							{},
						],
					})
					expect(prompts).toHaveLength(4)
					expect(yield* spent(wide.body.id)).toBe(0)
					const blocked = (id: string) =>
						Effect.map(
							call<{ readonly blocked_by_unpriced_request: boolean }>("GET", `/v1/budgets/${id}`),
							({ body }) => body.blocked_by_unpriced_request,
						)
					expect(yield* blocked(wide.body.id)).toBe(true)
					expect((yield* call("POST", `/v1/budgets/${wide.body.id}/pause`)).status).toBe(200)
					expect(yield* blocked(wide.body.id)).toBe(false)
					expect(ledger().totals).toMatchObject({
						requests: 4,
						unpriced_requests: 1,
						cost_micro_usd: 7500,
						total_tokens: 44,
					})

					expect((yield* call("POST", `/v1/budgets/${wide.body.id}/archive`)).status).toBe(200)
					const small = yield* budget(4000)
					const runaway = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "One costly call, then more",
						start: "costly",
						nodes: {
							costly: model("A costly call.", "after"),
							after: model("A call after the budget ran out twice over.", "done"),
							...ends,
						},
					})
					expect(runaway.status).toBe(201)
					const stopped2x = yield* runOnce(runaway.body.id)
					expect(stopped2x).toMatchObject({
						status: "failed",
						error: {
							type: "budget_exceeded",
							message:
								"One of the run's requests took a budget's spend to twice its limit, so the run was stopped.",
						},
						steps: [{ node: "costly", exit: "out" }],
					})
					expect(stopped2x.steps).toHaveLength(1)
					expect(prompts).toHaveLength(5)
					expect(yield* spent(small.body.id)).toBe(9500)
					expect(yield* spent(watch.body.id)).toBe(17_000)
					expect(
						alerts
							.map((body) => {
								const { data } = JSON.parse(body) as {
									readonly data: { readonly type: string; readonly id: string }
								}
								return `${data.type} ${data.id}`
							})
							.toSorted(),
					).toEqual(
						[
							`budget.threshold_reached ${watch.body.id}`,
							`budget.exceeded ${watch.body.id}`,
							`budget.exceeded ${cap.body.id}`,
							`budget.exceeded ${small.body.id}`,
						].toSorted(),
					)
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
			credentials.close()
			await closeAll()
		}
	},
)

it("delivers a run's model usage again from its alarm when the workspace did not take it", async () => {
	const db = makeTestDoSql()
	let now = Date.UTC(2026, 11, 14, 9, 0, 0)
	let alarmAt: number | null = null
	let reachable = false
	let stuck = 0
	const delivered: Array<string> = []
	const run = makeAutomationRunObjectController({
		sql: db.sql,
		now: () => now,
		alarmPlatform: {
			setAlarm: (at) => {
				alarmAt = at
			},
			deleteAlarm: () => {
				alarmAt = null
			},
		},
		deliverUsage: (usage) =>
			reachable
				? Effect.sync(() => {
						delivered.push(usage.id)
					})
				: Effect.die(new Error("workspace object unreachable")),
		onUsageStuck: () => {
			stuck += 1
		},
	})
	try {
		const spend = await Effect.runPromise(
			run.recordModelUsage(
				{
					id: "arun_1/call_1",
					workspace_id: "ws_default",
					session_id: "",
					agent_id: "",
					automation_id: "auto_1",
					automation_run_id: "arun_1",
					model: "lab/small",
					input_tokens: 8,
					output_tokens: 3,
					total_tokens: 11,
					cost_micro_usd: 2500,
					occurred_at_ms: now,
				},
				true,
			),
		)
		expect(spend).toEqual({ spent_micro_usd: 2500, unpriced_requests: 0 })
		expect(delivered).toEqual([])
		for (let attempt = 2; attempt <= 12; attempt += 1) {
			expect(stuck).toBe(0)
			expect(alarmAt).toBeGreaterThan(now)
			now = alarmAt ?? now
			await run.fireAlarm(now)
		}
		expect(stuck).toBe(1)
		reachable = true
		now = alarmAt ?? now
		await run.fireAlarm(now)
		expect(delivered).toEqual(["arun_1/call_1"])
		expect(alarmAt).toBeNull()
		expect(
			await Effect.runPromise(
				run.recordModelUsage(
					{
						id: "arun_1/call_1",
						workspace_id: "ws_default",
						session_id: "",
						agent_id: "",
						automation_id: "auto_1",
						automation_run_id: "arun_1",
						model: "lab/small",
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd: 0,
						occurred_at_ms: now,
					},
					false,
				),
			),
		).toEqual({ spent_micro_usd: 2500, unpriced_requests: 0 })
		expect(delivered).toEqual(["arun_1/call_1"])
	} finally {
		db.close()
	}
})
