import { AutomationId } from "@checkfu/domain/Automation"
import * as Option from "effect/Option"
import { makeRunUsage } from "../src/Workflow/AutomationRunUsage.ts"
import { TenantUsageStore } from "../src/Tenant/TenantDataStores.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionId } from "@checkfu/domain/Session"
import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import { emptyTokenCounts } from "@checkfu/pi/usage"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { expect, it, vi } from "vitest"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionRunner, makeSessionRunnerRemote } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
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
	readonly budget?: Readonly<Record<string, number>>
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

it.each([
	{
		name: "alerts on thresholds and refuses calls over the limit",
		malformed: false,
	},
	{
		name: "charges an incomplete reply once and admits the next model call under budget",
		malformed: true,
	},
])(
	"records Automation model usage against a blocking workspace budget and $name",
	{ timeout: 60_000 },
	async ({ malformed }) => {
		const prompts: Array<string> = []
		const alerts: Array<string> = []
		const { layer, closeAll, tenantClient, automationClient } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				// From the fourth model call on, no run answers about its budget.
				wrapAutomationClient: (client) => ({
					...client,
					forRun: (runId) => {
						const run = client.forRun(runId)
						return {
							...run,
							reportBudgetSpend: (report) =>
								prompts.length < 4 ? run.reportBudgetSpend(report) : Effect.die("out of reach"),
						}
					},
				}),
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
								choices: [
									{
										finish_reason: "stop",
										message: malformed && prompts.length === 1 ? {} : { content: "Summary" },
									},
								],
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
					const single = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Summarise",
						start: "summarise",
						nodes: { summarise: model("Summarise the day.", "done"), ...ends },
					})
					expect(single).toMatchObject({ status: 201 })

					if (malformed) {
						const cap = yield* budget(100_000)
						expect(cap.status).toBe(201)
						const run = yield* runOnce(single.body.id)
						expect(run).toMatchObject({
							result: "refused",
							steps: [
								{ node: "summarise", exit: "error", error: { type: "workflow_model_incomplete" } },
								{},
							],
						})
						yield* call("GET", `/v1/automation_runs/${run.id}`)
						expect(ledger()).toMatchObject({
							entries: [
								{
									automation_run_id: run.id,
									input_tokens: 8,
									output_tokens: 3,
									total_tokens: 11,
									cost_micro_usd: 2500,
								},
							],
							totals: { requests: 1, unpriced_requests: 0, cost_micro_usd: 2500 },
						})
						expect(yield* spent(cap.body.id)).toBe(2500)
						expect(yield* runOnce(single.body.id)).toMatchObject({ result: "answered" })
						expect(yield* spent(cap.body.id)).toBe(5000)
						expect(prompts).toHaveLength(2)

						const child = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
							name: "Ask once",
							start: "ask",
							run_budget_micro_usd: 100_000,
							nodes: { ask: model("Ask once.", "done"), ...ends },
						})
						const parent = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
							name: "Ask, then ask again",
							start: "delegate",
							run_budget_micro_usd: 2500,
							nodes: {
								delegate: {
									type: "run",
									automation_id: child.body.id,
									then: { out: "again", error: "refused" },
								},
								again: model("Ask again.", "done"),
								...ends,
							},
						})
						expect(parent.status).toBe(201)
						expect(yield* runOnce(parent.body.id)).toMatchObject({
							result: "refused",
							steps: [
								{ node: "delegate", exit: "out" },
								{
									node: "again",
									exit: "error",
									error: {
										type: "budget_reached",
										message: expect.stringContaining(
											"Raise `run_budget_micro_usd` on the Automation whose run is spent, then rerun.",
										),
									},
								},
								{},
							],
						})
						expect(prompts).toHaveLength(3)
						expect(yield* runOnce(parent.body.id)).toMatchObject({
							result: "refused",
							steps: [
								{ node: "delegate", exit: "out", output: { result: "answered" } },
								{ node: "again", exit: "error", error: { type: "budget_unavailable" } },
								{},
							],
						})
						expect(prompts).toHaveLength(4)
						const budgetOf = Effect.fnUntraced(function* (automation: string, number: number) {
							const read = yield* call<RunBody>(
								"GET",
								`/v1/automations/${automation}/runs/${number}`,
							)
							expect(read.status).toBe(200)
							return read.body.budget
						})
						const spentOnce = {
							spent_micro_usd: 2500,
							unpriced_requests: 0,
							unpriced_micro_usd: 0,
						}
						expect(yield* budgetOf(parent.body.id, 1)).toEqual({
							limit_micro_usd: 2500,
							...spentOnce,
						})
						expect(yield* budgetOf(child.body.id, 1)).toEqual({
							limit_micro_usd: 100_000,
							...spentOnce,
						})
						expect(yield* budgetOf(single.body.id, 1)).toBeUndefined()
						return
					}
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

					const store = tenantClient.storeFor(DEFAULT_WORKSPACE_ID)
					for (let i = 0; i < 99; i++) {
						expect(
							store.createWorkspaceBudget({
								id: "bdg_time_" + i,
								workspace_id: DEFAULT_WORKSPACE_ID,
								name: "Time " + i,
								scope_kind: "workspace",
								scope_resource_id: "",
								metric: "machine_ms",
								window_kind: "lifetime",
								soft_limit: 0,
								hard_limit: 1_000_000,
								action: "alert",
								period_key: "lifetime",
								now_ms: 1,
							}).ok,
						).toBe(true)
					}
					const cap = yield* budget(4000)
					expect(
						store.listWorkspaceBudgets({
							workspace_id: DEFAULT_WORKSPACE_ID,
							order: "asc",
							limit: 101,
						}).data[100]?.id,
					).toBe(cap.body.id)
					expect(cap.status).toBe(201)
					expect(yield* runOnce(single.body.id)).toMatchObject({ result: "answered" })
					expect(yield* spent(cap.body.id)).toBe(2500)
					expect(yield* runOnce(single.body.id)).toMatchObject({ result: "answered" })
					expect(yield* spent(cap.body.id)).toBe(5000)
					expect(prompts).toHaveLength(3)

					const refused = yield* runOnce(single.body.id)
					expect(refused).toMatchObject({
						result: "refused",
						steps: [
							{
								node: "summarise",
								exit: "error",
								error: {
									type: "budget_reached",
									message: expect.stringContaining(
										"A workspace admin can raise its `hard_limit` or pause it",
									),
								},
							},
							{},
						],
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
					const preview = yield* call<{ readonly effect: { readonly blocks_now: boolean } }>(
						"POST",
						`/v1/budgets/${wide.body.id}`,
						{ name: "Renamed", dry_run: true },
					)
					expect(preview.body.effect.blocks_now).toBe(true)
					const changeAction = (action: "alert" | "block", dry_run: boolean) =>
						call("POST", `/v1/budgets/${wide.body.id}`, { action, dry_run })
					expect((yield* changeAction("alert", true)).body).toMatchObject({
						blocked_by_unpriced_request: false,
						effect: { blocks_now: false },
					})
					expect(yield* blocked(wide.body.id)).toBe(true)
					expect((yield* changeAction("alert", false)).status).toBe(200)
					expect(yield* blocked(wide.body.id)).toBe(false)
					expect((yield* changeAction("block", true)).body).toMatchObject({
						blocked_by_unpriced_request: true,
						effect: { blocks_now: true },
					})
					expect((yield* changeAction("block", false)).status).toBe(409)
					expect(yield* blocked(wide.body.id)).toBe(false)
					expect(
						(yield* call("POST", `/v1/budgets/${wide.body.id}`, {
							action: "block",
							confirm: true,
							reason: "Stop while pricing is unknown",
						})).status,
					).toBe(200)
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
								"One of the run's requests took a budget of the workspace to twice its limit, so the run was stopped. A workspace admin can raise the budget's `hard_limit` or pause it; or wait for its window to end, then rerun.",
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
					expect((yield* call("POST", `/v1/budgets/${small.body.id}/archive`)).status).toBe(200)
					const tokenCap = (name: string) =>
						call<{ readonly id: string }>("POST", "/v1/budgets", {
							name,
							scope_kind: "workspace",
							metric: "total_tokens",
							window_kind: "lifetime",
							soft_limit: 0,
							hard_limit: 5,
							action: "block",
						})
					const tokens = yield* tokenCap("Token limit")
					expect(tokens.status).toBe(201)
					expect(yield* runOnce(single.body.id)).toMatchObject({
						status: "failed",
						error: { type: "budget_exceeded" },
						steps: [{ node: "summarise", exit: "out" }],
					})
					expect(yield* spent(tokens.body.id)).toBe(11)
					expect(prompts).toHaveLength(6)
					expect((yield* call("POST", `/v1/budgets/${tokens.body.id}/archive`)).status).toBe(200)
					const delayed = yield* tokenCap("Delayed token ledger")
					expect(delayed.status).toBe(201)
					const unavailable = vi.spyOn(store, "recordUsageSettlement").mockImplementation(() => {
						throw new Error("Usage ledger unavailable")
					})
					const delayedRun = yield* runOnce(single.body.id)
					expect(unavailable).toHaveBeenCalled()
					unavailable.mockRestore()
					expect(delayedRun).toMatchObject({
						status: "failed",
						error: { type: "budget_exceeded" },
						steps: [{ node: "summarise", exit: "out" }],
					})
					expect(yield* spent(delayed.body.id)).toBe(11)
					const notice = () => alerts.filter((body) => body.includes(delayed.body.id))
					expect(notice()).toHaveLength(0)
					const alarm = automationClient.getScheduledRunAlarm(delayedRun.id)
					expect(alarm).not.toBeNull()
					yield* Effect.promise(() => automationClient.fireRunAlarm(delayedRun.id, alarm ?? 0))
					expect(yield* spent(delayed.body.id)).toBe(11)
					expect(notice()).toHaveLength(1)
					expect(prompts).toHaveLength(7)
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

it.each([
	// 600 tokens at $0.40, 400 from the cache at $0.10 and 100 of output at $1.60 a million.
	{ provider: "openai", model: "openai/gpt-4.1-mini", cost: 440 },
	{ provider: "groq", model: "openai/gpt-oss-120b", cost: 337 },
	{ provider: "fireworks-ai", model: "accounts/fireworks/models/glm-5p3", cost: 1384 },
	{ provider: "fireworks-ai", model: "fireworks-ai/accounts/fireworks/models/glm-5p3", cost: 1384 },
	// Its list has no cached price: all 1000 at $0.80 and 100 of output at $4 a million.
	{ provider: "groq", model: "qwen/qwen3.8-27b", cost: 1200 },
	{ provider: "openai", model: "openai/a-model-no-list-has", cost: undefined },
	// The list says zero for it.
	{ provider: "google-gemini", model: "google-gemini/gemma-4-31b-it", cost: 0 },
])(
	"holds a blocking budget to the listed price of a $model step",
	{ timeout: 60_000 },
	async ({ provider, model, cost }) => {
		let sent = 0
		const credentials = makeProviderCredentialTestStore(async (input, init) => {
			const isPost = new Request(input, init).method === "POST"
			sent += isPost ? 1 : 0
			return Response.json(
				isPost
					? {
							choices: [{ finish_reason: "stop", message: { content: "Summary" } }],
							usage: {
								prompt_tokens: 1000,
								completion_tokens: 100,
								prompt_tokens_details: { cached_tokens: 400 },
							},
						}
					: { object: "list", data: [] },
			)
		})
		const { layer, closeAll } = makePiDurableTestLayer(
			async (used) => makeAssistantReply(used, null, "ok", 1, 1),
			{
				metered: true,
				workflowModelDispatch: (workspace, credential, body) =>
					Effect.promise(() =>
						credentials.store.dispatchWorkflowModel(workspace, credential, body),
					),
			},
		)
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
								headers: { ...AUTH_HEADERS, "idempotency-key": `priced-${++keys}` },
								...(body === undefined ? {} : { body }),
							})
							return (yield* Effect.promise(() => response.json())) as A
						})
					const credential = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/provider_credentials",
						{ provider, display_name: "Workflow model", key: "sk-fixture-of-a-workspace" },
					)
					const automation = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Summarise",
						start: "summarise",
						nodes: {
							summarise: {
								...modelNode(credential.id, "Summarise the day.", "done"),
								model,
							},
							...ends,
						},
					})
					expect(automation).toHaveProperty("id")
					const budget = yield* call<{ readonly id: string }>("POST", "/v1/budgets", {
						name: "Cap",
						scope_kind: "workspace",
						metric: "total_spend_micro_usd",
						window_kind: "lifetime",
						soft_limit: 0,
						hard_limit: 1_000_000,
						action: "block",
					})
					const runOnce = Effect.gen(function* () {
						const queued = yield* call<RunBody>("POST", `/v1/automations/${automation.id}/run`)
						return yield* call<RunBody>("GET", `/v1/automation_runs/${queued.id}`).pipe(
							Effect.repeat({
								while: ({ status }) => status === "queued" || status === "running",
								schedule: Schedule.spaced("50 millis"),
								times: 40,
							}),
						)
					})

					expect(yield* runOnce).toMatchObject({ result: "answered" })
					expect(yield* call("GET", "/v1/usage")).toMatchObject({
						totals: {
							requests: 1,
							cost_micro_usd: cost ?? 0,
							unpriced_requests: cost === undefined ? 1 : 0,
						},
					})
					expect(yield* call("GET", `/v1/budgets/${budget.id}`)).toMatchObject({
						spent_units: cost ?? 0,
						blocked_by_unpriced_request: cost === undefined,
					})

					const next = yield* runOnce
					expect(sent).toBe(cost === undefined ? 1 : 2)
					expect(next).toMatchObject(
						cost === undefined
							? {
									result: "refused",
									steps: [
										{
											error: {
												type: "budget_unavailable",
												message: expect.stringContaining("may be from another run or a Session"),
											},
										},
										{},
									],
								}
							: { result: "answered" },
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

it.each([
	{ answer: "HTTP 429", status: 429, unknown: false },
	{ answer: "HTTP 503", status: 503, unknown: false },
	{ answer: "HTTP 504", status: 504, unknown: true },
	{ answer: "more than it reads", status: 200, bytes: 600 * 1024, unknown: true },
	{ answer: "text that is not UTF-8", status: 200, bytes: 1, unknown: true },
])(
	"counts a model step answered with $answer at an unknown price: $unknown",
	{ timeout: 60_000 },
	async ({ status, bytes = 0, unknown }) => {
		const credentials = makeProviderCredentialTestStore(async (input, init) =>
			new Request(input, init).method === "POST"
				? new Response(new Uint8Array(bytes).fill(0xff), { status })
				: Response.json({ object: "list", data: [] }),
		)
		const { layer, closeAll } = makePiDurableTestLayer(
			async (used) => makeAssistantReply(used, null, "ok", 1, 1),
			{
				metered: true,
				workflowModelDispatch: (workspace, credential, body) =>
					Effect.promise(() =>
						credentials.store.dispatchWorkflowModel(workspace, credential, body),
					),
			},
		)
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
								headers: { ...AUTH_HEADERS, "idempotency-key": `refused-${++keys}` },
								...(body === undefined ? {} : { body }),
							})
							return (yield* Effect.promise(() => response.json())) as A
						})
					const credential = yield* call<{ readonly id: string }>(
						"POST",
						"/v1/provider_credentials",
						{ provider: "openai", display_name: "Model", key: "sk-fixture-of-a-workspace" },
					)
					const automation = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
						name: "Summarise",
						start: "summarise",
						nodes: { summarise: modelNode(credential.id, "Summarise the day.", "done"), ...ends },
					})
					const budget = yield* call<{ readonly id: string }>("POST", "/v1/budgets", {
						name: "Cap",
						scope_kind: "workspace",
						metric: "total_spend_micro_usd",
						window_kind: "lifetime",
						hard_limit: 1_000_000,
						action: "block",
					})
					const queued = yield* call<RunBody>("POST", `/v1/automations/${automation.id}/run`)
					const run = yield* call<RunBody>("GET", `/v1/automation_runs/${queued.id}`).pipe(
						Effect.repeat({
							while: ({ status: at }) => at === "queued" || at === "running",
							schedule: Schedule.spaced("50 millis"),
							times: 40,
						}),
					)
					expect(run).toMatchObject({
						result: "refused",
						steps: [
							{
								error:
									status === 200
										? { type: "workflow_model_incomplete" }
										: {
												type: "workflow_model_unavailable",
												message: expect.stringContaining(`HTTP ${status}`),
											},
							},
							{},
						],
					})
					expect(yield* call("GET", `/v1/budgets/${budget.id}`)).toMatchObject({
						blocked_by_unpriced_request: unknown,
						spent_units: 0,
					})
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

