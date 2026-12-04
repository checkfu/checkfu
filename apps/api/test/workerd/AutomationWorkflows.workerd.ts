import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation/AutomationRunDeadline"
import type { CreateAutomationBody, TestAutomationBody } from "@checkfu/sdk/Api"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	automationWorkflowTestFixture,
	delegationGraph,
	reviewGraph,
	WORKER_SETUP_TIMEOUT,
} from "./AutomationWorkflowTestFixture.ts"
import type { WorkflowGraph } from "./AutomationWorkflowTestFixture.ts"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { stageObjectInventory, stripAnsi } from "./WorkerdStack.ts"

const mcpAddress = (logs: ReadonlyArray<string>) =>
	stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]

describe("automation workflows through native Workers", () => {
	const { apiJson, createWorkflow, resources, setup, stop, worker, workflow } =
		automationWorkflowTestFixture("AutomationWorkflowFixture")
	beforeAll(setup, WORKER_SETUP_TIMEOUT)
	afterAll(stop, 30_000)

	it(
		"delivers a child's completion to another subscriber without restarting its parent",
		{ timeout: 60_000, tags: ["acceptance", "workflow-platform-lineage"] },
		async ({ signal, task }) => {
			const { namespaces, retiring } = stageObjectInventory(
				worker().stage,
				"AutomationWorkflowFixture",
				"ApiWorker",
			)
			Object.assign(task.meta, { apiWorkerNamespaces: namespaces })
			expect(retiring).toContain("Checkfu.AutomationRunControlAggregate")
			expect(namespaces).toContain("Checkfu.Domain")
			expect(namespaces.filter((name) => retiring.includes(name))).toEqual([])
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
					const { agentId, environmentId } = resources()
					const client = await installed.connect(worker().baseUrl, agentId, environmentId, signal)
					if (surface === "mcp") {
						await expect.poll(() => mcpAddress(worker().logs), { timeout: 30_000 }).toBeDefined()
					}
					const mcp =
						surface === "mcp"
							? await codingMcpClient(
									`${mcpAddress(worker().logs)}/mcp`,
									worker().baseUrl,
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
						expect(
							surface === "mcp"
								? await mcp?.checkWorkflowTools(graph)
								: await client.checkWorkflowTools(surface, graph),
						).toEqual({ checked: 0, problems: [] })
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
						const originalDelivery = `/v1/automation_runs/${queued.id}/delivery`
						expect(await apiJson(originalDelivery, { signal })).toMatchObject({
							status: 200,
							body: { body: input },
						})
						expect(
							await (mcp?.deleteDelivery(queued.id) ?? client.deleteDelivery(transport, queued.id)),
						).toEqual({ deleted: true })
						expect((await apiJson(originalDelivery, { signal })).status).toBe(404)
						expect(
							(await apiJson(`/v1/automation_runs/${queued.id}/rerun`, { method: "POST", signal }))
								.status,
						).toBe(409)
						expect(
							await apiJson(`/v1/automation_runs/${repeated.id}/delivery`, { signal }),
						).toMatchObject({
							status: 200,
							body: { body: input },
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
						if (surface === "yaml") {
							const authored = await client.applyAutomation(
								workflow("Local step Agent", {
									start: "agent",
									nodes: { agent: { type: "agent" } },
								}),
								{
									node: "agent",
									definition: { name: "Workflow override", model: "gpt-4o-mini" },
								},
							)
							expect(authored.nodeAgentId).toMatch(/^agent_/u)
							expect(authored.nodeAgentId).not.toBe(agentId)
							expect(await apiJson(`/v1/automations/${authored.id}`, { signal })).toMatchObject({
								status: 200,
								body: {
									nodes: {
										agent: { agent: { type: "agent", id: authored.nodeAgentId, version: 1 } },
									},
								},
							})
							const opened = await client.runWorkflow("cli", authored.id, {})
							const recordedAgent = {
								node: "agent",
								agent: { id: authored.nodeAgentId, version: 1 },
								session_id: opened.session_id,
							}
							await expect
								.poll(() => run(opened.id), { timeout: 30_000 })
								.toMatchObject({
									status: 200,
									body: {
										status: "started",
										steps: [recordedAgent],
									},
								})
							expect(await client.retrieveWorkflow(opened.id)).toMatchObject({
								steps: [recordedAgent],
							})
						}
					} finally {
						await mcp?.close()
					}
				},
			)
		}
	})
})
