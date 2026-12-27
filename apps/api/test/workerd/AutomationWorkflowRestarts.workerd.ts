import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import type {
	AutomationRunQueued,
	AutomationRunResource,
	ListArtifactVersionsResponse,
	ListFilesResponse,
	ListSessionEventsResponse,
	ListAutomationRunsResponse,
} from "@checkfu/sdk/Api"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_INFLIGHT_RUNS,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	automationWorkflowTestFixture,
	delegationGraph,
	reviewGraph,
	WORKER_SETUP_TIMEOUT,
} from "./AutomationWorkflowTestFixture.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import {
	artifactBucketName,
	localR2,
	sha256Hex,
	startAlchemyDev,
	userMessage,
} from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

// Allow the Worker to boot before applying the alarm and HTTP polling deadlines below.
const WORKER_RESTART_TIMEOUT = 540_000
const runPath = (runId: string) => `/v1/automation_runs/${runId}`

it.for([
	{ scope: "before a fork", inline: false },
	{ scope: "inside a fork", inline: true },
])(
	"recovers a failed read $scope across restart without repeating settled writes",
	{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
	async ({ inline }, { signal }) => {
		const origin = "https://workflows.example.com"
		const token = crypto.randomUUID()
		const markedArticle = { id: "published-article", notes: "verified".repeat(512) }
		const sent: Array<string> = []
		let reads = 0
		const upstream = createServer((request, response) => {
			const target = request.headers["x-fixture-provider-url"]
			const url = typeof target === "string" ? URL.parse(target) : null
			if (url?.origin !== origin || request.headers.authorization !== `Bearer ${token}`) {
				response.writeHead(403).end()
				return
			}
			const key = `${request.method} ${url.pathname}`
			sent.push(key)
			const json = (status: number, value: unknown) =>
				response
					.writeHead(status, { "content-type": "application/json" })
					.end(JSON.stringify(value))
			switch (key) {
				case "POST /publish":
					return json(201, { id: "published-article", padding: "x".repeat(8192) })
				case "GET /check/published-article":
					reads += 1
					if (reads === 1) {
						return json(400, { message: "The article is not ready to verify." })
					}
					if (reads === 2) {
						return
					}
					return json(200, { status: "ready" })
				case "POST /receipt":
					return json(201, { accepted: true })
				case "POST /mark":
					return json(201, markedArticle)
				default:
					return json(404, { message: "Unexpected request." })
			}
		})
		await new Promise<void>((resolve, reject) => {
			upstream.once("error", reject)
			upstream.listen(0, "127.0.0.1", resolve)
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			const address = upstream.address()
			if (address === null || typeof address === "string") {
				throw new Error("The workflow connector fixture did not bind a port.")
			}
			const start = (stage?: string) =>
				startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
					oauthProviderUrl: `http://127.0.0.1:${address.port}`,
					oauthProviderOrigin: origin,
					waitForApply: true,
					signal,
					fixture: {
						config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
						stack: "CatalogPollingFixture",
						worker: "ApiWorker",
					},
				})
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const vault = await api.createResource("/v1/vaults", { display_name: "Article credentials" })
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [origin + "/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const auth = { vault_id: vault.id, credential_id: credential.id }
			const automation = await api.createResource("/v1/automations", {
				name: "Publish and verify an article",
				start: "publish",
				nodes: {
					publish: {
						type: "http",
						method: "POST",
						url: origin + "/publish",
						credential: auth,
						then: { out: inline ? "verify" : "check", error: null },
					},
					check: {
						type: "http",
						method: "GET",
						url: origin + "/check/{{nodes.publish.output.body.id}}",
						credential: auth,
						retry: { max_attempts: 3, backoff_seconds: 5 },
						then: { out: inline ? "approval" : "verify", error: null },
					},
					verify: {
						type: "parallel",
						branches: {
							original: { type: "inline", start: inline ? "mark" : "article" },
							fresh: { type: "inline", start: inline ? "check" : "approval" },
						},
						then: { out: "receipt", error: null },
					},
					article: {
						type: "end",
						result: inline
							? "{{nodes.mark.output.body.notes}}"
							: "{{nodes.publish.output.body.id}}",
					},
					...(inline
						? {
								mark: {
									type: "http",
									method: "POST",
									url: origin + "/mark",
									credential: auth,
									then: { out: "article", error: null },
								},
							}
						: {}),
					approval: { type: "end", result: "{{nodes.check.output.body.status}}" },
					receipt: {
						type: "http",
						method: "POST",
						url: origin + "/receipt",
						credential: auth,
						then: { out: "done", error: null },
					},
					done: {
						type: "end",
						result:
							"{{trigger.body.title}} is {{nodes.verify.output.fresh.result}} ({{nodes.verify.output.original.result}})",
					},
				},
			})
			const path = `/v1/automations/${automation.id}`
			const initial = await api.apiJson<typeof AutomationRunQueued.Encoded>(
				path + "/run_with_input",
				{
					method: "POST",
					body: { input: { title: "Original story" } },
					signal,
				},
			)
			expect(initial.status).toBe(201)
			const source = runPath(initial.body.id)
			const ready = (id: string, status: "failed" | "succeeded") =>
				api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					runPath(id),
					(run) => run.status === status,
					40_000,
					signal,
				)
			const failed = await ready(initial.body.id, "failed")
			const point = inline
				? { node: "verify", position: 2, branch: { node: "check", position: 1 } }
				: { node: "check", position: 2 }
			expect(failed).toMatchObject({
				recoverable_step: point,
				steps: [{ node: "publish" }, { node: point.node, exit: "error" }],
			})
			expect(failed.steps?.[0]?.stored_output?.sha256).toMatch(/^[a-f0-9]{64}$/u)
			const siblingReceipt = { original: { status: "succeeded", result: markedArticle.notes } }
			const siblingHash = sha256Hex(JSON.stringify(siblingReceipt))
			const siblingOutput = `${source}/steps/2/output`
			const readSiblingObject = (stage: string) =>
				localR2(
					worker?.baseUrl ?? "",
					"GET",
					artifactBucketName(stage, "CatalogPollingFixture"),
					`workflow-output/default/${DEFAULT_WORKSPACE_ID}/${automation.id}/${initial.body.id}/${siblingHash}`,
				)
			if (inline) {
				expect(failed.steps?.[1]?.stored_output?.sha256).toBe(siblingHash)
				expect(await api.apiJson(siblingOutput, { signal })).toMatchObject({
					status: 200,
					body: { output: siblingReceipt },
				})
				expect((await readSiblingObject(worker.stage)).status).toBe(200)
			}
			expect(
				(
					await api.apiJson(path, {
						method: "POST",
						body: { start: "new", nodes: { new: { type: "end", result: "Changed workflow" } } },
						signal,
					})
				).status,
			).toBe(200)
			const recovery = await api.apiJson<typeof AutomationRunQueued.Encoded>(source + "/recover", {
				method: "POST",
				signal,
			})
			expect(recovery.status).toBe(201)
			await expect.poll(() => reads, { timeout: 30_000 }).toBe(2)
			expect(await api.apiJson(source + "/delivery", { method: "DELETE", signal })).toMatchObject({
				status: 409,
				body: {
					error: {
						message: "Wait for the recovery run to finish before deleting its source delivery.",
					},
				},
			})
			const { stage } = worker
			await worker.crash()
			worker = await start(stage)
			expect(await ready(recovery.body.id, "succeeded")).toMatchObject({
				automation_revision: 1,
				recovered_from: { run_id: initial.body.id, ...point },
				result: `Original story is ready (${inline ? markedArticle.notes : "published-article"})`,
				steps: [
					...(inline ? [] : [{ node: "check", exit: "out" }]),
					{
						node: "verify",
						exit: "out",
						branch_exits: { original: "out", fresh: "out" },
						...(inline ? { reused_branches: ["original"] } : {}),
					},
					{ node: "receipt", exit: "out" },
					{ node: "done" },
				],
			})
			expect(sent.filter((call) => call.startsWith("POST"))).toEqual([
				"POST /publish",
				...(inline ? ["POST /mark"] : []),
				"POST /receipt",
			])
			expect(sent.filter((call) => call.startsWith("GET"))).toEqual(
				Array.from({ length: 3 }, () => "GET /check/published-article"),
			)
			expect(sent[0]).toBe("POST /publish")
			expect(sent.at(-1)).toBe("POST /receipt")
			expect(await api.apiJson(source + "/delivery", { method: "DELETE", signal })).toMatchObject({
				status: 200,
				body: { deleted: true },
			})
			if (inline) {
				expect((await api.apiJson(siblingOutput, { signal })).status).toBe(404)
				expect((await readSiblingObject(stage)).status).toBe(404)
			}
		} finally {
			await worker?.stop()
			upstream.closeAllConnections()
			await new Promise<void>((resolve) => {
				upstream.close(() => resolve())
			})
		}
	},
)

