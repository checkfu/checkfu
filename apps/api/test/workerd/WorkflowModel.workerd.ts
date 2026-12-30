import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { setTimeout as sleep } from "node:timers/promises"
import { Checkfu, secret } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { afterAll, beforeAll, expect, it } from "vitest"
import { openApiEachPreviewGraph } from "../helpers/OpenApiPreviewGraph.ts"
import { startAlchemyDev, TEST_API_KEY } from "./WorkerdStack.ts"

const modelRequests: Array<{ readonly body: Schema.JsonObject; readonly authorization?: string }> =
	[]
const modelInputOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const orderOrigin = "https://orders.example.com"
const orders: Array<{ url: string; authorization: string | undefined }> = []
const release = Promise.withResolvers<void>()
// Two of these in one run outlast three 30 s recovery intervals; each is under the request limit.
const SLOW_REPLY_MS = 50_000
const proxy = createServer((request, response) => {
	void (async () => {
		const url = request.headers["x-fixture-provider-url"]
		if (typeof url === "string" && url.startsWith(orderOrigin + "/")) {
			orders.push({ url, authorization: request.headers.authorization })
			response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}')
			return
		}
		if (url !== "https://openrouter.ai/api/v1/chat/completions") {
			response.writeHead(404).end()
			return
		}
		const content = await text(request)
		const body = modelInputOf(content)
		const authorization = request.headers.authorization
		modelRequests.push({ body, ...(authorization === undefined ? {} : { authorization }) })
		if (content.includes("drop the model reply")) {
			response.destroy()
			return
		}
		if (content.includes("wait for restart")) {
			await release.promise
		}
		if (content.includes("take your time")) {
			await sleep(SLOW_REPLY_MS)
		}
		const reply = content.includes("plain")
			? "Verified report"
			: content.includes("invalid")
				? '{"title":42}'
				: '{"title":"Verified report"}'
		response.writeHead(200, { "content-type": "application/json" }).end(
			JSON.stringify({
				choices: [{ finish_reason: "stop", message: { content: reply } }],
				usage: {
					prompt_tokens: Number(content.match(/tokens for budget (\d+)/)?.[1] ?? 8),
					completion_tokens: 3,
				},
			}),
		)
	})().catch(() => {
		if (response.headersSent) {
			response.destroy()
		} else {
			response.writeHead(500).end()
		}
	})
})

let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let root: Checkfu
const start = (stage?: string) => {
	const address = proxy.address()
	if (address === null || typeof address === "string") {
		throw new Error("The workflow model provider fixture has no address.")
	}
	return startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
		oauthProviderUrl: `http://127.0.0.1:${address.port}`,
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/WorkflowStandaloneModelFixture.stack.ts",
			stack: "WorkflowStandaloneModelFixture",
			worker: "ApiWorker",
		},
	})
}

beforeAll(async () => {
	proxy.listen(0, "127.0.0.1")
	await once(proxy, "listening")
	worker = await start()
	root = new Checkfu({
		baseURL: worker.baseUrl,
		apiKey: TEST_API_KEY,
		dangerouslyAllowBrowser: true,
	})
}, 480_000)

afterAll(async () => {
	release.resolve()
	try {
		await root?.close()
		await worker?.stop()
	} finally {
		proxy.closeAllConnections()
		proxy.close()
	}
}, 120_000)

const outcome = async (sdk: Checkfu, id: string, check = expect, timeout = 40_000) => {
	const read = () => sdk.automationRuns.retrieve(id)
	await check
		.poll(async () => (await read()).status, { timeout, interval: 500 })
		.toMatch(/^(succeeded|skipped|started|failed|cancelled)$/)
	return read()
}

it.concurrent(
	"starts one run for each occurrence of a schedule when its alarm fires",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ expect }) => {
		const automation = await root.automations.create({
			name: "Every minute",
			start: "done",
			nodes: { done: { type: "end", result: "The scheduled workflow finished." } },
			schedule: { type: "cron", expression: "* * * * *", timezone: "UTC" },
		})
		const slots = async () => {
			const { data } = await root.automations.runs.list(automation.id)
			return data
				.map(({ trigger }) => (trigger.type === "schedule" ? Date.parse(trigger.scheduled_at) : 0))
				.toSorted((a, b) => a - b)
		}
		// Nothing reads the Automation while it waits: only its alarm can start these runs.
		await expect.poll(slots, { timeout: 200_000, interval: 1000 }).toHaveLength(2)
		const [first = 0, second = 0] = await slots()
		expect(first % 60_000).toBe(0)
		expect(second - first).toBe(60_000)
		const runs = await root.automations.runs.list(automation.id)
		for (const run of runs.data) {
			expect(await outcome(root, run.id, expect)).toMatchObject({
				status: "succeeded",
				result: "The scheduled workflow finished.",
			})
		}
		const saved = await root.automations.retrieve(automation.id)
		expect(saved).toMatchObject({ status: "active" })
		expect(saved.run_count).toBeGreaterThanOrEqual(2)
		await root.automations.archive(automation.id)
	},
)

