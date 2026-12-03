import type { AutomationRunResource, SessionResource } from "@checkfu/sdk/Api"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { verifyAutomationTriggers } from "./HarnessAutomationTriggerJourney.ts"
import {
	privateHandoffRepo,
	productJourneyRepo,
	productJourneyRepoText,
	createHandoffAutomation,
	productModels,
	productPrompt,
	repositoryPushCases,
	repositoryPushReply,
	runProductJourney,
	startHandoffMcpServer,
} from "./HarnessProductJourney.ts"
import {
	productCustomAnswer,
	productModelAnswer,
	productOpenAIAnswer,
	productVendorAnswer,
	readVendorRequest,
} from "./HarnessProductMessages.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { TEST_GITHUB_TOKEN, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

// The Automation journeys on every harness, split from Harnesses.workerd.ts so each file fits
// one CI runner's time budget.
let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>>
let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const startedStages = new Set<string>()
const childPrompt = "Confirm the delegated handoff."
const childReply = "The delegated handoff is confirmed."

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

beforeAll(async () => {
	openAI = await startFakeOpenAIResponsesServer((request) =>
		request.lastUserText === childPrompt
			? { kind: "reply", text: childReply }
			: (productOpenAIAnswer(request) ?? {
					kind: "http_error",
					status: 400,
					message: "Unknown scripted request.",
				}),
	)
	github = await startFakeGitHubServer([
		{ name: productJourneyRepo, files: { "notes.txt": productJourneyRepoText } },
		{
			name: privateHandoffRepo,
			files: { "notes.txt": productJourneyRepoText },
			token: TEST_GITHUB_TOKEN,
		},
	])
	provider = await startScriptedMessagesServer(({ body, model, path }) => {
		if (path?.endsWith("/chat/completions")) {
			const request = readVendorRequest(body)
			return request !== undefined &&
				productPrompt((prompt) => request.prompt.task === prompt) !== undefined
				? productVendorAnswer(request)
				: { text: "Checkfu vendor harness fixture." }
		}
		const prompt = productPrompt((text) => body.includes(text))
		return prompt === undefined
			? { text: "Unknown scripted request." }
			: productModelAnswer(body, model === "claude-sonnet-4-6", prompt)
	})
	custom = await startScriptedCustomHarnessServer((request) =>
		productPrompt((prompt) => request.input === prompt) === undefined
			? undefined
			: productCustomAnswer(request),
	)
	worker = await startAlchemyDev(openAI.baseUrl, github.baseUrl, undefined, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
	})
	startedStages.add(worker.stage)
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		try {
			await removeCrashedRuntimes(startedStages)
		} finally {
			await Promise.all([openAI?.close(), provider?.close(), custom?.close(), github?.close()])
		}
	}
}, 120_000)

it(
	"returns a committed agent reply from a child workflow to its parent",
	{ tags: ["acceptance", "workflow-child-agent-completion"], timeout: 120_000 },
	async ({ signal }) => {
		type Run = typeof AutomationRunResource.Encoded
		const { apiJson, createResource, pollResourceReady, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Delegated handoff reviewer",
			harness: "pi",
			model: productModels.pi,
		})
		const environment = await createResource("/v1/environments", { name: "Delegated handoff" })
		const inputs = {
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [userMessage(childPrompt)],
		}
		const child = await createHandoffAutomation(
			apiJson,
			{
				...inputs,
				name: "Review the delegated handoff",
				start: "review",
				nodes: {
					review: { type: "agent", then: { done: "done", needs_action: null, error: null } },
					done: { type: "end", result: "{{nodes.review.output.text}}" },
				},
			},
			`handoff-child-${agent.id}`,
		)
		const parent = await createHandoffAutomation(
			apiJson,
			{
				...inputs,
				name: "Request a delegated handoff review",
				start: "delegate",
				nodes: {
					delegate: { type: "run", automation_id: child, then: { out: "done", error: null } },
					done: { type: "end", result: "{{nodes.delegate.output.result}}" },
				},
			},
			`handoff-parent-${agent.id}`,
		)
		const queued = await apiJson<Run>(`/v1/automations/${parent}/run`, { method: "POST", signal })
		expect(queued).toMatchObject({ status: 201 })
		const settled = (run: Run) => !["queued", "running", "waiting"].includes(run.status)
		const readRun = (path: string) => pollResourceReady<Run>(path, settled, 60_000, signal)
		const completedChild = await readRun(`/v1/automations/${child}/runs/1`)
		expect(completedChild).toMatchObject({
			status: "succeeded",
			result: childReply,
			parent_run_id: queued.body.id,
			steps: [{ node: "review", exit: "done" }, { node: "done" }],
		})
		const completedParent = await readRun(`/v1/automation_runs/${queued.body.id}`)
		expect(completedParent).toMatchObject({
			status: "succeeded",
			result: childReply,
			steps: [{ node: "delegate", exit: "out" }, { node: "done" }],
		})
		const sessionId = completedChild.steps?.[0]?.session_id
		if (typeof sessionId !== "string") {
			throw new Error("The child workflow did not record its agent Session.")
		}
		const session = await pollResourceReady<typeof SessionResource.Encoded>(
			`/v1/sessions/${sessionId}`,
			undefined,
			15_000,
			signal,
		)
		expect(session.automation_run).toMatchObject({
			run_id: completedChild.id,
			automation_id: child,
			node: "review",
		})
		const events = await listAllEvents(sessionId)
		expect(events.filter(({ type }) => type === "session.error")).toEqual([])
		expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
			{ type: "text", text: childReply },
		])
	},
)

