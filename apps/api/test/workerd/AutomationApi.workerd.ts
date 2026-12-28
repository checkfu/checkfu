import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import type {
	AutomationResource,
	AutomationRunResource,
	ListAutomationsResponse,
} from "@checkfu/sdk/Api"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { AutomationId, MAX_LIVE_AUTOMATIONS } from "@checkfu/domain/Automation"
import type * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { TEST_API_KEY, apiAt, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

type AutomationBody = typeof AutomationResource.Encoded
type RunBody = typeof AutomationRunResource.Encoded
type ListBody = typeof ListAutomationsResponse.Encoded
interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string; readonly code?: string }
}

let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let model: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
const { apiJson, apiFetch } = apiAt(() => worker.baseUrl)
beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(({ lastUserText }) => ({
		kind: "reply",
		text: `Done: ${lastUserText}`,
		inputTokens: 4,
		outputTokens: 2,
	}))
	worker = await startAlchemyDev(model.baseUrl, "http://127.0.0.1:1", undefined, {
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}, 480_000)
afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await model?.close()
	}
}, 60_000)

const weekdayMornings = { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" }
const message = (text: string) => [userMessage(text)]

const inWorkspace = async (signal: AbortSignal) => {
	const created = await apiJson<{ id: string }>("/v1/workspaces", {
		method: "POST",
		body: { name: crypto.randomUUID() },
		signal,
	})
	expect(created.status, JSON.stringify(created.body)).toBe(201)
	const call = <A>(
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) =>
		apiJson<A>(path, {
			signal,
			method,
			body,
			headers: {
				[WORKSPACE_HEADER]: created.body.id,
				...(method === "POST" && path === "/v1/automations"
					? { "idempotency-key": crypto.randomUUID() }
					: {}),
				...headers,
			},
		})
	const prerequisites = async () => {
		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Reporter",
			model: TEST_MODEL,
		})
		const environment = await call<{ id: string }>("POST", "/v1/environments", { name: "Cloud" })
		expect(agent.status, JSON.stringify(agent.body)).toBe(201)
		expect(environment.status, JSON.stringify(environment.body)).toBe(201)
		return { agentId: agent.body.id, environmentId: environment.body.id }
	}
	const settledRuns = (id: string, count: number) =>
		until(
			() =>
				call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					"GET",
					`/v1/automations/${id}/runs?order=asc`,
				),
			({ body }) =>
				body.data.filter(
					({ status }) => status !== "queued" && status !== "running" && status !== "waiting",
				).length >= count,
		)
	const waitForSession = (
		id: string,
		ready: (state: { status: string; turn: number }) => boolean,
	) =>
		until(
			() => call<{ status: string; turn: number }>("GET", `/v1/sessions/${id}`),
			({ body }) => ready(body),
		)
	const readSettledRun = (path: string) =>
		until(
			() => call<RunBody>("GET", path),
			({ status, body }) =>
				status !== 503 && (status !== 200 || !["queued", "running"].includes(body.status)),
		)
	const listed = (query: string, count: number) =>
		until(
			() => call<ListBody>("GET", `/v1/automations${query}`),
			({ body }) => body.data.length === count,
		)
	return {
		call,
		prerequisites,
		readSettledRun,
		listed,
		settledRuns,
		waitForSession,
		workspace: created.body.id,
	}
}

const until = async <A>(read: () => Promise<A>, done: (a: A) => boolean) => {
	for (;;) {
		const value = await read()
		if (done(value)) {
			return value
		}
		await sleep(50)
	}
}
const workflow = {
	start: "relevant",
	nodes: {
		relevant: {
			type: "decide",
			input: "{{trigger.body.summary}}",
			question: { type: "yes_no", ask: "Is this worth reviewing?" },
			then: { yes: "agent", no: null, unsure: "agent" },
		},
		agent: { type: "agent" },
	},
} satisfies AutomationGraph
const storeInUse = (automation_id: string) => ({
	status: 409,
	body: {
		error: {
			type: "conflict_error",
			message: `Automation ${automation_id} still references this resource. Change or archive that Automation first.`,
			code: "automation_dependency_in_use",
			automation_id,
		},
	},
})

it(
	"refuses a body on run before queuing and tells callers where to send input",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Manual",
			start: "done",
			nodes: { done: { type: "end", result: "Done" } },
		})
		expect(saved.status).toBe(201)
		const path = `/v1/automations/${saved.body.id}/run`
		for (const body of [{ input: { list: [1] } }, { bogus: 1 }, {}]) {
			const refused = await call<ErrorBody>("POST", path, body)
			expect(refused.status).toBe(400)
			expect(refused.body.error.message).toContain("run_with_input")
		}
		const runs = await call<{ readonly data: ReadonlyArray<unknown> }>("GET", `${path}s`)
		expect(runs.body.data).toEqual([])
		expect((await call("POST", path)).status).toBe(201)
	},
)

it(
	"tests a workflow on as much data as a run accepts",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, readSettledRun } = await inWorkspace(signal)

		const graph = {
			start: "rows",
			nodes: {
				rows: {
					type: "transform",
					items: "{{trigger.body.rows}}",
					operation: {
						type: "map",
						fields: { id: "{{trigger.item.id}}", note: "{{trigger.item.note}}" },
					},
					then: { out: "done", error: "refused" },
				},
				done: { type: "end", result: "Selected" },
				refused: { type: "end", result: "Refused" },
			},
		}
		const input = {
			rows: Array.from({ length: 40 }, (_, id) => ({ id, note: "n".repeat(600) })),
		}
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Select rows",
			...graph,
		})
		expect(saved.status, JSON.stringify(saved.body)).toBe(201)
		const queued = await call<RunBody>("POST", `/v1/automations/${saved.body.id}/run_with_input`, {
			input,
		})
		const settled = await readSettledRun(`/v1/automation_runs/${queued.body.id}`)
		expect(settled.body).toMatchObject({ status: "succeeded", result: "Selected" })
		expect(await call("POST", `/v1/automation_runs/${queued.body.id}/cancel`)).toMatchObject({
			status: 409,
			body: { error: { message: expect.stringContaining("finished") as unknown } },
		})
		const tested = await call("POST", "/v1/automations/test", {
			...graph,
			trigger: { body: input },
		})
		expect(tested.status, JSON.stringify(tested.body)).toBe(200)
		expect(tested.body).toMatchObject({ verdict: "completed", result: "Selected" })
	},
)

it(
	"runs a workflow without Automation defaults",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, readSettledRun } = await inWorkspace(signal)

		const graph = {
			start: "choose",
			nodes: {
				choose: {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "{{trigger.body.ok}}", op: "equals", to: true }] },
							then: "done",
						},
					],
					else: "done",
				},
				done: { type: "end", result: "Finished" },
			},
		}
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Model-free workflow",
			...graph,
		})
		expect(saved.status).toBe(201)
		expect(saved.body).toMatchObject({ agent: null, environment_id: null, initial_events: null })
		const queued = await call<RunBody>("POST", `/v1/automations/${saved.body.id}/run`)
		expect(queued.status).toBe(201)
		const settled = await readSettledRun(`/v1/automation_runs/${queued.body.id}`)
		expect(settled.body).toMatchObject({
			status: "succeeded",
			session_id: null,
			agent: null,
			result: "Finished",
		})
		const missing = await call<ErrorBody>("POST", "/v1/automations", {
			name: "Incomplete workflow",
			start: "delegate",
			nodes: { delegate: { type: "agent" } },
		})
		expect(missing.status).toBe(400)
		expect(missing.body.error.message).toContain("delegate:")
	},
)

it(
	"previews only the selected workflow step using sample outputs",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const graph = {
			start: "source",
			nodes: {
				source: {
					type: "http",
					method: "POST",
					url: "https://example.com/receipts",
					guard: { ask: "Is this receipt ready to send?" },
					then: { out: "check", error: null, refused: null },
				},
				check: {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "{{nodes.source.output.ready}}", op: "equals", to: true }] },
							then: "review",
						},
					],
					else: null,
				},
				review: {
					type: "decide",
					input: "May we send {{trigger.body.title}}?",
					question: { type: "yes_no", ask: "Is it ready?" },
					then: { yes: null, no: null, unsure: null },
				},
			},
		}
		const trigger = { body: { title: "Inventory" } }
		const selected = await call("POST", "/v1/automations/test", {
			...graph,
			trigger,
			step: { node: "check", samples: { source: { output: { ready: true } } } },
		})
		expect(selected.status).toBe(200)
		expect(selected.body).toMatchObject({
			verdict: "completed",
			steps: [{ node: "check", type: "if", exit: "case_1" }],
		})
		const model = await call("POST", "/v1/automations/test", {
			...graph,
			trigger,
			step: { node: "review" },
		})
		expect(model.body).toMatchObject({
			verdict: "waiting",
			steps: [{ node: "review", type: "decide", exit: null }],
		})
		const guarded = await call("POST", "/v1/automations/test", {
			...graph,
			trigger,
			step: { node: "source" },
		})
		expect(guarded.body).toMatchObject({
			verdict: "waiting",
			steps: [{ node: "source", type: "http", exit: null }],
		})
		const absent = await call("POST", "/v1/automations/test", {
			...graph,
			trigger,
			step: { node: "removed" },
		})
		expect(absent.status).toBe(400)

		const absentIn = async (body: unknown) => {
			const { status, body: preview } = await call<{
				readonly absent_references?: ReadonlyArray<unknown>
			}>("POST", "/v1/automations/test", body)
			expect(status, JSON.stringify(preview)).toBe(200)
			return preview.absent_references
		}
		expect(selected.body).not.toHaveProperty("absent_references")
		expect(await absentIn({ ...graph, trigger, step: { node: "check" } })).toEqual([
			{ node: "check", path: "nodes.source.output.ready" },
		])
		expect(
			await absentIn({
				start: "pick",
				nodes: {
					pick: {
						type: "transform",
						items: "{{trigger.body.rows}}",
						operation: {
							type: "map",
							fields: { some: "{{trigger.item.note}}", none: "{{trigger.item.nmae}}" },
						},
						then: { out: "route", error: null },
					},
					route: {
						type: "if",
						cases: [
							{ when: { all: [{ value: "{{trigger.body.vip}}", op: "exists" }] }, then: null },
						],
						else: "done",
					},
					done: {
						type: "end",
						result:
							"{{ trigger.body.ordr }} {{trigger.body.ordr}} {{trigger#/body/a~1b}} {{trigger.body.empty}} {{trigger.body.nothing}} {{trigger.body.rows.0.note}} {{trigger.body.rows.5}} {{nodes.pick.output.0.none}}",
					},
				},
				trigger: {
					body: { order: 7, empty: "", nothing: null, rows: [{ note: "a" }, { name: "b" }] },
				},
			}),
		).toEqual([
			{ node: "pick", path: "trigger.item.nmae" },
			{ node: "done", path: "trigger.body.ordr" },
			{ node: "done", path: "trigger#/body/a~1b" },
			{ node: "done", path: "trigger.body.rows.5" },
		])
		expect(
			await absentIn({
				start: "ask",
				nodes: { ask: { type: "agent" } },
				text: "Look at {{trigger.body.tilte}}",
				trigger,
			}),
		).toEqual([{ node: "ask", path: "trigger.body.tilte" }])
	},
)

it(
	"reports the Automation revision selected at each firing",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, readSettledRun } = await inWorkspace(signal)

		const original = {
			name: "Released workflow",
			start: "done",
			nodes: { done: { type: "end", result: "Original result" } },
		}
		const created = await call<AutomationBody>("POST", "/v1/automations", original)
		expect(created.status).toBe(201)
		const path = `/v1/automations/${created.body.id}`
		const before = await call<RunBody>("POST", `${path}/run`)
		expect(before.status).toBe(201)
		await readSettledRun(`/v1/automation_runs/${before.body.id}`)
		const edited = await call("POST", path, {
			start: "done",
			nodes: { done: { type: "end", result: "Revised result" } },
		})
		expect(edited.status, JSON.stringify(edited.body)).toBe(200)
		const after = await call<RunBody>("POST", `${path}/run`)
		expect(after.status).toBe(201)
		const updated = await readSettledRun(`/v1/automation_runs/${after.body.id}`)
		const unchanged = await call("GET", `/v1/automation_runs/${before.body.id}`)
		expect(unchanged.body).toMatchObject({ automation_revision: 1, result: "Original result" })
		expect(updated.body).toMatchObject({ automation_revision: 2, result: "Revised result" })
		const listed = await call<{ data: Array<{ run: number }> }>("GET", `${path}/runs`)
		expect([...listed.body.data].sort((left, right) => left.run - right.run)).toMatchObject([
			{ run: 1, automation_revision: 1 },
			{ run: 2, automation_revision: 2 },
		])
	},
)

it(
	"lists only ids in a run whose session matches two credentials",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { environmentId } = await prerequisites()
		const url = "https://tracker.example.com/v1"
		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Tracker",
			model: TEST_MODEL,
			tools: [
				{
					type: "openapi_toolset",
					name: "tracker",
					document: {
						openapi: "3.1.0",
						info: { title: "Tracker", version: "1" },
						servers: [{ url }],
						paths: {
							"/issues": {
								get: { operationId: "listIssues", responses: { "200": { description: "ok" } } },
							},
						},
					},
				},
			],
		})
		expect(agent.status, JSON.stringify(agent.body)).toBe(201)
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Tracker",
		})
		const save = (display_name: string) =>
			call<{ id: string }>("POST", `/v1/vaults/${vault.body.id}/credentials`, {
				display_name,
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: "tracker-fixture",
				},
			})
		const first = await save("Private account")
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Read the tracker",
			agent: agent.body.id,
			environment_id: environmentId,
			initial_events: message("Read the open issues."),
			vault_ids: [vault.body.id],
		})
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		const second = await save("Work account")
		const fired = await call<RunBody>("POST", `/v1/automations/${created.body.id}/run`)
		const settled = await readSettledRun(`/v1/automation_runs/${fired.body.id}`)
		expect(settled.body).toMatchObject({
			status: "failed",
			error: { type: "mcp_server_credentials_ambiguous" },
		})
		const told = settled.body.error?.message ?? ""
		expect(told).toContain(first.body.id)
		expect(told).toContain(second.body.id)
		expect(told).not.toContain("account")
	},
)