it.each([
	"raise",
	"new",
	"daily",
	"active",
	"parallel",
	"race",
	"token",
	"run",
	"previous",
	"unavailable",
] as const)(
	"checks delayed unpriced model usage against the right budgets (%s)",
	async (scenario) => {
		const now = Date.now()
		const day = 86_400_000
		const runs = makeAutomationClientMemory(() => now, { autoFireAlarms: false })
		const tenants = makeTenantClientMemory(() => now)
		const store = tenants.storeFor(DEFAULT_WORKSPACE_ID)
		const rootRunId = "arun_delay"
		const root = runs.service.forRun(rootRunId)
		const budget = {
			id: "bdg_calls",
			workspace_id: DEFAULT_WORKSPACE_ID,
			name: "Model usage",
			scope_kind: "workspace",
			scope_resource_id: "",
			metric: scenario === "token" ? "total_tokens" : "total_spend_micro_usd",
			window_kind: scenario === "daily" ? "daily" : "lifetime",
			soft_limit: 0,
			hard_limit: 1000,
			action: "block",
			period_key:
				scenario === "daily" ? new Date(now - day).toISOString().slice(0, 10) : "lifetime",
		} as const
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const capped = scenario === "run"
					yield* root.initRun({
						runId: rootRunId,
						automationId: "auto_1",
						tenantId: DEFAULT_WORKSPACE_ID,
						triggerJson: "{}",
						graphJson: capped ? '{"run_budget_micro_usd":1000}' : "{}",
					})
					if (scenario !== "new") {
						expect(store.createWorkspaceBudget({ ...budget, now_ms: now - 2 * day }).ok).toBe(true)
					}
					runs.setUsageDelivery((usage) =>
						usage.id === "later"
							? Effect.sync(() => {
									store.recordUsageSettlement(usage)
								})
							: Effect.die("delayed"),
					)
					const add = (id: string, occurred_at_ms: number, input_tokens = 6) =>
						root.recordModelUsage(
							{
								id,
								workspace_id: DEFAULT_WORKSPACE_ID,
								session_id: "",
								agent_id: "",
								automation_id: "auto_1",
								automation_run_id: rootRunId,
								model: "lab/small",
								input_tokens,
								output_tokens: 1,
								total_tokens: input_tokens + 1,
								cost_micro_usd: 0,
								occurred_at_ms,
							},
							false,
						)
					yield* add("old", now - day)
					if (scenario === "new") {
						expect(store.createWorkspaceBudget({ ...budget, now_ms: now - 2000 }).ok).toBe(true)
					}
					if (scenario === "raise" || scenario === "run" || scenario === "active") {
						expect(
							store.updateWorkspaceBudget({ ...budget, hard_limit: 2000, now_ms: now - 2000 }).ok,
						).toBe(true)
					}
					if (scenario === "active" || scenario === "parallel") {
						yield* Effect.all([add("current", now - 1000), add("other", now - day)], {
							concurrency: "unbounded",
						})
						yield* add("later", scenario === "parallel" ? now - 500 : now - day)
						expect(runs.runStoreFor(rootRunId).nextUsageAttemptAt()).not.toBeNull()
						expect(store.getWorkspaceBudget(budget.id)?.unpriced_period_key === "lifetime").toBe(
							scenario === "parallel",
						)
					}
					const deliver = Effect.promise(() => {
						runs.setUsageDelivery((usage) =>
							Effect.sync(() => {
								store.recordUsageSettlement(usage)
							}),
						)
						return runs.fireRunAlarm(rootRunId, now + day)
					})
					const { usageOfRun } = makeRunUsage({
						automations: {
							...runs.service,
							forRun: () => ({
								...root,
								getModelSpend: () => {
									// v0.0.10 returns the run's totals without delivery state.
									if (scenario === "previous") {
										return Effect.sync(() => runs.runStoreFor(rootRunId).getModelSpend())
									}
									return scenario === "race"
										? Effect.andThen(deliver, root.getModelSpend())
										: root.getModelSpend()
								},
							}),
						},
						tenants:
							scenario === "unavailable"
								? {
										...tenants.service,
										forTenant: (id) => ({
											...tenants.service.forTenant(id),
											settleWorkspaceBudgets: () => Effect.die("write failed"),
										}),
									}
								: tenants.service,
						judgmentOpt: Option.none(),
					})
					const usage = usageOfRun(
						{
							runId: rootRunId,
							rootRunId,
							automationId: AutomationId.make("auto_1"),
							workspaceId: DEFAULT_WORKSPACE_ID,
							trigger: {
								run: 1,
								automation_name: "Workflow",
								automation_revision: 1,
								trigger_type: "manual",
								scheduled_at: null,
								session_id: "",
								agent_id: null,
								agent_version: null,
								environment_id: null,
								text: null,
							},
						},
						root,
						capped,
						{},
						(update) => Effect.succeed(update({})),
					)
					const result = yield* usage.admitModelCall.pipe(
						Effect.catch((error) => Effect.succeed(error)),
					)
					if (
						scenario === "active" ||
						scenario === "parallel" ||
						scenario === "race" ||
						scenario === "run" ||
						scenario === "previous" ||
						scenario === "unavailable"
					) {
						expect(result).toMatchObject({ error_type: "budget_unavailable" })
						if (scenario === "run") {
							expect(result).toHaveProperty("message", expect.stringContaining("run's budget"))
						}
					} else {
						expect(result).toBe(scenario === "token" ? "open" : "guarded")
					}
					yield* deliver
					expect(runs.runStoreFor(rootRunId).nextUsageAttemptAt()).toBeNull()
					expect(store.getWorkspaceBudget(budget.id)?.spent_units).toBe(
						scenario === "token" ? 7 : 0,
					)
					const confirmed = yield* usage.admitModelCall.pipe(
						Effect.catch((error) => Effect.succeed(error)),
					)
					expect(confirmed).toEqual(
						scenario === "unavailable"
							? expect.objectContaining({ error_type: "budget_unavailable" })
							: result,
					)
					if (scenario === "token") {
						// Recovery reports a lost reply without tokens. The original charge still takes this budget to twice its limit.
						const marker = `${rootRunId}/interrupted`
						expect(yield* root.claimDispatch(marker)).toBe(true)
						runs.setUsageDelivery(() => Effect.die("delayed"))
						yield* add(marker, now, 1992)
						expect((yield* root.getDetails()).spend_stopped).toBe(false)
						expect(yield* usage.countLostRequest("interrupted", "lab/small")).toMatchObject({
							stored: false,
						})
						expect((yield* root.getDetails()).spend_stopped).toBe(true)
						expect(store.getWorkspaceBudget(budget.id)?.spent_units).toBe(2000)
						yield* deliver
						expect(store.getWorkspaceBudget(budget.id)?.spent_units).toBe(2000)
					}
				}),
			)
		} finally {
			runs.close()
			tenants.close()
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
		expect(spend).toEqual({
			spent_micro_usd: 2500,
			unpriced_requests: 0,
			stored: true,
			pending_delivery: {
				total_tokens: 11,
				cost_micro_usd: 2500,
				occurred_at_ms: now,
				unpriced: false,
			},
		})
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
		).toEqual({
			spent_micro_usd: 2500,
			unpriced_requests: 0,
			stored: false,
			previous: { input_tokens: 8, output_tokens: 3, cost_micro_usd: 2500, unpriced: false },
		})
		expect(delivered).toEqual(["arun_1/call_1"])
	} finally {
		db.close()
	}
})

