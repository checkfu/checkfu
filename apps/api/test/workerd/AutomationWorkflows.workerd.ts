import { setTimeout as sleep } from "node:timers/promises"
import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation/AutomationRunDeadline"
import type { CreateAutomationBody, TestAutomationBody } from "@checkfu/sdk/Api"
import { MAX_AUTOMATION_INFLIGHT_RUNS } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, stripAnsi, userMessage } from "./WorkerdStack.ts"

// These outer limits include the Workerd startup and health probes.
const WORKER_SETUP_TIMEOUT = 480_000
const WORKER_RESTART_TIMEOUT = 540_000

const start = (stage?: string, signal?: AbortSignal) =>
	startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
		signal,
		fixture: {
			config: "apps/api/test/workerd/AutomationWorkflowFixture.stack.ts",
			stack: "AutomationWorkflowFixture",
			worker: "ApiWorker",
			// Applying the MCP binding can restart the API after its first readiness line.
			waitForApply: true,
		},
	})

const mcpAddress = (logs: ReadonlyArray<string>) =>
	stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]

type WorkflowGraph = Pick<typeof CreateAutomationBody.Encoded, "start" | "nodes">

const reviewGraph = {
	start: "review",
	nodes: {
		review: {
			type: "approve",
			message: "Review the request",
			timeout: 2 * DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS,
			then: { approved: "done", declined: null, timed_out: null },
		},
		done: { type: "end" },
	},
} satisfies WorkflowGraph

const delegationGraph = (id: string): WorkflowGraph => ({
	start: "child",
	nodes: {
		child: { type: "run", automation_id: id, then: { out: "done", error: "done" } },
		done: { type: "end" },
	},
})