it(
	"returns resolved tool arguments from Preview without admitting a run",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Issue tracker",
		})
		const credential = await call<{ id: string }>(
			"POST",
			`/v1/vaults/${vault.body.id}/credentials`,
			{
				auth: {
					type: "static_secret",
					token: "workflow-preview-fixture",
					scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			},
		)
		const graph = {
			start: "notify",
			nodes: {
				notify: {
					type: "tool",
					target: { type: "mcp", url: "https://tools.example.com/mcp", name: "notify" },
					vault_id: vault.body.id,
					credential_id: credential.body.id,
					arguments: { labels: "{{trigger.body.labels}}" },
					then: { out: "done", error: null },
				},
				done: { type: "end" },
			},
		} satisfies AutomationGraph
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Notify on an issue",
			...graph,
		})
		expect(saved.status).toBe(201)
		const preview = await call("POST", "/v1/automations/test", {
			...graph,
			automation_id: saved.body.id,
			trigger: { body: { labels: ["bug", "urgent"] } },
		})
		expect(preview.status).toBe(200)
		expect(preview.body).toEqual({
			verdict: "waiting",
			steps: [{ node: "notify", type: "tool", exit: null }],
			action: {
				type: "tool",
				node: "notify",
				name: "notify",
				arguments: { labels: ["bug", "urgent"] },
			},
			text: null,
			error: null,
		})
		const runs = await call("GET", `/v1/automations/${saved.body.id}/runs`)
		expect(runs.body).toMatchObject({ data: [] })
	},
)

it(
	"retrieves immutable workflow definitions by revision after a live edit",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Publish changes",
			start: "done",
			nodes: { done: { type: "end", result: "first version" } },
		})
		expect(saved.status).toBe(201)
		const path = `/v1/automations/${saved.body.id}`
		const updated = await call<AutomationBody>("POST", path, {
			name: "Publish an update",
			start: "updated",
			nodes: { updated: { type: "end", result: "second version" } },
		})
		expect(updated.status).toBe(200)
		expect(updated.body.revision).toBe(2)

		const first = await call("GET", `${path}/versions/1`)
		expect(first.status).toBe(200)
		expect(first.body).toMatchObject({
			type: "automation_version",
			automation_id: saved.body.id,
			revision: 1,
			name: "Publish changes",
			start: "done",
			nodes: { done: { type: "end", result: "first version" } },
			initial_events: null,
		})
		const second = await call("GET", `${path}/versions/2`)
		expect(second.status).toBe(200)
		expect(second.body).toMatchObject({
			revision: 2,
			name: "Publish an update",
			start: "updated",
			nodes: { updated: { type: "end", result: "second version" } },
		})
		const missing = await call("GET", `${path}/versions/3`)
		expect(missing.status).toBe(404)
	},
)

it(
	"clears workflow defaults and removes the Automation from the default Agent filter",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const base = {
			name: "Optional defaults",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review."),
		}
		const shortcut = await call<ErrorBody>("POST", "/v1/automations", {
			name: "Incomplete shortcut",
		})
		expect(shortcut.status).toBe(400)
		const delegated = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Independent Agent node",
			start: "delegate",
			nodes: {
				delegate: {
					type: "agent",
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
					prompt: "Review.",
				},
			},
		})
		expect(delegated.status).toBe(201)
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			...base,
			start: "done",
			nodes: { done: { type: "end", result: "Finished" } },
		})
		expect(saved.status).toBe(201)
		const byAgent = `/v1/automations?agent_id=${agentId}`
		const list = (path: string) => call<{ data: ReadonlyArray<AutomationBody> }>("GET", path)
		expect((await list(byAgent)).body.data.map(({ id }) => id)).toEqual([saved.body.id])
		const updated = await call<AutomationBody>("POST", `/v1/automations/${saved.body.id}`, {
			agent: null,
			environment_id: null,
			initial_events: null,
		})
		expect(updated.status).toBe(200)
		expect(updated.body).toMatchObject({
			agent: null,
			environment_id: null,
			initial_events: null,
		})
		expect((await list(byAgent)).body.data).toEqual([])
		expect((await list("/v1/automations")).body.data.map(({ id }) => id)).toEqual(
			expect.arrayContaining([saved.body.id, delegated.body.id]),
		)
		const route = `/v1/automations/${saved.body.id}`
		const withAgent = await call<AutomationBody>("POST", route, { agent: agentId })
		expect(withAgent).toMatchObject({
			status: 200,
			body: { agent: { id: agentId, version: 1 }, environment_id: null },
		})
		const withBoth = await call<AutomationBody>("POST", route, {
			environment_id: environmentId,
		})
		expect(withBoth).toMatchObject({
			status: 200,
			body: { agent: { id: agentId, version: 1 }, environment_id: environmentId },
		})
		const replacement = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Replacement workflow Environment",
		})
		const switched = await call<AutomationBody>("POST", route, {
			agent: null,
			environment_id: replacement.body.id,
		})
		expect(switched).toMatchObject({
			status: 200,
			body: { agent: null, environment_id: replacement.body.id },
		})
	},
)

it(
	"refuses a node of no known type, or of none, naming the node types",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		for (const check of [{ type: "condition", if: "x" }, { if: "x" }]) {
			const refused = await call<ErrorBody>("POST", "/v1/automations", {
				name: "Workflow",
				start: "check",
				nodes: { check, done: { type: "end" } },
			})
			expect(refused.status).toBe(400)
			expect(refused.body.error.message).toContain(
				"Expected a workflow node whose type is one of: model,",
			)
			expect(refused.body.error.message).toContain(", if, decide")
			expect(refused.body.error.message).not.toContain("AutomationNode")
		}
	},
)

it(
	"refuses incomplete graphs, invalid references and decisions without a configured provider",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const base = {
			name: "Workflow",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review."),
		}
		const missingNodes = await call<ErrorBody>("POST", "/v1/automations", {
			...base,
			start: "agent",
		})
		expect(missingNodes.status).toBe(400)
		expect(missingNodes.body.error.code).toBe("automation_graph_unusable")
		const invalidMessage = await call<ErrorBody>("POST", "/v1/automations", {
			...base,
			initial_events: message("{{nodes.missing.answer}}"),
		})
		expect(invalidMessage.status).toBe(400)
		expect(invalidMessage.body.error.message).toContain('"missing" is not a node')
		const noProvider = await call<ErrorBody>("POST", "/v1/automations", {
			...base,
			...workflow,
		})
		expect(noProvider.status).toBe(400)
		expect(noProvider.body.error.code).toBe("decision_model_unavailable")
		expect(noProvider.body.error.message).toContain("TYPESAFE_API_KEY")
		expect(noProvider.body.error.message).toContain("provider_credential_id")
	},
)

it(
	"pins a run delivery for authoring and loses access when the delivery is erased",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, readSettledRun } = await inWorkspace(signal)

		const graph = { start: "done", nodes: { done: { type: "end" } } }
		const create = (name: string) =>
			call<AutomationBody>("POST", "/v1/automations", { name, ...graph })
		const workflow = await create("Sample mapping")
		const unrelated = await create("Unrelated sample")
		expect(workflow.status).toBe(201)
		expect(unrelated.status).toBe(201)
		const path = `/v1/automations/${workflow.body.id}`
		const input = { accepted: false, count: 0, entries: [{ name: "example" }] }
		const firing = await call<RunBody>("POST", `${path}/run_with_input`, { input })
		expect(firing.status).toBe(201)
		await readSettledRun(`/v1/automation_runs/${firing.body.id}`)
		const initial = await call("GET", `${path}/sample`)
		expect(initial).toMatchObject({ status: 200, body: { revision: 0, sample: null } })
		const request = { revision: 0, run_id: firing.body.id }
		const pinned = await call("PUT", `${path}/sample`, request)
		expect(pinned).toMatchObject({
			status: 200,
			body: {
				revision: 1,
				sample: { run_id: firing.body.id, run: 1, delivery: { source: "manual", body: input } },
			},
		})
		expect(await call("GET", `${path}/sample`)).toEqual(pinned)
		expect((await call("PUT", `${path}/sample`, request)).status).toBe(409)
		expect((await call("PUT", `/v1/automations/${unrelated.body.id}/sample`, request)).status).toBe(
			404,
		)
		expect((await call("GET", path)).body).toMatchObject({
			revision: 1,
			run_count: 1,
		})
		expect((await call("DELETE", `/v1/automation_runs/${firing.body.id}/delivery`)).status).toBe(
			200,
		)
		expect(await call("GET", `${path}/sample`)).toMatchObject({
			status: 200,
			body: { revision: 1, sample: null },
		})
		expect(
			(await call("PUT", `${path}/sample`, { revision: 1, run_id: firing.body.id })).status,
		).toBe(409)
	},
)

it(
	"runs agent nodes in order and exposes their outputs and workflow links",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const verifier = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Verifier",
			model: TEST_MODEL,
		})
		const graph = {
			start: "review",
			nodes: {
				review: {
					type: "agent",
					prompt: "Review {{trigger.body.item}}.",
					then: { done: "verify", needs_action: null, error: null },
				},
				verify: {
					type: "agent",
					agent: { type: "agent", id: verifier.body.id, version: 1 },
					custom_tools: "wait",
					prompt: "Verify this result: {{nodes.review.output.text}}",
					then: { done: "finish", needs_action: null, error: null },
				},
				finish: { type: "end", result: "{{nodes.verify.output.text}}" },
			},
		} satisfies AutomationGraph
		const preview = await call("POST", "/v1/automations/test", {
			...graph,
			trigger: { body: { item: "invoice" } },
		})
		expect(preview.body).toMatchObject({ verdict: "agent", text: "Review invoice." })
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			...graph,
			name: "Two-agent workflow",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Unused default prompt."),
		})
		expect(saved.status).toBe(201)
		for (const id of [agentId, verifier.body.id]) {
			const agent = await call("POST", `/v1/agents/${id}`, {
				version: 1,
				system: "This is the newer configuration.",
			})
			expect(agent.status).toBe(200)
			expect(agent.body).toMatchObject({ version: 2 })
		}
		const queued = await call<RunBody>("POST", `/v1/automations/${saved.body.id}/run_with_input`, {
			input: { item: "invoice" },
		})
		expect(queued.status).toBe(201)
		const runPath = `/v1/automation_runs/${queued.body.id}`
		const complete = await readSettledRun(runPath)
		const first = `sess_${queued.body.automation_id}_${queued.body.run}_review`
		const second = `sess_${queued.body.automation_id}_${queued.body.run}_verify`
		expect(complete.status).toBe(200)
		expect(complete.body).toMatchObject({
			status: "succeeded",
			result: "Done: Verify this result: Done: Review invoice.",
			steps: [
				{
					node: "review",
					exit: "done",
					session_id: first,
					agent: { id: agentId, version: 1 },
				},
				{
					node: "verify",
					exit: "done",
					session_id: second,
					agent: { id: verifier.body.id, version: 1 },
				},
				{ node: "finish", type: "end" },
			],
		})
		const list = await call<{ readonly data: ReadonlyArray<RunBody> }>(
			"GET",
			`/v1/automations/${saved.body.id}/runs`,
		)
		expect(list.body.data[0]?.steps).toEqual(complete.body.steps)
		const firstSession = await call("GET", `/v1/sessions/${first}`)
		expect(firstSession.body).toMatchObject({ agent: { id: agentId, version: 1 } })
		const session = await call("GET", `/v1/sessions/${second}`)
		expect(session.body).toMatchObject({
			agent: { id: verifier.body.id, version: 1 },
			automation_run: {
				run_id: queued.body.id,
				automation_id: saved.body.id,
				node: "verify",
			},
		})
	},
)