it("delivers delayed time receipts for distinct automation and manual turns of one Session", async () => {
	let now = Date.UTC(2026, 11, 11, 12)
	const tenants = makeTenantClientMemory(() => now)
	const sessions = makeSessionClientMemory(() => now, { tenants: tenants.service })
	const id = "sesn_shared"
	const session = sessions.controllerFor(id)
	try {
		session.store.initSession({
			sessionId: id,
			tenantId: DEFAULT_WORKSPACE_ID,
			agentId: "agnt_shared",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openai/gpt-4o-mini",
		})
		for (const [turn, automationId] of [
			[1, "auto_a"],
			[2, "auto_b"],
			[3, undefined],
			[4, "auto_a"],
		] as const) {
			const event = (type: string, payload: unknown = {}) =>
				session.store.appendEvent({ eventId: type + turn, turn, type, payload })
			const submit = (inputId: string, owner?: string) =>
				session.store.submitUserInput({
					inputId,
					runId: "run_" + turn,
					text: inputId,
					images: [],
					maxPending: 8,
					eventPayload: { type: "user.message", content: [{ type: "text", text: inputId }] },
					awaitingAdmission: turn === 2 || turn === 4,
					...(owner === undefined ? {} : { automationId: owner }),
				})
			const submitted = await submit("msg" + turn, automationId)
			if (turn === 4) {
				await submit("manual")
			}
			if (submitted.status === "queued") {
				session.store.drainPendingInputs({ runId: "run_" + turn })
			}
			expect(session.store.getState().turn).toBe(turn)
			await event("session.status_running")
			await event("agent.tool_result", { machine: { duration_ms: turn * 100, setup_ms: 4 } })
			now += turn * 1000
			session.store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			await event("session.status_idle")
		}
		await Effect.runPromise(session.flushTenantOutbox())
		const store = tenants.storeFor(DEFAULT_WORKSPACE_ID)
		const scope = { workspace_id: DEFAULT_WORKSPACE_ID, session_id: id }
		expect(store.listUsageLedgerRows({ ...scope, automation_id: "auto_a" })).toMatchObject({
			agent_ms: 1000,
			machine_ms: 104,
		})
		expect(store.listUsageLedgerRows({ ...scope, automation_id: "auto_b" })).toMatchObject({
			agent_ms: 2000,
			machine_ms: 204,
		})
		expect(store.listUsageLedgerRows(scope)).toMatchObject({ agent_ms: 10_000, machine_ms: 1016 })
	} finally {
		sessions.close()
		tenants.close()
	}
})

