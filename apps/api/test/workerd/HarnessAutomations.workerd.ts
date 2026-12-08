import type { AutomationRunResource, SessionResource } from "@checkfu/sdk/Api"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import {
	pausedWorkspacePrompt,
	pinnedSkillPrompt,
	pinnedSkillReply,
	pinnedSkillPath,
	pinnedSkillText,
	privateHandoffRepo,
	productJourneyRepo,
	productJourneyRepoText,
	createHandoffAutomation,
	productModels,
	repositoryPushCases,
	repositoryPushReply,
	runProductJourney,
	startHandoffMcpServer,
	verifySavedArtifactReuse,
	workflowChildPrompt,
	workflowChildReply,
} from "./HarnessProductJourney.ts"
import { startProductProviders } from "./HarnessProductProviders.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_GITHUB_TOKEN, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

// The Automation journeys on every harness, split from Harnesses.workerd.ts so each file fits
// one CI runner's time budget.
let providers: Awaited<ReturnType<typeof startProductProviders>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const startedStages = new Set<string>()

const skillDocument = (text: string) =>
	`---\nname: handoff-format\ndescription: Format the handoff.\n---\n${text}\n`

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

const startRuntime = (stage?: string) => {
	const { openAI, provider, custom } = providers
	return startAlchemyDev(openAI.baseUrl, github.baseUrl, stage, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
		// A replacement can accept requests before its bindings are fully applied.
		waitForApply: stage !== undefined,
		useProductionMachineIdle: true,
	})
}

beforeAll(async () => {
	providers = await startProductProviders()
	github = await startFakeGitHubServer([
		{ name: productJourneyRepo, files: { "notes.txt": productJourneyRepoText } },
		{
			name: privateHandoffRepo,
			files: { "notes.txt": productJourneyRepoText },
			token: TEST_GITHUB_TOKEN,
		},
	])
	worker = await startRuntime()
	startedStages.add(worker.stage)
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		try {
			await removeCrashedRuntimes(startedStages)
		} finally {
			await Promise.all([
				providers?.openAI.close(),
				providers?.provider.close(),
				providers?.custom.close(),
				github?.close(),
			])
		}
	}
}, 120_000)

it.for(AGENT_HARNESSES)(
	"reads the pinned Agent Skill in an Automation using %s",
	{ tags: ["acceptance"], timeout: 240_000 },
	async (harness, { signal }) => {
		const { apiJson, createResource, pollResourceReady, listAllEvents } = helpers()
		const skill = await createResource("/v1/artifacts", {
			name: "Handoff format",
			files: [{ path: "SKILL.md", content: skillDocument(pinnedSkillText) }],
		})
		const agent = await createResource("/v1/agents", {
			name: "Handoff reviewer",
			harness,
			model: productModels[harness],
			skills: [{ type: "skill", artifact_id: skill.id }],
		})
		const update = await apiJson(`/v1/artifacts/${skill.id}/versions`, {
			method: "POST",
			body: { version: 1, files: [{ path: "SKILL.md", content: skillDocument("New revision.") }] },
			signal,
		})
		expect(update).toMatchObject({ status: 201, body: { version: 2 } })
		const environment = await createResource("/v1/environments", { name: "Handoff" })
		const automation = await createHandoffAutomation(
			apiJson,
			{
				name: "Review the pinned Skill",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [userMessage(pinnedSkillPrompt)],
			},
			`pinned-agent-skill-${agent.id}`,
		)
		type Run = typeof AutomationRunResource.Encoded
		const queued = await apiJson<Run>(`/v1/automations/${automation}/run`, {
			method: "POST",
			signal,
		})
		expect(queued.status).toBe(201)
		const started = await pollResourceReady<Run>(
			`/v1/automation_runs/${queued.body.id}`,
			(row) => typeof row.session_id === "string",
			60_000,
			signal,
		)
		if (started.session_id === null) {
			throw new Error("The Automation did not open a Session.")
		}
		const session = started.session_id
		const saved = await pollResourceReady<typeof SessionResource.Encoded>(`/v1/sessions/${session}`)
		expect(saved.resources).toContainEqual(
			expect.objectContaining({
				type: "skill",
				artifact_id: skill.id,
				version: 1,
				mount_path: pinnedSkillPath.slice(0, -"/SKILL.md".length),
			}),
		)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session)).findLast((event) => event.type === "session.status_idle")
						?.stop_reason?.type,
				{ timeout: 120_000 },
			)
			.toBe("end_turn")
		const events = await listAllEvents(session)
		expect(events.filter((event) => event.type === "session.error")).toEqual([])
		expect(events.findLast((event) => event.type === "agent.message")?.content).toEqual([
			{ type: "text", text: pinnedSkillReply },
		])
	},
)

