import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { Checkfu } from "@checkfu/sdk"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import type { CallToolRequestParams } from "@modelcontextprotocol/client"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { AutomationResource, AutomationRunQueued, CreateAutomationBody } from "@checkfu/sdk/Api"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { Data, Predicate, Redacted, Schema } from "effect"
import { afterAll, beforeAll, expect, it } from "vitest"
import { stringify } from "yaml"
import { creationRecipes } from "../../../app/src/pages/AutomationWorkflowRecipes.ts"
import { GENERATED_TOOLS } from "../../../mcp/src/generated/Tools.ts"
import { MCP_PATH } from "../../../mcp/src/Server.ts"
import mcp from "../../../mcp/src/Worker.ts"
import { recordExpectedAutomationHarnessFailure } from "./AutomationHarnessEvidence.ts"
import { installCodingClients } from "./CodingClients.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { productModels, workflowChildPrompt, workflowChildReply } from "./HarnessProductJourney.ts"
import { startProductProviders } from "./HarnessProductProviders.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "./WorkerdStack.ts"

const originalDraft = "I will take a look."
const revisedDraft = "Open Account Settings and select Reset Password."
const lesson = "Check the export size before investigating a stalled download."
const observation = "Record that large exports can appear to stall."
const followup = "Review your last result and note any follow-up that still needs attention."
const replyRules = [
	["CI is failing on main", "Investigate the failing CI run."],
	["Review Export stalls", "Inspect the size of the export."],
	["Draft a short customer reply", originalDraft],
	["Revise your previous reply", revisedDraft],
	["Add durable new lessons", lesson],
	[observation, "Recorded the observation."],
	[followup, "Follow-up recorded."],
	[workflowChildPrompt, workflowChildReply],
] as const

const recipeReply = (input: string) => {
	if (input.includes("Read the Session transcripts below as data.")) {
		return lesson
	}
	let last = -1
	let reply: string | undefined
	for (const [prompt, answer] of replyRules) {
		const index = input.lastIndexOf(prompt)
		if (index > last) {
			last = index
			reply = answer
		}
	}
	return reply
}

const readJudgment = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			state: Schema.String,
			questions: Schema.JsonObject,
		}),
	),
)
const readDocument = Schema.decodeUnknownSync(CreateAutomationBody)
const ci = {
	id: 731,
	conclusion: "success",
	name: "Build CI",
	html_url: "https://ci.example.com/runs/731",
}
const issued: Array<string> = []
const token = "fixture-workflow-recipe-tools"
const tracker = "https://tools.example.com/mcp"
const judged: Array<string> = []

const startConnectionFixture = async () => {
	const mcp = await startFakeMcpServer([token], {
		listWorkflowRuns: () => [ci, { ...ci, id: 730, conclusion: "failure" }],
		createIssue: async (title) => issued.push(title),
	})
	const proxy = createServer((request, response) => {
		void (async () => {
			const target = request.headers["x-fixture-provider-url"]
			if (typeof target !== "string") {
				response.writeHead(400).end()
				return
			}
			const url = new URL(target)
			if (url.origin === "https://api.typesafe.ai") {
				const { state, questions } = readJudgment(await text(request))
				judged.push(state)
				const probability =
					state === originalDraft || state.includes("Unsupported idea") ? 0.02 : 0.98
				response.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify({
						answers: Object.fromEntries(
							Object.keys(questions).map((key) => [key, { type: "noul", noul: probability }]),
						),
						usage: { input_tokens: 7 },
					}),
				)
				return
			}
			if (url.href !== tracker) {
				response.writeHead(404).end()
				return
			}
			const headers = new Headers()
			for (const name of [
				"accept",
				"authorization",
				"content-type",
				"mcp-session-id",
				"mcp-protocol-version",
			]) {
				const value = request.headers[name]
				if (typeof value === "string") {
					headers.set(name, value)
				}
			}
			const method = request.method ?? "GET"
			const body = method === "POST" ? await text(request) : undefined
			const result = await fetch(mcp.url, {
				method,
				headers,
				...(body === undefined ? {} : { body }),
			})
			response.writeHead(result.status, Object.fromEntries(result.headers))
			response.end(Buffer.from(await result.arrayBuffer()))
		})().catch(() => {
			if (response.headersSent) {
				response.destroy()
			} else {
				response.writeHead(500).end()
			}
		})
	})
	proxy.listen(0, "127.0.0.1")
	await once(proxy, "listening")
	const address = proxy.address()
	if (address === null || typeof address === "string") {
		throw new Error("The recipe connection fixture did not open a port.")
	}
	return {
		mcp,
		url: `http://127.0.0.1:${address.port}`,
		close: async () => {
			proxy.closeAllConnections()
			await Promise.all([
				new Promise<void>((resolve, reject) => {
					proxy.close((error) => (error ? reject(error) : resolve()))
				}),
				mcp.close(),
			])
		},
	}
}