it(
	"attributes time from a workflow Agent node through the usage API",
	{ timeout: 60_000 },
	async () => {
		const { layer, closeAll, sessionClient, tenantClient } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					let keys = 0
					const request = <A>(method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, "idempotency-key": "time-" + ++keys },
								...(body === undefined ? {} : { body }),
							})
							const data = yield* Effect.promise(() => response.json())
							expect(response.ok, JSON.stringify(data)).toBe(true)
							return data as A
						})
					const agent = yield* request<{ id: string }>("POST", "/v1/agents", {
						name: "Reporter",
						model: "gpt-4o-mini",
					})
					const environment = yield* request<{ id: string }>("POST", "/v1/environments", {
						name: "Default",
					})
					const owner = yield* request<{ id: string }>("POST", "/v1/automations", {
						name: "Review",
						start: "review",
						nodes: {
							finish: { type: "end", result: "reviewed" },
							review: {
								type: "agent",
								agent: { type: "agent", id: agent.id, version: 1 },
								environment_id: environment.id,
								prompt: "Review.",
								then: { done: "finish", needs_action: null, error: null },
							},
						},
					})
					const run = yield* request<RunBody>("POST", "/v1/automations/" + owner.id + "/run")
					const result = yield* request<RunBody>("GET", "/v1/automation_runs/" + run.id).pipe(
						Effect.repeat({
							while: (r) =>
								r.status === "queued" || r.status === "running" || r.status === "started",
							schedule: Schedule.spaced("50 millis"),
							times: 80,
						}),
					)
					expect(result.status).toBe("succeeded")
					const sessionId = result.steps?.[0]?.session_id
					if (!sessionId) {
						throw new Error("Missing Agent Session")
					}
					const controller = sessionClient.controllerFor(sessionId)
					yield* controller.appendEvent({
						type: "agent.tool_result",
						turn: 1,
						eventId: "tool_time",
						payload: { machine: { duration_ms: 1004 } },
					})
					yield* controller.appendEvent({
						type: "session.machine_used",
						turn: 1,
						eventId: "manual_request",
						payload: {
							type: "session.machine_used",
							reason: "request",
							machine: { duration_ms: 700, setup_ms: 50 },
						},
					})
					yield* controller.flushTenantOutbox()
					type Time = { machine: { duration_ms: number }; agent: { duration_ms: number } }
					const session = yield* request<Time>("GET", "/v1/usage?session_id=" + sessionId)
					expect(session.machine.duration_ms).toBe(1754)
					const usage = yield* request<Time>("GET", "/v1/usage?automation_id=" + owner.id)
					expect(usage.machine.duration_ms).toBe(1004)
					expect(usage.agent.duration_ms).toBeGreaterThan(0)
					const series = yield* request<{ buckets: ReadonlyArray<Time> }>(
						"GET",
						"/v1/usage/series?granularity=hour&automation_id=" + owner.id,
					)
					expect(series.buckets).toMatchObject([{ machine: usage.machine, agent: usage.agent }])
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.merge(layer, TenantUsageStore.pipe(Layer.provide(tenantClient.layer))),
					),
				),
			)
		} finally {
			await closeAll()
		}
	},
)