it(
	"reads out-of-order run results",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const graph = {
			start: "check",
			nodes: {
				check: {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "{{trigger.body.review}}", op: "equals", to: true }] },
							then: "review",
						},
					],
					else: "finish",
				},
				review: {
					type: "approve",
					message: "Approve the original request",
					then: { approved: "finish", declined: null, timed_out: null },
				},
				finish: { type: "end", result: "{{trigger.body.name}}" },
			},
		} satisfies AutomationGraph
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			...graph,
			name: "Separate run outcomes",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review the request."),
		})
		expect(saved.status).toBe(201)
		const automation = `/v1/automations/${saved.body.id}`
		const start = (name: string, review: boolean) =>
			call<RunBody>("POST", `${automation}/run_with_input`, {
				input: { name, review },
			})
		const get = (id: string) => readSettledRun(`/v1/automation_runs/${id}`)
		const first = await start("first", true)
		expect((await get(first.body.id)).body).toMatchObject({
			status: "waiting",
			wait: { node: "review" },
		})
		const second = await start("second", false)
		const history = await until(
			() =>
				call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					"GET",
					`${automation}/runs?order=desc&limit=1`,
				),
			({ body }) => body.data?.[0]?.status === "succeeded",
		)
		expect(history.status).toBe(200)
		expect(history.body).toMatchObject({
			data: [{ id: second.body.id, run: 2, status: "succeeded", result: "second" }],
			next_page: "2",
		})
		const waiting = await call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
			"GET",
			`${automation}/runs?order=desc&page=2`,
		)
		expect(waiting.body).toMatchObject({
			data: [{ run: 1, status: "waiting" }],
			next_page: null,
		})
		const settled = await get(second.body.id)
		expect(settled.status).toBe(200)
		expect(settled.body).toEqual(history.body.data[0])
		expect(await call<RunBody>("GET", `${automation}/runs/2`)).toEqual(settled)
		const resolved = await call("POST", `/v1/automation_runs/${first.body.id}/approval`, {
			node: "review",
			resolution: "approved",
		})
		expect(resolved.status).toBe(200)
		expect((await get(first.body.id)).body).toMatchObject({
			status: "succeeded",
			result: "first",
			run: 1,
		})
		const numbered = await call<RunBody>("GET", `${automation}/runs/2`)
		expect(numbered.body).toMatchObject({ status: "succeeded", result: "second", run: 2 })
		const all = await call<{ data: ReadonlyArray<RunBody> }>(
			"GET",
			`${automation}/runs?status=succeeded`,
		)
		expect(all.body.data.map(({ run }) => run)).toEqual([2, 1])
	},
)

it(
	"queues a workflow run whose receipt names no session, as the run does",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Receipt",
			start: "done",
			nodes: { done: { type: "end", result: "finished" } },
		})
		expect(saved.status).toBe(201)
		const queued = await call<RunBody>("POST", `/v1/automations/${saved.body.id}/run_with_input`, {
			input: { title: "receipt" },
		})
		expect(queued.status).toBe(201)
		expect(queued.body.session_id).toBeNull()
		const read = await call<RunBody>("GET", `/v1/automation_runs/${queued.body.id}`)
		expect(read.body.session_id).toBe(queued.body.session_id)
	},
)

it(
	"recovers a keyed run after a hundred newer keyed runs",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Keyed runs",
			start: "done",
			nodes: { done: { type: "end", result: "finished" } },
		})
		expect(saved.status).toBe(201)
		const path = `/v1/automations/${saved.body.id}/run_with_input`
		const keyed = (key: string, title = "keyed") =>
			until(
				() => call<RunBody>("POST", path, { input: { title } }, { "idempotency-key": key }),
				({ status }) => status !== 429,
			)
		const first = await keyed("first-key")
		expect(first.status).toBe(201)
		for (let index = 1; index <= 100; index++) {
			expect((await keyed(`fill-${index}`)).status).toBe(201)
		}
		const retried = await keyed("first-key")
		expect(retried.body).toEqual(first.body)
		expect((await keyed("first-key", "changed")).status).toBe(409)
	},
)
const review = (message: string) => ({
	type: "approve" as const,
	message,
	then: { approved: "done", declined: "done", timed_out: "done" },
})

it(
	"lists the references that left an approval message without a value",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()

		const graph = {
			start: "review",
			nodes: {
				review: review(
					"Pay {{trigger.body.amount}} EUR, {{ trigger.body.amount }}, to {{trigger.body.customer.name}} for {{trigger.body.reason}}{{trigger.body.note}}?",
				),
				done: { type: "end" },
			},
		} satisfies AutomationGraph
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Refund",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Session."),
			...graph,
		})
		expect(saved.status).toBe(201)
		const automationPath = `/v1/automations/${saved.body.id}`
		const waitOf = async (input: Schema.Json) => {
			const fired = await call<RunBody>("POST", `${automationPath}/run_with_input`, {
				input,
			})
			const path = `/v1/automation_runs/${fired.body.id}`
			const read = await readSettledRun(path)
			return { path, wait: read.body.wait }
		}

		const empty = await waitOf({ reason: null, note: "" })
		const wait = {
			node: "review",
			kind: "approval",
			message: "Pay  EUR, , to  for ?",
			absent_references: ["trigger.body.amount", "trigger.body.customer.name"],
		}
		expect(empty.wait).toMatchObject(wait)

		const complete = await waitOf({
			amount: 12,
			customer: { name: "Ada" },
			reason: "a late parcel",
			note: null,
		})
		expect(complete.wait?.message).toBe("Pay 12 EUR, 12, to Ada for a late parcel?")
		expect(complete.wait).not.toHaveProperty("absent_references")

		const edited = await call("POST", automationPath, {
			start: "review",
			nodes: { ...graph.nodes, review: review("Pay {{trigger.body.other}}?") },
		})
		expect(edited.status).toBe(200)
		expect((await call<RunBody>("GET", empty.path)).body.wait).toMatchObject(wait)

		const approved = await call("POST", `${empty.path}/approval`, {
			node: "review",
			resolution: "approved",
		})
		expect(approved.status).toBe(200)
		const settled = await readSettledRun(empty.path)
		expect(settled.body.status).toBe("succeeded")
	},
)

it(
	"consumes a signal token once and omits it from automation history",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const graph = {
			start: "wait_for_ready",
			nodes: {
				wait_for_ready: {
					type: "wait",
					until: { signal: "ready", timeout: 60 },
					then: { out: "done", timed_out: "expired" },
				},
				done: { type: "end", result: "ready" },
				expired: { type: "end", result: "expired" },
			},
		} satisfies AutomationGraph
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			...graph,
			name: "Signal workflow",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Wait for the result."),
		})
		expect(saved.status).toBe(201)
		const automation = `/v1/automations/${saved.body.id}`
		const queued = await call<RunBody>("POST", `${automation}/run`)
		const path = `/v1/automation_runs/${queued.body.id}`
		const pending = await readSettledRun(path)
		expect(pending.body).toMatchObject({
			status: "waiting",
			wait: {
				node: "wait_for_ready",
				kind: "signal",
				message: "ready",
			},
		})
		const secret = await call<{ readonly node: string; readonly token: string }>(
			"GET",
			`${path}/signal_token`,
		)
		expect(secret.body).toMatchObject({
			node: "wait_for_ready",
			token: expect.any(String) as unknown,
		})
		const token = secret.body.token
		expect(JSON.stringify(pending.body)).not.toContain(token)
		const history = await call("GET", `${automation}/runs?status=waiting`)
		expect(JSON.stringify(history.body)).not.toContain(token)
		const resume = (candidate: string) =>
			call("POST", `${path}/resume`, {
				node: "wait_for_ready",
				token: candidate,
			})
		const guessed = await resume("guessed")
		expect(guessed.status).toBe(400)
		expect(guessed.body).toMatchObject({
			error: {
				code: "signal_token_mismatch",
				message: "The signal token does not match this wait.",
			},
		})
		expect((await call("GET", path)).body).toMatchObject({
			status: "waiting",
			wait: { node: "wait_for_ready", kind: "signal" },
		})
		expect((await resume(token)).body).toMatchObject({
			run_id: queued.body.id,
			resolution: "received",
		})
		expect(await resume(token)).toMatchObject({
			status: 409,
			body: {
				error: {
					message: expect.stringContaining(
						"The signal for step wait_for_ready was already received.",
					) as unknown,
				},
			},
		})
		expect((await call("GET", `${path}/signal_token`)).status).toBe(409)
		const finished = await readSettledRun(path)
		expect(finished.body).toMatchObject({
			status: "succeeded",
			result: "ready",
			steps: [{ node: "wait_for_ready", exit: "out" }, { node: "done" }],
		})
		expect(JSON.stringify(finished.body)).not.toContain(token)
		const replay = await call<RunBody>("POST", `${path}/rerun?start=wait_for_ready`)
		expect(replay.status).toBe(201)
		const activeReplay = {
			id: replay.body.id,
			status: "waiting",
			rerun_of: queued.body.id,
			wait: { node: "wait_for_ready", kind: "signal" },
		}
		expect((await readSettledRun(`/v1/automation_runs/${replay.body.id}`)).body).toMatchObject(
			activeReplay,
		)
		expect((await call("GET", `${automation}/runs?status=waiting`)).body).toMatchObject({
			data: [activeReplay],
		})
	},
)

it(
	"admits a catalog polling recipe with a scoped Vault credential",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Issue polls",
		})
		expect(vault.status).toBe(201)
		const credential = await call<{ id: string }>(
			"POST",
			`/v1/vaults/${vault.body.id}/credentials`,
			{
				auth: {
					type: "static_secret",
					token: "catalog-poll-fixture",
					scope: { match: "prefix", targets: ["https://api.github.com/repos/fixture/sample/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			},
		)
		expect(credential.status).toBe(201)
		const automation = {
			name: "Issue updates",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Read changed issues."),
		}
		const polling = {
			kind: "catalog",
			source: "github",
			poll: "updated_issues",
			every_seconds: 60,
			inputs: { owner: "fixture", repo: "sample" },
			credential: { vault_id: vault.body.id, credential_id: credential.body.id },
		}
		for (const invalid of [
			{ ...polling, poll: "unknown" },
			{ ...polling, inputs: { repo: "sample" } },
			{ ...polling, inputs: { ...polling.inputs, other: "unexpected" } },
			{
				...polling,
				source: "gitlab",
				inputs: { project_id: "1" },
				settings: { host: "localhost" },
			},
		]) {
			expect(
				(await call("POST", "/v1/automations", { ...automation, polling: invalid })).status,
			).toBe(400)
		}
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			...automation,
			polling,
		})
		expect(saved.status).toBe(201)
		expect(saved.body).toMatchObject({ polling, triggers: { polling: true } })
		const path = `/v1/automations/${saved.body.id}`
		expect((await call("POST", path, { polling: { ...polling, poll: "unknown" } })).status).toBe(
			400,
		)
		expect((await call("GET", path)).body).toMatchObject({ polling })
	},
)

it(
	"refuses to save or publish a draft whose polling credential is no longer available",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Polls",
		})
		const credentials = `/v1/vaults/${vault.body.id}/credentials`
		const credential = await call<{ id: string }>("POST", credentials, {
			auth: {
				type: "static_secret",
				token: "draft-poll-fixture",
				scope: { match: "prefix", targets: ["https://api.example.com/"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		})
		expect(credential.status).toBe(201)
		const automation = {
			name: "Polled updates",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Read the changes."),
		}
		const saved = await call<AutomationBody>("POST", "/v1/automations", automation)
		const draft = `/v1/automations/${saved.body.id}/draft`
		const definition = {
			...automation,
			polling: {
				url: "https://api.example.com/changes",
				every_seconds: 300,
				credential: { vault_id: vault.body.id, credential_id: credential.body.id },
			},
		}
		const save = (revision: number) =>
			call("PUT", draft, { revision, base_revision: 1, definition })
		expect((await save(0)).status).toBe(200)
		expect((await call("POST", `${credentials}/${credential.body.id}/archive`)).status).toBe(200)
		const refused = {
			status: 400,
			body: {
				error: {
					message: "Polling trigger: choose an available workspace vault credential.",
				},
			},
		}
		expect(await save(1)).toMatchObject(refused)
		expect(await call("POST", `${draft}/publish`, { revision: 1 })).toMatchObject(refused)
	},
)

it(
	"reruns a model-free workflow from its published start with the original delivery",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, readSettledRun } = await inWorkspace(signal)

		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Workflow with a retained report",
			start: "old_end",
			nodes: { old_end: { type: "end", result: "Original" } },
		})
		expect(created.status).toBe(201)
		const path = `/v1/automations/${created.body.id}`
		const original = await call<RunBody>("POST", `${path}/run_with_input`, {
			input: { title: "Quarterly report" },
		})
		expect(original.status).toBe(201)
		const changed = await call<AutomationBody>("POST", path, {
			start: "new_end",
			nodes: { new_end: { type: "end", result: "{{trigger.body.title}}" } },
		})
		expect(changed.status).toBe(200)
		const replay = `/v1/automation_runs/${original.body.id}/rerun`
		const send = () =>
			call<RunBody>("POST", replay, undefined, {
				"idempotency-key": "rerun-retained-report",
			})
		const receipt = await send()
		expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
		expect(await send()).toEqual(receipt)
		const result = await readSettledRun(`/v1/automation_runs/${receipt.body.id}`)
		expect(result.body).toMatchObject({
			status: "succeeded",
			automation_revision: changed.body.revision,
			rerun_of: original.body.id,
			result: "Quarterly report",
			session_id: null,
			steps: [{ node: "new_end" }],
		})
		expect((await call("POST", `${replay}?start=old_end`)).status).toBe(400)
		expect((await call("GET", path)).body).toMatchObject({ run_count: 2 })
	},
)

it(
	"reruns a workflow from its entry also when a later step is its only agent",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Review what is open",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review"),
			start: "open",
			nodes: {
				open: {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "{{trigger.body.open}}", op: "equals", to: "yes" }] },
							then: "agent",
						},
					],
					else: null,
				},
				agent: { type: "agent" },
			},
		})
		expect(created.status).toBe(201)
		const original = await call<RunBody>(
			"POST",
			`/v1/automations/${created.body.id}/run_with_input`,
			{ input: { open: "no" } },
		)
		const rerun = async (query: string) => {
			const queued = await call<RunBody>(
				"POST",
				`/v1/automation_runs/${original.body.id}/rerun${query}`,
			)
			expect(queued.status).toBe(201)
			return await readSettledRun(`/v1/automation_runs/${queued.body.id}`)
		}
		expect((await rerun("")).body).toMatchObject({
			status: "skipped",
			session_id: null,
			steps: [{ node: "open" }],
		})
		expect((await rerun("?start=agent")).body).toMatchObject({
			status: "started",
			steps: [{ node: "agent" }],
		})
	},
)

