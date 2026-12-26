import type { AutomationRunQueued, AutomationRunResource } from "@checkfu/sdk/Api"
import type * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL, testModelCost } from "./TestModel.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

// One reply with this usage costs the whole budget of a run here; every other call costs a few millionths.
const COSTLY = { inputTokens: 20_000, outputTokens: 0 }
const run_budget_micro_usd = testModelCost(COSTLY.inputTokens, COSTLY.outputTokens)

let model: FakeOpenAIResponsesServer
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
let environment_id = ""
const stages = new Set<string>()
const { apiJson, createResource, listAllEvents, pollResourceReady, waitForSession } =
	piSessionHelpers({
		baseUrl: () => worker?.baseUrl ?? "",
		agentId: () => "",
		environmentId: () => environment_id,
	})

const start = async (stage?: string) => {
	worker = await startAlchemyDev(model.baseUrl, "http://127.0.0.1:1", stage, {
		waitForApply: true,
		startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
	stages.add(worker.stage)
	return worker
}

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "Ready." }))
	await start()
	environment_id = (await createResource("/v1/environments", { name: "Run budget" })).id
}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), removeCrashedRuntimes(stages)])
	}
}, 120_000)

type Run = typeof AutomationRunResource.Encoded
const startRun = async (name: string, graph: Readonly<Record<string, Schema.Json>>) => {
	const agent = await createResource("/v1/agents", {
		name,
		model: TEST_MODEL,
		subagents: { max_concurrent: 2 },
	})
	const automation = await createResource("/v1/automations", {
		name,
		agent: agent.id,
		environment_id,
		run_budget_micro_usd,
		...graph,
	})
	const queued = await apiJson<typeof AutomationRunQueued.Encoded>(
		`/v1/automations/${automation.id}/run`,
		{ method: "POST" },
	)
	expect(queued.status, JSON.stringify(queued.body)).toBe(201)
	return `/v1/automation_runs/${queued.body.id}`
}
const requestsFor = (text: string) =>
	model.requests.filter(({ lastUserText }) => lastUserText === text)
const lastStop = async (session: string) =>
	(await listAllEvents(session)).findLast(({ type }) => type === "session.status_idle")
const stopReason = async (session: string) => (await lastStop(session))?.stop_reason