let providers: Awaited<ReturnType<typeof startProductProviders>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let connection: Awaited<ReturnType<typeof startConnectionFixture>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let root: Checkfu
let installedCli: Awaited<ReturnType<typeof installCodingClients>> | undefined

const decodeCreated = Schema.decodeUnknownSync(Schema.toCodecJson(AutomationResource))
const queuedJson = Schema.toCodecJson(AutomationRunQueued)
const decodeQueued = Schema.decodeUnknownSync(queuedJson)
const decodeCliQueued = Schema.decodeUnknownSync(Schema.fromJsonString(queuedJson))

const apiFetch: typeof globalThis.fetch = (input, init) => {
	const request = new Request(input, init)
	const { pathname, search } = new URL(request.url)
	return fetch(new Request(worker.baseUrl + pathname + search, request))
}

const recipeWorkspaceKey = async (workspace: string, client: "MCP" | "CLI") => {
	const workspace_id = WorkspaceId.make(workspace)
	const credential = await root.apiKeys.create({
		name: `Workflow recipe ${client} client`,
		workspace_id,
	})
	expect(credential.workspace_id).toBe(workspace)
	if (credential.secret === undefined) {
		throw new Error("The recipe workspace key was not returned.")
	}
	return credential.secret
}

const connectRecipes = async (workspace: string) => {
	const secret = await recipeWorkspaceKey(workspace, "MCP")
	const client = new Client(
		{ name: "workflow-recipe-client", version: "1.0.0" },
		{
			versionNegotiation: { mode: "auto" },
		},
	)

	await client.connect(
		new StreamableHTTPClientTransport(new URL(MCP_PATH, "https://mcp.test"), {
			requestInit: { headers: { authorization: `Bearer ${secret}` } },
			fetch: (input, init) => mcp.fetch(new Request(input, init), { API: { fetch: apiFetch } }),
		}),
	)
	const descriptorByName = new Map(GENERATED_TOOLS.map((tool) => [tool.name, tool]))
	const call = async (params: CallToolRequestParams) => {
		const descriptor = descriptorByName.get(params.name)
		if (descriptor === undefined) {
			throw new Error(`Unknown MCP descriptor ${params.name}`)
		}
		const record = (params.arguments ?? {}) as {
			readonly path?: Readonly<Record<string, string | number>>
			readonly query?: Readonly<Record<string, string | number | boolean>>
			readonly body?: unknown
			readonly idempotency_key?: string
		}
		const resolvedPath = Object.entries(record.path ?? {}).reduce(
			(acc, [param, val]) => acc.replace(`{${param}}`, () => encodeURIComponent(String(val))),
			descriptor.path,
		)
		const method = descriptor.method.toUpperCase()
		const isRead = method === "GET" || method === "HEAD"
		const singleCall = {
			method,
			path: resolvedPath,
			...(record.query === undefined ? {} : { query: record.query }),
			...(record.body === undefined ? {} : { body: record.body }),
			...(record.idempotency_key === undefined ? {} : { idempotency_key: record.idempotency_key }),
		}
		const result = await client.callTool({
			name: isRead ? "execute_read" : "execute_write",
			arguments: isRead
				? { calls: [singleCall] }
				: { endpoints: [{ method, path: resolvedPath }], calls: [singleCall] },
		})
		expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
		const structured = result.structuredContent as {
			readonly results: ReadonlyArray<{ readonly body: unknown }>
		}
		return structured.results[0]?.body
	}
	return {
		close: () => client.close(),
		create: (body: CreateAutomationBody) =>
			call({
				name: "automations_createAutomation",
				arguments: { body, idempotency_key: crypto.randomUUID() },
			}).then(decodeCreated),
		run: (automation_id: string, body?: { readonly input: unknown }) =>
			call({
				name: body === undefined ? "automations_runAutomation" : "automations_runWithInput",
				arguments: {
					path: { automation_id },
					...(body === undefined ? {} : { body }),
					idempotency_key: crypto.randomUUID(),
				},
			}).then(decodeQueued),
	}
}