it.concurrent(
	"starts a one-time run once, by its alarm, after the workspace resumes",
	{ timeout: 180_000, tags: ["acceptance"] },
	async ({ expect }) => {
		const workspace = await root.workspaces.create({ name: "Paused at the due time" })
		const sdk = root.withOptions({ workspace: workspace.id })
		const at = new Date(Date.now() + 15_000).toISOString()
		const automation = await sdk.automations.create({
			name: "Once",
			start: "done",
			nodes: { done: { type: "end", result: "The one-time workflow finished." } },
			schedule: { type: "once", at },
		})
		const runs = async () => (await sdk.automations.runs.list(automation.id)).data
		await root.workspaces.update(workspace.id, { admission: { new_work: "paused" } })
		await sleep(Date.parse(at) + 10_000 - Date.now())
		expect(await runs()).toEqual([])
		await root.workspaces.update(workspace.id, { admission: { new_work: "allowed" } })
		// The alarm tries again a minute after the due time. Nothing else starts this run.
		await expect.poll(runs, { timeout: 100_000, interval: 1000 }).toHaveLength(1)
		const [run] = await runs()
		expect(run?.trigger).toMatchObject({ type: "schedule", scheduled_at: at })
		expect(await outcome(sdk, run?.id ?? "", expect)).toMatchObject({
			status: "succeeded",
			result: "The one-time workflow finished.",
		})
		expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
			status: "paused",
			pause_reason: "schedule_exhausted",
			run_count: 1,
		})
		await root.workspaces.archive(workspace.id)
	},
)

it.concurrent(
	"finishes a run whose steps take longer than three recovery intervals",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ expect }) => {
		const workspace = await root.workspaces.create({ name: "Slow model requests" })
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const credential = await sdk.providerCredentials.create({
				provider: "openrouter",
				display_name: "Slow workflow fixture",
				key: secret("workflow-provider-fixture"),
			})
			const slow = {
				type: "model",
				model: "openai/gpt-4o-mini",
				provider_credential_id: credential.id,
			} as const
			const automation = await sdk.automations.create({
				name: "Read two long reports",
				start: "first",
				nodes: {
					first: {
						...slow,
						prompt: "Please take your time with the first plain report.",
						then: { out: "second", error: null },
					},
					second: {
						...slow,
						prompt: "Please take your time with the second plain report.",
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				},
			})
			const calls = modelRequests.length
			const queued = await sdk.automations.run(automation.id)
			// The first settled status a reader sees: a run failed part way through stops here.
			expect(await outcome(sdk, queued.id, expect, 3 * SLOW_REPLY_MS)).toMatchObject({
				status: "succeeded",
				steps: [
					{ node: "first", exit: "out" },
					{ node: "second", exit: "out" },
					{ node: "done", type: "end" },
				],
			})
			expect(modelRequests).toHaveLength(calls + 2)
		} finally {
			await sdk.close()
		}
	},
)