it(
	"retains a keyed run's original session after adding or removing a terminal agent",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const graph = { start: "finish", nodes: { finish: { type: "end" } } }
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Terminal agent",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("End"),
			...graph,
		})
		const path = `/v1/automations/${created.body.id}`
		const manual = () =>
			call<RunBody>("POST", path + "/run", undefined, {
				"idempotency-key": "manual",
			})
		const first = await manual()
		expect(first).toMatchObject({ status: 201, body: { session_id: null } })
		expect(
			(
				await call("POST", path, {
					start: "worker",
					nodes: { worker: { type: "agent" } },
				})
			).status,
		).toBe(200)
		expect(await manual()).toEqual(first)
		const input = () =>
			call<RunBody>(
				"POST",
				path + "/run_with_input",
				{ input: { title: "Report" } },
				{ "idempotency-key": "report" },
			)
		const second = await input()
		expect(second).toMatchObject({
			status: 201,
			body: { session_id: expect.any(String) as unknown },
		})
		expect((await call("POST", path, graph)).status).toBe(200)
		expect(await input()).toEqual(second)
		expect((await call("GET", path)).body).toMatchObject({ run_count: 2 })
	},
)

it(
	"refuses to archive an agent or environment used only by a workflow node, with or without a version",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const defaults = await prerequisites()
		const node = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Node overrides",
			agent: defaults.agentId,
			environment_id: defaults.environmentId,
			initial_events: message("Run the pinned version"),
			start: "worker",
			nodes: {
				worker: {
					type: "agent",
					agent: { type: "agent", id: node.agentId, version: 1 },
					environment_id: node.environmentId,
				},
			},
		})
		expect(created.status).toBe(201)
		for (const archive of [
			`agents/${node.agentId}/archive?version=1`,
			`agents/${node.agentId}/archive`,
			`environments/${node.environmentId}/archive?version=1`,
			`environments/${node.environmentId}/archive`,
		]) {
			const result = await call<ErrorBody>("POST", `/v1/${archive}`)
			expect(result.status).toBe(409)
			expect(result.body.error).toEqual({
				type: "conflict_error",
				message: `Automation ${created.body.id} still references this resource. Change or archive that Automation first.`,
				code: "automation_dependency_in_use",
				automation_id: created.body.id,
			})
		}
		const queued = await call<RunBody>("POST", `/v1/automations/${created.body.id}/run`)
		const result = await readSettledRun(`/v1/automation_runs/${queued.body.id}`)
		expect(result.body).toMatchObject({
			status: "started",
			agent: { id: node.agentId, version: 1 },
		})
	},
)

it(
	"archives a memory store that automations only read, and keeps it from deletion",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const id = (await call<{ id: string }>("POST", "/v1/memory_stores", { name: "Guide" })).body.id
		await call("POST", `/v1/memory_stores/${id}/memories`, {
			path: "/notes.md",
			content: "Be brief",
		})
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Reads the guide",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Go"),
			start: "guide",
			nodes: {
				guide: {
					type: "memory",
					action: "read",
					memory_store_id: id,
					path: "/notes.md",
					then: { out: null, error: null, missing: null },
				},
			},
		})
		expect(created).toMatchObject({ status: 201 })
		expect((await call("POST", `/v1/memory_stores/${id}/archive`)).status).toBe(200)
		expect(await call("DELETE", `/v1/memory_stores/${id}`)).toMatchObject(
			storeInUse(created.body.id),
		)
		const path = `/v1/automations/${created.body.id}`
		const ran = await call<RunBody>("POST", `${path}/run`)
		const result = await call<RunBody>("GET", `/v1/automation_runs/${ran.body.id}`)
		expect(result.body.status).not.toBe("failed")
		expect(
			(
				await call("POST", path, {
					start: "over",
					nodes: { over: { type: "end" } },
				})
			).status,
		).toBe(200)
		expect((await call("DELETE", `/v1/memory_stores/${id}`)).status).toBe(200)
	},
)

it(
	"lists one automation's runs from the runs list in either order and by outcome",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Ordered runs",
			start: "done",
			nodes: { done: { type: "end", result: "finished" } },
		})
		expect(saved.status).toBe(201)
		for (let index = 0; index < 3; index++) {
			expect((await call("POST", `/v1/automations/${saved.body.id}/run`)).status).toBe(201)
		}
		const list = (query: string) =>
			until(
				() =>
					call<{ data: ReadonlyArray<RunBody> }>(
						"GET",
						`/v1/automation_runs?automation_id=${saved.body.id}&${query}`,
					),
				({ body }) =>
					body.data.length === 3 && body.data.every(({ status }) => status === "succeeded"),
			)
		expect((await list("order=asc")).body.data.map(({ run }) => run)).toEqual([1, 2, 3])
		expect((await list("order=desc")).body.data.map(({ run }) => run)).toEqual([3, 2, 1])
		expect((await list("outcome=completed&order=asc")).body.data.map(({ run }) => run)).toEqual([
			1, 2, 3,
		])
		expect((await list("outcome=succeeded&order=asc")).body.data.map(({ run }) => run)).toEqual([
			1, 2, 3,
		])
		const ofAutomation = await call<{ data: ReadonlyArray<RunBody> }>(
			"GET",
			`/v1/automations/${saved.body.id}/runs?outcome=succeeded&order=asc`,
		)
		expect(ofAutomation.body.data.map(({ run }) => run)).toEqual([1, 2, 3])
		const failed = await call<{ data: ReadonlyArray<RunBody> }>(
			"GET",
			`/v1/automation_runs?automation_id=${saved.body.id}&outcome=failed`,
		)
		expect(failed.status).toBe(200)
		expect(failed.body.data).toEqual([])
	},
)

it(
	"pages workflow history and iterates filtered runs through the SDK",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun, settledRuns, workspace } =
			await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Paged history",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review."),
			start: "done",
			nodes: { done: { type: "end" } },
		})
		expect(created.status).toBe(201)
		const id = AutomationId.make(created.body.id)
		const automation = `/v1/automations/${id}`
		for (let i = 0; i < 3; i += 1) {
			const started = await call<RunBody>("POST", `${automation}/run`)
			expect(started.status).toBe(201)
		}
		await settledRuns(id, 3)
		const updated = await call<AutomationBody>("POST", automation, {
			start: "review",
			nodes: {
				review: {
					type: "approve",
					message: "Approve the item",
					then: { approved: "done", declined: null, timed_out: null },
				},
				done: { type: "end" },
			},
		})
		expect(updated.status).toBe(200)
		const queued = await call<RunBody>("POST", `${automation}/run`)
		expect(queued.status).toBe(201)
		const waiting = await readSettledRun(`/v1/automation_runs/${queued.body.id}`)
		expect(waiting.body).toMatchObject({ run: 4, status: "waiting" })

		const first = await call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
			"GET",
			`${automation}/runs?order=asc&limit=1`,
		)
		expect(first.status).toBe(200)
		expect(first.body.data.map(({ run }) => run)).toEqual([1])
		expect(first.body.next_page).toBe("1")

		const last = await call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
			"GET",
			`${automation}/runs?limit=1`,
		)
		expect(last.status).toBe(200)
		expect(last.body.data).toMatchObject([{ id: queued.body.id, status: "waiting" }])

		const sdk = new Checkfu({
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
			workspace,
			maxRetries: 0,
		})
		try {
			const found: Array<number> = []
			for await (const { run } of sdk.automations.runs.list(id, {
				status: "waiting",
				order: "asc",
				limit: 1,
			})) {
				found.push(run)
			}
			expect(found).toEqual([4])
		} finally {
			await sdk.close()
		}
	},
)

it(
	"rejects misplaced archive guards before changing an Automation",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call } = await inWorkspace(signal)

		const { body: automation } = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Report",
			start: "end",
			nodes: { end: { type: "end" } },
		})
		const path = `/v1/automations/${automation.id}`
		const archive = path + "/archive"
		const current = archive + "?revision=1"
		for (const [url, body] of [
			[archive, { revision: 2 }],
			[archive, {}],
			[current, { revision: 2 }],
		] as const) {
			const response = await call<ErrorBody>("POST", url, body)
			expect(response.status).toBe(400)
			expect(response.body.error.message).toContain("revision in the query")
		}
		expect((await call<AutomationBody>("GET", path)).body).toMatchObject({
			archived_at: null,
			revision: 1,
		})
		expect((await call("POST", archive + "?revision=2")).status).toBe(409)
		expect((await call("POST", current)).status).toBe(200)
	},
)

it(
	"replays committed Automation creation after a saved input is removed",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const memory = await call<{ readonly id: string }>("POST", "/v1/memory_stores", {
			name: "Saved notes",
		})
		expect(memory.status).toBe(201)
		const body = {
			name: "Saved report",
			agent: agentId,
			environment_id: environmentId,
			resources: [{ type: "memory_store", memory_store_id: memory.body.id }],
			initial_events: message("Write the report."),
			schedule: weekdayMornings,
		}
		const send = (key: string, inputs = body) =>
			call<AutomationBody>("POST", "/v1/automations", inputs, {
				"idempotency-key": key,
			})
		const created = await send("saved-input-replay")
		expect(created.status).toBe(201)
		const released = await call("POST", `/v1/automations/${created.body.id}`, {
			resources: [],
		})
		expect(released.status).toBe(200)
		const deleted = await call("DELETE", `/v1/memory_stores/${memory.body.id}`)
		expect(deleted.status).toBe(200)
		const replayed = await send("saved-input-replay")
		expect(replayed.status).toBe(201)
		expect(replayed.body.id).toBe(created.body.id)
		expect((await send("saved-input-replay", { ...body, name: "Another report" })).status).toBe(409)
		expect((await send("saved-input-different")).status).toBe(404)
	},
)

it(
	"rejects an overlapping set of resolved mounts when saving Automation inputs",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const repositories = ["report", "notes"].map((name) => ({
			type: "github_repository",
			url: `https://github.com/acme/${name}`,
			mount_path: "/workspace/shared",
		}))
		const body = {
			name: "Overlapping mounts",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the report."),
			schedule: weekdayMornings,
		}
		const response = await call<ErrorBody>("POST", "/v1/automations", {
			...body,
			resources: repositories,
		})
		expect(response.status).toBe(400)
		const [repository] = repositories
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			...body,
			resources: [repository],
		})
		expect(created.status).toBe(201)
		const path = `/v1/automations/${created.body.id}`
		expect((await call("POST", path, { resources: repositories })).status).toBe(400)
		const saved = await call<AutomationBody>("GET", path)
		expect(saved.body).toMatchObject({ resources: [repository] })
	},
)

it(
	"preserves each run's captured prompt across edits and keeps both runs readable",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns, waitForSession } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Independent receipts",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the original report."),
		})
		expect(created.status).toBe(201)
		const id = created.body.id
		const first = await call<RunBody>("POST", `/v1/automations/${id}/run`)
		expect(first.body).toMatchObject({ run: 1, status: "queued", session_id: `sess_${id}_1` })
		await settledRuns(id, 1)
		const updated = await call<AutomationBody>("POST", `/v1/automations/${id}`, {
			revision: created.body.revision,
			initial_events: message("Write the revised report."),
		})
		expect(updated.status).toBe(200)
		const second = await call<RunBody>("POST", `/v1/automations/${id}/run`)
		expect(second.body).toMatchObject({ run: 2, status: "queued", session_id: `sess_${id}_2` })
		const history = await settledRuns(id, 2)
		expect(
			history.body.data.map((record) => [record.run, record.status, record.session_id]),
		).toEqual([
			[1, "started", first.body.session_id],
			[2, "started", second.body.session_id],
		])
		for (const [receipt, text] of [
			[first.body, "Write the original report."],
			[second.body, "Write the revised report."],
		] as const) {
			const byNumber = await call<RunBody>("GET", `/v1/automations/${id}/runs/${receipt.run}`)
			const expected = {
				status: 200,
				body: {
					id: receipt.id,
					run: receipt.run,
					status: "started",
					session_id: receipt.session_id,
				},
			}
			expect(byNumber).toMatchObject(expected)
			expect(await call("GET", `/v1/automation_runs/${receipt.id}`)).toMatchObject(expected)
			assert.ok(receipt.session_id)
			await waitForSession(
				receipt.session_id,
				(state) => state.status === "idle" && state.turn === 1,
			)
			const events = await call<{
				data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
			}>("GET", `/v1/sessions/${receipt.session_id}/events`)
			expect(events.status).toBe(200)
			expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
				expect.objectContaining({ content: [{ type: "text", text }] }),
			])
		}
	},
)

it(
	"finishes a waiting run with the prompt, Environment and Session inputs it started with",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Approved report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the original report."),
			start: "review",
			nodes: {
				review: {
					type: "approve",
					message: "Write it?",
					then: { approved: "write", declined: null, timed_out: null },
				},
				write: { type: "agent", then: { done: null, needs_action: null, error: null } },
			},
		})
		expect(created.status).toBe(201)
		const path = `/v1/automations/${created.body.id}`
		const fired = await call<RunBody>("POST", `${path}/run`)
		const runPath = `/v1/automation_runs/${fired.body.id}`
		const at = (status: string) =>
			until(
				() => call<RunBody>("GET", runPath),
				({ body }) => body.status === status,
			)
		expect((await at("waiting")).body.status).toBe("waiting")
		const later = await prerequisites()
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Later",
		})
		const edited = await call<AutomationBody>("POST", path, {
			agent: later.agentId,
			environment_id: later.environmentId,
			initial_events: message("Write the revised report."),
			vault_ids: [vault.body.id],
		})
		expect(edited.status).toBe(200)
		const approval = { node: "review", resolution: "approved" }
		expect((await call("POST", `${runPath}/approval`, approval)).status).toBe(200)
		const finished = await at("succeeded")
		expect(finished.body).toMatchObject({
			status: "succeeded",
			automation_revision: created.body.revision,
		})
		const session = `/v1/sessions/${finished.body.steps?.at(-1)?.session_id}`
		expect((await call("GET", session)).body).toMatchObject({
			agent: { id: agentId },
			environment_id: environmentId,
			vault_ids: [],
		})
		const events = await call<{ data: ReadonlyArray<{ type: string }> }>("GET", `${session}/events`)
		expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
			expect.objectContaining({
				content: [{ type: "text", text: "Write the original report." }],
			}),
		])
	},
)