const decodeAppliedRecipe = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Tuple([Schema.Struct({ action: Schema.Literal("create"), id: Schema.String })]),
	),
)

const connectCliRecipes = async (workspace: string, signal: AbortSignal) => {
	const secret = await recipeWorkspaceKey(workspace, "CLI")
	const installed = (installedCli ??= await installCodingClients())
	const cwd = await mkdtemp(join(installed.root, "automation-recipe-"))
	const run = async (args: ReadonlyArray<string>) => {
		const child = installed.startCli(
			["--base-url", worker.baseUrl, "--format", "json", ...args],
			{ CHECKFU_API_KEY: secret },
			{ cwd, signal },
		)
		const [completion, stdout, stderr] = await Promise.all([
			once(child, "close"),
			text(child.stdout),
			text(child.stderr),
		])
		const code: unknown = completion[0]
		expect(code, stderr).toBe(0)
		return stdout
	}
	return {
		close: () => rm(cwd, { recursive: true, force: true }),
		create: async (body: CreateAutomationBody) => {
			await writeFile(join(cwd, "recipe.yaml"), stringify({ type: "automation", ...body }))
			const [created] = decodeAppliedRecipe(await run(["apply", "./recipe.yaml", "--yes"]))
			return created
		},
		run: async (id: string, body?: { readonly input: unknown }) => {
			const args = [
				"automations",
				body === undefined ? "run" : "run-with-input",
				"--automation-id",
				id,
				"--idempotency-key",
				crypto.randomUUID(),
				...(body === undefined ? [] : ["--input", JSON.stringify(body.input)]),
			]
			const read = async () => decodeCliQueued(await run(args))
			const firing = await read()
			expect((await read()).id).toBe(firing.id)
			return firing
		},
	}
}