it("keeps why an agent's turn stopped when the limit it names is not known here", async () => {
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			wrapSessionClient: (client) => ({
				forSession: (id) => {
					const object = client.forSession(id)
					return {
						...object,
						listEvents: (query) =>
							Effect.map(object.listEvents(query), (page) => ({
								...page,
								data: page.data.map((event) =>
									event.type === "session.status_idle"
										? {
												...event,
												payloadJson: JSON.stringify({
													stop_reason: { type: "budget_unavailable" },
													budget_stop: { reason: "unpriced_request", budget: null, limit: "later" },
												}),
											}
										: event,
								),
							})),
					}
				},
			}),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, { method, path, headers: AUTH_HEADERS, body }),
						(response) => Effect.promise(async () => (await response.json()) as A),
					)
				type Created = { readonly id: string }
				const agent = yield* call<Created>("POST", "/v1/agents", {
					name: "Planner",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<Created>("POST", "/v1/environments", { name: "Plan" })
				const automation = yield* call<Created>("POST", "/v1/automations", {
					name: "Plan",
					agent: agent.id,
					environment_id: environment.id,
					start: "plan",
					nodes: {
						plan: {
							type: "agent",
							prompt: "Plan.",
							then: { done: null, needs_action: null, error: null },
						},
					},
				})
				const queued = yield* call<Created>("POST", `/v1/automations/${automation.id}/run`)
				const run = yield* call<RunBody>("GET", `/v1/automation_runs/${queued.id}`).pipe(
					Effect.repeat({
						until: ({ status }) => status !== "queued" && status !== "running",
						schedule: Schedule.spaced("50 millis"),
						times: 200,
					}),
				)
				expect(run.steps).toMatchObject([
					{
						exit: "error",
						error: {
							type: "budget_unavailable",
							message: "A spend limit stopped the agent's turn. Open its Session to see which.",
						},
					},
				])
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("holds the Sessions of a run to one budget, and opens no further one once it is spent", async () => {
	const first = Promise.withResolvers<void>()
	const held = Promise.withResolvers<void>()
	let turns = 0
	const world = makePiDurableTestLayer(async (model) => {
		turns += 1
		await (turns === 1 ? first : held).promise
		return makeAssistantReply(model, null, "ok", 1, 1)
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const runner = yield* SessionRunner
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, { method, path, headers: AUTH_HEADERS, body }),
						(response) => Effect.promise(async () => (await response.json()) as A),
					)
				const until = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
					read.pipe(
						Effect.repeat({
							until: done,
							schedule: Schedule.spaced("50 millis"),
							times: 200,
						}),
					)
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Classifier",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Classify",
				})
				const automation = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
					name: "Classify",
					agent: agent.id,
					environment_id: environment.id,
					run_budget_micro_usd: 1000,
					start: "classify",
					nodes: {
						classify: {
							type: "batch",
							items: "{{trigger.body.items}}",
							prompt: "Classify {{trigger.item}}.",
							concurrency: 2,
							then: { out: "done", error: null },
						},
						done: { type: "end", result: "{{nodes.classify.output.failed}} failed" },
					},
				})
				const queued = yield* call<{ readonly id: string; readonly run: number }>(
					"POST",
					`/v1/automations/${automation.id}/run_with_input`,
					{ input: { items: ["a", "b", "c"] } },
				)
				yield* until(
					Effect.sync(() => turns),
					(count) => count === 2,
				)
				const item = (index: number) =>
					SessionId.make(`sess_${automation.id}_${queued.run}_classify_${index}`)
				const begin = (index: number, request_id: string, turn = 1) =>
					runner.beginModelUsage({
						session_id: item(index),
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn,
						provider: "openai",
						model: "gpt-4o-mini",
					})
				const settle = (index: number, request_id: string, cost_micro_usd: number) =>
					runner.settleModelUsage({
						session_id: item(index),
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: agent.id,
						request_id,
						status: "settled",
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd,
						priced: true,
						budget_run_id: queued.id,
					})
				expect(yield* begin(0, "a1")).toEqual({ allowed: true, capped: true })
				expect(yield* begin(1, "b1")).toEqual({ allowed: true, capped: true })
				yield* settle(0, "a1", 600)
				expect(yield* begin(1, "b2")).toEqual({ allowed: true, capped: true })
				yield* settle(1, "b1", 300)
				yield* settle(1, "b2", 100)
				const refused = { allowed: false, reason: "budget_reached" }
				expect(yield* begin(0, "a2")).toEqual(refused)
				expect(yield* begin(1, "b3")).toEqual(refused)
				first.resolve()
				const states = Effect.forEach([0, 1], (index) =>
					world.sessionClient.controllerFor(item(index)).getState(),
				)
				const ended = (yield* until(states, (all) =>
					all.some(({ status }) => status === "idle"),
				)).findIndex(({ status }) => status === "idle")
				// A later turn of a Session of the run spends from the same budget, whoever started it.
				yield* runner.sendUserMessage({
					session_id: item(ended),
					workspace_id: DEFAULT_WORKSPACE_ID,
					text: "Go on.",
				})
				yield* until(
					Effect.sync(() => turns),
					(count) => count === 3,
				)
				expect(yield* begin(ended, "later", 2)).toEqual(refused)
				held.resolve()
				const run = yield* until(
					call<RunBody>("GET", `/v1/automation_runs/${queued.id}`),
					({ status }) => status !== "queued" && status !== "running",
				)
				// These models do not ask before a call, so both open Sessions still give their reply.
				expect(run.result).toBe("1 failed")
				expect(run.budget).toEqual({
					limit_micro_usd: 1000,
					spent_micro_usd: 1000,
					unpriced_requests: 0,
					unpriced_micro_usd: 0,
				})
				expect(turns).toBe(3)
				expect(
					yield* call("GET", `/v1/automation_runs/${queued.id}/steps/classify/batch_items`),
				).toMatchObject({
					data: [{}, {}, { index: 2, session_id: null, error: { type: "budget_reached" } }],
				})
				expect(
					yield* call("POST", `/v1/automations/${automation.id}`, { run_budget_micro_usd: null }),
				).not.toHaveProperty("run_budget_micro_usd")
			}).pipe(
				// The layer closes only once every turn has its reply, so a failed check must release them.
				Effect.ensuring(
					Effect.sync(() => {
						first.resolve()
						held.resolve()
					}),
				),
				Effect.scoped,
				Effect.provide(world.layer),
			),
		)
	} finally {
		await world.closeAll()
	}
}, 60_000)