it.for(AGENT_HARNESSES)(
	"completes the same Automation handoff using %s",
	{ tags: ["acceptance", "harness-automation-handoff"], timeout: 300_000 },
	async (harness, { task }) => {
		Object.assign(task.meta, { contractClause: harness })
		const mcp = await startHandoffMcpServer()
		try {
			await runProductJourney(helpers(), { harness, model: productModels[harness] }, mcp)
		} finally {
			await mcp.close()
		}
	},
)

it.for(AGENT_HARNESSES)(
	"starts the same Automation by real cron and signed webhook using %s",
	{ concurrent: true, tags: ["acceptance", "harness-automation-triggers"], timeout: 300_000 },
	async (harness, context) => {
		Object.assign(context.task.meta, { contractClause: harness })
		await verifyAutomationTriggers(
			helpers(),
			worker.baseUrl,
			{ harness, model: productModels[harness] },
			custom.calls,
			context,
		)
	},
)

it.for(repositoryPushCases)(
	"pushes exact GitHub bytes with the mounted credential and refuses a read-only push using $harness",
	{ tags: ["acceptance", "harness-github-branch"], timeout: 120_000 },
	async ({ harness, prompt, branch, file, text }, { task }) => {
		Object.assign(task.meta, { contractClause: harness })
		const { createResource, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Publish a repository branch",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Repository handoff" })
		const begin = github.requests.length
		const main = github.git(privateHandoffRepo, "rev-parse", "main")
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
			resources: [
				{
					type: "github_repository",
					url: `https://github.com/${productJourneyRepo}`,
					access: "read_only",
				},
				{
					type: "github_repository",
					url: `https://github.com/${privateHandoffRepo}`,
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
			initial_events: [userMessage(prompt)],
		})
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).some(({ type }) => type === "session.status_idle"),
				{
					timeout: 90_000,
					message: `Wait for the ${harness} GitHub Session to finish`,
				},
			)
			.toBe(true)
		const events = await listAllEvents(session.id)
		expect(events.filter(({ type }) => type === "session.error")).toEqual([])
		expect(events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type).toBe(
			"end_turn",
		)
		expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
			{ type: "text", text: repositoryPushReply },
		])
		expect(github.git(privateHandoffRepo, "show", `${branch}:${file}`)).toBe(text)
		expect(github.git(privateHandoffRepo, "rev-parse", "main")).toBe(main)
		expect(github.git(productJourneyRepo, "branch", "--list", branch)).toBe("")
		const requests = github.requests.slice(begin)
		const basic = `Basic ${Buffer.from(`x-access-token:${TEST_GITHUB_TOKEN}`).toString("base64")}`
		expect(requests.filter(({ path }) => path.endsWith("/git-receive-pack"))).toEqual([
			expect.objectContaining({
				path: `/${privateHandoffRepo}/git-receive-pack`,
				method: "POST",
				authorization: basic,
				status: 200,
			}),
		])
		const publicRequests = requests.filter(({ path }) => path.startsWith(`/${productJourneyRepo}/`))
		expect(publicRequests.map(({ authorization }) => authorization)).toEqual(
			publicRequests.map(() => undefined),
		)
		const upstream = JSON.stringify([
			...openAI.requests
				.filter(({ userTexts }) => userTexts.includes(prompt))
				.map(({ body }) => body),
			...provider.calls.filter(({ body }) => body.includes(prompt)).map(({ body }) => body),
			...custom.calls.filter(({ session_id }) => session_id === session.id),
		])
		const exposed = JSON.stringify([session, events, upstream])
		expect(exposed).not.toContain(TEST_GITHUB_TOKEN)
		expect(exposed).not.toContain(basic)
	},
)