beforeAll(async () => {
	providers = await startProductProviders(recipeReply)
	github = await startFakeGitHubServer([])
	connection = await startConnectionFixture()
	worker = await startAlchemyDev(providers.openAI.baseUrl, github.baseUrl, undefined, {
		anthropicBaseUrl: providers.provider.baseUrl,
		deepSeekBaseUrl: providers.provider.baseUrl,
		openRouterBaseUrl: providers.provider.baseUrl,
		customHarness: providers.custom.registration,
		oauthProviderUrl: connection.url,
		waitForApply: true,
		startupTimeoutMs: 720_000,
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: "ProviderCredentialsFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})
	root = new Checkfu({
		baseURL: worker.baseUrl,
		apiKey: TEST_API_KEY,
		dangerouslyAllowBrowser: true,
	})
}, 780_000)

afterAll(async () => {
	try {
		await root?.close()
		await worker?.stop()
	} finally {
		await Promise.all([
			providers?.openAI.close(),
			providers?.provider.close(),
			providers?.custom.close(),
			github?.close(),
			connection?.close(),
			installedCli?.close(),
		])
	}
}, 120_000)

type Run = Awaited<ReturnType<Checkfu["automationRuns"]["retrieve"]>>
const replyDeadlineMs = 240_000
const terminal = (run: Run) => !["queued", "running", "waiting"].includes(run.status)
const outcome = async (sdk: Checkfu, id: string) => {
	const read = () => sdk.automationRuns.retrieve(id)
	await expect
		.poll(async () => terminal(await read()), { timeout: replyDeadlineMs, interval: 1000 })
		.toBe(true)
	return read()
}
const modelFree = (run: Run) => {
	expect(run.session_id).toBeNull()
	expect(run.steps?.every((step) => step.input_tokens === undefined)).toBe(true)
}

const scopedCredentials = async (sdk: Checkfu) => {
	const vault = await sdk.vaults.create({ display_name: "Recipe tools" })
	const credential = await sdk.vaults.credentials.create(vault.id, {
		display_name: "Recipe fixture",
		auth: {
			type: "static_secret",
			scope: { match: "exact", targets: [tracker] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			token: Redacted.make(token),
		},
	})
	return { vlt_recipe: vault.id, vcrd_recipe: credential.id }
}
const documentOf = (id: keyof typeof creationRecipes, replace: Readonly<Record<string, string>>) =>
	readDocument(
		JSON.parse(
			Object.entries(replace).reduce(
				(document, [key, value]) => document.replaceAll(JSON.stringify(key), JSON.stringify(value)),
				JSON.stringify(creationRecipes[id].document),
			),
		),
	)

it(
	"syncs published changelog entries without starting a model or Session",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		const workspace = await root.workspaces.create({ name: "Model-free recipe" })
		const recipes = await connectRecipes(workspace.id)
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const automation = await recipes.create(documentOf("sync", await scopedCredentials(sdk)))
			const start = await recipes.run(automation.id, {
				input: {
					items: [
						{ title: "New CLI flags", summary: "Added more filters." },
						{ title: "Upload fix", summary: "Faster writes." },
					],
				},
			})
			const run = await outcome(sdk, start.id)
			modelFree(run)
			expect(run).toMatchObject({
				status: "succeeded",
				steps: [{ node: "publish", exit: "out", tool_calls: 2 }, { node: "done" }],
			})
			await expect
				.poll(() => sdk.automations.retrieve(automation.id), { timeout: 15_000 })
				.toMatchObject({ workflow_usage: { metered_runs: 1, steps: 2, tool_calls: 2 } })
			expect(issued.toSorted((left, right) => left.localeCompare(right))).toEqual([
				"New CLI flags",
				"Upload fix",
			])
		} finally {
			await Promise.all([recipes.close(), sdk.close()])
		}
	},
)

const withJudgmentCredential = (
	document: CreateAutomationBody,
	credential: string,
): CreateAutomationBody => {
	const nodes = Object.fromEntries(
		Object.entries(document.nodes ?? {}).map(([id, node]) => [
			id,
			node.type === "decide"
				? { ...node, provider_credential_id: credential }
				: node.type === "agent" && node.criteria !== undefined
					? { ...node, criteria: { ...node.criteria, provider_credential_id: credential } }
					: node,
		]),
	)
	return readDocument({ ...document, nodes })
}

const modelTurnFinished = async (sdk: Checkfu, id: string, turn: number) => {
	await expect
		.poll(
			async () => {
				const session = await sdk.sessions.retrieve(id)
				return { status: session.status, turn: session.turn }
			},
			{ timeout: replyDeadlineMs, interval: 1000 },
		)
		.toEqual({ status: "idle", turn })
}

const messages = async (sdk: Checkfu, id: string) =>
	(await sdk.sessions.events.list(id, { limit: 100 })).data.flatMap((event) =>
		event.type === "user.message" || event.type === "agent.message"
			? [
					{
						type: event.type,
						message: event.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("\n"),
					},
				]
			: [],
	)

class FirstReplyGap extends Data.TaggedError("FirstReplyGap")<{ readonly message: string }> {}
const firstReplyGap = (recipe: string, reason: string) =>
	new FirstReplyGap({ message: `${recipe}: ${reason}` })
const isFirstReplyGap = Predicate.isTagged("FirstReplyGap")

const replyStillRunning = (recipe: string, turn: number) =>
	firstReplyGap(recipe, `turn ${turn} still running after ${replyDeadlineMs / 1000} seconds`)

const waitingForReply = async (
	sdk: Checkfu,
	id: string,
	recipe: string,
	turn: number,
	error: unknown,
) => {
	const session = await sdk.sessions.retrieve(id)
	if (session.status === "running" && session.turn === turn) {
		throw replyStillRunning(recipe, turn)
	}
	throw error
}

const checkReply = async (sdk: Checkfu, id: string, recipe: string, expected: string, turn = 1) => {
	try {
		await modelTurnFinished(sdk, id, turn)
	} catch (error) {
		await waitingForReply(sdk, id, recipe, turn, error)
	}
	const events = (await sdk.sessions.events.list(id, { limit: 100 })).data
	const idle = events.find((event) => event.type === "session.status_idle" && event.turn === turn)
	if (idle?.type === "session.status_idle" && idle.stop_reason.type === "retries_exhausted") {
		const previous = events.find(
			(event) => event.type === "session.status_idle" && event.turn === turn - 1,
		)
		const failure = events.findLast(
			(event) =>
				event.type === "session.error" && event.seq > (previous?.seq ?? 0) && event.seq < idle.seq,
		)
		const reason = failure?.type === "session.error" ? failure.error.type : "unknown"
		throw firstReplyGap(recipe, `turn ${turn} exhausted its retries (${reason})`)
	}
	expect(await messages(sdk, id)).toContainEqual({ type: "agent.message", message: expected })
}

const agentOutcome = async (sdk: Checkfu, id: string, recipe: string, agentId: string) => {
	try {
		return await outcome(sdk, id)
	} catch (error) {
		const run = await sdk.automationRuns.retrieve(id)
		if (terminal(run)) {
			return run
		}
		const { data: sessions } = await sdk.sessions.list({ agent_id: agentId, limit: 2 })
		const [session] = sessions
		if (sessions.length === 1 && session?.status === "running" && session.turn === 1) {
			throw replyStillRunning(recipe, 1)
		}
		throw error
	}
}

it.for(AGENT_HARNESSES)(
	"joins a committed Agent reply and a model-free path using %s",
	{ tags: ["acceptance"], timeout: 480_000 },
	async (harness) => {
		const workspace = await root.workspaces.create({ name: `Inline handoff for ${harness}` })
		const recipes = await connectRecipes(workspace.id)
		const sdk = root.withOptions({ workspace: workspace.id })
		try {
			const [agent, environment] = await Promise.all([
				sdk.agents.create({
					name: "Inline handoff reviewer",
					harness,
					model: productModels[harness],
				}),
				sdk.environments.create({ name: "Inline handoff" }),
			])
			const automation = await recipes.create(
				readDocument({
					name: "Join handoff checks",
					start: "checks",
					nodes: {
						checks: {
							type: "parallel",
							branches: {
								agent_reply: { type: "inline", start: "review" },
								inventory: { type: "inline", start: "stock" },
							},
							then: { out: "joined", error: null },
						},
						review: {
							type: "agent",
							agent: { type: "agent", id: agent.id, version: 1 },
							environment_id: environment.id,
							prompt: workflowChildPrompt,
							then: { done: "answer", needs_action: null, error: null },
						},
						answer: { type: "end", result: "{{nodes.review.output.text}}" },
						stock: { type: "end", result: "Stock checked" },
						joined: {
							type: "end",
							result:
								"{{nodes.checks.output.agent_reply.result}} · {{nodes.checks.output.inventory.result}}",
						},
					},
				}),
			)
			const firing = await recipes.run(automation.id)
			const joined = await agentOutcome(sdk, firing.id, "Inline handoff", agent.id)
			expect(joined).toMatchObject({
				status: "succeeded",
				result: `${workflowChildReply} · Stock checked`,
				session_id: null,
				steps: [{ node: "checks", exit: "out" }, { node: "joined" }],
			})
			const branch = joined.steps?.[0]?.branch_runs?.["agent_reply"]
			if (branch === undefined) {
				throw new Error("The join did not record the Agent path.")
			}
			const receipt = await sdk.automationRuns.retrieve(firing.id, { branch_id: branch })
			expect(receipt.branch_steps).toMatchObject({
				branch_id: branch,
				steps: [
					{ node: "review", exit: "done", output: { text: workflowChildReply } },
					{ node: "answer" },
				],
			})
			const sessionId = receipt.branch_steps?.steps[0]?.session_id
			if (sessionId === undefined) {
				throw new Error("The Agent path did not record a Session.")
			}
			expect(await sdk.sessions.retrieve(sessionId)).toMatchObject({
				agent: { id: agent.id, harness, version: 1 },
				automation_run: {
					run_id: firing.id,
					automation_id: automation.id,
					branch_id: branch,
					node: "review",
				},
			})
		} finally {
			await Promise.all([recipes.close(), sdk.close()])
		}
	},
)

const agentRecipes = [
	"Check CI",
	"Proactivity",
	"Outcomes",
	"Dreaming",
	"Idle Session follow-up",
] as const
type AgentRecipe = (typeof agentRecipes)[number]

const recipeTest = async (
	harness: AgentHarness,
	recipe: AgentRecipe,
	connect: (workspace: string) => Promise<{
		readonly create: (body: CreateAutomationBody) => Promise<{ readonly id: string }>
		readonly run: (id: string, body?: { readonly input: unknown }) => Promise<AutomationRunQueued>
		readonly close: () => Promise<void>
	}> = connectRecipes,
) => {
	const workspace = await root.workspaces.create({ name: `${recipe} recipe for ${harness}` })
	const recipes = await connect(workspace.id)
	const sdk = root.withOptions({ workspace: workspace.id })
	try {
		const [agent, environment, toolAccess, decisionKey, sourceAgent, memory] = await Promise.all([
			sdk.agents.create({ name: "Recipe curator", harness, model: productModels[harness] }),
			sdk.environments.create({ name: "Recipe fixture Environment" }),
			scopedCredentials(sdk),
			sdk.providerCredentials.create({
				provider: "typesafe",
				display_name: "Recipe judgment fixture",
				key: Redacted.make("recipe-judgment-fixture"),
			}),
			sdk.agents.create({ name: "Observed Agent", harness, model: productModels[harness] }),
			sdk.memoryStores.create({ name: "Lessons" }),
		])
		const known = {
			...toolAccess,
			agent_recipe: agent.id,
			agent_sessions_recipe: sourceAgent.id,
			env_recipe: environment.id,
			mst_recipe: memory.id,
		}
		const createRecipe = (id: keyof typeof creationRecipes) => {
			const document = withJudgmentCredential(documentOf(id, known), decisionKey.id)
			// The timer is independent of the harness. Manual firing avoids a concurrent cron run.
			return recipes.create({ ...document, schedule: null })
		}

		switch (recipe) {
			case "Check CI": {
				const check = await createRecipe("check")
				const checkCount = connection.mcp.calls.length
				ci.conclusion = "success"
				const green = await outcome(sdk, (await recipes.run(check.id)).id)
				modelFree(green)
				expect(green).toMatchObject({
					status: "skipped",
					steps: [
						{ node: "check", exit: "out" },
						{ node: "broken", exit: "else" },
					],
				})
				ci.conclusion = "failure"
				const red = await outcome(sdk, (await recipes.run(check.id)).id)
				expect(red).toMatchObject({
					status: "started",
					steps: [
						{ node: "check", exit: "out" },
						{ node: "broken", exit: "case_1" },
						{ node: "fix", type: "agent" },
					],
				})
				if (red.session_id === null) {
					throw new Error(`${harness} did not open the CI Session.`)
				}
				const sameFailure = await outcome(sdk, (await recipes.run(check.id)).id)
				modelFree(sameFailure)
				expect(sameFailure.status).toBe("skipped")
				expect(connection.mcp.calls.slice(checkCount)).toHaveLength(3)
				await checkReply(sdk, red.session_id, recipe, "Investigate the failing CI run.")
				await sdk.automations.archive(check.id)
				break
			}
			case "Proactivity": {
				const screen = await createRecipe("screen")
				const screenedOut = await outcome(
					sdk,
					(
						await recipes.run(screen.id, {
							input: { title: "Unsupported idea", description: "An unrelated suggestion." },
						})
					).id,
				)
				expect(screenedOut).toMatchObject({
					status: "skipped",
					session_id: null,
					steps: [{ node: "screen", exit: "no" }],
				})
				const screenedIn = await outcome(
					sdk,
					(
						await recipes.run(screen.id, {
							input: {
								title: "Export stalls",
								description: "Observed when exporting a large report.",
							},
						})
					).id,
				)
				expect(screenedIn).toMatchObject({
					status: "started",
					steps: [{ node: "screen", exit: "yes" }, { node: "reviewer" }],
				})
				if (screenedIn.session_id === null) {
					throw new Error(`${harness} did not open the screened Session.`)
				}
				await checkReply(
					sdk,
					screenedIn.session_id,
					"Proactivity",
					"Inspect the size of the export.",
				)
				break
			}
			case "Outcomes": {
				const draft = await createRecipe("draft")
				const beforeDraft = judged.length
				const drafted = await agentOutcome(
					sdk,
					(
						await recipes.run(draft.id, {
							input: { summary: "A customer needs to reset a password." },
						})
					).id,
					recipe,
					agent.id,
				)
				const draftStep = drafted.steps?.[0]
				if (
					draftStep?.node === "draft" &&
					draftStep.session_id !== undefined &&
					draftStep.error?.type === "workflow_agent_error" &&
					draftStep.error.message === "The agent stopped with retries_exhausted."
				) {
					await checkReply(sdk, draftStep.session_id, recipe, originalDraft)
				}
				expect(drafted).toMatchObject({
					status: "succeeded",
					result: revisedDraft,
					steps: [
						{ node: "draft", exit: "done", output: { text: revisedDraft } },
						{ node: "complete" },
					],
				})
				expect(judged.slice(beforeDraft)).toEqual([originalDraft, revisedDraft])
				const revisedSession = drafted.steps?.[0]?.session_id
				if (revisedSession === undefined) {
					throw new Error("The criteria step did not record its Session.")
				}
				const revisionMessages = (await messages(sdk, revisedSession)).filter(
					({ type }) => type === "user.message",
				)
				expect(revisionMessages).toHaveLength(2)
				expect(revisionMessages[1]?.message).toContain("Revise your previous reply")
				break
			}
			case "Dreaming": {
				const observed = await sdk.sessions.create({
					agent: sourceAgent.id,
					environment_id: environment.id,
					initial_events: [userMessage(observation)],
				})
				await checkReply(sdk, observed.id, recipe, "Recorded the observation.")
				const lessons = await createRecipe("lessons")
				const learned = await agentOutcome(
					sdk,
					(await recipes.run(lessons.id)).id,
					recipe,
					agent.id,
				)
				expect(learned).toMatchObject({
					status: "succeeded",
					result: "Lessons saved.",
					steps: [
						{ node: "recent", exit: "out", output: { count: 1 } },
						{ node: "current", exit: "missing" },
						{ node: "curate", exit: "done", output: { text: lesson } },
						{ node: "review", exit: "yes" },
						{ node: "path", exit: "else" },
						{ node: "create", exit: "out" },
						{ node: "done" },
					],
				})
				const memoryEntries = (await sdk.memoryStores.memories.list(memory.id)).data
				expect(memoryEntries).toHaveLength(1)
				const entryId = memoryEntries[0]?.id
				if (entryId === undefined) {
					throw new Error("The Memory write did not create an entry.")
				}
				expect(
					await sdk.memoryStores.memories.retrieve(entryId, { memory_store_id: memory.id }),
				).toMatchObject({
					path: "/lessons.md",
					content: lesson,
				})
				const noMore = await outcome(sdk, (await recipes.run(lessons.id)).id)
				modelFree(noMore)
				expect(noMore).toMatchObject({
					status: "skipped",
					steps: [{ node: "recent", exit: "none" }],
				})
				await sdk.automations.archive(lessons.id)
				break
			}
			case "Idle Session follow-up": {
				const follow = await createRecipe("followup")
				const session = await sdk.sessions.create({
					agent: sourceAgent.id,
					environment_id: environment.id,
					initial_events: [userMessage(observation)],
				})
				const followRuns = () => sdk.automations.runs.list(follow.id).then(({ data }) => data)
				try {
					await expect.poll(followRuns, { timeout: replyDeadlineMs }).toHaveLength(1)
				} catch (error) {
					await waitingForReply(sdk, session.id, recipe, 1, error)
				}
				const runId = (await followRuns())[0]?.id
				if (runId === undefined) {
					throw new Error("The Session did not receive a platform firing.")
				}
				const followRun = await outcome(sdk, runId)
				modelFree(followRun)
				expect(followRun).toMatchObject({
					status: "succeeded",
					trigger: { type: "platform" },
					steps: [
						{ node: "read", exit: "out" },
						{ node: "has_session", exit: "case_1" },
						{ node: "follow_up", exit: "out" },
						{ node: "done" },
					],
				})
				const delivered = (await messages(sdk, session.id)).filter(
					({ type }) => type === "user.message",
				)
				expect(delivered).toEqual([
					{ type: "user.message", message: observation },
					{ type: "user.message", message: followup },
				])
				await checkReply(sdk, session.id, recipe, "Follow-up recorded.", 2)
				expect(await messages(sdk, session.id)).toEqual([
					{ type: "user.message", message: observation },
					{ type: "agent.message", message: "Recorded the observation." },
					{ type: "user.message", message: followup },
					{ type: "agent.message", message: "Follow-up recorded." },
				])
				expect(await followRuns()).toHaveLength(1)
				break
			}
		}
	} finally {
		await Promise.all([recipes.close(), sdk.close()])
	}
}

const options = { timeout: 720_000, tags: ["acceptance"] }
for (const recipe of agentRecipes) {
	it.for(AGENT_HARNESSES)(
		`runs ${recipe} with %s`,
		{ ...options, retry: { count: 1, condition: (error) => error.name === "FirstReplyGap" } },
		async (harness, context) => {
			try {
				await recipeTest(harness, recipe)
			} catch (error) {
				if (
					harness === "grok-build" &&
					recipe === "Check CI" &&
					isFirstReplyGap(error) &&
					"message" in error &&
					error.message === "Check CI: turn 1 exhausted its retries (native_harness_unavailable)" &&
					(await recordExpectedAutomationHarnessFailure(context, error.message))
				) {
					return
				}
				throw error
			}
		},
	)
}

it.for(agentRecipes)(
	"applies and runs %s through the installed CLI with Pi",
	options,
	(recipe, { signal }) =>
		recipeTest("pi", recipe, (workspace) => connectCliRecipes(workspace, signal)),
)