it(
	"guards dependency archives after an automation repoint",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const target = await prerequisites()
		const other = await prerequisites()
		const agent = AgentId.make(target.agentId)
		const environment = EnvironmentId.make(target.environmentId)

		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: other.agentId,
			environment_id: other.environmentId,
			initial_events: message("Write the report."),
			schedule: weekdayMornings,
		})
		expect(created.status).toBe(201)
		const id = AutomationId.make(created.body.id)
		const url = `/v1/automations/${id}`
		const repointed = await call<AutomationBody>("POST", url, {
			agent,
			environment_id: environment,
		})
		expect(repointed.status).toBe(200)
		const paused = await call<AutomationBody>("POST", `${url}/pause`)
		expect(paused.body.status).toBe("paused")

		for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
			const staleArchive = await call<ErrorBody>("POST", `${path}/archive?version=2`)
			expect(staleArchive.status).toBe(409)
			expect(staleArchive.body.error).not.toHaveProperty("automation_id")
			for (const archive of [`${path}/archive?version=1`, `${path}/archive`]) {
				const refused = await call<ErrorBody>("POST", archive)
				expect(refused.status).toBe(409)
				expect(refused.body.error).toEqual({
					type: "conflict_error",
					message: `Automation ${id} still references this resource. Change or archive that Automation first.`,
					code: "automation_dependency_in_use",
					automation_id: id,
				})
			}
			const live = await call<{ archived_at: string | null }>("GET", path)
			expect(live.body.archived_at).toBeNull()
		}
		expect((await call("POST", `${url}/archive`)).status).toBe(200)
		for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
			expect((await call("POST", `${path}/archive`)).status).toBe(200)
		}
	},
)

it(
	"pins the agent version and only changes it when the agent is selected again",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const { body: automation } = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Pinned report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write a report."),
			schedule: weekdayMornings,
		})
		const agent = await call("POST", `/v1/agents/${agentId}`, {
			version: 1,
			system: "Use the current data.",
		})
		expect(agent.status).toBe(200)
		const path = `/v1/automations/${automation.id}`
		const renamed = await call<AutomationBody>("POST", path, {
			name: "Updated report",
		})
		expect(renamed.body.agent?.version).toBe(1)
		const repinned = await call<AutomationBody>("POST", path, { agent: agentId })
		expect(repinned.body.agent?.version).toBe(2)
		const unchanged = await call<AutomationBody>("POST", path, { agent: agentId })
		expect(unchanged.body).toEqual(repinned.body)
	},
)

it(
	"opens its sessions whatever the network rules say or come to say, with no credentials",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, settledRuns } = await inWorkspace(signal)

		const docs = "https://docs.mcp.example/mcp"
		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Reporter",
			model: TEST_MODEL,
			mcp_servers: [{ type: "url", name: "docs", url: docs }],
		})
		const open = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Open",
		})
		const forbidding = {
			type: "cloud",
			networking: {
				type: "limited",
				allow_mcp_servers: false,
				allow_package_managers: false,
				allowed_hosts: [],
			},
		}
		const closed = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Closed",
			config: forbidding,
		})
		const automationIn = (environmentId: string) =>
			call<AutomationBody>("POST", "/v1/automations", {
				name: "Docs digest",
				agent: agent.body.id,
				environment_id: environmentId,
				initial_events: message("Summarize the docs."),
				schedule: weekdayMornings,
			})

		const allowed = await automationIn(open.body.id)
		await call("POST", `/v1/automations/${allowed.body.id}/run`)
		const started = await settledRuns(allowed.body.id, 1)
		expect(started.body.data[0]).toMatchObject({ status: "started", error: null })
		const session = await call<{ mcp_server_credentials: ReadonlyArray<unknown> }>(
			"GET",
			`/v1/sessions/sess_${allowed.body.id}_1`,
		)
		expect(session.body.mcp_server_credentials).toEqual([])

		const tightened = await call("POST", `/v1/environments/${open.body.id}`, {
			version: 1,
			config: forbidding,
		})
		expect(tightened.status).toBe(200)
		await call("POST", `/v1/automations/${allowed.body.id}/run`)
		const both = await settledRuns(allowed.body.id, 2)
		expect(both.body.data.map((fired) => [fired.status, fired.error])).toEqual([
			["started", null],
			["started", null],
		])
		const fromTheStart = await automationIn(closed.body.id)
		await call("POST", `/v1/automations/${fromTheStart.body.id}/run`)
		const opened = await settledRuns(fromTheStart.body.id, 1)
		expect(opened.body.data[0]).toMatchObject({ status: "started", error: null })
	},
)

it(
	"gives each run's session the automation's resources and vault credentials, and stores no repository token",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, settledRuns } = await inWorkspace(signal)

		const docs = "https://docs.mcp.example/mcp"
		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Reporter",
			model: TEST_MODEL,
			mcp_servers: [{ type: "url", name: "docs", url: docs }],
		})
		const environment = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Open",
		})
		const store = await call<{ id: string }>("POST", "/v1/memory_stores", {
			name: "Report history",
		})
		expect(store.status).toBe(201)
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Reports",
		})
		expect(vault.status).toBe(201)
		const credential = await call<{ id: string }>(
			"POST",
			`/v1/vaults/${vault.body.id}/credentials`,
			{
				auth: {
					type: "static_secret",
					token: "docs-token",
					scope: { match: "exact", targets: [docs] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			},
		)
		expect(credential.status).toBe(201)
		const fields = {
			name: "Daily report",
			agent: agent.body.id,
			environment_id: environment.body.id,
			initial_events: message("Write the next report."),
			schedule: weekdayMornings,
		}
		const withToken = await call<ErrorBody>("POST", "/v1/automations", {
			...fields,
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/reports",
					authorization_token: "ghp_secret",
				},
			],
		})
		expect(withToken.status).toBe(400)
		const byRef = {
			type: "github_repository",
			url: "https://github.com/acme/reports",
			checkout: { type: "branch", name: "refs/heads/main" },
		}
		for (const refused of [
			{ resources: [byRef] },
			{
				start: "write",
				nodes: { write: { type: "agent", resources: [byRef] } },
			},
		]) {
			const answer = await call<ErrorBody>("POST", "/v1/automations", {
				...fields,
				...refused,
			})
			expect(answer.status).toBe(400)
			expect(answer.body.error.message).toContain("a branch name without refs/heads/")
		}
		expect(withToken.body.error.message).toContain("authorization_token")
		expect(withToken.body.error.message).not.toContain("ghp_secret")
		const missingStore = await call<ErrorBody>("POST", "/v1/automations", {
			...fields,
			resources: [{ type: "memory_store", memory_store_id: "memstore_missing" }],
		})
		expect(missingStore.status).toBe(404)
		expect((await call<ListBody>("GET", "/v1/automations")).body.data).toEqual([])

		const memory = { type: "memory_store", memory_store_id: store.body.id }
		const repository = { type: "github_repository", url: "https://github.com/acme/reports" }
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			...fields,
			resources: [memory, { ...repository, url: `${repository.url}.git` }],
			vault_ids: [vault.body.id],
			custom_tools: "wait",
			approvals: "wait",
		})
		expect(created.status).toBe(201)
		expect(created.body).toMatchObject({
			resources: [memory, repository],
			vault_ids: [vault.body.id],
			mcp_server_credentials: [],
			custom_tools: "wait",
			approvals: "wait",
		})
		const automation = created.body.id
		await call("POST", `/v1/automations/${automation}/run`)
		const first = await settledRuns(automation, 1)
		expect(first.body.data[0]).toMatchObject({ status: "started", error: null })
		type SessionBody = {
			readonly resources: ReadonlyArray<{ readonly type: string }>
			readonly mcp_server_credentials: ReadonlyArray<unknown>
		}
		const session = await call<SessionBody>("GET", `/v1/sessions/${first.body.data[0]?.session_id}`)
		expect(session.status).toBe(200)
		expect(session.body.resources).toMatchObject([
			{ type: "memory_store", memory_store_id: store.body.id, name: "Report history" },
			{ type: "github_repository", url: repository.url, mount_path: "/workspace/reports" },
		])
		expect(session.body.mcp_server_credentials).toEqual([
			{ mcp_server_name: "docs", credential_id: credential.body.id, vault_id: vault.body.id },
		])

		const updated = await call<AutomationBody>("POST", `/v1/automations/${automation}`, {
			resources: [{ ...repository, url: `${repository.url}/` }],
			vault_ids: [],
		})
		expect(updated.status).toBe(200)
		expect(updated.body).toMatchObject({
			resources: [repository],
			vault_ids: [],
			custom_tools: "wait",
			approvals: "wait",
		})
		const refusing = await call<AutomationBody>("POST", `/v1/automations/${automation}`, {
			approvals: "refuse",
		})
		expect(refusing.body).toMatchObject({ custom_tools: "wait", approvals: "refuse" })
		const read = await call<AutomationBody>("GET", `/v1/automations/${automation}`)
		expect(read.body).toMatchObject({ approvals: "refuse" })
		await call("POST", `/v1/automations/${automation}/run`)
		const second = await settledRuns(automation, 2)
		const later = await call<SessionBody>("GET", `/v1/sessions/${second.body.data[1]?.session_id}`)
		expect(later.body.resources).toMatchObject([{ type: "github_repository" }])
		expect(later.body.mcp_server_credentials).toEqual([])
		const earlier = await call<SessionBody>("GET", `/v1/sessions/${first.body.data[0]?.session_id}`)
		expect(earlier.body.resources).toHaveLength(2)
		expect((await call("POST", `/v1/memory_stores/${store.body.id}/archive`)).status).toBe(200)
		const archived = await call<ErrorBody>("POST", "/v1/automations", {
			...fields,
			resources: [memory],
		})
		expect(archived.status).toBe(409)
		expect(archived.body).toMatchObject({
			error: { code: "automation_memory_store_archived", resource_id: store.body.id },
		})
	},
)

it(
	"binds a prefix credential only when named for an in-scope Automation MCP server",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, settledRuns } = await inWorkspace(signal)

		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Reporter",
			model: TEST_MODEL,
			mcp_servers: [
				{ type: "url", name: "docs", url: "https://docs.example.com/team/mcp" },
				{ type: "url", name: "other", url: "https://docs.example.com/teams/mcp" },
			],
		})
		const environment = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Open",
		})
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Reports",
		})
		const credential = await call<{ id: string }>(
			"POST",
			`/v1/vaults/${vault.body.id}/credentials`,
			{
				auth: {
					type: "static_secret",
					token: "reports-token",
					scope: { match: "prefix", targets: ["https://docs.example.com/team"] },
					send: { type: "header", name: "X-API-Key", value: "{token}" },
				},
			},
		)
		expect(credential.status).toBe(201)

		const input = {
			name: "Daily report",
			agent: agent.body.id,
			environment_id: environment.body.id,
			initial_events: message("Summarize the docs."),
			schedule: weekdayMornings,
			vault_ids: [vault.body.id],
		}
		const frozen = await call<AutomationBody>("POST", "/v1/automations", input)
		expect(frozen.status).toBe(201)
		const path = `/v1/automations/${frozen.body.id}`
		const binding = { credential_id: credential.body.id, mcp_server_name: "docs" }
		const rejected = await call<ErrorBody>("POST", path, {
			mcp_server_credentials: [{ ...binding, mcp_server_name: "other" }],
		})
		expect(rejected.status).toBe(400)
		expect(rejected.body.error.code).toBe("mcp_server_credential_invalid")

		type SessionBody = { readonly mcp_server_credentials: ReadonlyArray<unknown> }
		const runSession = async (count: number) => {
			await call("POST", `${path}/run`)
			const runs = await settledRuns(frozen.body.id, count)
			const started = runs.body.data[count - 1]
			expect(started?.status).toBe("started")
			const session = await call<SessionBody>("GET", `/v1/sessions/${started?.session_id}`)
			expect(session.status).toBe(200)
			return session.body.mcp_server_credentials
		}

		expect(await runSession(1)).toEqual([])
		const chosen = await call("POST", path, {
			mcp_server_credentials: [binding],
		})
		expect(chosen.status).toBe(200)
		expect(await runSession(2)).toEqual([{ ...binding, vault_id: vault.body.id }])
	},
)