describe("automation workflow recovery through native Workers", () => {
	const { apiJson, createWorkflow, resources, setup, start, stop, worker, workflow } =
		automationWorkflowTestFixture("AutomationWorkflowRestartFixture")
	beforeAll(setup, WORKER_SETUP_TIMEOUT)
	afterAll(stop, 30_000)

	it(
		"recovers both inline approvals after restart and keeps the earlier File write to one dispatch",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const name = "inline-inventory-proof.txt"
			const automation = await createWorkflow(
				{
					name: "Review inventory and shipping in parallel",
					start: "checks",
					nodes: {
						checks: {
							type: "parallel",
							branches: {
								inventory: { type: "inline", start: "save_inventory" },
								shipping: { type: "inline", start: "review_shipping" },
							},
							then: { out: "done", error: null },
						},
						save_inventory: {
							type: "file",
							action: "write",
							name,
							mime_type: "text/plain",
							content: "Inventory validated.",
							then: { out: "review_inventory", error: null },
						},
						review_inventory: {
							type: "approve",
							message: "Approve inventory",
							then: { approved: "inventory_done", declined: null, timed_out: null },
						},
						review_shipping: {
							type: "approve",
							message: "Approve shipping",
							then: { approved: "shipping_done", declined: null, timed_out: null },
						},
						inventory_done: { type: "end", result: "inventory" },
						shipping_done: { type: "end", result: "shipping" },
						done: {
							type: "end",
							result:
								"{{nodes.checks.output.inventory.result}} and {{nodes.checks.output.shipping.result}}",
						},
					},
				},
				signal,
			)
			const firing = await apiJson<AutomationRunQueued>(`/v1/automations/${automation}/run`, {
				method: "POST",
				signal,
			})
			expect(firing.status).toBe(201)
			const path = runPath(firing.body.id)
			const current = () => apiJson<typeof AutomationRunResource.Encoded>(path, { signal })
			const waiting = async () => {
				await expect.poll(current, { timeout: 40_000 }).toMatchObject({
					status: 200,
					body: {
						status: "waiting",
						branch_waits: [
							{ node: "review_inventory", kind: "approval" },
							{ node: "review_shipping", kind: "approval" },
						],
					},
				})
				return (await current()).body.branch_waits ?? []
			}
			const inbox = async () =>
				(
					await apiJson<ListAutomationRunsResponse>(
						`/v1/automation_runs?automation_id=${automation}&wait_kind=approval`,
						{ signal },
					)
				).body.data
			const original = await waiting()
			await expect
				.poll(inbox, { timeout: 10_000 })
				.toMatchObject([{ id: firing.body.id, branch_waits: original }])
			const { stage } = worker()
			await worker().crash()
			await start(stage, signal)
			expect(await waiting()).toEqual(original)
			const [inventory, shipping] = original
			if (inventory === undefined || shipping === undefined) {
				throw new Error("Both inline approvals must be open.")
			}
			const approve = (wait: typeof inventory, headers?: Readonly<Record<string, string>>) =>
				apiJson(`${path}/approval`, {
					method: "POST",
					body: { node: wait.node, resolution: "approved", branch_id: wait.branch_id },
					signal,
					...(headers === undefined ? {} : { headers }),
				})
			const foreign = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Other fork owner" },
				signal,
			})
			expect((await approve(inventory, { [WORKSPACE_HEADER]: foreign.body.id })).status).toBe(404)
			expect((await approve(inventory)).status).toBe(200)
			await expect.poll(current, { timeout: 30_000 }).toMatchObject({
				body: { status: "waiting", branch_waits: [{ branch_id: shipping.branch_id }] },
			})
			await expect
				.poll(inbox, { timeout: 10_000 })
				.toMatchObject([{ id: firing.body.id, branch_waits: [shipping] }])
			expect((await approve(shipping)).status).toBe(200)
			await expect.poll(current, { timeout: 30_000 }).toMatchObject({
				body: { status: "succeeded", result: "inventory and shipping", session_id: null },
			})
			await expect.poll(inbox, { timeout: 10_000 }).toEqual([])
			const files = await apiJson<typeof ListFilesResponse.Encoded>("/v1/files", { signal })
			expect(files.status).toBe(200)
			expect(files.body.data.filter(({ filename }) => filename === name)).toHaveLength(1)

			const queuedAgain = await apiJson<AutomationRunQueued>(`/v1/automations/${automation}/run`, {
				method: "POST",
				signal,
			})
			expect(queuedAgain.status).toBe(201)
			const nextPath = runPath(queuedAgain.body.id)
			const next = () => apiJson<typeof AutomationRunResource.Encoded>(nextPath, { signal })
			await expect.poll(next, { timeout: 40_000 }).toMatchObject({
				body: {
					status: "waiting",
					branch_waits: [{ node: "review_inventory" }, { node: "review_shipping" }],
				},
			})
			const waitingOnCancellation = (await next()).body.branch_waits ?? []
			expect(await apiJson(`${nextPath}/cancel`, { method: "POST", signal })).toMatchObject({
				status: 200,
				body: { resolution: "cancelled" },
			})
			for (const { node, branch_id } of waitingOnCancellation) {
				expect(
					await apiJson(`${nextPath}/approval`, {
						method: "POST",
						body: { resolution: "approved", node, branch_id },
						signal,
					}),
				).toMatchObject({ status: 409 })
			}
			await expect.poll(next, { timeout: 30_000 }).toMatchObject({ body: { status: "cancelled" } })
			await expect.poll(inbox, { timeout: 10_000 }).toEqual([])
		},
	)

	it(
		"continues a child iteration after restart without firing the first child again",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const child = await createWorkflow(
				{
					name: "Confirm a result",
					start: "review",
					nodes: {
						review: reviewGraph.nodes.review,
						done: { type: "end", result: "{{trigger.body.item}}" },
					},
				},
				signal,
			)
			const parent = await createWorkflow(
				{
					name: "Confirm both results",
					start: "delegate",
					nodes: {
						delegate: {
							type: "each",
							items: "{{trigger.body.items}}",
							do: { type: "run", automation_id: child, input: { item: "{{trigger.item}}" } },
							then: { out: "done", error: null },
						},
						done: {
							type: "end",
							result: "{{nodes.delegate.output.0.result}} then {{nodes.delegate.output.1.result}}",
						},
					},
				},
				signal,
			)
			const queued = await apiJson<AutomationRunQueued>(
				`/v1/automations/${parent}/run_with_input`,
				{
					method: "POST",
					body: { input: { items: ["first", "second"] } },
					signal,
				},
			)
			expect(queued.status).toBe(201)
			const history = async () =>
				(await apiJson<ListAutomationRunsResponse>(`/v1/automations/${child}/runs`, { signal }))
					.body.data
			const waiting = async (count: number) => {
				await expect.poll(history, { timeout: 40_000 }).toMatchObject([
					{ status: "waiting", parent_run_id: queued.body.id },
					...Array.from({ length: count - 1 }, () => ({
						status: "succeeded",
						parent_run_id: queued.body.id,
					})),
				])
				const latest = (await history())[0]
				if (latest === undefined) {
					throw new Error("The waiting child disappeared.")
				}
				return latest.id
			}
			const approve = async (id: string) =>
				expect(
					await apiJson(`/v1/automation_runs/${id}/approval`, {
						method: "POST",
						body: { node: "review", resolution: "approved" },
						signal,
					}),
				).toMatchObject({ status: 200 })
			const first = await waiting(1)
			const { stage } = worker()
			await worker().crash()
			await start(stage, signal)
			expect(await waiting(1)).toBe(first)
			await approve(first)
			const second = await waiting(2)
			expect(second).not.toBe(first)
			await approve(second)
			await expect
				.poll(() => apiJson(`/v1/automation_runs/${queued.body.id}`, { signal }), {
					timeout: 35_000,
				})
				.toMatchObject({ status: 200, body: { status: "succeeded", result: "first then second" } })
			expect((await history()).map(({ id }) => id)).toEqual([second, first])
		},
	)

	it(
		"rejoins the same parallel children after a Worker restart and cancels both on request",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const child = await createWorkflow(
				{
					name: "Approve a check",
					start: "review",
					nodes: {
						review: reviewGraph.nodes.review,
						done: { type: "end", result: "{{trigger.body.name}}" },
					},
				},
				signal,
			)
			const parent = await createWorkflow(
				{
					name: "Approve both checks",
					start: "checks",
					nodes: {
						checks: {
							type: "parallel",
							branches: {
								left: { automation_id: child, input: { name: "{{trigger.body.left}}" } },
								right: { automation_id: child, input: { name: "{{trigger.body.right}}" } },
							},
							then: { out: "done", error: null },
						},
						done: {
							type: "end",
							result:
								"{{nodes.checks.output.left.result}} and {{nodes.checks.output.right.result}}",
						},
					},
				},
				signal,
			)
			const startParent = async () => {
				const queued = await apiJson<AutomationRunQueued>(
					`/v1/automations/${parent}/run_with_input`,
					{
						method: "POST",
						body: { input: { left: "Inventory", right: "Shipping" } },
						signal,
					},
				)
				expect(queued.status, JSON.stringify(queued.body)).toBe(201)
				return queued.body.id
			}
			const history = async (parentId: string) =>
				(
					await apiJson<ListAutomationRunsResponse>(`/v1/automations/${child}/runs`, { signal })
				).body.data.filter(({ parent_run_id }) => parent_run_id === parentId)
			const waiting = async (parentId: string) => {
				await expect
					.poll(() => history(parentId), { timeout: 40_000 })
					.toMatchObject([
						{ status: "waiting", wait: { node: "review" } },
						{ status: "waiting", wait: { node: "review" } },
					])
				return (await history(parentId)).map(({ id }) => id).toSorted()
			}
			const approve = async (runId: string) => {
				expect(
					await apiJson(`${runPath(runId)}/approval`, {
						method: "POST",
						body: { node: "review", resolution: "approved" },
						signal,
					}),
				).toMatchObject({ status: 200 })
				await expect
					.poll(() => apiJson(runPath(runId), { signal }), { timeout: 30_000 })
					.toMatchObject({ status: 200, body: { status: "succeeded" } })
			}
			const first = await startParent()
			const children = await waiting(first)
			const { stage } = worker()
			await worker().crash()
			await start(stage, signal)
			expect(await waiting(first)).toEqual(children)
			const [one, two] = children
			if (one === undefined || two === undefined) {
				throw new Error("The two parallel children did not open.")
			}
			await approve(one)
			expect(
				(await apiJson<typeof AutomationRunResource.Encoded>(runPath(first), { signal })).body
					.status,
			).not.toBe("succeeded")
			await approve(two)
			await expect
				.poll(() => apiJson(runPath(first), { signal }), { timeout: 40_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						result: "Inventory and Shipping",
						steps: [
							{
								node: "checks",
								type: "parallel",
								exit: "out",
								branch_exits: { left: "out", right: "out" },
							},
							{ node: "done" },
						],
					},
				})
			expect((await history(first)).map(({ id }) => id).toSorted()).toEqual(children)
			const second = await startParent()
			const cancelledChildren = await waiting(second)
			expect(await apiJson(`${runPath(second)}/cancel`, { method: "POST", signal })).toMatchObject({
				status: 200,
				body: { resolution: "cancelled" },
			})
			await expect
				.poll(() => history(second), { timeout: 40_000 })
				.toMatchObject([{ status: "cancelled" }, { status: "cancelled" }])
			expect((await history(second)).map(({ id }) => id).toSorted()).toEqual(cancelledChildren)
		},
	)

	it(
		"fires a one-time workflow once after the Worker misses its scheduled instant",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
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

			const stage = worker().stage
			await worker().crash()
			expect(Date.now()).toBeLessThan(due)
			await sleep(due - Date.now() + 100, undefined, { signal })
			await start(stage, signal)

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
		"preserves delivery erasure and the surrounding run history after a Worker crash",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const id = await createWorkflow(
				workflow("Retained delivery", {
					start: "done",
					nodes: { done: { type: "end", result: "Completed." } },
				}),
				signal,
			)
			const automation = `/v1/automations/${id}`
			const queued = []
			const key = crypto.randomUUID()
			const send = (item: string, requestKey: string) =>
				apiJson<AutomationRunQueued>(`${automation}/run_with_input`, {
					method: "POST",
					headers: { "idempotency-key": requestKey },
					body: { input: { item } },
					signal,
				})
			for (const [item, requestKey] of [
				["erase this delivery", key],
				["keep this delivery", crypto.randomUUID()],
			] as const) {
				const accepted = await send(item, requestKey)
				expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
				queued.push(accepted.body)
			}
			const history = () => apiJson<ListAutomationRunsResponse>(`${automation}/runs`, { signal })
			await expect.poll(history, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: {
					data: queued
						.toReversed()
						.map(({ id }) => ({ id, status: "succeeded", result: "Completed." })),
					next_page: null,
				},
			})
			const [first, second] = queued.map(({ id }) => `/v1/automation_runs/${id}`)
			const originalHistory = await history()
			const erased = `${first}/delivery`
			expect(await apiJson(erased, { signal })).toMatchObject({
				status: 200,
				body: { body: { item: "erase this delivery" } },
			})
			expect(await apiJson(erased, { method: "DELETE", signal })).toEqual({
				status: 200,
				body: { deleted: true },
			})

			const stage = worker().stage
			await worker().crash()
			await start(stage, signal)

			expect((await apiJson(erased, { signal })).status).toBe(404)
			expect(await apiJson(erased, { method: "DELETE", signal })).toEqual({
				status: 200,
				body: { deleted: true },
			})
			expect((await apiJson(`${first}/rerun`, { method: "POST", signal })).status).toBe(409)
			expect(await apiJson(`${second}/delivery`, { signal })).toMatchObject({
				status: 200,
				body: { body: { item: "keep this delivery" } },
			})
			expect(
				(
					await apiJson(automation, {
						method: "POST",
						body: { start: "worker", nodes: { worker: { type: "agent" } } },
						signal,
					})
				).status,
			).toBe(200)
			expect(await send("erase this delivery", key)).toEqual({ status: 201, body: queued[0] })
			expect((await send("changed input", key)).status).toBe(409)
			expect((await apiJson(erased, { signal })).status).toBe(404)
			expect(await history()).toEqual({
				...originalHistory,
				body: {
					...originalHistory.body,
					data: originalHistory.body.data.map((run) => {
						const { result: _result, ...kept } = run
						return first?.endsWith(run.id) ? kept : run
					}),
				},
			})
		},
	)

	it(
		"keeps one File, Artifact revision and Session message after a Worker crash",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const { agentId, environmentId } = resources()
			const [artifact, session] = await Promise.all([
				apiJson<{ readonly id: string }>("/v1/artifacts", {
					method: "POST",
					body: { name: "Workflow notes", files: [{ path: "notes.md", content: "Before" }] },
					signal,
				}),
				apiJson<{ readonly id: string }>("/v1/sessions", {
					method: "POST",
					body: { agent: agentId, environment_id: environmentId },
					signal,
				}),
			])
			expect(artifact.status, JSON.stringify(artifact.body)).toBe(201)
			expect(session.status, JSON.stringify(session.body)).toBe(201)
			const name = "automation-resource-restart.txt"
			const message = "Notes are ready for review."
			const id = await createWorkflow(
				{
					name: "Save and share notes",
					start: "file",
					nodes: {
						file: {
							type: "file",
							action: "write",
							name,
							mime_type: "text/plain",
							content: "New notes",
							then: { out: "read_file", error: null },
						},
						read_file: {
							type: "file",
							action: "read",
							file_id: "{{nodes.file.output.file_id}}",
							then: { out: "save", error: null },
						},
						save: {
							type: "artifact",
							action: "save",
							artifact_id: artifact.body.id,
							expected_version: 1,
							files: [{ path: "notes.md", content: "{{nodes.read_file.output.content}}" }],
							then: { out: "read_artifact", conflict: null, error: null },
						},
						read_artifact: {
							type: "artifact",
							action: "read",
							artifact_id: artifact.body.id,
							path: "notes.md",
							then: { out: "message", missing: null, error: null },
						},
						message: {
							type: "message",
							session_id: session.body.id,
							text: message,
							then: { out: "review", error: null },
						},
						review: reviewGraph.nodes.review,
						done: { type: "end", result: "{{nodes.read_artifact.output.content}}" },
					},
				},
				signal,
			)
			const queued = await apiJson<AutomationRunQueued>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(queued.status).toBe(201)
			const path = `/v1/automation_runs/${queued.body.id}`
			const fileIdPattern: unknown = expect.stringMatching(/^file_/u)
			const get = () => apiJson<typeof AutomationRunResource.Encoded>(path, { signal })
			await expect.poll(get, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: {
					status: "waiting",
					steps: [
						{ node: "file", exit: "out", output: { file_id: fileIdPattern } },
						{ node: "read_file", exit: "out", output: { name, content: "New notes" } },
						{ node: "save", exit: "out", output: { version: 2 } },
						{ node: "read_artifact", exit: "out", output: { version: 2, content: "New notes" } },
						{ node: "message", exit: "out", output: { session_id: session.body.id } },
						{ node: "review" },
					],
				},
			})
			const stage = worker().stage
			await worker().crash()
			await start(stage, signal)
			expect(
				await apiJson(`${path}/approval`, {
					method: "POST",
					body: { node: "review", resolution: "approved" },
					signal,
				}),
			).toMatchObject({ status: 200 })
			await expect.poll(get, { timeout: 30_000 }).toMatchObject({
				status: 200,
				body: { status: "succeeded", result: "New notes" },
			})
			const [files, versions, events] = await Promise.all([
				apiJson<typeof ListFilesResponse.Encoded>("/v1/files", { signal }),
				apiJson<typeof ListArtifactVersionsResponse.Encoded>(
					`/v1/artifacts/${artifact.body.id}/versions`,
					{ signal },
				),
				apiJson<typeof ListSessionEventsResponse.Encoded>(
					`/v1/sessions/${session.body.id}/events`,
					{ signal },
				),
			])
			expect(files.status).toBe(200)
			expect(files.body.data.filter(({ filename }) => filename === name)).toHaveLength(1)
			expect(versions.status).toBe(200)
			expect(versions.body.data.map(({ version }) => version).toSorted((a, b) => a - b)).toEqual([
				1, 2,
			])
			const foreign = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Unrelated workplace" },
				signal,
			})
			expect(foreign.status).toBe(201)
			const headers = { [WORKSPACE_HEADER]: foreign.body.id }
			const fileId = files.body.data.find(({ filename }) => filename === name)?.id
			expect(fileId).toBeTruthy()
			const outputId = "{{trigger.body.id}}"
			const cases: ReadonlyArray<{
				readonly original: string
				readonly step: (id: string) => typeof AutomationNode.Encoded
			}> = [
				{
					original: fileId ?? "",
					step: (id) => ({
						type: "file",
						action: "read",
						file_id: id,
						then: { out: "done", error: null },
					}),
				},
				{
					original: artifact.body.id,
					step: (id) => ({
						type: "artifact",
						action: "read",
						artifact_id: id,
						path: "notes.md",
						then: { out: "done", missing: null, error: null },
					}),
				},
				{
					original: agentId,
					step: (id) => ({
						type: "sessions",
						agent_id: id,
						limit: 1,
						then: { out: "done", none: null, error: null },
					}),
				},
				{
					original: session.body.id,
					step: (id) => ({
						type: "message",
						session_id: id,
						text: "Wrong workspace",
						then: { out: "done", error: null },
					}),
				},
			]
			for (const { original, step } of cases) {
				const graph = (id: string) => ({
					name: `Cross-workspace ${step(id).type}`,
					start: "resource",
					nodes: { resource: step(id), done: { type: "end" } },
				})
				const create = (id: string) =>
					apiJson<{ readonly id: string }>("/v1/automations", {
						method: "POST",
						headers: { ...headers, "idempotency-key": crypto.randomUUID() },
						body: graph(id),
						signal,
					})
				expect(await create(original)).toMatchObject({
					status: 400,
					body: { error: { message: "resource: choose an available resource in this workspace." } },
				})
				const dynamic = await create(outputId)
				expect(dynamic.status, JSON.stringify(dynamic.body)).toBe(201)
				const fired = await apiJson<AutomationRunQueued>(
					`/v1/automations/${dynamic.body.id}/run_with_input`,
					{
						method: "POST",
						body: { input: { id: original } },
						headers,
						signal,
					},
				)
				expect(fired.status).toBe(201)
				await expect
					.poll(() => apiJson(`/v1/automation_runs/${fired.body.id}`, { headers, signal }), {
						timeout: 20_000,
					})
					.toMatchObject({
						status: 200,
						body: {
							status: "failed",
							steps: [
								{
									node: "resource",
									exit: "error",
									error: { type: "workflow_resource_unavailable" },
								},
							],
						},
					})
			}
			expect(
				(
					await apiJson<typeof ListSessionEventsResponse.Encoded>(
						`/v1/sessions/${session.body.id}/events`,
						{ signal },
					)
				).body.data.filter(({ type }) => type === "user.message"),
			).toHaveLength(1)

			expect(events.status).toBe(200)
			expect(events.body.data.filter(({ type }) => type === "user.message")).toMatchObject([
				userMessage(message),
			])
		},
	)

	it(
		"resumes a workflow with its stored step output after a Worker crash",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const text = "work".repeat(24 * 1024)
			const id = await createWorkflow(
				{
					name: "Resume with stored output",
					start: "produce",
					nodes: {
						produce: {
							type: "code",
							script: 'return "work".repeat(24576);',
							then: { out: "review", error: null },
						},
						review: {
							...reviewGraph.nodes.review,
							then: { approved: "read", declined: null, timed_out: null },
						},
						read: {
							type: "code",
							script: "return nodes.produce.output.length;",
							then: { out: "done", error: null },
						},
						done: {
							type: "end",
							result: "The measured output is {{nodes.read.output}} characters.",
						},
					},
				},
				signal,
			)
			const queued = await apiJson<AutomationRunQueued>(`/v1/automations/${id}/run`, {
				method: "POST",
				signal,
			})
			expect(queued.status).toBe(201)
			const path = `/v1/automation_runs/${queued.body.id}`
			const digest = sha256Hex(JSON.stringify(text))
			const stage = worker().stage
			const stored = () =>
				localR2(
					worker().baseUrl,
					"GET",
					artifactBucketName(stage, "AutomationWorkflowRestartFixture"),
					`workflow-output/default/${DEFAULT_WORKSPACE_ID}/${id}/${queued.body.id}/${digest}`,
				)
			await expect
				.poll(() => apiJson(path, { signal }), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "waiting",
						steps: [{ node: "produce", stored_output: { sha256: digest } }, { node: "review" }],
					},
				})
			const original = await stored()
			expect(await original.json()).toBe(text)
			const etag = original.headers.get("etag")
			expect(etag).toBeTruthy()

			await worker().crash()
			await start(stage, signal)
			expect(
				await apiJson(`${path}/approval`, {
					method: "POST",
					body: { node: "review", resolution: "approved" },
					signal,
				}),
			).toMatchObject({ status: 200 })
			await expect
				.poll(() => apiJson(path, { signal }), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					body: {
						status: "succeeded",
						result: `The measured output is ${text.length} characters.`,
					},
				})
			expect((await stored()).headers.get("etag")).toBe(etag)
		},
	)

	it(
		"cancels a delegated workflow after a same-stage Worker crash",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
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
			const stage = worker().stage
			await worker().crash()
			await start(stage, signal)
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
	it(
		"preserves waiting runs around an out-of-order report through a Worker restart",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
		async ({ signal }) => {
			const result = "The queued review was approved."
			const id = await createWorkflow(
				workflow("Recover pending reviews", {
					...reviewGraph,
					nodes: { ...reviewGraph.nodes, done: { type: "end", result } },
				}),
				signal,
			)
			const automation = `/v1/automations/${id}`
			const queue = async (run: number) => {
				expect(
					await apiJson<AutomationRunQueued>(`${automation}/run`, {
						method: "POST",
						headers: { "idempotency-key": crypto.randomUUID() },
						signal,
					}),
				).toMatchObject({ status: 201, body: { run, id: `arun_${id}_${run}` } })
			}
			const waiting = async () => {
				const { status, body } = await apiJson<ListAutomationRunsResponse>(
					`${automation}/runs?status=waiting&order=asc`,
					{ signal },
				)
				return { status, runs: body.data?.map(({ run }) => run) }
			}
			const approve = async (run: number) => {
				expect(
					await apiJson(`/v1/automation_runs/arun_${id}_${run}/approval`, {
						method: "POST",
						body: { node: "review", resolution: "approved" },
						signal,
					}),
				).toMatchObject({ status: 200 })
				await expect
					.poll(() => apiJson(`${automation}/runs/${run}`, { signal }), { timeout: 30_000 })
					.toMatchObject({ status: 200, body: { run, status: "succeeded", result } })
			}
			for (const run of [1, 2, 3]) {
				await queue(run)
			}
			await expect.poll(waiting, { timeout: 30_000 }).toEqual({ status: 200, runs: [1, 2, 3] })
			await approve(2)
			await queue(4)
			const retained = { status: 200, runs: [1, 3, 4] }
			await expect.poll(waiting, { timeout: 30_000 }).toEqual(retained)
			const runId = `arun_${id}_3`
			const { status: initialStatus, body: initial } = await apiJson<{ created_at: string }>(
				`/v1/automation_runs/${runId}`,
				{ signal },
			)
			expect(initialStatus).toBe(200)
			const origin = { id: runId, created_at: initial.created_at }
			const listedAtFiring = async (status: "waiting" | "succeeded") => {
				const page = await apiJson<ListAutomationRunsResponse>(
					`/v1/automation_runs?${new URLSearchParams({
						automation_id: id,
						status,
						"created_at[gte]": initial.created_at,
						"created_at[lte]": initial.created_at,
					})}`,
					{ signal },
				)
				return { status: page.status, run: page.body.data?.find(({ id }) => id === runId) }
			}

			const stage = worker().stage
			await worker().crash()
			await start(stage, signal)

			await expect.poll(waiting, { timeout: 30_000 }).toEqual(retained)
			await expect
				.poll(() => listedAtFiring("waiting"), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					run: { ...origin, status: "waiting" },
				})
			await approve(3)
			const completed = { ...origin, status: "succeeded", result }
			expect(await apiJson(`${automation}/runs/3`, { signal })).toMatchObject({
				status: 200,
				body: completed,
			})
			await expect
				.poll(() => listedAtFiring("succeeded"), { timeout: 30_000 })
				.toMatchObject({
					status: 200,
					run: completed,
				})
			await expect.poll(waiting, { timeout: 30_000 }).toEqual({ status: 200, runs: [1, 4] })
		},
	)

	it(
		"keeps a capacity-delayed one-time firing across a Worker restart",
		{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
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
					apiJson<AutomationRunQueued>(`${automation}/run`, {
						method: "POST",
						headers: { "idempotency-key": crypto.randomUUID() },
						signal,
					}),
				),
			)
			expect(manual.map(({ status }) => status)).toEqual(
				Array.from({ length: MAX_AUTOMATION_INFLIGHT_RUNS }, () => 201),
			)
			const waitingRuns = async () => {
				const { status, body } = await apiJson<ListAutomationRunsResponse>(
					`${automation}/runs?status=waiting&limit=${MAX_AUTOMATION_INFLIGHT_RUNS}`,
					{ signal },
				)
				return { status, ids: body.data?.map(({ id }) => id).toSorted() }
			}
			await expect.poll(waitingRuns, { timeout: 90_000 }).toEqual({
				status: 200,
				ids: manual.map(({ body }) => body.id).toSorted(),
			})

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

			const [first] = manual
			if (first === undefined) {
				throw new Error("The fixture did not admit a manual run.")
			}
			const firstRun = `/v1/automation_runs/${first.body.id}`
			expect(await apiJson(`${firstRun}/cancel`, { method: "POST", signal })).toMatchObject({
				status: 200,
			})
			await expect
				.poll(() => apiJson(firstRun), { timeout: 15_000 })
				.toMatchObject({
					status: 200,
					body: { status: "cancelled" },
				})
			const stage = worker().stage
			await worker().crash()
			expect(Date.now()).toBeLessThan(retry)
			await sleep(retry - Date.now() + 100, undefined, { signal })
			await start(stage, signal)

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
})