describe("automation workflows through native Workers", () => {
	let worker: Awaited<ReturnType<typeof start>>
	let agentId: string
	let environmentId: string
	const { apiJson, createResource } = piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})
	const workflow = (name: string, graph: WorkflowGraph): typeof CreateAutomationBody.Encoded => ({
		...graph,
		name,
		agent: agentId,
		environment_id: environmentId,
		initial_events: [userMessage("Review the delivery")],
	})
	const createWorkflow = async (body: typeof CreateAutomationBody.Encoded, signal: AbortSignal) => {
		const response = await apiJson<{ readonly id: string }>("/v1/automations", {
			method: "POST",
			headers: { "idempotency-key": crypto.randomUUID() },
			body,
			signal,
		})
		expect(response.status, JSON.stringify(response.body)).toBe(201)
		return response.body.id
	}
	beforeAll(async () => {
		worker = await start()
		const [agent, environment] = await Promise.all([
			createResource("/v1/agents", { name: "Workflow fixture", model: "gpt-4o-mini" }),
			createResource("/v1/environments", { name: "Workflow environment" }),
		])
		agentId = agent.id
		environmentId = environment.id
	}, WORKER_SETUP_TIMEOUT)
	afterAll(async () => {
		await worker?.stop()
	}, 30_000)

	it(
		"delivers a child's completion to another subscriber without restarting its parent",
		{ timeout: 60_000, tags: ["acceptance", "workflow-platform-lineage"] },
		async ({ signal }) => {
			const subscribeToCompletion = (name: string, graph: WorkflowGraph) =>
				createWorkflow(
					{
						...workflow(name, graph),
						platform_triggers: [{ event: "automation_run.succeeded" }],
					},
					signal,
				)
			const child = await createWorkflow(
				workflow("Platform event child", {
					start: "done",
					nodes: { done: { type: "end", result: "Child finished" } },
				}),
				signal,
			)
			const parent = await subscribeToCompletion("Platform event parent", delegationGraph(child))
			const observer = await subscribeToCompletion("Platform event observer", {
				start: "done",
				nodes: { done: { type: "end", result: "{{trigger.body.resource.id}}" } },
			})
			try {
				const queued = await apiJson<{ readonly id: string }>(`/v1/automations/${parent}/run`, {
					method: "POST",
					headers: { "idempotency-key": crypto.randomUUID() },
					signal,
				})
				expect(queued.status, JSON.stringify(queued.body)).toBe(201)
				const childRun = () =>
					apiJson<{ readonly id: string }>(`/v1/automations/${child}/runs/1`, { signal })
				await expect.poll(childRun, { timeout: 20_000 }).toMatchObject({
					status: 200,
					body: { parent_run_id: queued.body.id, status: "succeeded", result: "Child finished" },
				})
				const { body: completedChild } = await childRun()
				await expect
					.poll(
						async () => {
							const { status, body } = await apiJson<{
								readonly data: ReadonlyArray<{ readonly result?: string }>
							}>(`/v1/automations/${observer}/runs?status=succeeded`, { signal })
							return { status, observed: body.data?.map(({ result }) => result ?? "").toSorted() }
						},
						{ timeout: 30_000 },
					)
					.toEqual({ status: 200, observed: [completedChild.id, queued.body.id].toSorted() })
				expect(await apiJson(`/v1/automations/${parent}/runs`, { signal })).toMatchObject({
					status: 200,
					body: { data: [{ id: queued.body.id, status: "succeeded" }], next_page: null },
				})
			} finally {
				await Promise.all(
					[parent, observer].map((id) =>
						apiJson(`/v1/automations/${id}/archive`, { method: "POST" }),
					),
				)
			}
		},
	)

	describe("installed clients", () => {
		let installed: Awaited<ReturnType<typeof installCodingClients>>
		beforeAll(async () => {
			installed = await installCodingClients()
		}, 120_000)
		afterAll(async () => {
			await installed?.close()
		}, 30_000)
		for (const surface of ["sdk", "mcp", "cli", "yaml"] as const) {
			it(
				`previews, saves, replays and cancels a workflow through ${surface}`,
				{
					timeout: 120_000,
					tags: ["acceptance", `automation-workflow-${surface}`],
				},
				async ({ signal, task }) => {
					Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
					const client = await installed.connect(worker.baseUrl, agentId, environmentId, signal)
					if (surface === "mcp") {
						await expect.poll(() => mcpAddress(worker.logs), { timeout: 30_000 }).toBeDefined()
					}
					const mcp =
						surface === "mcp"
							? await codingMcpClient(
									`${mcpAddress(worker.logs)}/mcp`,
									worker.baseUrl,
									agentId,
									environmentId,
								)
							: undefined
					try {
						const graph = {
							start: "gate",
							nodes: {
								gate: {
									type: "if",
									cases: [
										{
											when: { all: [{ value: "{{trigger.body.open}}", op: "equals", to: true }] },
											then: "done",
										},
									],
									else: null,
								},
								done: { type: "end", result: "Issue: {{trigger.body.title}}" },
							},
						} satisfies Pick<typeof TestAutomationBody.Encoded, "start" | "nodes">
						const input = { open: false, title: `Workflow ${surface}` }
						const preview = { ...graph, trigger: { body: { ...input, open: true } } }
						const transport = surface === "sdk" ? "sdk" : "cli"
						expect(
							await (mcp?.previewWorkflow(preview) ?? client.previewWorkflow(transport, preview)),
						).toMatchObject({
							verdict: "completed",
							result: `Issue: ${input.title}`,
							steps: [{ node: "gate", exit: "case_1" }, { node: "done" }],
						})
						const create = async (input: typeof CreateAutomationBody.Encoded) =>
							surface === "yaml"
								? (await client.applyAutomation(input)).id
								: await (mcp?.createAutomation(input, crypto.randomUUID()) ??
										client.createAutomation(transport, input, crypto.randomUUID()))
						const id = await create(workflow(input.title, graph))
						expect((await apiJson(`/v1/automations/${id}`)).body).toMatchObject(graph)
						const queued = await (mcp?.runWorkflow(id, input) ??
							client.runWorkflow(transport, id, input))
						const run = (id: string) => apiJson(`/v1/automation_runs/${id}`)
						await expect
							.poll(async () => (await run(queued.id)).body, { timeout: 30_000 })
							.toMatchObject({
								status: "skipped",
								steps: [{ node: "gate", exit: "else" }],
							})
						const key = crypto.randomUUID()
						const replay = () =>
							mcp?.replayWorkflow(queued.id, "done", key) ??
							client.replayWorkflow(transport, queued.id, "done", key)
						const repeated = await replay()
						expect(await replay()).toEqual(repeated)
						await expect
							.poll(async () => (await run(repeated.id)).body, { timeout: 30_000 })
							.toMatchObject({
								status: "succeeded",
								result: `Issue: ${input.title}`,
								rerun_of: queued.id,
								steps: [{ node: "done" }],
							})
						const child = await create(workflow(`Review ${surface}`, reviewGraph))
						const parent = await create(workflow(`Delegate ${surface}`, delegationGraph(child)))
						const requestedAt = Date.now()
						const active = await (mcp?.runWorkflow(parent, input) ??
							client.runWorkflow(transport, parent, input))
						const childRun = () =>
							apiJson<{ readonly wait?: { readonly expires_at: string } }>(
								`/v1/automations/${child}/runs/1`,
							)
						await expect.poll(childRun, { timeout: 30_000 }).toMatchObject({
							status: 200,
							body: { status: "waiting", parent_run_id: active.id },
						})
						const approval = await childRun()
						const expiresAt = Date.parse(approval.body.wait?.expires_at ?? "")
						const runDeadlineMs = DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS * 1000
						expect(expiresAt).toBeGreaterThanOrEqual(requestedAt + runDeadlineMs)
						expect(expiresAt).toBeLessThanOrEqual(Date.now() + runDeadlineMs)
						expect(
							await (mcp?.cancelWorkflow(active.id) ?? client.cancelWorkflow(transport, active.id)),
						).toMatchObject({ resolution: "cancelled" })
						await expect.poll(childRun, { timeout: 30_000 }).toMatchObject({
							status: 200,
							body: { status: "cancelled", parent_run_id: active.id },
						})
						await expect
							.poll(() => run(active.id), { timeout: 30_000 })
							.toMatchObject({
								status: 200,
								body: { status: "cancelled" },
							})
					} finally {
						await mcp?.close()
					}
				},
			)
		}
	})

	it(
		"fires a one-time workflow once after the Worker misses its scheduled instant",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance", "workflow-schedule-restart"] },
		async ({ signal }) => {
			const due = Date.now() + 35_000
			const at = new Date(due).toISOString()
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					...workflow("Recover scheduled run", {
						start: "done",
						nodes: { done: { type: "end", result: "The scheduled workflow finished." } },
					}),
					schedule: { type: "once", at },
				},
			})
			expect(created).toMatchObject({ status: 201, body: { schedule: { type: "once", at } } })
			const automation = `/v1/automations/${created.body.id}`
			const history = () => apiJson(`${automation}/runs`)
			expect(await history()).toMatchObject({ status: 200, body: { data: [] } })

			const stage = worker.stage
			await worker.crash()
			expect(Date.now()).toBeLessThan(due)
			await sleep(due - Date.now() + 100, undefined, { signal })
			worker = await start(stage, signal)

			const { id } = created.body
			const completed = {
				id: `arun_${id}_1`,
				run: 1,
				status: "succeeded",
				result: "The scheduled workflow finished.",
				trigger: { type: "schedule", scheduled_at: at },
			}
			await expect.poll(history, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { data: [completed], next_page: null },
			})
			await expect
				.poll(() => apiJson(automation), { timeout: 30_000 })
				.toMatchObject({ status: 200, body: { status: "paused", run_count: 1 } })
			await expect
				.poll(() => apiJson(`/v1/automation_runs?automation_id=${id}`), { timeout: 30_000 })
				.toMatchObject({ status: 200, body: { data: [completed], next_page: null } })
		},
	)

	it(
		"keeps a capacity-delayed one-time firing across a Worker restart",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance", "workflow-schedule-capacity-restart"] },
		async ({ signal }) => {
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					...workflow("Retry scheduled run after capacity clears", {
						start: "source",
						nodes: {
							source: {
								type: "if",
								cases: [
									{
										when: { all: [{ value: "{{trigger.type}}", op: "equals", to: "schedule" }] },
										then: "done",
									},
								],
								else: "review",
							},
							...reviewGraph.nodes,
							done: { type: "end", result: "The delayed workflow finished." },
						},
					}),
				},
				signal,
			})
			expect(created).toMatchObject({ status: 201 })
			const { id } = created.body
			const automation = `/v1/automations/${id}`
			const manual = await Promise.all(
				Array.from({ length: MAX_AUTOMATION_INFLIGHT_RUNS }, () =>
					apiJson(`${automation}/run`, {
						method: "POST",
						headers: { "idempotency-key": crypto.randomUUID() },
						signal,
					}),
				),
			)
			expect(manual.map(({ status }) => status)).toEqual(
				Array.from({ length: MAX_AUTOMATION_INFLIGHT_RUNS }, () => 201),
			)
			const at = new Date(Date.now() + 20_000).toISOString()
			const schedule = { type: "once", at } as const
			expect(
				await apiJson(automation, { method: "POST", body: { schedule, revision: 1 }, signal }),
			).toMatchObject({ status: 200, body: { schedule, upcoming_runs_at: [at] } })
			const scheduledRuns = () =>
				apiJson(`/v1/automation_runs?automation_id=${id}&trigger_type=schedule`)
			const read = () => apiJson<{ upcoming_runs_at: ReadonlyArray<string> }>(automation)
			const retryAt = async () => {
				const { body } = await read()
				return Date.parse(body.upcoming_runs_at?.[0] ?? "")
			}
			await expect.poll(retryAt, { timeout: 55_000 }).toBeGreaterThan(Date.parse(at))
			const retry = await retryAt()
			expect(await scheduledRuns()).toMatchObject({ status: 200, body: { data: [] } })

			const firstRun = `/v1/automation_runs/arun_${id}_1`
			expect(await apiJson(`${firstRun}/cancel`, { method: "POST", signal })).toMatchObject({
				status: 200,
			})
			await expect
				.poll(() => apiJson(firstRun), { timeout: 15_000 })
				.toMatchObject({
					status: 200,
					body: { status: "cancelled" },
				})
			const stage = worker.stage
			await worker.crash()
			expect(Date.now()).toBeLessThan(retry)
			await sleep(retry - Date.now() + 100, undefined, { signal })
			worker = await start(stage, signal)

			const completed = {
				run: MAX_AUTOMATION_INFLIGHT_RUNS + 1,
				status: "succeeded",
				result: "The delayed workflow finished.",
				trigger: { type: "schedule", scheduled_at: at },
			}
			await expect.poll(scheduledRuns, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { data: [completed], next_page: null },
			})
			expect(await apiJson(`${automation}/runs/${completed.run}`)).toMatchObject({
				status: 200,
				body: completed,
			})
			await expect.poll(read, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: {
					status: "paused",
					pause_reason: "schedule_exhausted",
					run_count: MAX_AUTOMATION_INFLIGHT_RUNS + 1,
					upcoming_runs_at: [],
				},
			})
		},
	)

	it(
		"cancels a delegated workflow after a same-stage Worker crash",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance", "workflow-delegation-restart"] },
		async ({ signal }) => {
			const child = await createWorkflow(workflow("Restart review", reviewGraph), signal)
			const parent = await createWorkflow(
				workflow("Restart delegation", delegationGraph(child)),
				signal,
			)
			const queued = await apiJson<{ readonly id: string }>(`/v1/automations/${parent}/run`, {
				method: "POST",
			})
			expect(queued.status, JSON.stringify(queued.body)).toBe(201)
			const readChild = () => apiJson(`/v1/automations/${child}/runs/1`)
			const parentPath = `/v1/automation_runs/${queued.body.id}`
			const waiting = {
				status: 200,
				body: { status: "waiting", parent_run_id: queued.body.id, wait: { node: "review" } },
			}
			await expect.poll(readChild, { timeout: 30_000 }).toMatchObject(waiting)
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage, signal)
			expect(await readChild()).toMatchObject(waiting)
			expect(await apiJson(`${parentPath}/cancel`, { method: "POST" })).toMatchObject({
				status: 200,
				body: { resolution: "cancelled" },
			})
			await expect.poll(readChild, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { status: "cancelled", parent_run_id: queued.body.id, steps: [] },
			})
			await expect
				.poll(() => apiJson(parentPath), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: { status: "cancelled", steps: [] },
				})
		},
	)
})