it(
	"binds the automation's machine credentials to each run's machine, and refuses ones it can't use",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, settledRuns } = await inWorkspace(signal)

		const agent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Releaser",
			model: TEST_MODEL,
		})
		const environment = await call<{ id: string }>("POST", "/v1/environments", {
			name: "Open",
		})
		const vault = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Release",
		})
		const elsewhere = await call<{ id: string }>("POST", "/v1/vaults", {
			display_name: "Elsewhere",
		})
		const credentialIn = (vaultId: string) =>
			call<{ id: string }>("POST", `/v1/vaults/${vaultId}/credentials`, {
				auth: {
					type: "static_secret",
					token: "release-token",
					scope: { match: "prefix", targets: ["https://api.github.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
		const cli = await credentialIn(vault.body.id)
		const outside = await credentialIn(elsewhere.body.id)
		const input = {
			name: "Nightly release",
			agent: agent.body.id,
			environment_id: environment.body.id,
			initial_events: message("Cut the release."),
			schedule: weekdayMornings,
			vault_ids: [vault.body.id],
		}
		const refused = await call<ErrorBody>("POST", "/v1/automations", {
			...input,
			machine_credentials: [{ credential_id: outside.body.id }],
		})
		expect(refused.status).toBe(400)
		expect(refused.body.error.code).toBe("machine_credential_invalid")
		const server = await call<{ id: string }>("POST", `/v1/vaults/${vault.body.id}/credentials`, {
			auth: {
				type: "static_secret",
				token: "server-token",
				scope: { match: "exact", targets: ["https://docs.example.com/mcp"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		})
		const exact = await call<ErrorBody>("POST", "/v1/automations", {
			...input,
			machine_credentials: [{ credential_id: server.body.id }],
		})
		expect(exact.status).toBe(400)
		expect(exact.body.error.message).toContain("needs a prefix scope")

		const machine_credentials = [{ credential_id: cli.body.id, env: "GH_TOKEN" }]
		const created = await call<AutomationBody & { machine_credentials: unknown }>(
			"POST",
			"/v1/automations",
			{ ...input, machine_credentials },
		)
		expect(created.status).toBe(201)
		expect(created.body.machine_credentials).toEqual(machine_credentials)
		expect(JSON.stringify(created.body)).not.toContain("release-token")

		await call("POST", `/v1/automations/${created.body.id}/run`)
		const runs = await settledRuns(created.body.id, 1)
		const started = runs.body.data[0]
		expect(started?.status).toBe("started")
		const session = await call<{ machine_credentials: unknown }>(
			"GET",
			`/v1/sessions/${started?.session_id}`,
		)
		expect(session.body.machine_credentials).toEqual([
			{ credential_id: cli.body.id, vault_id: vault.body.id, env: "GH_TOKEN" },
		])

		const cleared = await call<{ machine_credentials: unknown }>(
			"POST",
			`/v1/automations/${created.body.id}`,
			{ machine_credentials: [] },
		)
		expect(cleared.status).toBe(200)
		expect(cleared.body.machine_credentials).toEqual([])
	},
)

it(
	"runs on request in a new session that receives the automation's message",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns, waitForSession } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id

		const first = await call<RunBody>("POST", `/v1/automations/${id}/run`)
		expect(first.status).toBe(201)
		expect(first.body).toEqual({
			type: "automation_run",
			id: `arun_${id}_1`,
			automation_id: id,
			run: 1,
			status: "queued",
			trigger: { type: "manual" },
			session_id: `sess_${id}_1`,
		})

		const afterFirst = await settledRuns(id, 1)
		const recorded = afterFirst.body.data[0]
		if (recorded === undefined) {
			throw new Error("The first admitted run is missing from its history.")
		}
		expect(recorded).toMatchObject({
			run: 1,
			status: "started",
			trigger: { type: "manual" },
			agent: { id: agentId, version: 1 },
			session_id: `sess_${id}_1`,
			error: null,
		})
		for (const [path, status] of [
			[`/v1/automation_runs/arun_${id}_02`, 404],
			[`/v1/automation_runs/arun_${id}_2`, 404],
			[`/v1/automations/${id}/runs/2`, 404],
			[`/v1/automations/auto_missing/runs/1`, 404],
			[`/v1/automations/${id}/runs/0`, 400],
			[`/v1/automations/${id}/runs/1.5`, 400],
			[`/v1/automations/${id}/runs/1.00000000000000001`, 400],
			[`/v1/automations/${id}/runs/01`, 400],
		] as const) {
			const missing = await call<ErrorBody>("GET", path)
			expect([path, missing.status]).toEqual([path, status])
		}
		await waitForSession(
			`sess_${id}_1`,
			(session) => session.status === "idle" && session.turn === 1,
		)
		const firstHistory = await settledRuns(id, 1)
		const firstResult = firstHistory.body.data[0]
		expect(firstResult?.first_turn).toMatchObject({
			status: "completed",
			stop_reason: "end_turn",
		})
		const one = await call<RunBody>("GET", `/v1/automations/${id}/runs/1`)
		expect([one.status, one.body]).toEqual([200, firstResult])
		const byId = await call<RunBody>("GET", `/v1/automation_runs/${first.body.id}`)
		expect([byId.status, byId.body]).toEqual([200, firstResult])
		const session = await call<{
			agent: { id: string; version: number }
			environment_id: string
			title: string
		}>("GET", `/v1/sessions/sess_${id}_1`)
		expect(session.body).toMatchObject({
			agent: { id: agentId, version: 1 },
			environment_id: environmentId,
			title: "Morning report",
		})
		const events = await call<{
			data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
		}>("GET", `/v1/sessions/sess_${id}_1/events`)
		expect(
			events.body.data
				.filter((event) => event.type === "user.message" || event.type === "agent.message")
				.map((event) => [event.type, event.content?.[0]?.text]),
		).toEqual([
			["user.message", "Write the morning report."],
			["agent.message", "Done: Write the morning report."],
		])

		await call<RunBody>("POST", `/v1/automations/${id}/run`)
		await waitForSession(
			`sess_${id}_2`,
			(session) => session.status === "idle" && session.turn === 1,
		)
		const afterSecond = await settledRuns(id, 2)
		const second = await call<RunBody>("GET", `/v1/automations/${id}/runs/2`)
		expect([second.status, second.body]).toEqual([200, afterSecond.body.data[1]])
		expect(afterSecond.body.data.map((entry) => [entry.run, entry.session_id])).toEqual([
			[1, `sess_${id}_1`],
			[2, `sess_${id}_2`],
		])
		const newestFirst = await call<{ data: ReadonlyArray<RunBody> }>(
			"GET",
			`/v1/automations/${id}/runs`,
		)
		expect(newestFirst.body.data.map((entry) => entry.run)).toEqual([2, 1])
		const oldestFirst = await call<{
			data: ReadonlyArray<RunBody>
			next_page: string | null
		}>("GET", `/v1/automations/${id}/runs?order=asc&limit=1`)
		expect(oldestFirst.body.data.map((entry) => entry.run)).toEqual([1])
		expect(oldestFirst.body.next_page).not.toBeNull()
		const rest = await call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
			"GET",
			`/v1/automations/${id}/runs?order=asc&limit=1&page=${oldestFirst.body.next_page}`,
		)
		expect(rest.body.data.map((entry) => entry.run)).toEqual([2])

		const fetched = await call<AutomationBody>("GET", `/v1/automations/${id}`)
		expect(fetched.body.run_count).toBe(2)
		expect(fetched.body.last_run_at).not.toBeNull()
	},
)

it(
	"pages global automation runs with filters across multiple owners",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const ids: Array<string> = []
		for (const index of [0, 1, 2, 3]) {
			const made = await call<AutomationBody>("POST", "/v1/automations", {
				name: `Report ${index}`,
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the report."),
				schedule: weekdayMornings,
			})
			expect(made.status).toBe(201)
			ids.push(made.body.id)
			const count = index === 0 ? 4 : 1
			for (let run = 0; run < count; run++) {
				const queued = await call<RunBody>("POST", `/v1/automations/${made.body.id}/run`)
				expect(queued.status).toBe(201)
			}
			await settledRuns(made.body.id, count)
		}
		const owner = ids[0]
		assert.ok(owner)
		const base = "/v1/automation_runs?trigger_type=manual&has_error=false"
		const oneOwner = `${base}&automation_id=${owner}`
		const read = async (path: string) => {
			const page = await call<{
				readonly data: ReadonlyArray<RunBody>
				readonly next_page: string | null
			}>("GET", path)
			expect(page.status).toBe(200)
			return page.body
		}
		const first = await read(`${oneOwner}&limit=1`)
		expect(first.data.map(({ run }) => run)).toEqual([4])
		assert.ok(first.next_page)
		const rest = await read(`${oneOwner}&limit=4&page=${encodeURIComponent(first.next_page)}`)
		expect(rest.data.map(({ run }) => run)).toEqual([3, 2, 1])
		expect(rest.next_page).toBeNull()
		const four = await read(`${oneOwner}&limit=4`)
		expect(four.data.map(({ run }) => run)).toEqual([4, 3, 2, 1])
		const mixed = await read(`${base}&limit=7`)
		expect([...new Set(mixed.data.map(({ automation_id }) => automation_id))].sort()).toEqual(
			[...ids].sort(),
		)
		expect(mixed.next_page).toBeNull()

		const empty = await read(`/v1/automation_runs?automation_id=${owner}&trigger_type=schedule`)
		expect(empty).toEqual({ data: [], next_page: null })
	},
)

it(
	"acknowledges a repeated delivery deletion idempotently",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Previously erased delivery",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Review the input."),
			start: "done",
			nodes: { done: { type: "end" } },
		})
		expect(saved.status).toBe(201)
		const id = AutomationId.make(saved.body.id)
		const accepted = await call<RunBody>("POST", `/v1/automations/${id}/run_with_input`, {
			input: { item: "the original input" },
		})
		expect(accepted.status).toBe(201)
		const runPath = `/v1/automation_runs/${accepted.body.id}`
		const previousResult = await readSettledRun(runPath)
		expect(previousResult.body.status).toBe("succeeded")
		const delivery = `${runPath}/delivery`
		expect(await call("DELETE", delivery)).toEqual({
			status: 200,
			body: { deleted: true },
		})
		expect((await call("GET", delivery)).status).toBe(404)
		expect(await call("DELETE", delivery)).toEqual({
			status: 200,
			body: { deleted: true },
		})
		expect(await call("GET", runPath)).toEqual(previousResult)
	},
)

it(
	"replays the original run and session for the same key, including after later runs",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Idempotent report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		const trigger = (key?: string) =>
			call<RunBody>(
				"POST",
				`/v1/automations/${id}/run`,
				undefined,
				key === undefined ? {} : { "idempotency-key": key },
			)
		const [first, duplicate] = await Promise.all([trigger("same-key"), trigger("same-key")])
		expect(first.status).toBe(201)
		expect(first.body).toMatchObject({ run: 1, session_id: `sess_${id}_1` })
		expect(duplicate).toEqual(first)
		const afterFirst = await settledRuns(id, 1)
		expect(afterFirst.body.data.map((entry) => entry.session_id)).toEqual([first.body.session_id])

		const unkeyed = await trigger()
		expect(unkeyed.body).toMatchObject({ run: 2, session_id: `sess_${id}_2` })
		expect(await trigger("same-key")).toEqual(first)
		const another = await trigger("another-key")
		expect(another.body).toMatchObject({ run: 3, session_id: `sess_${id}_3` })
		const history = await settledRuns(id, 3)
		expect(history.body.data.map((entry) => [entry.run, entry.session_id])).toEqual(
			[first, unkeyed, another].map(({ body }) => [body.run, body.session_id]),
		)
		type RunPage = {
			readonly data: ReadonlyArray<{ readonly id: string }>
			readonly next_page: string | null
		}
		const runs = `/v1/automation_runs?automation_id=${id}`
		const manual = `${runs}&has_error=false&trigger_type=manual`
		const page = await call<RunPage>("GET", `${manual}&limit=1`)
		expect(page.status).toBe(200)
		expect(page.body.data.map(({ id }) => id)).toEqual([another.body.id])
		assert.ok(page.body.next_page)
		const rest = await call<RunPage>(
			"GET",
			`${manual}&page=${encodeURIComponent(page.body.next_page)}`,
		)
		expect(rest.body.data.map(({ id }) => id)).toEqual([unkeyed.body.id, first.body.id])
		expect(rest.body.next_page).toBeNull()
		const schedule = await call<RunPage>("GET", `${runs}&trigger_type=schedule`)
		expect(schedule.body).toEqual({ data: [], next_page: null })
		const wrongOwner = await call("GET", `${runs}&page=arun_auto_another_1`)
		expect(wrongOwner.status).toBe(400)
	},
)

it(
	"gives each of several concurrent run requests its own run number",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		const requested = await Promise.all(
			Array.from({ length: 25 }).map(() => call<RunBody>("POST", `/v1/automations/${id}/run`)),
		)
		expect(requested.map((entry) => entry.status)).toEqual(Array.from({ length: 25 }, () => 201))
		const numbers = requested.map((entry) => entry.body.run).toSorted((a, b) => a - b)
		expect(numbers).toEqual(Array.from({ length: 25 }, (_, index) => index + 1))

		const settled = await settledRuns(id, 25)
		expect(settled.body.data.map((entry) => [entry.run, entry.status, entry.session_id])).toEqual(
			numbers.map((number) => [number, "started", `sess_${id}_${number}`]),
		)
	},
)

it(
	"accepts named GMT aliases and serves a sparse schedule's next firings without recomputing them",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const create = (expression: string, timezone: string) =>
			call<AutomationBody>("POST", "/v1/automations", {
				name: "Morning report",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the morning report."),
				schedule: { type: "cron", expression, timezone },
			})
		for (const timezone of ["GMT+0", "GMT-0"]) {
			const created = await create("0 9 * * *", timezone)
			expect([timezone, created.status]).toEqual([timezone, 201])
		}
		const sparse = await create("59 23 29 2 */7", "America/New_York")
		expect(sparse.status).toBe(201)
		expect(sparse.body.upcoming_runs_at).toHaveLength(5)
		for (let read = 0; read < 20; read++) {
			const fetched = await call<AutomationBody>("GET", `/v1/automations/${sparse.body.id}`)
			expect(fetched.body.upcoming_runs_at).toEqual(sparse.body.upcoming_runs_at)
		}
	},
)