it("holds the turns its runs start in a subagent, a second message too, and no work a person starts afterwards", async () => {
	const waiting: Array<() => void> = []
	const world = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			beforePrepare: () =>
				Effect.promise(
					() =>
						new Promise<void>((resolve) => {
							waiting.push(resolve)
						}),
				),
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const runner = yield* SessionRunner
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, { method, path, headers: AUTH_HEADERS, body }),
						(response) => Effect.promise(async () => (await response.json()) as A),
					)
				const started = (count: number) =>
					Effect.sync(() => waiting.length).pipe(
						Effect.repeat({
							until: (length) => length === count,
							schedule: Schedule.spaced("25 millis"),
							times: 200,
						}),
					)
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Report",
				})
				const automation = yield* call<{ readonly id: string }>("POST", "/v1/automations", {
					name: "Report",
					agent: agent.id,
					environment_id: environment.id,
					run_budget_micro_usd: 1000,
					start: "work",
					nodes: { work: { type: "agent", prompt: "Write the report." } },
				})
				const { id: runId } = yield* call<{ readonly id: string }>(
					"POST",
					`/v1/automations/${automation.id}/run_with_input`,
					{ input: {} },
				)
				yield* started(1)
				const read = call<RunBody>("GET", `/v1/automation_runs/${runId}`)
				const spent = Effect.map(read, ({ budget }) => budget?.["spent_micro_usd"])
				const UNKNOWN = { most: 200 }
				// The step is the run's last, so the run is over while its Session works.
				expect((yield* read).status).toBe("started")
				const { data } = yield* call<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					"GET",
					"/v1/sessions",
				)
				const parent = SessionId.make(data[0]!.id)
				const subagent = (turn: number, task: number, request: Readonly<Record<string, string>>) =>
					Effect.map(sessionSubagent(parent, turn, task, JSON.stringify(request)), (answer) => {
						expect(answer.is_error, answer.text).toBe(false)
						return SessionId.make(answer.subagent_session_id ?? parent)
					})
				const begin = (
					session_id: SessionId,
					turn: number,
					request_id: string,
					max_cost_micro_usd = 0,
				) =>
					runner.beginModelUsage({
						session_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						request_id,
						turn,
						provider: "openai",
						model: "gpt-4o-mini",
						max_cost_micro_usd,
					})
				const spend = (
					session_id: SessionId,
					turn: number,
					request_id: string,
					cost: number | typeof UNKNOWN,
				) =>
					Effect.gen(function* () {
						const known = typeof cost === "number"
						expect(
							yield* begin(session_id, turn, request_id, known ? cost : cost.most),
						).toMatchObject({ allowed: true })
						yield* runner.settleModelUsage({
							session_id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							agent_id: agent.id,
							request_id,
							status: "settled",
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: known ? cost : 0,
							priced: known,
							budget_run_id: runId,
						})
					})
				const idle = (session: SessionId) =>
					world.sessionClient
						.controllerFor(session)
						.getState()
						.pipe(
							Effect.repeat({
								until: ({ status }) => status === "idle",
								schedule: Schedule.spaced("25 millis"),
								times: 200,
							}),
						)

				const first = yield* subagent(1, 0, { op: "start", task: "Research" })
				yield* started(2)
				yield* spend(first, 1, "task", 400)
				yield* spend(first, 1, "stopped halfway", UNKNOWN)
				waiting[1]!()
				yield* idle(first)
				const send = (path: string) => call("POST", `/v1/sessions/${path}/runs`, { prompt: "More" })
				yield* send(first)
				yield* started(3)
				yield* spend(first, 2, "a person's", 5000)
				expect((yield* read).budget).toEqual({
					limit_micro_usd: 1000,
					spent_micro_usd: 400,
					unpriced_requests: 1,
					unpriced_micro_usd: 200,
				})
				waiting[2]!()
				yield* idle(first)
				yield* subagent(1, 1, { op: "message", subagent_id: first, text: "Again" })
				yield* started(4)
				yield* spend(first, 3, "second message", 500)
				expect(yield* spent).toBe(900)
				expect(
					yield* sessionSubagent(parent, 1, 2, '{"op":"start","task":"One more"}'),
				).toMatchObject({
					is_error: true,
					text: "The budget of the Automation run this session works for is spent, so no subagent starts.",
				})
				const refused = { allowed: false, reason: "budget_reached" }
				expect(yield* begin(first, 3, "over")).toEqual(refused)
				expect(yield* begin(parent, 1, "over too")).toEqual(refused)

				waiting[0]!()
				yield* idle(parent)
				yield* send(parent)
				yield* started(5)
				const second = yield* subagent(2, 0, { op: "start", task: "Look again" })
				yield* started(6)
				yield* spend(second, 1, "of later work", 700)
				expect(yield* spent).toBe(900)
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						for (const resume of waiting) {
							resume()
						}
					}),
				),
				Effect.scoped,
				Effect.provide(world.layer),
			),
		)
	} finally {
		await world.closeAll()
	}
}, 60_000)

