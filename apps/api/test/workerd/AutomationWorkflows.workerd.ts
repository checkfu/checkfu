import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation"
import type {
	AutomationRunResource,
	CreateAutomationBody,
	ListSessionEventsResponse,
	TestAutomationBody,
} from "@checkfu/sdk/Api"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_DESCRIPTION_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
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
	userMessage,
} from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const mcpAddress = (logs: ReadonlyArray<string>) =>
	stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]

const soon = () => new Date(Date.now() + 5000).toISOString()
const once = (at: string) => ({ schedule: { type: "once", at } as const })

const fillStep = (next: string) => ({
	type: "code" as const,
	script: 'return "x".repeat(trigger.body.length);',
	then: { out: next, error: null },
})

const childInputGraph = (target: string) =>
	({
		start: "child",
		nodes: {
			child: {
				type: "run",
				automation_id: target,
				input: { value: "{{trigger.body.value}}" },
				then: { out: "done", error: "refused" },
			},
			done: { type: "end", result: "Child result: {{nodes.child.output.result}}" },
			refused: { type: "end", result: "Child refused" },
		},
	}) satisfies WorkflowGraph

describe("automation workflows through native Workers", () => {
	const { apiJson, createWorkflow, resources, setup, stop, worker, workflow } =
		automationWorkflowTestFixture("AutomationWorkflowFixture")
	beforeAll(setup, WORKER_SETUP_TIMEOUT)
	afterAll(stop, 30_000)

	const runHistory = async (path: string, signal: AbortSignal) => {
		const page = await apiJson<{
			readonly data: ReadonlyArray<typeof AutomationRunResource.Encoded>
		}>(path, { signal })
		expect(page.status).toBe(200)
		return page.body.data
	}
	const runAt = async (path: string, signal: AbortSignal) =>
		(await apiJson<typeof AutomationRunResource.Encoded>(path, { signal })).body

	it(
		"runs the published workflow until its saved draft is explicitly published",
		{ timeout: 30_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const original = {
				name: "Published workflow",
				metadata: { project: "inventory" },
				start: "done",
				nodes: { done: { type: "end", result: "first revision" } },
			} as const
			const id = await createWorkflow(original, signal)
			const path = `/v1/automations/${id}`
			const empty = await apiJson(`${path}/draft`, { signal })
			expect(empty.status).toBe(200)
			expect(empty.body).toMatchObject({ revision: 0, draft: { status: "empty" } })
			const definition = {
				name: "Draft workflow",
				description: "Use the new inventory result.",
				start: "after",
				nodes: { after: { type: "end", result: "second revision" } },
			} as const
			const saved = await apiJson(`${path}/draft`, {
				signal,
				method: "PUT",
				body: {
					revision: 0,
					base_revision: 1,
					definition,
				},
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(200)
			expect(saved.body).toMatchObject({
				revision: 1,
				draft: { status: "saved", base_revision: 1, definition },
			})
			const live = await apiJson(path, { signal })
			expect(live.body).toMatchObject({ revision: 1, ...original })
			expect((await apiJson(`${path}/run`, { signal, method: "POST" })).status).toBe(201)
			await expect
				.poll(() => runHistory(`${path}/runs?order=asc`, signal), { timeout: 20_000 })
				.toMatchObject([
					{ run: 1, status: "succeeded", result: "first revision", session_id: null },
				])
			const stale = await apiJson(`${path}/draft/publish`, {
				signal,
				method: "POST",
				body: { revision: 0 },
			})
			expect(stale.status).toBe(409)
			const published = await apiJson(`${path}/draft/publish`, {
				signal,
				method: "POST",
				body: { revision: 1 },
			})
			expect(published.status).toBe(200)
			expect(published.body).toEqual({
				automation_id: id,
				revision: 2,
				draft_revision: 2,
			})
			const revised = await apiJson(path, { signal })
			expect(revised.body).toMatchObject({
				...definition,
				revision: 2,
				metadata: original.metadata,
			})
			const consumed = await apiJson(`${path}/draft`, { signal })
			expect(consumed.body).toMatchObject({ revision: 2, draft: { status: "empty" } })
			expect((await apiJson(`${path}/run`, { signal, method: "POST" })).status).toBe(201)
			await expect
				.poll(() => runHistory(`${path}/runs?order=asc`, signal), { timeout: 20_000 })
				.toMatchObject([
					{ run: 1, status: "succeeded", result: "first revision", session_id: null },
					{ run: 2, status: "succeeded", result: "second revision", session_id: null },
				])
		},
	)

	it(
		"says why a draft request is refused and what to send instead",
		{ timeout: 30_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const definition = {
				name: "Workflow",
				start: "done",
				nodes: { done: { type: "end", result: "first" } },
			} as const
			const id = await createWorkflow(definition, signal)
			const path = `/v1/automations/${id}`
			const refusal = async (method: string, route: string, body?: unknown) => {
				const answer = await apiJson<{ error: { message: string; code: string } }>(
					`${path}/${route}`,
					{ method, body, signal },
				)
				expect(answer.status, JSON.stringify(answer.body)).toBe(409)
				return answer.body.error
			}
			const save = (revision: number, base_revision: number) => ({
				revision,
				base_revision,
				definition,
			})

			expect((await refusal("POST", "draft/publish", { revision: 0 })).message).toBe(
				`Automation ${id} has no draft to publish. Save one first.`,
			)
			expect(
				(await apiJson(`${path}/draft`, { signal, method: "PUT", body: save(0, 1) })).status,
			).toBe(200)
			expect((await refusal("PUT", "draft", save(0, 1))).message).toBe(
				"The draft is at revision 1, not 0. Read it and try again.",
			)

			const edited = await apiJson(path, {
				signal,
				method: "POST",
				body: { name: "Edited workflow" },
			})
			expect(edited.status).toBe(200)
			const moved =
				"The published workflow is at revision 2, not 1. Compare it with the draft, then save or restore the draft with base_revision 2."
			expect((await refusal("POST", "draft/publish", { revision: 1 })).message).toBe(moved)
			expect((await refusal("PUT", "draft", save(1, 1))).message).toBe(moved)
			expect(
				(await apiJson(`${path}/draft`, { signal, method: "PUT", body: save(1, 2) })).status,
			).toBe(200)

			expect((await apiJson(`${path}/archive`, { signal, method: "POST" })).status).toBe(200)
			for (const [method, route, body] of [
				["GET", "draft", undefined],
				["PUT", "draft", save(2, 2)],
				["POST", "draft/publish", { revision: 2 }],
				["POST", "draft/restore", { revision: 2, base_revision: 2, source_revision: 1 }],
			] as const) {
				expect(await refusal(method, route, body)).toMatchObject({
					code: "resource_archived",
					message: `Automation ${id} is archived.`,
				})
			}
		},
	)

	it(
		"restores an earlier published Automation into an empty draft",
		{ timeout: 30_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const first = {
				name: "First workflow",
				start: "done",
				nodes: { done: { type: "end", result: "original result" } },
			} as const
			const second = {
				name: "Second workflow",
				start: "done",
				nodes: { done: { type: "end", result: "updated result" } },
			} as const
			const id = await createWorkflow(first, signal)
			const path = `/v1/automations/${id}`
			expect((await apiJson(path, { signal, method: "POST", body: second })).status).toBe(200)
			const restore = { revision: 0, base_revision: 2, source_revision: 1 }
			const restored = await apiJson(`${path}/draft/restore`, {
				signal,
				method: "POST",
				body: restore,
			})
			expect(restored.status, JSON.stringify(restored.body)).toBe(200)
			expect(restored.body).toMatchObject({
				revision: 1,
				draft: { status: "saved", base_revision: 2, source_revision: 1, definition: first },
			})
			expect((await apiJson(`${path}/draft`, { signal })).body).toEqual(restored.body)
			expect((await apiJson(path, { signal })).body).toMatchObject({ revision: 2, ...second })
			const occupied = await apiJson(`${path}/draft/restore`, {
				signal,
				method: "POST",
				body: {
					...restore,
					revision: 1,
				},
			})
			expect(occupied.status).toBe(409)
			const receipt = await apiJson(`${path}/draft/publish`, {
				signal,
				method: "POST",
				body: { revision: 1 },
			})
			expect(receipt.status, JSON.stringify(receipt.body)).toBe(200)
			expect(receipt.body).toMatchObject({ revision: 3, draft_revision: 2 })
			const stale = await apiJson(`${path}/draft/restore`, {
				signal,
				method: "POST",
				body: {
					...restore,
					revision: 2,
				},
			})
			expect(stale.status).toBe(409)
			const current = await apiJson(`${path}/draft/restore`, {
				signal,
				method: "POST",
				body: {
					revision: 2,
					base_revision: 3,
					source_revision: 3,
				},
			})
			expect(current.status).toBe(409)
			for (const [revision, expected] of [
				[1, first],
				[2, second],
				[3, first],
			] as const) {
				const version = await apiJson(`${path}/versions/${revision}`, { signal })
				expect(version.status).toBe(200)
				expect(version.body).toMatchObject({ revision, ...expected })
			}
			expect((await apiJson(`${path}/run`, { signal, method: "POST" })).status).toBe(201)
			await expect
				.poll(() => runHistory(`${path}/runs?order=asc`, signal), { timeout: 20_000 })
				.toMatchObject([
					{
						automation_revision: 3,
						status: "succeeded",
						result: "original result",
						session_id: null,
					},
				])
		},
	)

	it(
		"publishes a draft with both pinned default resources",
		{ timeout: 30_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const { agentId, environmentId } = resources()
			const original = {
				name: "Inventory workflow",
				start: "done",
				nodes: { done: { type: "end", result: "Ready" } },
			} as const
			const id = await createWorkflow(original, signal)
			const path = `/v1/automations/${id}`
			const draft = {
				revision: 0,
				base_revision: 1,
				definition: {
					...original,
					name: "📦".repeat(MAX_AUTOMATION_NAME_LENGTH),
					description: "📦".repeat(MAX_AUTOMATION_DESCRIPTION_LENGTH),
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
				},
			}
			for (const field of ["name", "description"] as const) {
				const oversized = await apiJson(`${path}/draft`, {
					signal,
					method: "PUT",
					body: {
						...draft,
						definition: { ...draft.definition, [field]: draft.definition[field] + "📦" },
					},
				})
				expect(oversized.status).toBe(400)
			}
			const saved = await apiJson(`${path}/draft`, { signal, method: "PUT", body: draft })
			expect(saved.status, JSON.stringify(saved.body)).toBe(200)
			const published = await apiJson(`${path}/draft/publish`, {
				signal,
				method: "POST",
				body: { revision: 1 },
			})
			expect(published.status, JSON.stringify(published.body)).toBe(200)
			expect((await apiJson(path, { signal })).body).toMatchObject({
				...original,
				revision: 2,
				name: draft.definition.name,
				description: draft.definition.description,
				agent: { id: agentId, version: 1 },
				environment_id: environmentId,
			})
		},
	)

	it(
		"records one approval outcome and cancels only the named waiting step",
		{ timeout: 30_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const graph = {
				start: "review",
				nodes: {
					review: {
						type: "approve",
						message: "Review item {{trigger.body.item}}",
						then: { approved: "accepted", declined: "declined", timed_out: "declined" },
					},
					accepted: { type: "end", result: "accepted" },
					declined: { type: "end", result: "declined" },
				},
			} satisfies WorkflowGraph
			const id = await createWorkflow(workflow("Approval", graph), signal)
			const automationPath = `/v1/automations/${id}`
			const fire = () =>
				apiJson<typeof AutomationRunResource.Encoded>(`${automationPath}/run_with_input`, {
					signal,
					method: "POST",
					body: {
						input: { item: "alpha" },
					},
				})
			const queued = await fire()
			const path = `/v1/automation_runs/${queued.body.id}`
			await expect
				.poll(() => runAt(path, signal), { timeout: 20_000 })
				.toMatchObject({
					status: "waiting",
					wait: { node: "review", kind: "approval", message: "Review item alpha" },
				})
			expect(await runHistory(`${automationPath}/runs?status=waiting`, signal)).toMatchObject([
				{ id: queued.body.id, status: "waiting" },
			])
			const globalHistory = `/v1/automation_runs?automation_id=${id}&status=waiting`
			await expect
				.poll(() => runHistory(`${globalHistory}&has_error=false`, signal), { timeout: 20_000 })
				.toMatchObject([{ id: queued.body.id, status: "waiting", error: null }])
			expect(await runHistory(`${globalHistory}&has_error=true`, signal)).toEqual([])
			const answer = (runPath: string, resolution: string, node = "review") =>
				apiJson<{ error: { message: string; code: string } }>(`${runPath}/approval`, {
					signal,
					method: "POST",
					body: { node, resolution },
				})
			const refused = async (runPath: string, resolution: string, node?: string) => {
				const response = await answer(runPath, resolution, node)
				expect(response.status).toBe(409)
				return response.body.error
			}
			expect((await refused(path, "approved", "wrong")).message).toContain(
				"for an approval at step review until",
			)
			const workspace = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
			const setAdmission = async (new_work: "paused" | "allowed") => {
				const result = await apiJson(workspace, {
					method: "POST",
					body: { admission: { new_work } },
				})
				expect(result.status).toBe(200)
			}
			try {
				await setAdmission("paused")
				const paused = await refused(path, "declined")
				expect(paused.code).toBe("workspace_paused")
				expect(paused.message).toContain("Answer again after the workspace resumes")
			} finally {
				await setAdmission("allowed")
			}
			expect((await answer(path, "declined")).status).toBe(200)
			expect((await refused(path, "approved")).message).toContain(
				"The approval at step review was already declined.",
			)
			await expect
				.poll(() => runAt(path, signal), { timeout: 20_000 })
				.toMatchObject({
					status: "succeeded",
					result: "declined",
					steps: [{ type: "approve", exit: "declined" }, { node: "declined" }],
				})
			const later = await fire()
			const laterPath = `/v1/automation_runs/${later.body.id}`
			await expect
				.poll(() => runAt(laterPath, signal), { timeout: 20_000 })
				.toMatchObject({ status: "waiting" })
			expect(
				(await apiJson(`${laterPath}/cancel?node=review`, { signal, method: "POST" })).status,
			).toBe(200)
			expect(await runAt(laterPath, signal)).toMatchObject({
				status: "cancelled",
				steps: [{ type: "approve", exit: "cancelled" }],
			})
			expect((await refused(laterPath, "approved")).message).toContain("The run was cancelled.")
		},
	)

	it(
		"passes typed input to a child, waits for its result, and stops a cycle",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const create = (name: string, graph: WorkflowGraph) =>
				createWorkflow(workflow(name, graph), signal)
			const child = await create("Child approval", {
				start: "approve",
				nodes: {
					approve: {
						type: "approve",
						message: "Approve child input",
						then: { approved: "finish", declined: null, timed_out: null },
					},
					finish: { type: "end", result: "Received {{trigger.body.value}}" },
				},
			})

			const parent = await create("Parent workflow", childInputGraph(child))

			const preview = await apiJson("/v1/automations/test", {
				signal,
				method: "POST",
				body: {
					...childInputGraph(child),
					trigger: { body: { value: 42 } },
				},
			})
			expect(preview.body).toMatchObject({
				verdict: "waiting",
				steps: [{ type: "run", exit: null }],
			})
			const childPath = `/v1/automations/${child}/runs/1`
			expect((await apiJson(childPath, { signal })).status).toBe(404)
			const parentPath = `/v1/automations/${parent}`
			const start = () =>
				apiJson<typeof AutomationRunResource.Encoded>(`${parentPath}/run_with_input`, {
					signal,
					method: "POST",
					body: {
						input: { value: 42 },
					},
				})
			const parentRun = await start()
			await expect
				.poll(() => runAt(childPath, signal), { timeout: 20_000 })
				.toMatchObject({ status: "waiting", parent_run_id: parentRun.body.id })
			const pending = await runAt(childPath, signal)
			const captured = await apiJson(`/v1/automation_runs/${pending.id}/delivery`, { signal })
			expect(captured.body).toMatchObject({ body: { value: 42 } })
			const sibling = await apiJson<typeof AutomationRunResource.Encoded>(
				`/v1/automations/${child}/run`,
				{
					signal,
					method: "POST",
				},
			)
			expect(sibling.status).toBe(201)
			await expect
				.poll(() => runAt(`/v1/automation_runs/${sibling.body.id}`, signal), { timeout: 20_000 })
				.toMatchObject({ status: "waiting" })
			const siblingApproved = await apiJson(`/v1/automation_runs/${sibling.body.id}/approval`, {
				signal,
				method: "POST",
				body: { node: "approve", resolution: "approved" },
			})
			expect(siblingApproved.status).toBe(200)
			const awaitingChild = await runAt(`/v1/automation_runs/${parentRun.body.id}`, signal)
			expect({
				status: awaitingChild.status,
				result: awaitingChild.result,
			}).toEqual({ status: "running", result: undefined })
			const resolved = await apiJson(`/v1/automation_runs/${pending.id}/approval`, {
				signal,
				method: "POST",
				body: { node: "approve", resolution: "approved" },
			})
			expect(resolved.status).toBe(200)
			await expect
				.poll(() => runAt(`/v1/automation_runs/${parentRun.body.id}`, signal), { timeout: 20_000 })
				.toMatchObject({
					status: "succeeded",
					result: "Child result: Received 42",
					steps: [
						{
							type: "run",
							exit: "out",
							child_run_id: pending.id,
							output: { run_id: pending.id, status: "succeeded" },
						},
						{ type: "end" },
					],
				})
			const updated = await apiJson(parentPath, {
				signal,
				method: "POST",
				body: childInputGraph(parent),
			})
			expect(updated.status).toBe(200)
			const loop = await start()
			await expect
				.poll(() => runAt(`/v1/automation_runs/${loop.body.id}`, signal), { timeout: 20_000 })
				.toMatchObject({
					result: "Child refused",
					steps: [
						{ exit: "error", error: { type: "workflow_child_cycle_or_depth" } },
						{ type: "end" },
					],
				})
			expect((await apiJson(`${parentPath}/runs/3`, { signal })).status).toBe(404)
		},
	)

	it(
		"shows an HTTP request in selected Preview and refuses invalid headers before transport",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const input = { reference: "line one\nline two" }
			const graph = {
				start: "request",
				nodes: {
					request: {
						type: "http",
						method: "POST",
						url: "https://orders.example.com/review",
						headers: { "x-order": "{{trigger.body.reference}}" },
						body: "{{trigger.body.order}}",
						then: { out: null, error: null },
					},
				},
			} satisfies WorkflowGraph
			const { then, ...request } = graph.nodes.request
			const batch = {
				start: graph.start,
				nodes: {
					request: {
						type: "each",
						items: "{{trigger.body.items}}",
						do: {
							...request,
							url: "https://orders.example.com/review/{{trigger.item.order.id}}",
							headers: { "x-order": "{{trigger.item.reference}}" },
							body: "{{trigger.item.order}}",
						},
						then,
					},
				},
			} satisfies WorkflowGraph
			const valid = await apiJson("/v1/automations/test", {
				method: "POST",
				body: {
					...batch,
					trigger: {
						body: {
							items: [
								{ order: { id: 41 } },
								{ reference: "private-native-header", order: { id: 42 } },
							],
						},
					},
					step: { node: "request", item: 2 },
				},
				signal,
			})
			expect(valid).toMatchObject({
				status: 200,
				body: {
					verdict: "waiting",
					http_request: {
						method: "POST",
						url: "https://orders.example.com/review/42",
						header_names: ["x-order"],
						body: '{"id":42}',
						item: { number: 2, count: 2 },
					},
				},
			})
			expect(JSON.stringify(valid.body)).not.toContain("private-native-header")
			const preview = await apiJson("/v1/automations/test", {
				method: "POST",
				body: { ...graph, trigger: { body: input }, step: { node: "request" } },
				signal,
			})
			const error = {
				type: "http_headers_refused",
				message: "A rendered request header is invalid.",
			}
			expect(preview).toMatchObject({ status: 200, body: { verdict: "failed", error } })
			const id = await createWorkflow({ name: "Review an order", ...graph }, signal)
			const firing = await apiJson<{ readonly id: string }>(
				`/v1/automations/${id}/run_with_input`,
				{
					method: "POST",
					body: { input },
					signal,
				},
			)
			expect(firing.status).toBe(201)
			await expect
				.poll(() => apiJson(`/v1/automation_runs/${firing.body.id}`, { signal }), {
					timeout: 20_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "failed",
						session_id: null,
						steps: [
							{
								type: "http",
								exit: "error",
								error: {
									...error,
									message: `${error.message} The request was POST orders.example.com.`,
								},
							},
						],
					},
				})
		},
	)

	it(
		"rejects invalid Artifact files in selected Preview without changing the version",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const created = await apiJson<{ readonly id: string }>("/v1/artifacts", {
				method: "POST",
				body: { name: "Preview reports", files: [{ path: "original.md", content: "Original" }] },
				signal,
			})
			expect(created.status).toBe(201)
			const artifact = `/v1/artifacts/${created.body.id}`
			const graph = {
				start: "save",
				nodes: {
					save: {
						type: "artifact",
						action: "save",
						artifact_id: created.body.id,
						expected_version: 1,
						files: [
							{ path: "daily.md", content: "Daily report" },
							{ path: "{{trigger.body.path}}", content: "Summary" },
						],
						then: { out: null, conflict: null, error: null },
					},
				},
			} satisfies WorkflowGraph
			const preview = (path: string) =>
				apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...graph, trigger: { body: { path } }, step: { node: "save" } },
					signal,
				})
			const error = { type: "workflow_artifact_files_invalid" }
			expect(await preview("daily.md")).toMatchObject({
				status: 200,
				body: { verdict: "failed", error },
			})
			expect(await preview("daily.md/summary.md")).toMatchObject({
				status: 200,
				body: { verdict: "failed", error },
			})
			expect(await preview("summary.md")).toMatchObject({
				status: 200,
				body: { verdict: "waiting", error: null },
			})
			expect(await apiJson(artifact, { signal })).toMatchObject({
				status: 200,
				body: { version: 1, files: [{ path: "original.md" }] },
			})
			const id = await createWorkflow({ name: "Save a report and summary", ...graph }, signal)
			const run = async (path: string, status: string) => {
				const firing = await apiJson<{ readonly id: string }>(
					`/v1/automations/${id}/run_with_input`,
					{ method: "POST", body: { input: { path } }, signal },
				)
				expect(firing.status).toBe(201)
				const read = () => apiJson(`/v1/automation_runs/${firing.body.id}`, { signal })
				await expect
					.poll(read, { timeout: 20_000 })
					.toMatchObject({ status: 200, body: { status, session_id: null } })
				return (await read()).body
			}
			expect(await run("daily.md", "failed")).toMatchObject({
				steps: [{ node: "save", exit: "error", error }],
			})
			expect(await apiJson(artifact, { signal })).toMatchObject({
				body: { version: 1, files: [{ path: "original.md" }] },
			})
			expect(await run("summary.md", "skipped")).toMatchObject({
				steps: [{ node: "save", exit: "out", output: { version: 2 } }],
			})
			expect(await apiJson(artifact, { signal })).toMatchObject({
				body: { version: 2, files: [{ path: "daily.md" }, { path: "summary.md" }] },
			})
		},
	)

	it(
		"joins inline workflow paths after an independent durable wait without opening a Session",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const id = await createWorkflow(
				{
					name: "Check the inventory and its report",
					start: "prepare",
					nodes: {
						prepare: {
							type: "code",
							script: "return { name: trigger.body.name, source: 'a'.repeat(100000) }",
							then: { out: "checks", error: null },
						},
						checks: {
							type: "parallel",
							branches: {
								name: { type: "inline", start: "report" },
								freshness: { type: "inline", start: "allow_refresh" },
							},
							then: { out: "done", error: null },
						},
						report: {
							type: "code",
							script: "return { name: nodes.prepare.output.name, content: 'b'.repeat(100000) }",
							then: { out: "report_name", error: null },
						},
						report_name: { type: "end", result: "{{nodes.report.output.name}}" },
						allow_refresh: { type: "wait", for: 1, then: { out: "fresh" } },
						fresh: { type: "end", result: "refreshed" },
						done: {
							type: "end",
							result:
								"{{nodes.checks.output.name.result}} {{nodes.checks.output.freshness.result}}",
						},
					},
				},
				signal,
			)
			const firing = await apiJson<{ readonly id: string }>(
				`/v1/automations/${id}/run_with_input`,
				{
					method: "POST",
					body: { input: { name: "Inventory" } },
					signal,
				},
			)
			expect(firing.status).toBe(201)
			const path = `/v1/automation_runs/${firing.body.id}`
			await expect
				.poll(() => apiJson(path, { signal }), {
					timeout: 30_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						result: "Inventory refreshed",
						session_id: null,
						steps: [
							{ node: "prepare", exit: "out" },
							{
								node: "checks",
								exit: "out",
								branch_exits: { name: "out", freshness: "out" },
								output: {
									name: { status: "succeeded", result: "Inventory" },
									freshness: { status: "succeeded", result: "refreshed" },
								},
							},
							{ node: "done" },
						],
					},
				})
			const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				`/v1/automations/${id}/runs`,
				{ signal },
			)
			expect(listed.body.data.map(({ id }) => id)).toEqual([firing.body.id])
			const completed = await apiJson<typeof AutomationRunResource.Encoded>(path, { signal })
			const branch = completed.body.steps?.[1]?.branch_runs?.["name"]
			expect(branch).toBeDefined()
			const query = `branch_id=${encodeURIComponent(branch ?? "")}`
			expect(await apiJson(`${path}?${query}`, { signal })).toMatchObject({
				status: 200,
				body: {
					branch_steps: {
						branch_id: branch,
						steps: [
							{ node: "report", stored_output: { size_bytes: 100_033 } },
							{ node: "report_name" },
						],
					},
				},
			})
			const output = `${path}/steps/1/output?${query}`
			expect(await apiJson(output, { signal })).toMatchObject({
				status: 200,
				body: { output: { name: "Inventory", content: "b".repeat(100_000) } },
			})
			await expect
				.poll(() => apiJson(`/v1/automations/${id}`, { signal }), { timeout: 30_000 })
				.toMatchObject({ body: { workflow_usage: { metered_runs: 1, steps: 7, tool_calls: 0 } } })
			expect(await apiJson(`${path}/delivery`, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { deleted: true },
			})
			expect((await apiJson(output, { signal })).status).toBe(404)
		},
	)

	it(
		"advertises and erases retained branch outputs when the parent has no delivery or stored output",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const id = await createWorkflow(
				{
					name: "Retain the inventory export",
					start: "checks",
					nodes: {
						checks: {
							type: "parallel",
							branches: {
								export: { type: "inline", start: "export_inventory" },
								availability: { type: "inline", start: "available" },
							},
							then: { out: "done", error: null },
						},
						export_inventory: {
							type: "code",
							script: "return 'inventory'.repeat(10000)",
							then: { out: "exported", error: null },
						},
						exported: { type: "end", result: "Inventory exported" },
						available: { type: "end", result: "Available" },
						done: { type: "end", result: "Checks completed" },
					},
				},
				signal,
			)
			const firing = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(firing.status).toBe(201)
			const path = `/v1/automation_runs/${firing.body.id}`
			const read = () => apiJson<typeof AutomationRunResource.Encoded>(path, { signal })
			await expect.poll(read, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { status: "succeeded", result: "Checks completed" },
			})
			const run = (await read()).body
			expect(run.steps?.every((step) => step.stored_output === undefined)).toBe(true)
			const branch = run.steps?.[0]?.branch_runs?.["export"]
			if (branch === undefined) {
				throw new Error("The run did not record its export path.")
			}
			const output = `${path}/steps/1/output?branch_id=${encodeURIComponent(branch)}`
			const value = "inventory".repeat(10_000)
			const physical = () =>
				localR2(
					worker().baseUrl,
					"GET",
					artifactBucketName(worker().stage, "AutomationWorkflowFixture"),
					`workflow-output/default/${DEFAULT_WORKSPACE_ID}/${id}/${firing.body.id}/${sha256Hex(JSON.stringify(value))}`,
				)
			expect(await apiJson(output, { signal })).toMatchObject({
				status: 200,
				body: { output: value },
			})
			expect((await physical()).status).toBe(200)
			expect((await apiJson(`${path}/delivery`, { signal })).status).toBe(404)
			expect(run).toMatchObject({ stored_outputs_available: true })
			expect(await apiJson(`${path}/delivery`, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { deleted: true },
			})
			expect((await apiJson(output, { signal })).status).toBe(404)
			expect((await physical()).status).toBe(404)
			const erased = (await read()).body
			expect(erased).toMatchObject({ status: "succeeded", stored_outputs_available: false })
			expect(erased).not.toHaveProperty("result")
		},
	)

	it(
		"retains and erases the completed sibling result of a failed join",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const report = "inventory".repeat(400)
			const id = await createWorkflow(
				{
					name: "Retain the available inventory when a check fails",
					start: "checks",
					nodes: {
						checks: {
							type: "parallel",
							branches: {
								availability: { type: "inline", start: "available" },
								freshness: { type: "inline", start: "refresh" },
							},
							then: { out: "done", error: null },
						},
						available: { type: "end", result: report },
						refresh: {
							type: "code",
							script: "throw new Error('Could not refresh the inventory')",
							then: { out: null, error: null },
						},
						done: { type: "end", result: "Checks completed" },
					},
				},
				signal,
			)
			const firing = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(firing.status).toBe(201)
			const path = `/v1/automation_runs/${firing.body.id}`
			const joined = { availability: { status: "succeeded", result: report } }
			const serialized = JSON.stringify(joined)
			const sha256 = sha256Hex(serialized)
			await expect
				.poll(() => apiJson<typeof AutomationRunResource.Encoded>(path, { signal }), {
					timeout: 30_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "failed",
						steps: [
							{
								node: "checks",
								exit: "error",
								error: { type: "code_failed" },
								branch_exits: { availability: "out", freshness: "error" },
								stored_output: { size_bytes: serialized.length, sha256 },
							},
						],
					},
				})
			const output = `${path}/steps/1/output`
			const physical = () =>
				localR2(
					worker().baseUrl,
					"GET",
					artifactBucketName(worker().stage, "AutomationWorkflowFixture"),
					`workflow-output/default/${DEFAULT_WORKSPACE_ID}/${id}/${firing.body.id}/${sha256}`,
				)
			expect(await apiJson(output, { signal })).toMatchObject({
				status: 200,
				body: { output: joined },
			})
			expect((await physical()).status).toBe(200)
			expect(await apiJson(`${path}/delivery`, { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { deleted: true },
			})
			expect((await apiJson(output, { signal })).status).toBe(404)
			expect((await physical()).status).toBe(404)
		},
	)

	it(
		"keeps an open run on its published revision while the next run uses the newly published draft",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const name = "Publish an updated checklist"
			const id = await createWorkflow(
				{
					name,
					start: "review",
					nodes: {
						review: {
							type: "approve",
							message: "Approve the original checklist.",
							then: { approved: "done", declined: null, timed_out: null },
						},
						done: { type: "end", result: "Original checklist" },
					},
				},
				signal,
			)
			const definitionPath = `/v1/automations/${id}`
			await expect(
				apiJson(`${definitionPath}/draft`, {
					method: "PUT",
					body: {
						revision: 0,
						base_revision: 1,
						definition: {
							name,
							start: "done",
							nodes: { done: { type: "end", result: "Updated checklist" } },
						},
					},
					signal,
				}),
			).resolves.toMatchObject({ status: 200, body: { revision: 1 } })
			const fire = (key: string) =>
				apiJson<{ readonly id: string }>(`${definitionPath}/run`, {
					method: "POST",
					headers: { "idempotency-key": key },
					signal,
				})
			const key = crypto.randomUUID()
			const original = await fire(key)
			expect(original.status).toBe(201)
			expect((await fire(key)).body.id).toBe(original.body.id)
			const originalRun = `/v1/automation_runs/${original.body.id}`
			await expect
				.poll(() => apiJson(originalRun, { signal }), { timeout: 20_000 })
				.toMatchObject({
					status: 200,
					body: { status: "waiting", automation_revision: 1, session_id: null },
				})
			await expect(
				apiJson(`${definitionPath}/draft/publish`, {
					method: "POST",
					body: { revision: 1 },
					signal,
				}),
			).resolves.toMatchObject({ status: 200, body: { revision: 2, draft_revision: 2 } })
			const updated = await fire(crypto.randomUUID())
			expect(updated.status).toBe(201)
			await expect
				.poll(() => apiJson(`/v1/automation_runs/${updated.body.id}`, { signal }), {
					timeout: 20_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						automation_revision: 2,
						result: "Updated checklist",
						session_id: null,
					},
				})
			await expect(
				apiJson(`${originalRun}/approval`, {
					method: "POST",
					body: { node: "review", resolution: "approved" },
					signal,
				}),
			).resolves.toMatchObject({ status: 200 })
			await expect
				.poll(() => apiJson(originalRun, { signal }), { timeout: 20_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						automation_revision: 1,
						result: "Original checklist",
						session_id: null,
					},
				})
		},
	)

	it(
		"completes one child run per item and puts the results in order",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const child = await createWorkflow(
				{
					name: "Read the report name",
					start: "done",
					nodes: { done: { type: "end", result: "{{trigger.body.name}}" } },
				},
				signal,
			)
			const graph = {
				start: "read",
				nodes: {
					read: {
						type: "each",
						items: "{{trigger.body.items}}",
						do: { type: "run", automation_id: child, input: { name: "{{trigger.item.name}}" } },
						then: { out: "done", error: null },
					},
					done: {
						type: "end",
						result: "{{nodes.read.output.0.result}} and {{nodes.read.output.1.result}}",
					},
				},
			} as const
			const owner = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Separate child workflow workspace" },
				signal,
			})
			const foreign = await apiJson("/v1/automations", {
				method: "POST",
				body: { name: "Child outside workspace", ...graph },
				signal,
				headers: { [WORKSPACE_HEADER]: owner.body.id, "idempotency-key": crypto.randomUUID() },
			})
			expect(foreign).toMatchObject({
				status: 400,
				body: {
					error: { message: "read: choose an available child Automation in this workspace." },
				},
			})
			const items = [{ name: "First report" }, { name: "Second report" }]
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...graph, trigger: { body: { items } } },
					signal,
				}),
			).toMatchObject({
				status: 200,
				body: { verdict: "waiting", steps: [{ node: "read", exit: null }] },
			})
			const parent = await createWorkflow({ name: "Read several report names", ...graph }, signal)
			const fired = await apiJson<{ readonly id: string }>(
				`/v1/automations/${parent}/run_with_input`,
				{
					method: "POST",
					body: { input: { items } },
					signal,
				},
			)
			expect(fired.status).toBe(201)
			await expect
				.poll(() => apiJson(`/v1/automation_runs/${fired.body.id}`, { signal }), {
					timeout: 30_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						result: "First report and Second report",
						session_id: null,
						steps: [
							{
								node: "read",
								exit: "out",
								item_exits: ["out", "out"],
								output: [
									{ status: "succeeded", result: "First report" },
									{ status: "succeeded", result: "Second report" },
								],
							},
							{ node: "done" },
						],
					},
				})
			expect(await apiJson(`/v1/automations/${child}/runs`, { signal })).toMatchObject({
				status: 200,
				body: {
					data: [
						{ parent_run_id: fired.body.id, result: "Second report" },
						{ parent_run_id: fired.body.id, result: "First report" },
					],
				},
			})
		},
	)

	it(
		"iterates over Memory resources in order and refuses a foreign workspace item",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const createStore = (name: string, workspace?: string) =>
				apiJson<{ readonly id: string }>("/v1/memory_stores", {
					method: "POST",
					body: { name },
					signal,
					...(workspace === undefined ? {} : { headers: { [WORKSPACE_HEADER]: workspace } }),
				})
			const owner = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Another Memory owner" },
				signal,
			})
			const own = await createStore("Checklist")
			const other = await createStore("Separate checklist", owner.body.id)
			expect([owner.status, own.status, other.status]).toEqual([201, 201, 201])
			const entry = await apiJson(`/v1/memory_stores/${own.body.id}/memories`, {
				method: "POST",
				body: { path: "/checklist.md", content: "File the report." },
				signal,
			})
			expect(entry.status).toBe(201)
			const list = {
				type: "each",
				items: "{{trigger.body.items}}",
				concurrency: 2,
				do: {
					type: "memory",
					action: "read",
					memory_store_id: "{{trigger.item.store}}",
					path: "{{trigger.item.path}}",
				},
				then: { out: "done", error: null },
			} as const
			const graph = {
				start: "read",
				nodes: {
					read: list,
					done: { type: "end", result: "{{nodes.read.output.1.output.content}}" },
				},
			} as const
			const refused = await apiJson("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Foreign checklist",
					...graph,
					nodes: {
						...graph.nodes,
						read: { ...list, do: { ...list.do, memory_store_id: other.body.id } },
					},
				},
				signal,
			})
			expect(refused).toMatchObject({
				status: 400,
				body: { error: { message: "read: choose an available resource in this workspace." } },
			})
			const id = await createWorkflow({ name: "Read a checklist", ...graph }, signal)
			const missing = { store: own.body.id, path: "/missing.md" }
			const present = { store: own.body.id, path: "/checklist.md" }
			const fire = async (items: ReadonlyArray<typeof missing>) => {
				const queued = await apiJson<{ readonly id: string }>(
					`/v1/automations/${id}/run_with_input`,
					{
						method: "POST",
						body: { input: { items } },
						signal,
					},
				)
				expect(queued.status).toBe(201)
				const read = async () =>
					(
						await apiJson<typeof AutomationRunResource.Encoded>(
							`/v1/automation_runs/${queued.body.id}`,
							{ signal },
						)
					).body
				await expect
					.poll(async () => (await read()).status, { timeout: 25_000 })
					.toMatch(/^(succeeded|failed)$/u)
				return read()
			}
			expect(await fire([missing, present])).toMatchObject({
				status: "succeeded",
				result: "File the report.",
				session_id: null,
				steps: [
					{
						node: "read",
						exit: "out",
						item_exits: ["missing", "out"],
						output: [{ exit: "missing" }, { exit: "out", output: { content: "File the report." } }],
					},
					{ node: "done" },
				],
			})
			expect(await fire([missing, { ...present, store: other.body.id }])).toMatchObject({
				status: "failed",
				session_id: null,
				steps: [{ node: "read", exit: "error", item_exits: ["missing", "error"] }],
			})
		},
	)

	it(
		"honors an explicit approval timeout longer than the normal run deadline",
		{ timeout: 45_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const id = await createWorkflow(workflow("Wait for the long review", reviewGraph), signal)
			const began = Date.now()
			const queued = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(queued.status).toBe(201)
			const path = `/v1/automation_runs/${queued.body.id}`
			const get = () =>
				apiJson<{ readonly status: string; readonly wait?: { readonly expires_at: string } }>(
					path,
					{ signal },
				)
			await expect
				.poll(get, { timeout: 20_000 })
				.toMatchObject({ status: 200, body: { status: "waiting" } })
			const expires = Date.parse((await get()).body.wait?.expires_at ?? "")
			const timeout = 2 * DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS * 1000
			expect(expires).toBeGreaterThanOrEqual(began + timeout)
			expect(expires).toBeLessThanOrEqual(Date.now() + timeout)
			expect(
				await apiJson(`${path}/approval`, {
					method: "POST",
					body: { node: "review", resolution: "approved" },
					signal,
				}),
			).toMatchObject({ status: 200 })
			await expect
				.poll(get, { timeout: 20_000 })
				.toMatchObject({ status: 200, body: { status: "succeeded" } })
		},
	)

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
							return trigger.body?.long ? "n".repeat(4000) : n;`,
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
			// what the script threw is said, in its own words
			expect(await run({ fail: true })).toMatchObject({
				exit: "error",
				error: {
					type: "code_failed",
					message: "The workflow script threw: Failed after storing",
				},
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
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					signal,
					body: { ...graph, automation_id: id, trigger: { body: { long: true } } },
				}),
			).toMatchObject({ body: { verdict: "completed", result: "n".repeat(4000) } })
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
		"refuses invalid rendered File writes in Preview and reports the failing item",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const write = {
				type: "file",
				action: "write",
				name: "{{trigger.body.name}}",
				mime_type: "{{trigger.body.mime_type}}",
				content: "{{trigger.body.text}}".repeat(7),
				then: { out: "done", error: null },
			} as const
			const graph = {
				start: "write",
				nodes: { write, done: { type: "end" } },
			} satisfies WorkflowGraph
			const valid = { name: "report.txt", mime_type: "text/plain", text: "Report" }
			const invalid = { ...valid, name: "../report.txt" }
			const check = (selected: WorkflowGraph, body: TestAutomationBody["trigger"]["body"]) =>
				apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...selected, trigger: { body }, step: { node: selected.start } },
					signal,
				})
			expect(await check(graph, invalid)).toMatchObject({
				status: 200,
				body: { verdict: "failed", error: { type: "workflow_file_invalid" } },
			})
			expect(await check(graph, { ...valid, mime_type: "application/octet-stream" })).toMatchObject(
				{
					status: 200,
					body: { verdict: "failed", error: { type: "workflow_file_not_text" } },
				},
			)
			expect(await check(graph, { ...valid, text: "é".repeat(20_000) })).toMatchObject({
				status: 200,
				body: { verdict: "failed", error: { type: "workflow_file_too_large" } },
			})
			expect(await check(graph, valid)).toMatchObject({
				status: 200,
				body: { verdict: "waiting", error: null },
			})
			const iteration = {
				start: "write",
				nodes: {
					write: {
						type: "each",
						items: "{{trigger.body.items}}",
						do: {
							type: "file",
							action: "write",
							name: "{{trigger.item.name}}",
							mime_type: "{{trigger.item.mime_type}}",
							content: "{{trigger.item.text}}",
						},
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				},
			} satisfies WorkflowGraph
			expect(await check(iteration, { items: [valid, invalid] })).toMatchObject({
				status: 200,
				body: {
					verdict: "failed",
					error: {
						type: "workflow_file_invalid",
						message: "Item 2: Use a valid File name and content type.",
					},
				},
			})
			expect(await apiJson("/v1/files?filename=report.txt", { signal })).toMatchObject({
				status: 200,
				body: { data: [] },
			})
		},
	)

	it(
		"reports invalid rendered Memory inputs in each-item Preview without writing",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const store = await apiJson<{ readonly id: string }>("/v1/memory_stores", {
				method: "POST",
				body: { name: "Preview notes" },
				signal,
			})
			expect(store.status).toBe(201)
			const graph = {
				start: "save",
				nodes: {
					save: {
						type: "each",
						items: "{{trigger.body.notes}}",
						do: {
							type: "memory",
							action: "write",
							memory_store_id: "{{trigger.item.store}}",
							path: "{{trigger.item.path}}",
							content: "{{trigger.item.text}}".repeat(2),
							precondition: { type: "absent" },
						},
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				},
			} satisfies WorkflowGraph
			const first = { store: store.body.id, path: "/first.md", text: "First note" }
			const second = { path: "/second.md", text: "Second note" }
			const preview = (notes: ReadonlyArray<typeof first | typeof second>) =>
				apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...graph, trigger: { body: { notes } }, step: { node: "save" } },
					signal,
				})
			const error = {
				type: "workflow_resource_input_invalid",
				message:
					"Item 2: The step's memory_store_id came out empty or invalid. Check the values it inserts.",
			}
			expect(await preview([first, second])).toMatchObject({
				status: 200,
				body: { verdict: "failed", error, steps: [{ node: "save", exit: "error", error }] },
			})
			expect(await preview([first, { ...first, path: "../outside.md" }])).toMatchObject({
				status: 200,
				body: {
					verdict: "failed",
					error: {
						type: "workflow_memory_path_invalid",
						message: "Item 2: Use an absolute Memory path.",
					},
				},
			})
			expect(await preview([first, { ...first, text: "é".repeat(26_000) }])).toMatchObject({
				status: 200,
				body: {
					verdict: "failed",
					error: { type: "workflow_memory_too_large" },
				},
			})

			expect(await preview([first, { ...second, store: store.body.id }])).toMatchObject({
				status: 200,
				body: { verdict: "waiting", error: null, steps: [{ node: "save", exit: null }] },
			})
			const foreignWorkspace = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Other notes workspace" },
				signal,
			})
			expect(foreignWorkspace.status).toBe(201)
			const foreignHeaders = { [WORKSPACE_HEADER]: foreignWorkspace.body.id }
			const foreignStore = await apiJson<{ readonly id: string }>("/v1/memory_stores", {
				method: "POST",
				headers: foreignHeaders,
				body: { name: "Foreign notes" },
				signal,
			})
			expect(foreignStore.status).toBe(201)
			expect(await preview([first, { ...second, store: foreignStore.body.id }])).toMatchObject({
				status: 200,
				body: {
					verdict: "failed",
					error: {
						type: "workflow_resource_unavailable",
						message:
							"Item 2: The memory store of this step is not available in this workspace. It may be archived or deleted. Choose another one in the step.",
					},
				},
			})
			expect(
				await apiJson(`/v1/memory_stores/${foreignStore.body.id}/memories`, {
					headers: foreignHeaders,
					signal,
				}),
			).toMatchObject({ status: 200, body: { data: [] } })

			const memories = `/v1/memory_stores/${store.body.id}/memories`
			expect(await apiJson(memories, { signal })).toMatchObject({
				status: 200,
				body: { data: [] },
			})
			const seeded = await apiJson<{ readonly id: string; readonly content_sha256: string }>(
				memories,
				{ method: "POST", body: { path: first.path, content: first.text }, signal },
			)
			expect(seeded.status).toBe(201)

			const deleteGraph = {
				start: "remove",
				nodes: {
					remove: {
						type: "memory",
						action: "delete",
						memory_store_id: store.body.id,
						path: first.path,
						expected_content_sha256: "{{trigger.body.hash}}",
						then: { out: "done", conflict: null, error: null },
					},
					done: { type: "end" },
				},
			} satisfies WorkflowGraph
			const previewDelete = (hash: string) =>
				apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...deleteGraph, trigger: { body: { hash } }, step: { node: "remove" } },
					signal,
				})
			expect(await previewDelete("invalid")).toMatchObject({
				status: 200,
				body: { verdict: "failed", error: { type: "workflow_memory_hash_invalid" } },
			})
			expect(await previewDelete(seeded.body.content_sha256)).toMatchObject({
				status: 200,
				body: { verdict: "waiting", error: null },
			})
			expect(await apiJson(`${memories}/${seeded.body.id}`, { signal })).toMatchObject({
				status: 200,
				body: { content_sha256: seeded.body.content_sha256 },
			})
		},
	)

	it(
		"saves the next Artifact version on every scheduled run with the version an earlier step read",
		{ timeout: 120_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const created = await apiJson<{ readonly id: string }>("/v1/artifacts", {
				method: "POST",
				body: { name: "Daily report", files: [{ path: "report.md", content: "Start" }] },
				signal,
			})
			expect(created.status).toBe(201)
			const artifact = `/v1/artifacts/${created.body.id}`
			const report = (expected_version: number | string) =>
				({
					start: "read",
					nodes: {
						read: {
							type: "artifact",
							action: "read",
							artifact_id: created.body.id,
							path: "report.md",
							then: { out: "change", missing: null, error: null },
						},
						change: {
							type: "code",
							script: String.raw`return nodes.read.output.content + "\n- Checked at " + trigger.scheduled_at`,
							then: { out: "save", error: null },
						},
						save: {
							type: "artifact",
							action: "save",
							artifact_id: created.body.id,
							expected_version,
							files: [{ path: "report.md", content: "{{nodes.change.output}}" }],
							then: { out: "done", conflict: null, error: null },
						},
						done: { type: "end", result: "{{nodes.save.output.version}}" },
					},
				}) satisfies WorkflowGraph
			const firstAt = soon()
			const id = await createWorkflow(
				{
					...workflow("Save the daily report", report("{{nodes.read.output.version}}")),
					...once(firstAt),
				},
				signal,
			)
			const automation = `/v1/automations/${id}`
			const finished = (run: number, at: string, version: number) =>
				expect
					.poll(() => apiJson(`${automation}/runs/${run}`, { signal }), { timeout: 40_000 })
					.toMatchObject({
						status: 200,
						body: {
							status: "succeeded",
							trigger: { type: "schedule", scheduled_at: at },
							result: String(version),
							steps: [
								{ node: "read", exit: "out", output: { version: version - 1 } },
								{ node: "change", exit: "out" },
								{ node: "save", exit: "out", output: { version } },
								{ node: "done" },
							],
						},
					})
			await finished(1, firstAt, 2)
			await expect
				.poll(() => apiJson(automation, { signal }), { timeout: 20_000 })
				.toMatchObject({ body: { status: "paused", pause_reason: "schedule_exhausted" } })
			const secondAt = soon()
			expect(
				await apiJson(`${automation}/unpause`, { method: "POST", body: once(secondAt), signal }),
			).toMatchObject({ status: 200, body: { status: "active" } })
			await finished(2, secondAt, 3)

			const error = { type: "workflow_artifact_version_invalid" }
			const unread = report("{{nodes.read.output.content}}")
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					body: {
						...unread,
						trigger: { body: {} },
						step: { node: "save", samples: { read: { output: { content: "Start" } } } },
					},
					signal,
				}),
			).toMatchObject({ status: 200, body: { verdict: "failed", error } })
			const runOnce = async (
				name: string,
				graph: WorkflowGraph,
				status: string,
				save: { readonly exit: string; readonly error?: typeof error },
			) => {
				const other = await createWorkflow(workflow(name, graph), signal)
				const queued = await apiJson<{ readonly id: string }>(`/v1/automations/${other}/run`, {
					method: "POST",
					signal,
				})
				expect(queued.status).toBe(201)
				await expect
					.poll(() => apiJson(`/v1/automation_runs/${queued.body.id}`, { signal }), {
						timeout: 20_000,
					})
					.toMatchObject({
						status: 200,
						body: {
							status,
							steps: [{ node: "read" }, { node: "change" }, { node: "save", ...save }],
						},
					})
			}
			await runOnce("Save with a wrong version", unread, "failed", { exit: "error", error })
			await runOnce("Save with the first version again", report(1), "skipped", { exit: "conflict" })
			expect(await apiJson(artifact, { signal })).toMatchObject({
				status: 200,
				body: { version: 3 },
			})
			expect(await apiJson(`${artifact}/versions/3/file?file=report.md`, { signal })).toMatchObject(
				{
					status: 200,
					body: { content: `Start\n- Checked at ${firstAt}\n- Checked at ${secondAt}` },
				},
			)
		},
	)

	it(
		"writes Memory only with the hash read by the workflow",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const store = await apiJson<{ readonly id: string }>("/v1/memory_stores", {
				method: "POST",
				body: { name: "Workflow lessons" },
				signal,
			})
			expect(store.status).toBe(201)
			const memories = `/v1/memory_stores/${store.body.id}/memories`
			const memory = await apiJson<{ readonly id: string; readonly content_sha256: string }>(
				memories,
				{
					method: "POST",
					body: { path: "/notes.md", content: "Before the review" },
					signal,
				},
			)
			expect(memory.status).toBe(201)
			const entry = `${memories}/${memory.body.id}`
			const graph = {
				start: "read",
				nodes: {
					read: {
						type: "memory",
						action: "read",
						memory_store_id: store.body.id,
						path: "/notes.md",
						then: { out: "review", missing: null, error: null },
					},
					review: {
						...reviewGraph.nodes.review,
						then: { approved: "save", declined: null, timed_out: null },
					},
					save: {
						type: "memory",
						action: "write",
						memory_store_id: store.body.id,
						path: "/notes.md",
						content: "Approved workflow notes",
						precondition: {
							type: "content_sha256",
							content_sha256: "{{nodes.read.output.sha256}}",
						},
						then: { out: "done", conflict: null, error: null },
					},
					done: { type: "end", result: "Saved." },
				},
			} as const
			const preview = await apiJson("/v1/automations/test", {
				method: "POST",
				body: { ...graph, trigger: { body: {} } },
				signal,
			})
			expect(preview).toMatchObject({
				status: 200,
				body: { verdict: "waiting", steps: [{ node: "read", exit: null }] },
			})
			const other = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Foreign Memory owner" },
				signal,
			})
			expect(other.status).toBe(201)
			expect(
				await apiJson("/v1/automations", {
					method: "POST",
					body: { name: "Foreign Memory", ...graph },
					signal,
					headers: { "x-checkfu-workspace": other.body.id, "idempotency-key": crypto.randomUUID() },
				}),
			).toMatchObject({
				status: 400,
				body: { error: { message: "read: choose an available resource in this workspace." } },
			})
			const id = await createWorkflow({ name: "Update reviewed Memory", ...graph }, signal)
			const begin = async () => {
				const response = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
					method: "POST",
					signal,
				})
				expect(response.status).toBe(201)
				const url = `/v1/automation_runs/${response.body.id}`
				const run = () => apiJson<typeof AutomationRunResource.Encoded>(url, { signal })
				await expect
					.poll(async () => (await run()).body.status, { timeout: 20_000 })
					.toBe("waiting")
				const approve = async () =>
					expect(
						(
							await apiJson(`${url}/approval`, {
								method: "POST",
								body: { node: "review", resolution: "approved" },
								signal,
							})
						).status,
					).toBe(200)
				return { run, approve }
			}
			const stale = await begin()
			expect((await stale.run()).body.steps?.[0]?.output).toEqual({
				content: "Before the review",
				sha256: memory.body.content_sha256,
			})
			expect(
				(await apiJson(entry, { method: "POST", body: { content: "A later API write" }, signal }))
					.status,
			).toBe(200)
			await stale.approve()
			await expect
				.poll(async () => (await stale.run()).body.status, { timeout: 20_000 })
				.toBe("skipped")
			expect((await stale.run()).body.steps?.[2]).toMatchObject({ node: "save", exit: "conflict" })
			expect(await apiJson(entry, { signal })).toMatchObject({
				status: 200,
				body: { content: "A later API write" },
			})

			const current = await begin()
			await current.approve()
			await expect
				.poll(async () => (await current.run()).body.status, { timeout: 20_000 })
				.toBe("succeeded")
			expect((await current.run()).body.steps?.[2]).toMatchObject({ node: "save", exit: "out" })
			expect(await apiJson(entry, { signal })).toMatchObject({
				status: 200,
				body: { content: "Approved workflow notes" },
			})
		},
	)

	const sessionForParallelReads = async (signal: AbortSignal) => {
		const agent = await apiJson<{ readonly id: string }>("/v1/agents", {
			method: "POST",
			body: { name: "Parallel reads", model: TEST_MODEL },
			signal,
		})
		expect(agent.status, JSON.stringify(agent.body)).toBe(201)
		const session = await apiJson<{ readonly id: string }>("/v1/sessions", {
			method: "POST",
			body: {
				agent: agent.body.id,
				environment_id: resources().environmentId,
				initial_events: [userMessage("Review this Session in both branches.")],
			},
			signal,
		})
		expect(session.status, JSON.stringify(session.body)).toBe(201)
		return { agentId: agent.body.id, sessionId: session.body.id }
	}

	it(
		"advances both inline Sessions reads before the next run",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const { agentId, sessionId } = await sessionForParallelReads(signal)
			const read = (out: string, none: string) => ({
				type: "sessions" as const,
				agent_id: agentId,
				limit: 1,
				then: { out, none, error: null },
			})
			const id = await createWorkflow(
				{
					name: "Read independently in parallel",
					start: "fork",
					nodes: {
						fork: {
							type: "parallel",
							branches: {
								left: { type: "inline", start: "first" },
								right: { type: "inline", start: "second" },
							},
							then: { out: "done", error: null },
						},
						first: read("left_session", "left_empty"),
						second: read("right_session", "right_empty"),
						left_session: { type: "end", result: "{{nodes.first.output.sessions.0.id}}" },
						right_session: { type: "end", result: "{{nodes.second.output.sessions.0.id}}" },
						left_empty: { type: "end", result: "none" },
						right_empty: { type: "end", result: "none" },
						done: {
							type: "end",
							result: "{{nodes.fork.output.left.result}} / {{nodes.fork.output.right.result}}",
						},
					},
				},
				signal,
			)
			for (const expected of [sessionId, "none"]) {
				const run = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
					method: "POST",
					signal,
				})
				expect(run.status, JSON.stringify(run.body)).toBe(201)
				await expect
					.poll(() => runAt(`/v1/automation_runs/${run.body.id}`, signal), { timeout: 20_000 })
					.toMatchObject({ status: "succeeded", result: `${expected} / ${expected}` })
			}
		},
	)

	it(
		"keeps a sibling Sessions cursor after handling a parallel child timeout",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const { agentId, sessionId } = await sessionForParallelReads(signal)
			const child = await createWorkflow(
				{
					name: "Wait for a slow resource",
					start: "hold",
					nodes: { hold: { type: "wait", for: 600, then: { out: null } } },
				},
				signal,
			)
			const id = await createWorkflow(
				{
					name: "Read Sessions while waiting for a child",
					start: "fork",
					nodes: {
						fork: {
							type: "parallel",
							branches: {
								slow: { automation_id: child, timeout: 1 },
								read: { type: "inline", start: "recent" },
							},
							then: { out: null, error: "handled" },
						},
						recent: {
							type: "sessions",
							agent_id: agentId,
							limit: 1,
							then: { out: "pause", none: "empty", error: null },
						},
						pause: { type: "wait", for: 2, then: { out: "read_id" } },
						read_id: { type: "end", result: "{{nodes.recent.output.sessions.0.id}}" },
						empty: { type: "end", result: "none" },
						handled: { type: "end", result: "handled" },
					},
				},
				signal,
			)
			for (const [index, expected] of [sessionId, "none"].entries()) {
				const run = await apiJson<{ readonly id: string }>(`/v1/automations/${id}/run`, {
					method: "POST",
					signal,
				})
				expect(run.status, JSON.stringify(run.body)).toBe(201)
				const path = `/v1/automation_runs/${run.body.id}`
				await expect
					.poll(() => runAt(path, signal), { timeout: 20_000 })
					.toMatchObject({
						status: "succeeded",
						result: "handled",
					})
				await expect
					.poll(() => runAt(`/v1/automations/${child}/runs/${index + 1}`, signal), {
						timeout: 20_000,
					})
					.toMatchObject({ status: "cancelled", parent_run_id: run.body.id })
				expect((await runAt(path, signal)).steps).toMatchObject([
					{
						node: "fork",
						exit: "error",
						error: { type: "workflow_child_timeout" },
						branch_exits: { slow: "error", read: "out" },
						output: { read: { status: "succeeded", result: expected } },
					},
					{ node: "handled" },
				])
			}
		},
	)

	it(
		"keeps completed branches through consecutive parallel child timeouts",
		{ timeout: 90_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const slow = (name: string) =>
				createWorkflow(
					{
						name,
						start: "hold",
						nodes: { hold: { type: "wait", for: 600, then: { out: null } } },
					},
					signal,
				)
			const first = await slow("First deadline")
			const second = await slow("Second deadline")
			const parent = await createWorkflow(
				{
					name: "Keep waiting after two child timeouts",
					start: "fork",
					nodes: {
						fork: {
							type: "parallel",
							branches: {
								first: { automation_id: first, timeout: 1 },
								second: { automation_id: second, timeout: 3 },
								early: { type: "inline", start: "ready" },
								late: { type: "inline", start: "pause" },
							},
							then: { out: null, error: "handled" },
						},
						ready: { type: "end", result: "ready" },
						pause: { type: "wait", for: 5, then: { out: "last" } },
						last: { type: "end", result: "last" },
						handled: { type: "end", result: "both handled" },
					},
				},
				signal,
			)
			const run = await apiJson<{ readonly id: string }>(`/v1/automations/${parent}/run`, {
				method: "POST",
				signal,
			})
			expect(run.status, JSON.stringify(run.body)).toBe(201)
			const path = `/v1/automation_runs/${run.body.id}`
			await expect
				.poll(() => runAt(path, signal), { timeout: 30_000 })
				.toMatchObject({
					status: "succeeded",
					result: "both handled",
					steps: [
						{
							node: "fork",
							exit: "error",
							error: { type: "workflow_child_timeout" },
							branch_exits: { first: "error", second: "error", early: "out", late: "out" },
							output: {
								early: { status: "succeeded", result: "ready" },
								late: { status: "succeeded", result: "last" },
							},
						},
						{ node: "handled" },
					],
				})
			for (const child of [first, second]) {
				await expect
					.poll(() => runHistory(`/v1/automations/${child}/runs`, signal), { timeout: 20_000 })
					.toMatchObject([{ status: "cancelled", parent_run_id: run.body.id }])
			}
		},
	)

	it(
		"advances Session cursors after success and only messages the selected Session",
		{ timeout: 120_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const { agentId, environmentId } = resources()
			const created = await apiJson<{ readonly id: string }>("/v1/sessions", {
				method: "POST",
				body: {
					agent: agentId,
					environment_id: environmentId,
					initial_events: [userMessage("Record the original observation.")],
				},
				signal,
			})
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			const session = created.body.id
			const events = async () => {
				const response = await apiJson<typeof ListSessionEventsResponse.Encoded>(
					`/v1/sessions/${session}/events`,
					{ signal },
				)
				expect(response.status).toBe(200)
				return response.body.data.filter(({ type }) => type === "user.message")
			}
			const graph = {
				start: "recent",
				nodes: {
					recent: {
						type: "sessions",
						agent_id: agentId,
						limit: 10,
						then: { out: "route", none: null, error: null },
					},
					route: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{trigger.body.fail}}", op: "equals", to: true }] },
								then: "failure",
							},
						],
						else: "send",
					},
					failure: {
						type: "code",
						script: "throw new Error('Fail after reading Sessions')",
						then: { out: "done", error: null },
					},
					send: {
						type: "message",
						session_id: "{{nodes.recent.output.sessions.0.id}}",
						text: "Please follow up on the original observation.",
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "Sent the follow-up." },
				},
			} satisfies WorkflowGraph
			const id = await createWorkflow({ name: "Follow up once on each Session", ...graph }, signal)
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...graph, trigger: { type: "manual", body: {} } },
					signal,
				}),
			).toMatchObject({ status: 200, body: { verdict: "waiting" } })
			expect(await events()).toHaveLength(1)
			const run = async (fail: boolean) => {
				const queued = await apiJson<{ readonly id: string }>(
					`/v1/automations/${id}/run_with_input`,
					{
						method: "POST",
						body: { input: { fail } },
						signal,
					},
				)
				expect(queued.status, JSON.stringify(queued.body)).toBe(201)
				const get = async () =>
					(
						await apiJson<typeof AutomationRunResource.Encoded>(
							`/v1/automation_runs/${queued.body.id}`,
							{ signal },
						)
					).body
				await expect
					.poll(async () => (await get()).status, { timeout: 20_000 })
					.toMatch(/^(succeeded|skipped|failed)$/u)
				return get()
			}
			const transcript: unknown = expect.stringContaining("User: Record the original observation.")
			const listed = {
				node: "recent",
				exit: "out",
				output: {
					count: 1,
					sessions: [
						expect.objectContaining({
							id: session,
							transcript,
						}),
					],
				},
			}
			expect(await run(true)).toMatchObject({
				status: "failed",
				steps: [listed, { node: "route" }, { node: "failure", error: { type: "code_failed" } }],
			})
			expect(await run(false)).toMatchObject({
				status: "succeeded",
				session_id: null,
				steps: [
					listed,
					{ node: "route" },
					{ node: "send", exit: "out", output: { session_id: session } },
					{ node: "done" },
				],
			})
			expect(await run(false)).toMatchObject({
				status: "skipped",
				steps: [{ node: "recent", exit: "none", output: { count: 0 } }],
			})
			expect(await events()).toMatchObject([
				userMessage("Record the original observation."),
				userMessage("Please follow up on the original observation."),
			])
		},
	)

	it(
		"maps literal keys into typed R2 output and reads it in the next deterministic step",
		{ timeout: 80_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const graph = {
				start: "map",
				nodes: {
					map: {
						type: "transform",
						items: "{{trigger.body.items}}",
						operation: {
							type: "map",
							fields: {
								"Order.ID": "{{trigger#/item/record.id}}",
								"Delivery/Text": "{{trigger#/item/record~1text}}",
							},
						},
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "Item {{nodes#/map/output/0/Order.ID}}" },
				},
			} satisfies WorkflowGraph
			const text = "x".repeat(8192)
			const items = [{ "record.id": 42, "record/text": text }]
			const output = [{ "Order.ID": 42, "Delivery/Text": text }]
			expect(
				await apiJson("/v1/automations/test", {
					method: "POST",
					body: { ...graph, trigger: { body: { items } } },
					signal,
				}),
			).toMatchObject({
				status: 200,
				body: {
					verdict: "completed",
					result: "Item 42",
					steps: [{ output }, { node: "done" }],
				},
			})
			const id = await createWorkflow({ name: "Prepare typed items", ...graph }, signal)
			const queued = await apiJson<{ readonly id: string }>(
				`/v1/automations/${id}/run_with_input`,
				{
					method: "POST",
					body: { input: { items } },
					signal,
				},
			)
			expect(queued.status).toBe(201)
			const path = `/v1/automation_runs/${queued.body.id}`
			await expect
				.poll(() => apiJson<typeof AutomationRunResource.Encoded>(path, { signal }), {
					timeout: 20_000,
				})
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						result: "Item 42",
						session_id: null,
						steps: [
							{
								node: "map",
								type: "transform",
								exit: "out",
								stored_output: { sha256: sha256Hex(JSON.stringify(output)) },
							},
							{ node: "done" },
						],
					},
				})
			expect(await apiJson(`${path}/steps/1/output`, { signal })).toMatchObject({
				status: 200,
				body: { output },
			})
		},
	)

	it(
		"counts the delivery and all earlier outputs toward a script's input",
		{ timeout: 120_000, tags: ["acceptance"] },
		async ({ signal }) => {
			const id = await createWorkflow(
				{
					name: "Fill a script's input",
					start: "a",
					nodes: {
						a: fillStep("b"),
						b: fillStep("c"),
						c: fillStep("d"),
						d: fillStep("last"),
						last: {
							type: "code",
							script: "return Object.keys(nodes).length;",
							then: { out: "done", error: null },
						},
						done: { type: "end", result: "{{nodes.last.output}}" },
					},
				},
				signal,
			)
			const run = async (length: number) => {
				const receipt = await apiJson<{ readonly id: string }>(
					`/v1/automations/${id}/run_with_input`,
					{ method: "POST", body: { input: { length } }, signal },
				)
				expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
				const get = async () =>
					(
						await apiJson<typeof AutomationRunResource.Encoded>(
							`/v1/automation_runs/${receipt.body.id}`,
							{ signal },
						)
					).body
				await expect
					.poll(async () => (await get()).status, { timeout: 30_000 })
					.toMatch(/^(succeeded|failed)$/u)
				return get()
			}
			const full = 256 * 1024 - 2
			const { status, error } = await run(full)
			expect({ status, type: error?.type }).toEqual({
				status: "failed",
				type: "code_input_too_large",
			})
			expect(error?.message).toMatch(
				/^The script's input is 10\d{5} bytes; the most is 1048576\. The delivery and the outputs of all earlier steps count together\. Return less from an earlier step\.$/u,
			)
			expect(await run(full - 1024)).toMatchObject({ status: "succeeded" })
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
		"delivers a child's completion to another subscriber without restarting its parent",
		{ timeout: 60_000, tags: ["acceptance"] },
		async ({ signal, task }) => {
			const { namespaces, retiring } = stageObjectInventory(
				worker().stage,
				"AutomationWorkflowFixture",
				"ApiWorker",
			)
			Object.assign(task.meta, { apiWorkerNamespaces: namespaces })
			expect(namespaces).toContain("AutomationRunDO")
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
						const runDeadlineMs = reviewGraph.nodes.review.timeout * 1000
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
									definition: { name: "Workflow override", model: TEST_MODEL },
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