it("counts a subagent's spending against the run, and stops the turns still in progress before their next model call", async () => {
	const waiting = Promise.withResolvers<void>()
	const priced = Promise.withResolvers<void>()
	model.setHandler(async ({ lastUserText, toolOutputs }): Promise<FakeOpenAIAction> => {
		if (lastUserText === "Price the flights.") {
			await waiting.promise
			return { kind: "reply", text: "The flights cost 300 dollars.", ...COSTLY }
		}
		if (lastUserText === "Check the visas.") {
			await priced.promise
			return {
				kind: "tool_call",
				name: "write",
				arguments: { path: "/workspace/visas.txt", content: "No visa is needed." },
			}
		}
		const subagent_ids = toolOutputs.flatMap(
			(output) => /Started subagent ([A-Za-z0-9_]+)/u.exec(output)?.[1] ?? [],
		)
		if (toolOutputs.length === 2) {
			waiting.resolve()
		}
		const steps: ReadonlyArray<FakeOpenAIAction> = [
			{ kind: "tool_call", name: "subagent_start", arguments: { task: "Check the visas." } },
			{ kind: "tool_call", name: "subagent_start", arguments: { task: "Price the flights." } },
			{ kind: "tool_call", name: "subagent_wait", arguments: { subagent_ids } },
		]
		return steps[toolOutputs.length] ?? { kind: "reply", text: "The trip is planned." }
	})
	try {
		const path = await startRun("Plan a trip", {
			start: "plan",
			nodes: {
				plan: {
					type: "agent",
					prompt: "Plan the trip.",
					then: { done: "planned", needs_action: "planned", error: "stopped" },
				},
				planned: { type: "end", result: "planned" },
				stopped: { type: "end", result: "stopped" },
			},
		})
		await model.waitForRequest(({ lastUserText }) => lastUserText === "Price the flights.", 120_000)
		await waiting.promise
		const { data } = (
			await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"/v1/sessions?limit=100",
			)
		).body
		const sessionOf = async (task: string) => {
			for (const { id } of data) {
				const [first] = (await listAllEvents(id)).filter(({ type }) => type === "user.message")
				if (first?.content?.[0]?.text === task) {
					return id
				}
			}
			throw new Error(`No Session was given the task ${task}`)
		}
		const flights = await sessionOf("Price the flights.")
		const visas = await sessionOf("Check the visas.")
		const parent = await sessionOf("Plan the trip.")
		await waitForSession(flights, ({ status }) => status === "idle", 60_000)
		expect(await stopReason(flights)).toEqual({ type: "end_turn" })
		expect(await waitForSession(visas, () => true)).toMatchObject({ status: "running" })

		// The call the visa check has already sent is kept with what it asks for; its next is refused.
		priced.resolve()
		await waitForSession(visas, ({ status }) => status === "idle", 60_000)
		expect(await lastStop(visas)).toMatchObject({
			stop_reason: { type: "budget_reached" },
			budget_stop: { reason: "limit_reached", budget: null, limit: "automation_run" },
		})
		expect(requestsFor("Check the visas.")).toHaveLength(1)
		expect(
			(await listAllEvents(visas)).filter(({ type }) => type === "agent.tool_result"),
		).toHaveLength(1)

		expect(
			await pollResourceReady<Run>(path, ({ status }) => status === "succeeded", 60_000),
		).toMatchObject({
			result: "stopped",
			steps: [
				{
					node: "plan",
					exit: "error",
					error: {
						type: "budget_reached",
						message: expect.stringContaining(
							"Raise `run_budget_micro_usd` on the Automation",
						) as unknown,
					},
				},
				{ node: "stopped" },
			],
		})
		expect(await stopReason(parent)).toMatchObject({ type: "budget_reached" })
		expect(requestsFor("Plan the trip.")).toHaveLength(3)
	} finally {
		waiting.resolve()
		priced.resolve()
	}
}, 240_000)

it("still holds a run to what it had spent before the Worker crashed", async () => {
	model.setHandler(() => ({ kind: "reply", text: "The report is written.", ...COSTLY }))
	const path = await startRun("Write and send a report", {
		start: "write",
		nodes: {
			write: {
				type: "agent",
				prompt: "Write the report.",
				then: { done: "check", needs_action: null, error: null },
			},
			check: {
				type: "approve",
				message: "Send the report?",
				then: { approved: "send", declined: null, timed_out: null },
			},
			send: {
				type: "agent",
				prompt: "Send the report.",
				then: { done: "sent", needs_action: "sent", error: "stopped" },
			},
			sent: { type: "end", result: "sent" },
			stopped: { type: "end", result: "stopped" },
		},
	})
	await pollResourceReady<Run>(path, ({ status }) => status === "waiting", 120_000)
	const stage = worker?.stage
	await worker?.crash()
	await start(stage)

	const approved = await apiJson(`${path}/approval`, {
		method: "POST",
		body: { node: "check", resolution: "approved" },
	})
	expect(approved.status, JSON.stringify(approved.body)).toBe(200)
	expect(
		await pollResourceReady<Run>(path, ({ status }) => status === "succeeded", 120_000),
	).toMatchObject({
		result: "stopped",
		steps: [
			{ node: "write", exit: "done" },
			{ node: "check", exit: "approved" },
			{ node: "send", exit: "error", error: { type: "budget_reached" } },
			{ node: "stopped" },
		],
	})
	expect(requestsFor("Write the report.")).toHaveLength(1)
	expect(requestsFor("Send the report.")).toHaveLength(0)
}, 600_000)