it.for(AGENT_HARNESSES)(
	"returns a committed agent reply from a child workflow to its parent using %s",
	{ tags: ["acceptance"], timeout: 240_000 },
	async (harness, { signal }) => {
		type Run = typeof AutomationRunResource.Encoded
		const { apiJson, createResource, pollResourceReady, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Delegated handoff reviewer",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Delegated handoff" })
		const inputs = {
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [userMessage(workflowChildPrompt)],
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
		const readRun = (path: string) => pollResourceReady<Run>(path, settled, 100_000, signal)
		const completedChild = await readRun(`/v1/automations/${child}/runs/1`)
		expect(completedChild).toMatchObject({
			status: "succeeded",
			result: workflowChildReply,
			parent_run_id: queued.body.id,
			steps: [{ node: "review", exit: "done" }, { node: "done" }],
		})
		const completedParent = await readRun(`/v1/automation_runs/${queued.body.id}`)
		expect(completedParent).toMatchObject({
			status: "succeeded",
			result: workflowChildReply,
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
		expect(session.agent).toMatchObject({
			id: agent.id,
			version: 1,
			harness,
			model: { id: productModels[harness] },
		})
		const events = await listAllEvents(sessionId)
		expect(events.filter(({ type }) => type === "session.error")).toEqual([])
		expect(events.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
			stop_reason: { type: "end_turn" },
		})
		expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
			{ type: "text", text: workflowChildReply },
		])
	},
)

it.for(AGENT_HARNESSES)(
	"joins a committed Agent reply and a model-free path using %s",
	{ tags: ["acceptance"], timeout: 240_000 },
	async (harness, { signal }) => {
		type Run = typeof AutomationRunResource.Encoded
		const { apiJson, createResource, pollResourceReady } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Inline handoff reviewer",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Inline handoff" })
		const id = await createHandoffAutomation(
			apiJson,
			{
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
			},
			`handoff-inline-${agent.id}`,
		)
		const firing = await apiJson<Run>(`/v1/automations/${id}/run`, { method: "POST", signal })
		expect(firing.status).toBe(201)
		const path = `/v1/automation_runs/${firing.body.id}`
		const joined = await pollResourceReady<Run>(
			path,
			({ status }) => !["queued", "running", "waiting"].includes(status),
			120_000,
			signal,
		)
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
		const receipt = await apiJson<Run>(`${path}?branch_id=${branch}`, { signal })
		expect(receipt.status).toBe(200)
		expect(receipt.body.branch_steps).toMatchObject({
			branch_id: branch,
			steps: [
				{ node: "review", exit: "done", output: { text: workflowChildReply } },
				{ node: "answer" },
			],
		})
		const sessionId = receipt.body.branch_steps?.steps[0]?.session_id
		if (sessionId === undefined) {
			throw new Error("The Agent path did not record a Session.")
		}
		const session = await apiJson<typeof SessionResource.Encoded>(`/v1/sessions/${sessionId}`, {
			signal,
		})
		expect(session).toMatchObject({
			status: 200,
			body: {
				agent: { id: agent.id, harness, version: 1 },
				automation_run: {
					run_id: firing.body.id,
					automation_id: id,
					branch_id: branch,
					node: "review",
				},
			},
		})
	},
)

it.for(AGENT_HARNESSES)(
	"completes the same Automation handoff using %s",
	{ tags: ["acceptance"], timeout: 300_000 },
	async (harness, { task }) => {
		const mcp = await startHandoffMcpServer()
		try {
			const api = helpers()
			const report = await runProductJourney(api, { harness, model: productModels[harness] }, mcp)
			await verifySavedArtifactReuse(api, report)
		} finally {
			await mcp.close()
		}
	},
)

it(
	"retains the file that Pi wrote before a paused Automation's Worker crashed",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const mcp = await startHandoffMcpServer()
		try {
			const api = helpers()
			const report = await runProductJourney(
				api,
				{ harness: "pi", model: productModels.pi },
				mcp,
				undefined,
				{
					prompt: pausedWorkspacePrompt,
					beforeAnswer: async (session) => {
						const prior = await api.listAllEvents(session)
						expect(
							prior.some(
								(event) =>
									event.type === "agent.tool_result" &&
									event.is_error === false &&
									event.content?.some(
										(part) =>
											part.type === "text" &&
											part.text?.includes("/mnt/session/outputs/report.txt"),
									),
							),
						).toBe(true)
						const stage = worker.stage
						await worker.crash()
						worker = await startRuntime(stage)
						expect(worker.stage).toBe(stage)
						expect(await api.listAllEvents(session)).toEqual(prior)
					},
				},
			)
			await verifySavedArtifactReuse(api, report)
		} finally {
			await mcp.close()
		}
	},
)

it.for(repositoryPushCases)(
	"pushes exact GitHub bytes with the mounted credential and refuses a read-only push using $harness",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ harness, prompt, branch, file, text }, { task }) => {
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
			...providers.openAI.requests
				.filter(({ userTexts }) => userTexts.includes(prompt))
				.map(({ body }) => body),
			...providers.provider.calls
				.filter(({ body }) => body.includes(prompt))
				.map(({ body }) => body),
			...providers.custom.calls.filter(({ session_id }) => session_id === session.id),
		])
		const exposed = JSON.stringify([session, events, upstream])
		expect(exposed).not.toContain(TEST_GITHUB_TOKEN)
		expect(exposed).not.toContain(basic)
	},
)