it(
	"shows the selected tool item without sending any item to the provider",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		const token = "native-order-fixture-key"
		const vault = await root.vaults.create({ display_name: "Order accounts" })
		const credential = await root.vaults.credentials.create(vault.id, {
			auth: {
				type: "static_secret",
				token: secret(token),
				scope: { match: "prefix", targets: [orderOrigin] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		})
		const batch = openApiEachPreviewGraph(orderOrigin, vault.id, credential.id)
		const graph = {
			...batch,
			nodes: {
				...batch.nodes,
				update: { ...batch.nodes.update, then: { out: "done", error: null } },
				done: { type: "end" as const },
			},
		}
		const automation = await root.automations.create({ name: "Update order items", ...graph })
		const preview = (first: number | Schema.JsonObject) =>
			root.automations.test({
				...graph,
				automation_id: AutomationId.make(automation.id),
				trigger: { body: { items: [{ id: first }, { id: 42 }] } },
				step: { node: "update", item: 2 },
			})
		const result = await preview(41)
		expect(result).toMatchObject({
			verdict: "waiting",
			action: {
				name: "update_issue",
				arguments: { path: { id: 42 } },
				item: { number: 2, count: 2 },
			},
			http_request: {
				method: "POST",
				url: `${orderOrigin}/issues/42`,
				header_names: ["accept"],
				body: null,
				item: { number: 2, count: 2 },
			},
		})
		expect(JSON.stringify(result)).not.toContain(token)
		expect(await preview({ invalid: true })).toMatchObject({
			verdict: "failed",
			error: {
				type: "tool_arguments_invalid",
				message: "Item 1: The arguments do not fit this OpenAPI operation.",
			},
		})
		expect((await root.automations.runs.list(automation.id)).data).toEqual([])
		expect(orders).toEqual([])
		const run = await root.automations.runWithInput(automation.id, {
			input: { items: [{ id: 42 }] },
		})
		expect(await outcome(root, run.id)).toMatchObject({
			status: "succeeded",
			session_id: null,
			steps: [
				{ node: "update", type: "each", exit: "out" },
				{ node: "done", type: "end" },
			],
		})
		expect(orders).toEqual([{ url: orderOrigin + "/issues/42", authorization: "Bearer " + token }])
	},
)

it.each(["raise", "add", "keep"] as const)(
	"rechecks the workspace budget on a run resumed after an unpriced call (%s)",
	{ timeout: 90_000, tags: ["acceptance"] },
	async (action) => {
		const workspace = await root.workspaces.create({ name: `Budget ${action}` })
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const credential = await sdk.providerCredentials.create({
				provider: "openrouter",
				display_name: "Unpriced model",
				key: secret("workflow-provider-fixture"),
			})
			const createBudget = () =>
				sdk.budgets.create({
					name: "Spending",
					scope_kind: "workspace",
					metric: "total_spend_micro_usd",
					window_kind: "lifetime",
					hard_limit: 1000,
					soft_limit: 0,
					action: "block",
				})
			const budget = action === "add" ? null : await createBudget()
			const model = {
				type: "model",
				model: "lab/small",
				provider_credential_id: credential.id,
			} as const
			const automation = await sdk.automations.create({
				name: "Resume after an unpriced request",
				start: "first",
				nodes: {
					first: { ...model, prompt: "First plain report", then: { out: "review", error: null } },
					review: {
						type: "approve",
						message: "Proceed?",
						then: { approved: "second", declined: null, timed_out: null },
					},
					second: { ...model, prompt: "Second plain report", then: { out: "done", error: null } },
					done: { type: "end" },
				},
			})
			const calls = modelRequests.length
			const run = await sdk.automations.run(automation.id)
			await expect
				.poll(() => sdk.automationRuns.retrieve(run.id), { timeout: 40_000, interval: 500 })
				.toMatchObject({ status: "waiting" })
			expect(modelRequests).toHaveLength(calls + 1)
			if (budget !== null) {
				expect(await sdk.budgets.retrieve(budget.id)).toMatchObject({
					blocked_by_unpriced_request: true,
				})
				if (action === "raise") {
					expect(await sdk.budgets.update(budget.id, { hard_limit: 2000 })).toMatchObject({
						blocked_by_unpriced_request: false,
					})
				}
			}
			const active = budget ?? (await createBudget())
			await sdk.automationRuns.resolveApproval(run.id, { node: "review", resolution: "approved" })
			const resumed = await outcome(sdk, run.id)
			if (action === "keep") {
				expect(resumed.status).toBe("failed")
				expect(resumed.steps?.[2]).toMatchObject({
					node: "second",
					error: { type: "budget_unavailable" },
				})
				expect(modelRequests).toHaveLength(calls + 1)
			} else {
				expect(resumed).toMatchObject({ status: "succeeded" })
				expect(modelRequests).toHaveLength(calls + 2)
			}
			expect(await sdk.budgets.retrieve(active.id)).toMatchObject({
				blocked_by_unpriced_request: true,
			})
		} finally {
			await sdk.close()
			await root.workspaces.archive(workspace.id)
		}
	},
)