it("counts a request of unknown cost at its most toward each budget above it, and stops at one without a maximum", async () => {
	const runs = makeAutomationClientMemory(() => 0, { autoFireAlarms: false })
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const run = runs.service.forRun("arun_1")
				yield* run.initRun({
					runId: "arun_1",
					automationId: "auto_1",
					tenantId: DEFAULT_WORKSPACE_ID,
					triggerJson: '{"parent_budget_run_id":"arun_above"}',
					graphJson: '{"run_budget_micro_usd":1000}',
				})
				const report = (payer_id: string, unpriced_micro_usd?: number | null) =>
					run.reportBudgetSpend({
						payer_id,
						spent_micro_usd: 100,
						unpriced_requests: 1,
						...(unpriced_micro_usd === undefined ? {} : { unpriced_micro_usd }),
					})
				expect(yield* report("first", 300)).toMatchObject({ standing: "within" })
				// An object on older code cannot say the most.
				expect(yield* report("older")).toMatchObject({
					standing: "budget_unavailable",
					above: {
						report: { spent_micro_usd: 200, unpriced_requests: 2, unpriced_micro_usd: null },
					},
				})
				expect(yield* report("older", 300)).toMatchObject({ standing: "budget_unavailable" })
			}),
		)
	} finally {
		runs.close()
	}
})

it.each([
	["every turn while the run goes on", false, 1100],
	["the first turn once the run has ended", true, 600],
])(
	"tells a run what a Session spent when the Session's object stopped before its report: %s",
	async (_, ended, total) => {
		const db = makeTestDoSql()
		let now = Date.UTC(2026, 11, 24, 9, 0, 0)
		let reachable = true
		const tenants = makeTenantClientMemory(() => now)
		const repos = makeRepoClientMemory(() => now)
		const runs = makeAutomationClientMemory(() => now, { autoFireAlarms: false })
		const open = () =>
			makeSessionObjectController({
				sql: db.sql,
				alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
				now: () => now,
				tenants: tenants.service,
				repos: repos.service,
				automations: {
					...runs.service,
					forRun: (runId) => ({
						...runs.service.forRun(runId),
						reportBudgetSpend: (report) =>
							reachable
								? runs.service.forRun(runId).reportBudgetSpend(report)
								: Effect.die(new Error("The object stopped.")),
					}),
				},
				harness: {
					runTurn: () => Effect.never,
					interrupt: () => Effect.void,
					storeRepositoryToken: () => Effect.void,
					discardWorkspace: () => Effect.void,
					eraseSession: () => Effect.void,
				},
			})
		const session_id = "sesn_last_cost"
		const spend = (session: ReturnType<typeof open>, turn: number, micro_usd: number) =>
			Effect.gen(function* () {
				const request = { session_id, request_id: `req_${turn}` }
				yield* session.applyAction({ type: "start_turn", runId: `run_${turn}` })
				expect(
					yield* session.beginModelUsage({
						...request,
						turn,
						provider: "openai",
						model: "gpt-4o-mini",
						pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
					}),
				).toEqual({ ok: true, capped: false })
				reachable = false
				expect(
					yield* session.settleModelUsage({
						...request,
						...emptyTokenCounts,
						usage_known: true,
						cost: { type: "catalog_estimate", micro_usd },
					}),
				).toEqual({ ok: true, abortRunaway: false })
				reachable = true
				yield* session.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const run = runs.service.forRun("arun_1")
					yield* run.initRun({
						runId: "arun_1",
						automationId: "auto_1",
						tenantId: DEFAULT_WORKSPACE_ID,
						triggerJson: '{"parent_budget_run_id":"arun_above"}',
						graphJson: "{}",
					})
					const session = open()
					yield* session.init({
						sessionId: session_id,
						tenantId: DEFAULT_WORKSPACE_ID,
						agentId: "agnt_1",
						agentVersion: 1,
						environmentId: "env_1",
						harness: "pi",
						model: "gpt-4o-mini",
					})
					session.store.patchDetails({ system_context_json: '{"budget_run_id":"arun_1"}' })
					yield* spend(session, 1, 600)
					if (ended) {
						runs.runStoreFor("arun_1").finishRun({
							status: "completed",
							outputsJson: '{"result":"done"}',
							error: null,
							positionJson: "{}",
						})
					}
					yield* spend(session, 2, 500)
					now += 120_000
					const restarted = open()
					yield* Effect.promise(() => restarted.fireAlarm(now))
					expect(
						yield* run.reportBudgetSpend({
							payer_id: "sesn_other",
							turn: 1,
							spent_micro_usd: 0,
							unpriced_requests: 0,
						}),
					).toMatchObject({ above: { report: { spent_micro_usd: total, unpriced_requests: 0 } } })
				}),
			)
		} finally {
			db.close()
			tenants.close()
			repos.close()
			runs.close()
		}
	},
)