it(
	"answers a lifecycle request that changes nothing at once, after a run has been recorded",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, settledRuns } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		await call("POST", `/v1/automations/${id}/run`)
		await settledRuns(id, 1)
		const unpaused = await call<AutomationBody>("POST", `/v1/automations/${id}/unpause`)
		expect([unpaused.status, unpaused.body.status]).toEqual([200, "active"])

		await call("POST", `/v1/automations/${id}/pause`)
		await call("POST", `/v1/automations/${id}/run`)
		await settledRuns(id, 2)
		const pausedAgain = await call<AutomationBody>("POST", `/v1/automations/${id}/pause`)
		expect([pausedAgain.status, pausedAgain.body.status]).toEqual([200, "paused"])
	},
)

it(
	"pauses, unpauses and archives, and refuses changes once archived",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id

		const paused = await call<AutomationBody>("POST", `/v1/automations/${id}/pause`)
		expect(paused.status).toBe(200)
		expect(paused.body).toMatchObject({
			status: "paused",
			pause_reason: "manual",
			upcoming_runs_at: [],
		})
		const pausedAgain = await call<AutomationBody>("POST", `/v1/automations/${id}/pause`)
		expect(pausedAgain.body.status).toBe("paused")

		const whilePaused = await call<RunBody>("POST", `/v1/automations/${id}/run`)
		expect(whilePaused.status).toBe(201)
		expect(whilePaused.body.run).toBe(1)

		const unpaused = await call<AutomationBody>("POST", `/v1/automations/${id}/unpause`)
		expect(unpaused.body).toMatchObject({ status: "active", pause_reason: null })
		expect(unpaused.body.upcoming_runs_at).toHaveLength(5)

		const archived = await call<AutomationBody>("POST", `/v1/automations/${id}/archive`)
		expect(archived.body.status).toBe("archived")
		expect(archived.body.archived_at).not.toBeNull()
		expect(archived.body.upcoming_runs_at).toEqual([])
		const listed = await call("GET", "/v1/automations?include_archived=true")
		expect(listed.body).toEqual({ data: [archived.body], next_page: null })

		for (const action of ["pause", "unpause", "run"]) {
			const refused = await call<ErrorBody>("POST", `/v1/automations/${id}/${action}`)
			expect([action, refused.status, refused.body.error.type]).toEqual([
				action,
				409,
				"conflict_error",
			])
		}
		const archivedAgain = await call<AutomationBody>("POST", `/v1/automations/${id}/archive`)
		expect(archivedAgain.status).toBe(200)
	},
)

it(
	"lists automations a page at a time in either order, by agent, with or without archived ones",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, listed } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const otherAgent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Other",
			model: TEST_MODEL,
		})
		const empty = await call<ListBody>("GET", "/v1/automations")
		expect(empty).toEqual({
			status: 200,
			body: { data: [], next_page: null },
		})
		const ids: Array<string> = []
		for (const [name, agent] of [
			["First", agentId],
			["Second", agentId],
			["Third", otherAgent.body.id],
		] as const) {
			const created = await call<AutomationBody>("POST", "/v1/automations", {
				name,
				agent,
				environment_id: environmentId,
				initial_events: message(`Run ${name}.`),
				schedule: weekdayMornings,
			})
			ids.push(created.body.id)
		}
		const all = await listed("", 3)
		const order = all.body.data.map((automation) => automation.id)
		expect(order.toSorted()).toEqual(ids.toSorted())
		expect(all.body).toMatchObject({ next_page: null })
		const fetched = await call<AutomationBody>("GET", `/v1/automations/${ids[0]}`)
		expect(all.body.data.find((automation) => automation.id === ids[0])).toEqual(fetched.body)

		const pages = async (query: string) => {
			const seen: Array<string> = []
			let token: string | null = null
			do {
				const cursor: string = token === null ? "" : `&page=${encodeURIComponent(token)}`
				const page = await call<ListBody>("GET", `/v1/automations?limit=1${query}${cursor}`)
				seen.push(...page.body.data.map((automation) => automation.id))
				token = page.body.next_page
			} while (token !== null)
			return seen
		}
		expect(await pages("")).toEqual(order)
		expect(await pages("&order=asc")).toEqual(order.toReversed())

		const byAgent = await call<ListBody>("GET", `/v1/automations?agent_id=${agentId}`)
		expect(byAgent.body.data.map((automation) => automation.id).toSorted()).toEqual(
			ids.slice(0, 2).toSorted(),
		)

		await call("POST", `/v1/automations/${ids[1]}`, { agent: otherAgent.body.id })
		const stayed = await listed(`?agent_id=${agentId}`, 1)
		expect(stayed.body.data.map((automation) => automation.id)).toEqual([ids[0]])
		const moved = await listed(`?agent_id=${otherAgent.body.id}`, 2)
		expect(moved.body.data.map((automation) => automation.id).toSorted()).toEqual(
			ids.slice(1).toSorted(),
		)

		await call("POST", `/v1/automations/${ids[1]}/pause`)
		await call("POST", `/v1/automations/${ids[0]}/archive`)
		const remaining = await listed("", 2)
		expect(
			Object.fromEntries(
				remaining.body.data.map((automation) => [automation.id, automation.status]),
			),
		).toEqual({ [String(ids[1])]: "paused", [String(ids[2])]: "active" })
		const withArchived = await call<ListBody>("GET", "/v1/automations?include_archived=true")
		expect(withArchived.body.data.map((automation) => automation.id)).toEqual(order)
		expect(withArchived.body.data.find((automation) => automation.id === ids[0])?.status).toBe(
			"archived",
		)
	},
)

it(
	"combines literal Automation name search with the agent and archive filters",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const otherAgent = await call<{ id: string }>("POST", "/v1/agents", {
			name: "Other catalog agent",
			model: TEST_MODEL,
		})
		const create = (name: string, agent = agentId) =>
			call<AutomationBody>("POST", "/v1/automations", {
				name,
				agent,
				environment_id: environmentId,
				initial_events: message("Review the reading list."),
			})
		const archived = await create("Café %_ North")
		const renamed = await create("Evening reading list")
		await create("Café %_ Another agent", otherAgent.body.id)
		await create("Café ABC Decoy")
		const changed = await call<AutomationBody>("POST", `/v1/automations/${renamed.body.id}`, {
			revision: renamed.body.revision,
			name: "Café %_ South",
		})
		expect(changed.status).toBe(200)
		expect((await call("POST", `/v1/automations/${archived.body.id}/archive`)).status).toBe(200)
		const query = new URLSearchParams({ name: "  cafe\u0301 %_ ", agent_id: agentId })
		const list = () => call<ListBody>("GET", `/v1/automations?${query}`)
		const active = await list()
		expect(active.status).toBe(200)
		expect(active.body.data.map(({ id }) => id)).toEqual([renamed.body.id])
		query.set("include_archived", "true")
		expect((await list()).body.data.map(({ id }) => id).toSorted()).toEqual(
			[archived.body.id, renamed.body.id].toSorted(),
		)
		query.set("name", "Evening reading list")
		expect((await list()).body).toEqual({ data: [], next_page: null })
	},
)

it(
	"patches workflow metadata without changing the saved graph",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const body = {
			name: "Tagged report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the report."),
		}
		const plain = await call<{ metadata: unknown }>("POST", "/v1/automations", body)
		expect(plain.body.metadata).toEqual({})
		const graph = {
			start: "finish",
			nodes: { finish: { type: "end", result: "The tagged workflow finished." } },
		}
		const created = await call<{ id: string; revision: number; metadata: unknown }>(
			"POST",
			"/v1/automations",
			{ ...body, ...graph, metadata: { a: "1", ticket: "OPS-1" } },
		)
		expect(created.status).toBe(201)
		expect(created.body).toMatchObject({ ...graph, metadata: { a: "1", ticket: "OPS-1" } })
		const path = `/v1/automations/${created.body.id}`
		expect((await call<{ metadata: unknown }>("GET", path)).body.metadata).toEqual({
			a: "1",
			ticket: "OPS-1",
		})

		const patched = await call<{ revision: number; metadata: unknown }>("POST", path, {
			metadata: { a: null, b: "2" },
		})
		expect(patched.status).toBe(200)
		expect(patched.body).toMatchObject({ ...graph, metadata: { b: "2", ticket: "OPS-1" } })
		expect(patched.body.revision).toBe(created.body.revision + 1)

		const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, "v"]))
		expect((await call("POST", path, { metadata: tooMany })).status).toBe(400)

		const cleared = await call<{ metadata: unknown }>("POST", path, {
			metadata: null,
		})
		expect(cleared.status).toBe(200)
		expect(cleared.body.metadata).toEqual({})
		expect(cleared.body).toMatchObject(graph)
	},
)

it(
	"keeps both of two concurrent updates that change different fields",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		const afternoon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
		const [renamed, rescheduled] = await Promise.all([
			call<AutomationBody>("POST", `/v1/automations/${id}`, { name: "Renamed" }),
			call<AutomationBody>("POST", `/v1/automations/${id}`, {
				schedule: afternoon,
			}),
		])
		expect([renamed.status, rescheduled.status]).toEqual([200, 200])
		const fetched = await call<AutomationBody>("GET", `/v1/automations/${id}`)
		expect(fetched.body).toMatchObject({ name: "Renamed", schedule: afternoon })
	},
)

it(
	"applies guarded and unguarded edits and refuses stale or archived edits",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "A",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		await call("POST", `/v1/automations/${id}`, { name: "B" })

		const guarded = { revision: 2, description: "Changed at revision two" }
		const applied = await call<AutomationBody>("POST", `/v1/automations/${id}`, guarded)
		expect(applied.status).toBe(200)
		expect(applied.body).toMatchObject({
			revision: 3,
			name: "B",
			description: guarded.description,
		})
		expect((await call("POST", `/v1/automations/${id}`, { ...guarded, revision: 4 })).status).toBe(
			409,
		)
		expect((await call("POST", `/v1/automations/${id}`, guarded)).status).toBe(409)

		const back = await call<AutomationBody>("POST", `/v1/automations/${id}`, {
			name: "A",
		})
		expect([back.status, back.body.name]).toEqual([200, "A"])
		const fetched = await call<AutomationBody>("GET", `/v1/automations/${id}`)
		expect(fetched.body.name).toBe("A")

		await call("POST", `/v1/automations/${id}/archive`)
		const archived = await call<ErrorBody>("POST", `/v1/automations/${id}`, {
			name: "A",
		})
		expect([archived.status, archived.body.error.type]).toEqual([409, "conflict_error"])
	},
)

it(
	"reports the committed revision for both no-op and advancing edits",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const graph = {
			start: "done",
			nodes: { done: { type: "end", result: "Review complete." } },
		} as const
		const schedule = { type: "once", at: new Date(Date.now() + 86_400_000).toISOString() } as const
		const { status: createdStatus, body: created } = await call<AutomationBody>(
			"POST",
			"/v1/automations",
			{
				name: "Morning report",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Report."),
				...graph,
				schedule,
			},
		)
		expect(createdStatus).toBe(201)
		expect(created).toMatchObject({ ...graph, schedule, revision: 1 })
		const path = "/v1/automations/" + created.id
		for (const [name, revision] of [
			["Morning report", 1],
			["Afternoon report", 2],
		] as const) {
			const result = await call("POST", path, { name, revision: 1 })
			expect(result).toMatchObject({
				status: 200,
				body: { id: created.id, type: "automation", name, revision, ...graph, schedule },
			})
			expect((await call("GET", path)).body).toMatchObject({ name, revision })
		}
		expect((await call("POST", path, { revision: 1, name: "Stale edit" })).status).toBe(409)
	},
)

it(
	"changes the cron expression and the timezone separately, keeping both of two concurrent edits",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		})
		const id = created.body.id
		const zoned = await call<AutomationBody>("POST", `/v1/automations/${id}`, {
			schedule: { timezone: "Europe/London" },
		})
		expect(zoned.body.schedule).toEqual({ ...weekdayMornings, timezone: "Europe/London" })
		await Promise.all([
			call("POST", `/v1/automations/${id}`, {
				schedule: { timezone: "Asia/Tokyo" },
			}),
			call("POST", `/v1/automations/${id}`, {
				schedule: { expression: "0 13 * * *" },
			}),
		])
		const fetched = await call<AutomationBody>("GET", `/v1/automations/${id}`)
		expect(fetched.body.schedule).toEqual({
			type: "cron",
			expression: "0 13 * * *",
			timezone: "Asia/Tokyo",
		})
	},
)

it(
	"arms a five-minute workflow and refuses an update that starts with an Agent step",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const schedule = { type: "cron", expression: "*/5 * * * *", timezone: "UTC" }
		const saved = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Check every five minutes",
			schedule,
			start: "check",
			nodes: { check: { type: "code", script: "return 1", then: { out: null, error: null } } },
		})
		expect(saved.status).toBe(201)
		const [first, second] = saved.body.upcoming_runs_at.map((at) => Date.parse(String(at)))
		expect((second ?? 0) - (first ?? 0)).toBe(300_000)
		const update = await call<ErrorBody>("POST", `/v1/automations/${saved.body.id}`, {
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Check the report."),
			start: "wake",
			nodes: { wake: { type: "agent" } },
		})
		expect([update.status, update.body.error.code]).toEqual([400, "automation_schedule_unusable"])
	},
)
const schedule = (expression: string, timezone = "UTC") => ({
	schedule: { type: "cron", expression, timezone },
})