it.each([
	{ tokens: 1000, budget: "tokens", stops: false },
	{ tokens: 1999, budget: "tokens", stops: false },
	{ tokens: 2000, budget: "tokens", stops: true },
	{ tokens: 2101, budget: "tokens", stops: true },
	{ tokens: 2101, budget: "both", stops: true },
	{ tokens: 2101, budget: "none", stops: false },
] as const)(
	"checks $budget before saving an Artifact after a $tokens token request",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ tokens, budget, stops }) => {
		const workspace = await root.workspaces.create({ name: "Runaway token spend" })
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const credential = await sdk.providerCredentials.create({
				provider: "openrouter",
				display_name: "Workflow model",
				key: secret("workflow-provider-fixture"),
			})
			const artifact = await sdk.artifacts.create({
				name: "Report",
				files: [{ path: "report.txt", content: "Draft" }],
			})
			const cap = {
				name: "Workspace tokens",
				scope_kind: "workspace",
				window_kind: "lifetime",
				soft_limit: 0,
				hard_limit: 1000,
				action: "block",
			} as const
			const limit =
				budget === "none" ? null : await sdk.budgets.create({ ...cap, metric: "total_tokens" })
			if (budget === "both") {
				await sdk.budgets.create({
					...cap,
					name: "Workspace spend",
					metric: "total_spend_micro_usd",
					hard_limit: 1_000_000,
				})
			}
			const automation = await sdk.automations.create({
				name: "Save model output",
				start: "report",
				nodes: {
					report: {
						type: "model",
						model: "lab/small",
						provider_credential_id: credential.id,
						prompt: `plain report, tokens for budget ${tokens - 3}`,
						then: { out: "save", error: null },
					},
					save: {
						type: "artifact",
						action: "save",
						artifact_id: artifact.id,
						expected_version: 1,
						files: [{ path: "report.txt", content: "Published" }],
						then: { out: "done", conflict: null, error: null },
					},
					done: { type: "end" },
				},
			})
			const calls = modelRequests.length
			const queued = await sdk.automations.run(automation.id)
			const result = await outcome(sdk, queued.id)
			expect(modelRequests).toHaveLength(calls + 1)
			if (limit !== null) {
				expect(await sdk.budgets.retrieve(limit.id)).toMatchObject({
					spent_units: tokens,
					blocked_by_unpriced_request: false,
				})
			}
			if (stops) {
				expect(result).toMatchObject({
					status: "failed",
					error: { type: "budget_exceeded" },
					steps: [{ node: "report", exit: "out" }],
				})
			} else {
				expect(result).toMatchObject({
					status: "succeeded",
					steps: [{ node: "report", exit: "out" }, { node: "save", exit: "out" }, { node: "done" }],
				})
			}
			expect((await sdk.artifacts.retrieve(artifact.id)).version).toBe(stops ? 1 : 2)
		} finally {
			await sdk.close()
			await root.workspaces.archive(workspace.id)
		}
	},
)

it(
	"completes text and validated JSON with a workspace model credential and no Session",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		const workspace = await root.workspaces.create({ name: "Model step" })
		const other = await root.workspaces.create({ name: "Separate workspace" })
		const sdk = root.withOptions({ workspace: workspace.id })
		const outside = root.withOptions({ workspace: other.id })
		try {
			const credential = await sdk.providerCredentials.create({
				provider: "openrouter",
				display_name: "Workflow model fixture",
				key: secret("workflow-provider-fixture"),
			})
			const outputSchema = {
				type: "object",
				properties: { title: { type: "string" } },
				required: ["title"],
				additionalProperties: false,
			} as const
			const model = {
				type: "model",
				model: "openai/gpt-4o-mini",
				provider_credential_id: credential.id,
				prompt: "Extract the report title. Return {{trigger.body.mode}}.",
				then: { out: "done", error: null },
			} as const
			const graph = {
				start: "extract",
				nodes: {
					extract: { ...model, output_schema: outputSchema },
					done: { type: "end", result: "{{nodes.extract.output.title}}" },
				},
			} as const
			const calls = modelRequests.length
			const preview = await sdk.automations.test({
				...graph,
				trigger: { body: { mode: "structured" } },
			})
			expect(preview).toMatchObject({
				verdict: "waiting",
				steps: [{ node: "extract", type: "model", exit: null }],
			})
			const selectedInput = {
				...graph,
				trigger: { body: { mode: "structured" } },
				step: { node: "extract" },
			}
			const selected = await sdk.automations.test(selectedInput)
			expect(selected).toMatchObject({
				verdict: "waiting",
				model_prompt: "Extract the report title. Return structured.",
				steps: [{ node: "extract", type: "model", exit: null }],
			})
			await expect(outside.automations.test(selectedInput)).rejects.toMatchObject({ status: 400 })
			await expect(
				outside.automations.create({ name: "Foreign model credential", ...graph }),
			).rejects.toMatchObject({ status: 400 })
			expect(modelRequests).toHaveLength(calls)
			const automation = await sdk.automations.create({ name: "Extract report", ...graph })
			const fire = async (id: string, mode: string) =>
				outcome(sdk, (await sdk.automations.runWithInput(id, { input: { mode } })).id)
			const structured = await fire(automation.id, "structured")
			expect(structured).toMatchObject({
				status: "succeeded",
				session_id: null,
				result: "Verified report",
				steps: [
					{
						node: "extract",
						exit: "out",
						output: { title: "Verified report" },
						input_tokens: 8,
						output_tokens: 3,
					},
					{ node: "done" },
				],
			})
			expect(modelRequests.at(-1)).toMatchObject({
				body: {
					model: model.model,
					messages: [{ role: "user", content: selected.model_prompt }],
					response_format: {
						type: "json_schema",
						json_schema: { schema: outputSchema, strict: true },
					},
					provider: { require_parameters: true, allow_fallbacks: false },
				},
				authorization: "Bearer workflow-provider-fixture",
			})
			const invalid = await fire(automation.id, "invalid")
			expect(invalid).toMatchObject({
				status: "failed",
				session_id: null,
				error: { type: "workflow_model_output_invalid" },
			})
			const plain = await sdk.automations.create({
				name: "Read the report",
				start: "extract",
				nodes: {
					extract: model,
					done: { type: "end", result: "{{nodes.extract.output}}" },
				},
			})
			expect(await fire(plain.id, "plain")).toMatchObject({
				status: "succeeded",
				session_id: null,
				result: "Verified report",
			})
			expect(modelRequests).toHaveLength(calls + 3)
			await sdk.providerCredentials.delete(credential.id)
			expect(await fire(automation.id, "structured")).toMatchObject({
				status: "failed",
				error: { type: "workflow_model_unavailable" },
			})
			expect(modelRequests).toHaveLength(calls + 3)
		} finally {
			await Promise.all([sdk.close(), outside.close()])
		}
	},
)