it.for([
	{ scope: "in a serial workflow", inline: false },
	{ scope: "inside an inline branch", inline: true },
])(
	"reports an unconfirmed HTTP write after a crash without repeating it $scope",
	{ timeout: WORKER_RESTART_TIMEOUT, tags: ["acceptance"] },
	async ({ inline }, { signal }) => {
		const release = Promise.withResolvers<void>()
		const requests: Array<{
			method: string | undefined
			target: string | ReadonlyArray<string> | undefined
		}> = []
		const destination = "https://actions.example.com/record"
		const upstream = createServer((request, response) => {
			request.resume()
			request.once("end", () => {
				requests.push({
					method: request.method,
					target: request.headers["x-workflow-fixture-target"],
				})
				const received = requests.length === 1 ? release.promise : Promise.resolve()
				void received.then(() => {
					response.writeHead(200, { "content-type": "application/json" })
					response.end('{"accepted":true}')
				})
			})
		})
		await new Promise<void>((listening) => {
			upstream.listen(0, "127.0.0.1", listening)
		})
		const address = upstream.address()
		if (address === null || typeof address === "string") {
			throw new Error("The workflow receiver did not bind a TCP address.")
		}
		const start = (stage?: string) =>
			startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
				webhookEgressUrl: `http://127.0.0.1:${address.port}`,
				signal,
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/AutomationWorkflowRestartFixture.stack.ts",
					stack: "AutomationWorkflowRestartFixture",
					worker: "ApiWorker",
				},
			})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment] = await Promise.all([
				api.createResource("/v1/agents", { name: "Action fixture", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Action workspace" }),
			])
			const saved = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Write one item",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [
						{ type: "user.message", content: [{ type: "text", text: "Call the action." }] },
					],
					start: inline ? "fork" : "approve_write",
					nodes: {
						...(inline
							? {
									fork: {
										type: "parallel",
										branches: {
											perform: { type: "inline", start: "approve_write" },
											control: { type: "inline", start: "control" },
										},
										then: { out: "joined", error: null },
									},
									control: { type: "end", result: "control finished" },
									joined: { type: "end", result: "{{nodes.fork.output.perform.result}}" },
								}
							: {}),
						approve_write: {
							type: "approve",
							message: "Write the item?",
							then: { approved: "write", declined: "review", timed_out: "review" },
						},
						write: {
							type: "http",
							method: "POST",
							url: destination,
							body: "one test item",
							then: { out: "saved", error: "review" },
						},
						saved: { type: "end", result: "Saved" },
						review: { type: "end", result: "Check the receiver" },
					},
				},
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(201)
			const run = async () => {
				const receipt = await api.apiJson<typeof AutomationRunQueued.Encoded>(
					`/v1/automations/${saved.body.id}/run`,
					{
						method: "POST",
						headers: { "idempotency-key": crypto.randomUUID() },
						signal,
					},
				)
				expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
				const path = `/v1/automation_runs/${receipt.body.id}`
				const waiting = await api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					path,
					(entry) =>
						entry.wait?.node === "approve_write" ||
						entry.branch_waits?.some(({ node }) => node === "approve_write") === true,
					30_000,
					signal,
				)
				const branch = waiting.branch_waits?.find(({ node }) => node === "approve_write")?.branch_id
				expect(
					await api.apiJson(`${path}/approval`, {
						method: "POST",
						body: {
							node: "approve_write",
							resolution: "approved",
							...(branch === undefined ? {} : { branch_id: branch }),
						},
						signal,
					}),
				).toMatchObject({ status: 200, body: { resolution: "approved" } })
				return { id: receipt.body.id, branch }
			}
			const read = (id: string) =>
				api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${id}`,
					(entry) => entry.status === "succeeded",
					30_000,
					signal,
				)
			const request = { method: "POST", target: destination }
			const { id: interrupted, branch } = await run()
			await expect.poll(() => requests, { timeout: 15_000 }).toEqual([request])
			// The receiver is still holding the request open. A run read must not wait
			// for the terminal receipt after the workflow leaves its approval.
			const live = await api.apiJson<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${interrupted}`,
				{ signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]) },
			)
			expect(live).toMatchObject({
				status: 200,
				body: {
					id: interrupted,
					status: "running",
					steps: inline ? [] : [{ node: "approve_write", exit: "approved" }],
				},
			})
			expect(live.body).not.toHaveProperty("wait")
			const stage = worker.stage
			await worker.crash()
			release.resolve()
			worker = await start(stage)
			const recovered = await read(interrupted)
			expect(requests).toEqual([request])
			expect(recovered).toMatchObject({ id: interrupted, result: "Check the receiver" })
			const expected = {
				steps: [
					{ node: "approve_write", exit: "approved" },
					{ node: "write", exit: "error", error: { type: "http_outcome_unconfirmed" } },
					{ node: "review" },
				],
			}
			if (branch === undefined) {
				expect(recovered).toMatchObject(expected)
			} else {
				expect(recovered.steps?.[0]).toMatchObject({ branch_runs: { perform: branch } })
				expect(
					await api.apiJson(
						`/v1/automation_runs/${interrupted}?branch_id=${encodeURIComponent(branch)}`,
						{ signal },
					),
				).toMatchObject({ status: 200, body: { branch_steps: { branch_id: branch, ...expected } } })
			}
			const { id: fresh } = await run()
			expect(fresh).not.toBe(interrupted)
			expect(await read(fresh)).toMatchObject({ id: fresh, result: "Saved" })
			expect(requests).toEqual([request, request])
		} finally {
			release.resolve()
			await worker?.stop()
			upstream.closeAllConnections()
			await new Promise<void>((closed) => {
				upstream.close(() => closed())
			})
		}
	},
)