it("holds a compact to the run's budget only while the run goes on, and names the limit that refused it", async () => {
	const db = makeTestDoSql()
	const now = () => Date.UTC(2026, 11, 24, 9, 0, 0)
	const tenants = makeTenantClientMemory(now)
	const repos = makeRepoClientMemory(now)
	const runs = makeAutomationClientMemory(now, { autoFireAlarms: false })
	const session = makeSessionObjectController({
		sql: db.sql,
		alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
		now,
		tenants: tenants.service,
		repos: repos.service,
		automations: runs.service,
		harness: {
			runTurn: () => Effect.never,
			interrupt: () => Effect.void,
			storeRepositoryToken: () => Effect.void,
			discardWorkspace: () => Effect.void,
			eraseSession: () => Effect.void,
		},
	})
	const session_id = SessionId.make("sesn_compact_budget")
	const begin = (request_id: string) =>
		session.beginModelUsage({
			session_id,
			request_id,
			turn: 1,
			provider: "openai",
			model: "gpt-4o-mini",
			pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
		})
	const settle = (request_id: string, micro_usd: number) =>
		session.settleModelUsage({
			session_id,
			request_id,
			...emptyTokenCounts,
			usage_known: true,
			cost: { type: "catalog_estimate", micro_usd },
		})
	const summary = (n: number) => `${CONTEXT_CHANGE_REQUEST_PREFIX}${n}`
	const refusedBy = (
		stop: "budget_reached" | "budget_unavailable",
		tenantClient: Pick<typeof tenants.service, "forTenant"> = tenants.service,
	) =>
		makeSessionRunnerRemote({ forSession: () => session }, tenantClient, undefined, {
			forkConversation: () => Effect.succeed(false),
			changeContext: () => Effect.succeed(stop),
		})
			.changeContext({
				session_id,
				workspace_id: DEFAULT_WORKSPACE_ID,
				change: { _tag: "Compact" },
			})
			.pipe(Effect.provideService(AutomationClient, runs.service))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const run = runs.service.forRun("arun_1")
				yield* run.initRun({
					runId: "arun_1",
					automationId: "auto_1",
					tenantId: DEFAULT_WORKSPACE_ID,
					triggerJson: "{}",
					graphJson: '{"run_budget_micro_usd":100}',
				})
				yield* session.init({
					sessionId: session_id,
					tenantId: DEFAULT_WORKSPACE_ID,
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: "env_1",
					harness: "pi",
					model: "gpt-4o-mini",
				})
				session.store.patchDetails({ system_context_json: '{"budget_run_id":"arun_1"}' })
				yield* session.applyAction({ type: "set_spend_limit", limitMicroUsd: 1000 })
				yield* session.applyAction({ type: "start_turn", runId: "run_1" })
				expect(yield* begin("req_1")).toMatchObject({ ok: true })
				expect(yield* begin("req_open")).toMatchObject({ ok: true })
				yield* settle("req_1", 60)
				yield* session.applyAction({ type: "complete_turn", stopReason: "end_turn" })

				// While the run goes on, a compact spends from its budget.
				expect(yield* begin(summary(1))).toEqual({ ok: true, capped: true })
				yield* settle(summary(1), 40)
				expect(yield* begin(summary(2))).toMatchObject({ ok: false, stop_reason: "budget_reached" })
				// The session has a limit of its own with room left, which is not what refused it.
				expect(yield* refusedBy("budget_reached")).toEqual({
					status: "spend_refused",
					by: { limit: "automation_run", reason: "limit_reached" },
				})

				runs.runStoreFor("arun_1").finishRun({
					status: "completed",
					outputsJson: '{"result":"done"}',
					error: null,
					positionJson: "{}",
				})
				expect(yield* begin(summary(3))).toEqual({ ok: true, capped: true })
				yield* settle(summary(3), 900)
				// A call of the first turn that settles only now adds its own cost to the run, not the later compact's.
				yield* settle("req_open", 45)
				expect(runs.runStoreFor("arun_1").getBudgetUse()).toEqual({
					limit_micro_usd: 100,
					spent_micro_usd: 145,
					unpriced_requests: 0,
					unpriced_micro_usd: 0,
				})
				expect(session.store.getRunBudgetReport("req_1", 1)?.report).toMatchObject({
					turn: 1,
					spent_micro_usd: 105,
				})
				expect(yield* begin(summary(4))).toMatchObject({ ok: false, stop_reason: "budget_reached" })
				expect(yield* refusedBy("budget_reached")).toEqual({
					status: "spend_refused",
					by: { limit: "session", reason: "limit_reached" },
				})
				// Budgets that cannot be read are not blamed on the session's limit.
				expect(
					yield* refusedBy("budget_unavailable", {
						forTenant: (id) => ({
							...tenants.service.forTenant(id),
							blockingWorkspaceBudget: () => Effect.die(new Error("out of reach")),
						}),
					}),
				).toEqual({ status: "spend_refused", by: { limit: "unknown" } })
			}),
		)
	} finally {
		db.close()
		tenants.close()
		repos.close()
		runs.close()
	}
})