it(
	"records one unconfirmed request when the provider closes after receiving it",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		const workspace = await root.workspaces.create({ name: "Interrupted model response" })
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const credential = await sdk.providerCredentials.create({
				provider: "openrouter",
				display_name: "Interrupted model fixture",
				key: secret("workflow-provider-fixture"),
			})
			const automation = await sdk.automations.create({
				name: "Verify incomplete dispatch",
				start: "read",
				nodes: {
					read: {
						type: "model",
						model: "openai/gpt-4o-mini",
						provider_credential_id: credential.id,
						prompt: "Please drop the model reply.",
						then: { out: null, error: null },
					},
				},
			})
			const calls = modelRequests.length
			const queued = await sdk.automations.run(automation.id)
			const result = await outcome(sdk, queued.id)
			expect(modelRequests).toHaveLength(calls + 1)
			expect(result).toMatchObject({
				status: "failed",
				error: { type: "workflow_model_outcome_unconfirmed" },
				steps: [
					{ node: "read", exit: "error", error: { type: "workflow_model_outcome_unconfirmed" } },
				],
			})
		} finally {
			await sdk.close()
		}
	},
)

it(
	"does not repeat an unconfirmed model request after a Worker restart",
	{ timeout: 480_000, tags: ["acceptance"] },
	async () => {
		const workspace = await root.workspaces.create({ name: "Model request restart" })
		const sdk = root.withOptions({ workspace: workspace.id })
		const credential = await sdk.providerCredentials.create({
			provider: "openrouter",
			display_name: "Workflow restart fixture",
			key: secret("workflow-provider-fixture"),
		})
		const automation = await sdk.automations.create({
			name: "Read an external report",
			start: "read",
			nodes: {
				read: {
					type: "model",
					model: "openai/gpt-4o-mini",
					provider_credential_id: credential.id,
					prompt: "Please wait for restart.",
					then: { out: null, error: null },
				},
			},
		})
		const calls = modelRequests.length
		const queued = await sdk.automations.run(automation.id)
		await expect.poll(() => modelRequests.length, { timeout: 30_000 }).toBe(calls + 1)
		const { stage } = worker
		await worker.crash()
		release.resolve()
		await sdk.close()
		await root.close()
		worker = await start(stage)
		root = new Checkfu({
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
			dangerouslyAllowBrowser: true,
		})
		const restarted = root.withOptions({ workspace: workspace.id })
		try {
			expect(await outcome(restarted, queued.id, expect, 100_000)).toMatchObject({
				status: "failed",
				error: { type: "workflow_model_outcome_unconfirmed" },
				steps: [
					{ node: "read", exit: "error", error: { type: "workflow_model_outcome_unconfirmed" } },
				],
			})
			expect(modelRequests).toHaveLength(calls + 1)
		} finally {
			await restarted.close()
		}
	},
)