it(
	"refuses schedules it cannot run and resources that are not available",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const base = {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		}

		const refusals = [
			["every minute", schedule("* * * * *"), 400],
			["every half hour", schedule("*/30 * * * *"), 400],
			["twice an hour", schedule("0,30 * * * *"), 400],
			["two firings in one minute", schedule("*/30 0 9 * * *"), 400],
			["four fields", schedule("0 9 * *"), 400],
			["macro", schedule("@daily"), 400],
			["hour out of range", schedule("0 24 * * *"), 400],
			["never fires", schedule("0 0 31 2 *"), 400],
			["unknown time zone", schedule("0 9 * * *", "Mars/Olympus"), 400],
			["offset time zone", schedule("0 9 * * *", "+02:00"), 400],
			["impossible offset", schedule("0 9 * * *", "+99:99"), 400],
			["hour-only offset", schedule("0 9 * * *", "+02"), 400],
			["negative zero offset", schedule("0 9 * * *", "-00"), 400],
			["empty time zone", schedule("0 9 * * *", ""), 400],
			["interval type", { schedule: { type: "interval", every: "1 hour" } }, 400],
			["two messages", { initial_events: [...message("a"), ...message("b")] }, 400],
			["no message", { initial_events: [] }, 400],
			["field the schema does not declare", { budget: { max: 1 } }, 400],
			["unknown agent", { agent: "agent_missing" }, 404],
			["agent reference that is not an id", { agent: "team/agent" }, 404],
			[
				"pinned agent reference that is not an id",
				{ agent: { type: "agent", id: "..", version: 1 } },
				404,
			],
			["environment reference that is not an id", { environment_id: "team/env" }, 404],
			["unknown agent version", { agent: { type: "agent", id: agentId, version: 9 } }, 404],
			["unknown environment", { environment_id: "env_missing" }, 404],
		] as const
		const everyMinute = await call<ErrorBody>("POST", "/v1/automations", {
			...base,
			...schedule("* * * * *"),
		})
		expect(everyMinute.body.error.message).toContain("fires at most once per clock hour")
		for (const [overrides, reason] of [
			[schedule("0 9 * * *", "Mars/Olympus"), "Mars/Olympus is not an IANA time zone name"],
			[schedule("61 * * * *"), 'unusable at "61": expected a value between 0 and 59'],
			[schedule("0 9 * *"), '"0 9 * *" has 4.'],
			[schedule("0 0 31 2 *"), "never fires"],
		] as const) {
			const refused = await call<ErrorBody>("POST", "/v1/automations", {
				...base,
				...overrides,
			})
			expect([refused.status, refused.body.error.message]).toEqual([
				400,
				expect.stringContaining(reason),
			])
			expect(refused.body.error.message).not.toContain("fires at most once per clock hour")
		}
		for (const [label, overrides, status] of refusals) {
			const refused = await call<ErrorBody>("POST", "/v1/automations", {
				...base,
				...overrides,
			})
			expect([label, refused.status]).toEqual([label, status])
		}

		const offset = await call<ErrorBody>("POST", "/v1/automations", {
			...base,
			...schedule("0 9 * * *", "+02:00"),
		})
		expect(offset.body.error.message).toContain("IANA time zone name")

		await call("POST", `/v1/environments/${environmentId}/archive`)
		const archivedEnvironment = await call<ErrorBody>("POST", "/v1/automations", base)
		expect(archivedEnvironment.status).toBe(409)

		for (const [method, path] of [
			["GET", "/v1/automations/auto_missing"],
			["GET", "/v1/automations/auto_missing/runs"],
			["POST", "/v1/automations/auto_missing/pause"],
			["POST", "/v1/automations/auto_missing/unpause"],
			["POST", "/v1/automations/auto_missing/archive"],
			["POST", "/v1/automations/auto_missing/run"],
		] as const) {
			const missing = await call<ErrorBody>(method, path)
			expect([path, missing.status]).toEqual([path, 404])
		}
	},
)
const storeMount = (memory_store_id: string) => ({ type: "memory_store", memory_store_id })

const memoryStep = (memory_store_id: string) => ({
	type: "memory",
	action: "write",
	memory_store_id,
	path: "/notes.md",
	content: "Done",
	precondition: { type: "absent" },
})

it.for(["agent", "batch"])(
	"refuses a version the Agent of a workflow's %s step does not have",
	{ tags: ["acceptance"], timeout: 60_000 },
	async (type, { signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const graph = (version: number) => ({
			start: "work",
			nodes: {
				work: {
					type,
					...(type === "batch" ? { items: "[1,2]" } : {}),
					prompt: "Handle the item",
					agent: { type: "agent", id: agentId, version },
					environment_id: environmentId,
					then:
						type === "batch"
							? { out: null, error: null }
							: { done: null, needs_action: null, error: null },
				},
			},
		})
		const save = (path: string, body: unknown) =>
			call<ErrorBody & { readonly id: string }>("POST", path, body)
		const refused = await save("/v1/automations", { name: "Pinned", ...graph(2) })
		expect([refused.status, refused.body.error]).toMatchObject([
			404,
			{ message: `${type === "batch" ? "work: " : ""}Agent ${agentId} has no version 2.` },
		])
		const created = await save("/v1/automations", { name: "Pinned", ...graph(1) })
		expect(created.status).toBe(201)
		const updated = await save(`/v1/automations/${created.body.id}`, graph(2))
		expect([updated.status, updated.body.error]).toEqual([404, refused.body.error])
	},
)

it.for(["", "?start=old_end"])(
	"returns the same rerun receipt after an edit removes the original start node (%s)",
	{ tags: ["acceptance"], timeout: 60_000 },
	async (query, { signal }) => {
		const { call, prerequisites, readSettledRun } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Editable workflow",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("End"),
			start: "old_end",
			nodes: { old_end: { type: "end", result: "Original" } },
		})
		const path = `/v1/automations/${created.body.id}`
		const original = await call<RunBody>("POST", `${path}/run`)
		await readSettledRun(`/v1/automation_runs/${original.body.id}`)
		const pathToRerun = `/v1/automation_runs/${original.body.id}/rerun`
		const replay = pathToRerun + query
		const headers = { "idempotency-key": "retry-old-start" }
		const accepted = await call<RunBody>("POST", replay, undefined, headers)
		expect(accepted.status).toBe(201)
		const changed = await call("POST", path, {
			start: "new_end",
			nodes: { new_end: { type: "end" } },
		})
		expect(changed.status).toBe(200)
		expect(await call("POST", replay, undefined, headers)).toEqual(accepted)
		expect(
			(await call<ErrorBody>("POST", pathToRerun + "?start=old_end")).body.error,
		).toMatchObject({
			code: "automation_graph_unusable",
			message:
				"The published workflow has no step old_end. Send start with one of its steps: new_end.",
		})
		expect(await call("POST", pathToRerun + "?start=new_end", undefined, headers)).toMatchObject({
			status: 409,
			body: { error: { code: "idempotency_key_reused" } },
		})
		expect((await call("GET", path)).body).toMatchObject({ run_count: 2 })
	},
)

it.for([
	["mounts for every run", (id: string) => ({ resources: [storeMount(id)] })],
	[
		"mounts in an agent step",
		(id: string) => ({
			start: "worker",
			nodes: { worker: { type: "agent", resources: [storeMount(id)] } },
		}),
	],
	[
		"writes in a step",
		(id: string) => ({
			start: "notes",
			nodes: { notes: { ...memoryStep(id), then: { out: null, error: null, conflict: null } } },
		}),
	],
	[
		"writes once for each item",
		(id: string) => ({
			start: "notes",
			nodes: {
				notes: {
					type: "each",
					items: "{{trigger.body.items}}",
					do: memoryStep(id),
					then: { out: null, error: null },
				},
			},
		}),
	],
] as const)(
	"keeps a memory store that a live automation %s",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ([, uses], { signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const { agentId, environmentId } = await prerequisites()
		const id = (await call<{ id: string }>("POST", "/v1/memory_stores", { name: "Notes" })).body.id
		const created = await call<AutomationBody>("POST", "/v1/automations", {
			name: "Keeps notes",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Go"),
			...uses(id),
		})
		expect(created).toMatchObject({ status: 201 })
		const path = `/v1/automations/${created.body.id}`
		const expectRefused = async () => {
			expect(await call("DELETE", `/v1/memory_stores/${id}`)).toMatchObject(
				storeInUse(created.body.id),
			)
			expect(await call("POST", `/v1/memory_stores/${id}/archive`)).toMatchObject(
				storeInUse(created.body.id),
			)
			expect(await call("GET", `/v1/memory_stores/${id}`)).toMatchObject({
				status: 200,
				body: { archived_at: null },
			})
		}
		await expectRefused()
		expect((await call("POST", `${path}/pause`)).status).toBe(200)
		await expectRefused()
		expect((await call("POST", `${path}/archive`)).status).toBe(200)
		expect((await call("POST", `/v1/memory_stores/${id}/archive`)).status).toBe(200)
		expect((await call("DELETE", `/v1/memory_stores/${id}`)).status).toBe(200)
	},
)
const archivePaths = (target: { readonly agentId: string; readonly environmentId: string }) => [
	`/v1/agents/${target.agentId}`,
	`/v1/environments/${target.environmentId}`,
]

it(
	"keeps idempotent create, guarded dependency archives, and idempotent automation archive",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites } = await inWorkspace(signal)

		const standard = await prerequisites()
		const idle = await prerequisites()
		const create = (key: string, target = standard) =>
			call<AutomationBody>(
				"POST",
				"/v1/automations",
				{
					name: "Guarded report",
					agent: target.agentId,
					environment_id: target.environmentId,
					initial_events: message("report"),
					schedule: weekdayMornings,
				},
				{ "idempotency-key": key },
			)
		const original = await create("default")
		expect(original.status).toBe(201)
		const resumed = await create("default")
		expect(resumed.status).toBe(201)
		expect(resumed.body.id).toBe(original.body.id)
		for (const path of archivePaths(standard)) {
			const blocked = await call<ErrorBody>("POST", `${path}/archive?version=1`)
			expect(blocked.status).toBe(409)
			expect(blocked.body.error.message).toContain(original.body.id)
			expect((await call<{ archived_at: string | null }>("GET", path)).body.archived_at).toBeNull()
		}
		for (const path of archivePaths(idle)) {
			const archived = await call<{ archived_at: string | null }>(
				"POST",
				`${path}/archive?version=1`,
			)
			expect(archived.status).toBe(200)
			expect(archived.body.archived_at).not.toBeNull()
		}
		for (let retry = 0; retry < 2; retry++) {
			const archive = await call("POST", `/v1/automations/${original.body.id}/archive?revision=1`)
			expect(archive.status).toBe(200)
		}
		for (const path of archivePaths(standard)) {
			const unblocked = await call<{ archived_at: string | null }>(
				"POST",
				`${path}/archive?version=1`,
			)
			expect(unblocked.status).toBe(200)
			expect(unblocked.body.archived_at).not.toBeNull()
		}
	},
)

it(
	"enforces the last workspace slot across competing Automation objects and retries",
	{ tags: ["acceptance"], timeout: 60_000 },
	async ({ signal }) => {
		const { call, prerequisites, workspace } = await inWorkspace(signal)
		const { agentId, environmentId } = await prerequisites()
		const body = {
			name: "Morning report",
			agent: agentId,
			environment_id: environmentId,
			initial_events: message("Write the morning report."),
			schedule: weekdayMornings,
		}
		const create = () => call<AutomationBody>("POST", "/v1/automations", body)
		const filled = []
		for (let left = MAX_LIVE_AUTOMATIONS - 1; left > 0; left -= 10) {
			filled.push(...(await Promise.all(Array.from({ length: Math.min(10, left) }, create))))
		}
		expect(filled.map((entry) => entry.status)).toEqual(
			Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }, () => 201),
		)
		const keys = [crypto.randomUUID(), crypto.randomUUID()]
		const compete = (key: string) =>
			call<AutomationBody>("POST", "/v1/automations", body, { "idempotency-key": key })
		const competing = await Promise.all(keys.map(compete))
		const page = await call<ListBody>("GET", "/v1/automations?limit=100")
		expect(page.status).toBe(200)
		expect(new Set(page.body.data.map((row) => row.id)).size).toBe(MAX_LIVE_AUTOMATIONS)
		expect(page.body.next_page).toBeNull()
		expect(competing.map((entry) => entry.status).toSorted((a, b) => a - b)).toEqual([201, 429])
		const winner = competing.findIndex((entry) => entry.status === 201)
		const winnerKey = keys[winner]
		const admittedId = competing[winner]?.body.id
		assert.ok(winnerKey && admittedId)
		expect((await compete(winnerKey)).body.id).toBe(admittedId)
		const refused = await apiFetch("/v1/automations", {
			method: "POST",
			signal,
			body,
			headers: { [WORKSPACE_HEADER]: workspace, "idempotency-key": crypto.randomUUID() },
		})
		expect(refused.status).toBe(429)
		expect(await refused.json()).toMatchObject({ error: { type: "rate_limit_error" } })
		expect(refused.headers.get("retry-after")).toBe("30")
		const first = filled[0]
		assert.ok(first)
		await call("POST", `/v1/automations/${first.body.id}/archive`)
		const admitted = await until(create, (response) => response.status === 201)
		expect(admitted.status).toBe(201)
		expect((await create()).status).toBe(429)
	},
)
