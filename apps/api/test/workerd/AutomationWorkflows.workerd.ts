import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation/AutomationRunDeadline"
import type {
	AutomationRunResource,
	CreateAutomationBody,
	TestAutomationBody,
} from "@checkfu/sdk/Api"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	automationWorkflowTestFixture,
	delegationGraph,
	reviewGraph,
	WORKER_SETUP_TIMEOUT,
} from "./AutomationWorkflowTestFixture.ts"
import type { WorkflowGraph } from "./AutomationWorkflowTestFixture.ts"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import {
	artifactBucketName,
	localR2,
	sha256Hex,
	stageObjectInventory,
	stripAnsi,
} from "./WorkerdStack.ts"

const mcpAddress = (logs: ReadonlyArray<string>) =>
	stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]

describe("automation workflows through native Workers", () => {
	const { apiJson, createWorkflow, resources, setup, stop, worker, workflow } =
		automationWorkflowTestFixture("AutomationWorkflowFixture")
	beforeAll(setup, WORKER_SETUP_TIMEOUT)
	afterAll(stop, 30_000)

	it(
		"loads committed script state across runs and discards failed and preview writes",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const graph = {
				start: "count",
				nodes: {
					count: {
						type: "code",
						script: `
							const n = load("n") ?? 0;
							store("n", n + 1);
							if (trigger.body?.fail) throw new Error("Failed after storing");
							if (trigger.body?.overBudget) store("large", "é".repeat(34_000));
							return n;`,
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "{{nodes.count.output}}" },
				},
			} satisfies WorkflowGraph
			const id = await createWorkflow({ name: "Remember the last run", ...graph }, signal)
			const path = `/v1/automations/${id}`
			const run = async (
				input: { readonly fail?: boolean; readonly overBudget?: boolean } = {},
			) => {
				const receipt = await apiJson<{ readonly id: string }>(`${path}/run_with_input`, {
					method: "POST",
					body: { input },
					signal,
				})
				expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
				const get = async () =>
					(
						await apiJson<typeof AutomationRunResource.Encoded>(
							`/v1/automation_runs/${receipt.body.id}`,
							{ signal },
						)
					).body
				await expect
					.poll(async () => (await get()).status, { timeout: 12_000 })
					.toMatch(/^(succeeded|failed)$/u)
				return (await get()).steps?.[0]
			}
			expect(await run()).toMatchObject({ exit: "out", output: 0 })
			expect(await run()).toMatchObject({ exit: "out", output: 1 })
			expect(await run({ fail: true })).toMatchObject({
				exit: "error",
				error: { type: "code_failed" },
			})
			expect(await run({ overBudget: true })).toMatchObject({
				exit: "error",
				error: { type: "code_state_limit" },
			})
			const read = () => apiJson(`${path}/state`, { signal })
			expect(await read()).toMatchObject({ status: 200, body: { revision: 2, values: { n: 2 } } })
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					signal,
					body: { ...graph, automation_id: id, trigger: { body: {} } },
				}),
			).toMatchObject({
				status: 200,
				body: { verdict: "completed", steps: [{ exit: "out", output: 2 }, { node: "done" }] },
			})
			expect(await read()).toMatchObject({ body: { revision: 2, values: { n: 2 } } })
			expect(await apiJson(`${path}/state`, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { cleared: true },
			})
			expect(await read()).toMatchObject({ body: { revision: 3, values: {} } })
			expect(await run()).toMatchObject({ exit: "out", output: 0 })
		},
	)

	it(
		"passes a stored 100 KiB script result to the next step",
		{ timeout: 80_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const value = "x".repeat(100 * 1024)
			const id = await createWorkflow(
				{
					name: "Use a large workflow result",
					start: "produce",
					nodes: {
						produce: {
							type: "code",
							script: 'return "x".repeat(100 * 1024);',
							then: { out: "measure", error: null },
						},
						measure: {
							type: "code",
							script: "return nodes.produce.output.length;",
							then: { out: "done", error: null },
						},
						done: { type: "end", result: "{{nodes.measure.output}}" },
					},
				},
				signal,
			)
			const queued = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(queued.status, JSON.stringify(queued.body)).toBe(201)
			const path = `/v1/automation_runs/${queued.body.id}`
			const run = () => apiJson<typeof AutomationRunResource.Encoded>(path, { signal })
			await expect
				.poll(async () => (await run()).body.status, { timeout: 20_000 })
				.toMatch(/^(succeeded|failed)$/u)
			expect(await run()).toMatchObject({
				status: 200,
				body: {
					status: "succeeded",
					steps: [
						{
							node: "produce",
							stored_output: {
								size_bytes: 100 * 1024 + 2,
								sha256: sha256Hex(JSON.stringify(value)),
								preview: JSON.stringify(value).slice(0, 256),
							},
						},
						{ node: "measure", output: 100 * 1024 },
						{ node: "done" },
					],
				},
			})
			expect(await apiJson(`${path}/steps/1/output`, { signal })).toMatchObject({
				status: 200,
				body: { output: value },
			})
			const output = () =>
				localR2(
					worker().baseUrl,
					"GET",
					artifactBucketName(worker().stage, "AutomationWorkflowFixture"),
					`workflow-output/default/${DEFAULT_WORKSPACE_ID}/${id}/${queued.body.id}/${sha256Hex(JSON.stringify(value))}`,
				)
			expect(await (await output()).json()).toBe(value)
			const workspace = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Other workflow outputs" },
				signal,
			})
			expect(workspace.status).toBe(201)
			expect(
				(
					await apiJson(`${path}/steps/1/output`, {
						headers: { "x-checkfu-workspace": workspace.body.id },
						signal,
					})
				).status,
			).toBe(404)
			expect(await apiJson(`${path}/delivery`, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { deleted: true },
			})
			expect((await apiJson(`${path}/steps/1/output`, { signal })).status).toBe(404)
			expect((await output()).status).toBe(404)
			expect((await run()).body.steps?.[0]?.stored_output?.preview).toBeUndefined()
		},
	)

	it(
		"physically erases stored workflow outputs when an entire workspace is erased",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const workspace = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Output retention check" },
				signal,
			})
			expect(workspace.status).toBe(201)
			const headers = { [WORKSPACE_HEADER]: workspace.body.id }
			const result = "work".repeat(20_000)
			const automation = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { ...headers, "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Workspace-owned report",
					start: "produce",
					nodes: {
						produce: {
							type: "code",
							script: 'return "work".repeat(20000);',
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				},
				signal,
			})
			expect(automation.status).toBe(201)
			const start = await apiJson<{ readonly id: string }>(
				`/v1/automations/${automation.body.id}/run`,
				{
					method: "POST",
					headers,
					signal,
				},
			)
			expect(start.status).toBe(201)
			const path = `/v1/automation_runs/${start.body.id}`
			const hash = sha256Hex(JSON.stringify(result))
			await expect
				.poll(() => apiJson(path, { headers, signal }), { timeout: 25_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						steps: [{ stored_output: { sha256: hash } }, { node: "done" }],
					},
				})
			const physical = () =>
				localR2(
					worker().baseUrl,
					"GET",
					artifactBucketName(worker().stage, "AutomationWorkflowFixture"),
					`workflow-output/default/${workspace.body.id}/${automation.body.id}/${start.body.id}/${hash}`,
				)
			expect((await physical()).status).toBe(200)
			expect(
				await apiJson("/v1/erasure_jobs", {
					method: "POST",
					headers,
					body: { scope_kind: "workspace" },
					signal,
				}),
			).toMatchObject({ status: 201, body: { status: "completed" } })
			expect((await physical()).status).toBe(404)
			expect((await apiJson(`${path}/steps/1/output`, { headers, signal })).status).toBe(404)
		},
	)

	it(
		"delivers a child's completion to another subscriber without restarting its parent",
		{ timeout: 60_000, tags: ["acceptance"] },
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

	it(
		"completes a parent whose child results exceed a single Durable Object row",
		{ timeout: 170_000, tags: ["acceptance"] },
		async ({ signal, task }) => {
			const part = "\u0800".repeat(2000)
			const parts = 32
			const result = part.repeat(parts)
			const visits = 8
			const callsPerVisit = 6
			const childCount = visits * callsPerVisit
			const combinedResultBytes = Buffer.byteLength(result) * childCount
			Object.assign(task.meta, { combinedResultBytes, childCount })
			const child = await createWorkflow(
				workflow("Large result child", {
					start: "done",
					nodes: { done: { type: "end", result: "{{trigger.body.part}}".repeat(parts) } },
				}),
				signal,
			)
			const calls = Object.fromEntries(
				Array.from({ length: callsPerVisit }, (_, index) => {
					const next = index + 1
					return [
						`call_${next}`,
						{
							type: "run" as const,
							automation_id: child,
							input: { part: "{{trigger.body.part}}" },
							then: { out: next === callsPerVisit ? "repeat" : `call_${next + 1}`, error: null },
						},
					]
				}),
			)
			const parent = await createWorkflow(
				workflow("Large child results parent", {
					start: "call_1",
					nodes: {
						...calls,
						repeat: {
							type: "if",
							cases: [
								{
									when: {
										all: [
											{
												value: `{{nodes.call_${callsPerVisit}.output.status}}`,
												op: "equals",
												to: "succeeded",
											},
										],
									},
									then: "call_1",
								},
							],
							else: "done",
							repeat: { exit: "case_1", max_attempts: visits, exhausted: "done" },
						},
						done: { type: "end", result: "All child calls completed" },
					},
				}),
				signal,
			)
			const queued = await apiJson<{ readonly id: string }>(
				`/v1/automations/${parent}/run_with_input`,
				{
					method: "POST",
					headers: { "idempotency-key": crypto.randomUUID() },
					body: { input: { part } },
					signal,
				},
			)
			expect(queued.status, JSON.stringify(queued.body)).toBe(201)
			await expect
				.poll(
					async () => {
						const { status, body } = await apiJson<{
							readonly status?: string
							readonly parent_run_id?: string
						}>(`/v1/automations/${child}/runs/${childCount}`, { signal })
						return { status, outcome: body.status, parent: body.parent_run_id }
					},
					{ timeout: 95_000, interval: 500 },
				)
				.toEqual({ status: 200, outcome: "succeeded", parent: queued.body.id })
			const readParent = () =>
				apiJson<typeof AutomationRunResource.Encoded>(`/v1/automation_runs/${queued.body.id}`, {
					signal,
				})
			await expect
				.poll(
					async () => {
						const { status, body } = await readParent()
						return { status, outcome: body.status, result: body.result }
					},
					{ timeout: 10_000 },
				)
				.toEqual({ status: 200, outcome: "succeeded", result: "All child calls completed" })
			const { body } = await readParent()
			const childSteps = body.steps?.filter(({ type }) => type === "run") ?? []
			expect(childSteps).toHaveLength(childCount)
			expect(body.steps?.map(({ node }) => node).at(-1)).toBe("done")
			const outputs = childSteps.map(
				({ output }) => output as { readonly result: string; readonly run_id: string },
			)
			expect(new Set(outputs.map(({ run_id }) => run_id)).size).toBe(childCount)
			expect(outputs.filter((output) => output.result === result)).toHaveLength(childCount)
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
					tags: ["acceptance"],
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
								done: { type: "end", result: "Issue ({{trigger.type}}): {{trigger.body.title}}" },
							},
						} satisfies Pick<typeof TestAutomationBody.Encoded, "start" | "nodes">
						expect(
							surface === "mcp"
								? await mcp?.checkWorkflowTools(graph)
								: await client.checkWorkflowTools(surface, graph),
						).toEqual({ checked: 0, problems: [] })
						const input = { open: false, title: `Workflow ${surface}` }
						const preview = {
							...graph,
							trigger: { source: "manual", body: { ...input, open: true } },
						}
						const transport = surface === "sdk" ? "sdk" : "cli"
						expect(
							await (mcp?.previewWorkflow(preview) ?? client.previewWorkflow(transport, preview)),
						).toMatchObject({
							verdict: "completed",
							result: `Issue (manual): ${input.title}`,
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
								result: `Issue (manual): ${input.title}`,
								rerun_of: queued.id,
								steps: [{ node: "done" }],
							})
						expect(
							await apiJson(`/v1/automations/${id}`, {
								method: "POST",
								body: {
									start: "replacement",
									nodes: { replacement: { type: "end" } },
								},
								signal,
							}),
						).toMatchObject({ status: 200, body: { start: "replacement" } })
						expect(await replay()).toEqual(repeated)
						for (const [outcome, expected] of [
							["completed", repeated.id],
							["skipped", queued.id],
						] as const) {
							await expect
								.poll(
									async () => {
										const page = await (mcp?.listAutomationRuns(id, outcome) ??
											client.listAutomationRuns(transport, id, outcome))
										return { ids: page.data.map((run) => run.id), next: page.next_page }
									},
									{ timeout: 15_000 },
								)
								.toEqual({ ids: [expected], next: null })
						}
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
