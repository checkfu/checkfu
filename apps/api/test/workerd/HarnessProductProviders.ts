import type {
	AgentResource,
	AutomationResource,
	AutomationRunResource,
	CreateAutomationBody,
	SendSessionEventsBody,
	SessionResource,
} from "@checkfu/sdk/Api"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { expect } from "vitest"
import type { TestContext } from "vitest"
import {
	automationCron,
	signedWebhookHeaders,
	upcomingAutomationFiring,
} from "./AutomationTriggerFixtures.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import type { FakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { orderApprovalCases } from "./OpenApiApprovalJourney.ts"
import type { piSessionHelpers } from "./PiSessionStack.ts"
import { userMessage } from "./WorkerdStack.ts"
import type { SessionEventItem } from "./WorkerdStack.ts"

export const startHandoffMcpServer = () =>
	startFakeMcpServer(null, { modern: true, structuredReport: true })

export const productJourneyPrompt = "Build my Checkfu handoff report."
export const approvedBuiltinPrompt = "Write the approved built-in workspace report."
export const workflowChildPrompt = "Confirm the delegated handoff."
export const workflowChildReply = "The delegated handoff is confirmed."
export const pausedWorkspacePrompt = "Save the report before asking for the application receipt."
export const productJourneyInstructions = "Use the Handoff Agent instructions marked HANDOFF-82."
export const automationTriggerPrompt = "Verify the Automation's Environment and uploaded file."
export const automationWebhookPrompt = "Verify the Automation's notes from the scheduled run."
export const automationTriggerReply = "The Automation's inputs and tool connection are ready."
export const automationScheduleNote = "The scheduled run verified the source. ✓\n"
export const automationWebhookNote = "The signed webhook reused the scheduled notes. ✓\n"
export const automationScheduleEcho = "scheduled-report"
export const automationWebhookEcho = "webhook-report"

export const productModels = {
	pi: "gpt-4o-mini",
} satisfies Record<AgentHarness, string>

export const productJourneyRepo = "acme/parity-input"
export const productJourneyRepoText = "Repository marker REPO-71."
export const privateHandoffRepo = "acme/parity-private"
export const repositoryPushReply = "Pushed the mounted repository branch."
const skillText = "Skill marker SKILL-52."
export const pinnedSkillPrompt = "Read the pinned handoff instructions from the Agent."
export const pinnedSkillReply = "Read the Agent's original Skill revision."
export const pinnedSkillPath = "/mnt/skills/handoff-format/SKILL.md"
export const pinnedSkillText = "Agent skill marker AGENT-SKILL-79."
export const productJourneyFileText = "Upload marker UPLOAD-43."
const memoryText = "Memory marker MEMORY-64."
const inputArtifactName = "Handoff source"
const inputArtifactDirectory = "/mnt/artifacts/handoff-source"
const inputArtifactPath = "reference.txt"
const inputArtifactText = "Artifact marker SOURCE-56.\n"
const scriptPath = "/workspace/codemode-handoff.txt"
const scriptResult = "Code Mode completed the handoff check."
const memoryUpdate = "Remember the finished handoff. ✓\n"
const environmentText = "Environment setup marker ENV-35."
const environmentFile = "/tmp/checkfu-handoff-environment.txt"
export const productJourneyEnvironment = {
	name: "Report environment",
	config: {
		type: "cloud",
		setup: { script: `printf '%s\\n' '${environmentText}' > "${environmentFile}"` },
	},
} as const
const echoText = "Report check passed."
const customText = "Application receipt APP-15."
const artifactName = "Handoff report"
export const artifactPath = "report.txt"
const artifactReusePrompt = "Verify the original version of the saved handoff report."
const artifactReuseReply = "The original handoff report is intact and read-only."
const revisedArtifactText = "Replacement report for version 2. ✓\n"
const artifactData = { status: "handoff-complete", checks: 8 }
export const artifactText =
	[
		productJourneyRepoText,
		skillText,
		productJourneyFileText,
		inputArtifactText.trimEnd(),
		memoryText,
		environmentText,
		echoText,
		customText,
	].join("\n") + "\n"

export const productJourneyMountDescriptions = (repositoryCheckout = "default branch") => [
	`- /workspace/parity-input: https://github.com/${productJourneyRepo} (${repositoryCheckout}, read-only: pushing is refused)`,
	"- /mnt/skills/handoff/SKILL.md: handoff. Build a handoff.",
	`- /mnt/session/uploads/source.txt (${Buffer.byteLength(productJourneyFileText)} bytes)`,
	"- /mnt/memory/handoff-notes (read and write): Handoff Notes.",
	`- ${inputArtifactDirectory}: ${inputArtifactName} (version 1)`,
]

export interface Step {
	readonly name: string
	readonly input: Schema.JsonObject
	readonly expected: string | RegExp
	readonly isError?: true
	readonly discovery?: true
}

export interface Journey {
	readonly steps: ReadonlyArray<Step>
	readonly reply: string
	readonly preloadEcho?: false
	readonly idPrefix?: string
}

const read = (path: string, expected: string | RegExp): Step => ({
	name: "read",
	input: { path },
	expected,
})

const checkEnvironment: Step = {
	name: "bash",
	input: { command: `cat "${environmentFile}"` },
	expected: environmentText,
}
const readUploadedFile = read("/mnt/session/uploads/source.txt", productJourneyFileText)

export const repositoryPushCases = AGENT_HARNESSES.map((harness) => ({
	harness,
	prompt: `Publish the ${harness} handoff branch.`,
	branch: `checkfu-parity-${harness}`,
	file: "handoff.txt",
	text: `Handoff verified using ${harness}.\n`,
}))

const repositoryPushSteps = ({
	branch,
	file,
	text,
}: (typeof repositoryPushCases)[number]): ReadonlyArray<Step> => [
	{
		name: "bash",
		input: {
			cwd: "/workspace/parity-input",
			command: `git push origin HEAD:refs/heads/${branch} 2>&1 || true`,
		},
		expected: "403",
	},
	{
		name: "bash",
		input: {
			cwd: "/workspace/parity-private",
			command: [
				`test "$(git remote get-url origin)" = "https://github.com/${privateHandoffRepo}"`,
				`printf '%s' '${text}' > ${file}`,
				`git add ${file}`,
				'git commit -qm "Publish handoff"',
				`git push -q origin HEAD:refs/heads/${branch}`,
				`printf '%s\\n' '${repositoryPushReply}'`,
			].join(" && "),
		},
		expected: repositoryPushReply,
	},
]

const triggerMemory = (name: string) => `/mnt/memory/trigger-notes/${name}.md`
const READ_ONLY_ARTIFACT_ERROR =
	/read-only mount at \/mnt\/artifacts|EACCES|Permission denied|permission denied|read-only|Read-only|denied/u

const writeSuccessPattern = (filename: string) =>
	new RegExp(`${filename.replaceAll(".", String.raw`\.`)}|wrote|created|saved|success`, "iu")

const triggerWrite = (name: string, content: string): Step => ({
	name: "write",
	input: { path: triggerMemory(name), content },
	expected: writeSuccessPattern(`${name}.md`),
})
const triggerEcho = (text: string): Step => ({
	name: "mcp__trigger_docs__echo",
	input: { text },
	expected: `echo:${text}`,
})
const scheduleSteps: ReadonlyArray<Step> = [
	checkEnvironment,
	readUploadedFile,
	triggerWrite("scheduled", automationScheduleNote),
	triggerEcho(automationScheduleEcho),
]
const webhookSteps: ReadonlyArray<Step> = [
	checkEnvironment,
	readUploadedFile,
	read(triggerMemory("scheduled"), automationScheduleNote.trimEnd()),
	triggerWrite("webhook", automationWebhookNote),
	triggerEcho(automationWebhookEcho),
]
const handoffMountReads = [
	{ path: "/workspace/parity-input/notes.txt", expected: productJourneyRepoText },
	{ path: "/mnt/skills/handoff/SKILL.md", expected: skillText },
	{ path: "/mnt/session/uploads/source.txt", expected: productJourneyFileText },
	{ path: `${inputArtifactDirectory}/${inputArtifactPath}`, expected: inputArtifactText.trimEnd() },
	{ path: "/mnt/memory/handoff-notes/facts.md", expected: memoryText },
]
const handoffSetup: ReadonlyArray<Step> = [
	{
		name: "write",
		input: {
			path: `${inputArtifactDirectory}/${inputArtifactPath}`,
			content: "The input Artifact must refuse this edit.",
		},
		expected: READ_ONLY_ARTIFACT_ERROR,
		isError: true,
	},
	{
		name: "codemode",
		input: {
			code: `
				for (const { path, expected } of ${JSON.stringify(handoffMountReads)}) {
					const content = await tools.read({ path })
					if (!content.includes(expected)) throw new Error("Unexpected contents at " + path)
				}
				await tools.write({ path: ${JSON.stringify(scriptPath)}, content: ${JSON.stringify(scriptResult)} })
				const report = await tools.mcp__handoff__report({})
				if (report?.status !== "ready" || report.count !== 42) throw new Error("Missing structured report.")
				let failedReport = false;
				try { await tools.mcp__handoff__report({ available: false }) } catch (error) {
					failedReport = error.message.includes("Report data is unavailable.");
				}
				if (!failedReport) throw new Error("Structured report failure did not throw.")
				let refused = false;
				try { await tools.mcp__orders__lookup({}) } catch { refused = true }
				if (!refused) throw new Error("Script could use a tool requiring approval.")
				store("handoff-report", report)
				return ${JSON.stringify(scriptResult)}
			`,
		},
		expected: scriptResult,
	},
	{
		name: "codemode",
		input: {
			code: `
				const report = load("handoff-report")
				if (report?.status !== "ready" || report.count !== 42) throw new Error("Missing saved report.")
				report.count = 1
				const original = load("handoff-report")
				if (original.count !== 42) throw new Error("Loaded report was not a copy.")
				store("handoff-report-draft", report)
				report.count = 2
				if (load("handoff-report-draft").count !== 1) throw new Error("Saved draft was not a snapshot.")
				return "Saved report has " + original.count + " entries."
			`,
		},
		expected: "Saved report has 42 entries.",
	},
	{
		name: "write",
		input: { path: "/mnt/memory/handoff-notes/outcome.md", content: memoryUpdate },
		expected: writeSuccessPattern("outcome.md"),
	},
	{
		name: "bash",
		input: { command: `cat "${environmentFile}" "${scriptPath}"` },
		expected: `${environmentText}\n${scriptResult}`,
	},
	{ name: "mcp__handoff__echo", input: { text: echoText }, expected: `echo:${echoText}` },
	{
		name: "tool_search",
		input: { query: "latest order" },
		expected: "mcp__orders__lookup",
		discovery: true,
	},
	{ name: "mcp__orders__lookup", input: {}, expected: "needs a person's approval", isError: true },
]
const handoffReceipt: Step = { name: "handoff_receipt", input: {}, expected: customText }
const handoffOutput = `/mnt/session/outputs/${artifactPath}`
const writeHandoffOutput: Step = {
	name: "write",
	input: { path: handoffOutput, content: artifactText },
	expected: writeSuccessPattern(artifactPath),
}
const publishHandoff: ReadonlyArray<Step> = [
	{
		name: "save_artifact",
		input: { name: artifactName, directory: "/mnt/session/outputs" },
		expected: `Saved "${artifactName}"`,
	},
	{
		name: "artifact_data",
		input: { name: artifactName, collection: "handoffs", operation: "add", data: artifactData },
		expected: artifactData.status,
	},
]

const handoff: Journey = {
	steps: [...handoffSetup, handoffReceipt, writeHandoffOutput, ...publishHandoff],
	reply: automationTriggerReply,
}
const checkpointHandoff: Journey = {
	steps: [
		...handoffSetup,
		writeHandoffOutput,
		handoffReceipt,
		{
			...read(handoffOutput, "The session's machine was replaced."),
			isError: true,
		},
		read(handoffOutput, artifactText.trimEnd()),
		...publishHandoff,
	],
	reply: automationTriggerReply,
}

const escapeRegex = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)
const multiLinePattern = (text: string) =>
	new RegExp(
		text
			.trimEnd()
			.split("\n")
			.map(escapeRegex)
			.join(String.raw`[\s\S]*`),
		"u",
	)
const stripReadLineNumbers = (text: string) =>
	text.replaceAll(/^\s*(?:Line\s+|L)?\d+\s*[|→\t:]\s?/gmu, "")
const isJsonObject = Schema.is(Schema.JsonObject)
const extractJsonText = (value: unknown): string | undefined => {
	if (typeof value === "string") {
		return value
	}
	if (Array.isArray(value)) {
		const parts = value.map(extractJsonText).filter((part): part is string => part !== undefined)
		return parts.length > 0 ? parts.join("\n") : undefined
	}
	if (isJsonObject(value)) {
		for (const key of ["text", "content", "file", "output"]) {
			if (key in value) {
				const nested = extractJsonText(value[key])
				if (nested !== undefined) {
					return nested
				}
			}
		}
	}
	return undefined
}
const extractReadText = (raw: string): string => {
	let text = raw
	const trimmed = raw.trimStart()
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const parsed = extractJsonText(JSON.parse(trimmed))
			if (parsed !== undefined) {
				text = parsed
			}
		} catch {
			// Keep raw text when not JSON.
		}
	}
	return stripReadLineNumbers(text.replaceAll("\r\n", "\n"))
}

const artifactLinesPattern = multiLinePattern(artifactText)
const savedReportPath = `/mnt/artifacts/handoff-report/${artifactPath}`
const readSavedReport = read(savedReportPath, artifactLinesPattern)
const artifactReuseSteps: ReadonlyArray<Step> = [
	readSavedReport,
	{
		name: "write",
		input: { path: savedReportPath, content: "Unexpected overwrite" },
		expected: READ_ONLY_ARTIFACT_ERROR,
		isError: true,
	},
	readSavedReport,
]

const productJourneys = new Map<string, Journey>([
	[productJourneyPrompt, handoff],
	[
		approvedBuiltinPrompt,
		{ steps: [writeHandoffOutput, ...publishHandoff.slice(0, 1)], reply: "Saved approved report." },
	],
	[pausedWorkspacePrompt, checkpointHandoff],
	[artifactReusePrompt, { steps: artifactReuseSteps, reply: artifactReuseReply }],
	[automationTriggerPrompt, { steps: scheduleSteps, reply: automationTriggerReply }],
	[automationWebhookPrompt, { steps: webhookSteps, reply: automationTriggerReply }],
	[workflowChildPrompt, { steps: [], reply: workflowChildReply }],
	[pinnedSkillPrompt, { steps: [read(pinnedSkillPath, pinnedSkillText)], reply: pinnedSkillReply }],
	...orderApprovalCases.map(
		({ harness, prompt, reply, marker }) =>
			[
				prompt,
				{
					steps: [
						{
							name: "tool_search",
							input: { query: "look up an order" },
							expected: "mcp__orders__lookup",
							discovery: true,
						},
						{
							name: "mcp__orders__lookup",
							input: { path: { id: harness } },
							expected: marker,
						},
					],
					reply,
				},
			] as const,
	),
	...orderApprovalCases.map(
		({ harness, marker, scriptPrompt, scriptReply }) =>
			[
				scriptPrompt,
				{
					steps: [
						{
							name: "codemode",
							input: {
								code: `
						const get = (format) => tools.mcp__orders__report({ path: { id: ${JSON.stringify(harness)}, format } })
						const typed = await get("ready")
						if (typed?.status !== ${JSON.stringify(marker)}) throw new Error("Typed report is missing.")
						const queued = await get("queued")
						if (queued !== "HTTP 202\\ncontent-type: text/plain\\n\\nQueued.") throw new Error("Report text is missing.")
						return "Both formats matched."
					`,
							},
							expected: "Both formats matched.",
						},
					],
					reply: scriptReply,
				},
			] as const,
	),
	...repositoryPushCases.map(
		(entry) =>
			[entry.prompt, { steps: repositoryPushSteps(entry), reply: repositoryPushReply }] as const,
	),
])

export const addJourneys = (journeys: Iterable<readonly [string, Journey]>) => {
	for (const [prompt, journey] of journeys) {
		productJourneys.set(prompt, journey)
	}
}

const matchesExpected = (text: string, expected: string | RegExp) => {
	const candidates = [text.replaceAll("\r\n", "\n")]
	const trimmed = text.trim()
	if (trimmed.startsWith('"') || trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const unwrapped = extractJsonText(JSON.parse(trimmed))
			if (unwrapped !== undefined) {
				candidates.push(unwrapped.replaceAll("\r\n", "\n"))
			}
		} catch {
			// Keep raw text when not JSON.
		}
	}
	return candidates.some((candidate) =>
		typeof expected === "string" ? candidate.includes(expected) : expected.test(candidate),
	)
}

const missingHandoffContext = (system: string): string | undefined => {
	const required = [productJourneyInstructions, ...productJourneyMountDescriptions()]
	const missing = required.find((snippet) => !system.includes(snippet))
	return missing === undefined ? undefined : `Missing handoff context: ${missing}`
}

const productOpenAIAnswer = (request: RecordedOpenAIRequest): FakeOpenAIAction | undefined => {
	let prompt: string | undefined
	for (let index = request.userTexts.length - 1; index >= 0 && prompt === undefined; index -= 1) {
		const userText = request.userTexts[index]
		if (userText !== undefined && productJourneys.has(userText)) {
			prompt = userText
		}
	}
	if (prompt === undefined) {
		return undefined
	}
	if (prompt === workflowChildPrompt) {
		return { kind: "reply", text: workflowChildReply }
	}
	if (prompt === productJourneyPrompt) {
		const instructions =
			typeof request.body.instructions === "string" ? request.body.instructions : ""
		const system = [
			instructions,
			...request.messages.flatMap(({ role, text }) =>
				role === "system" || role === "developer" ? [text] : [],
			),
		].join("\n")
		const missing = missingHandoffContext(system)
		if (missing !== undefined) {
			return { kind: "reply", text: missing }
		}
	}
	const journey = productJourneys.get(prompt) ?? handoff
	const offers = (name: string) => request.toolNames.includes(name)
	const preload = journey.preloadEcho !== false && offers("tool_search")
	if (preload && request.toolOutputs.length === 0) {
		return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
	}
	const outputs = preload ? request.toolOutputs.slice(1) : request.toolOutputs
	const steps = journey.steps.filter((step) => step.discovery !== true || offers(step.name))
	const idPrefix = journey.idPrefix ?? "toolu_handoff_"
	let artifactReply: string | undefined
	for (const [index, step] of steps.entries()) {
		const output = outputs[index]
		if (output === undefined) {
			return offers(step.name)
				? {
						kind: "tool_call",
						callId: `${idPrefix}${index}`,
						name: step.name,
						arguments: step.input,
					}
				: { kind: "reply", text: `Missing tool ${step.name}.` }
		}
		if (!matchesExpected(output, step.expected)) {
			return { kind: "reply", text: `Unexpected ${step.name} result: ${output}` }
		}
		if (step.name === "save_artifact") {
			artifactReply = output
		}
	}
	return { kind: "reply", text: artifactReply ?? journey.reply }
}

export const startProductProviders = async (
	workflowReply?: (prompt: string) => string | undefined,
) => {
	const unexpected: Array<string> = []
	const unknown = (request: unknown) => {
		unexpected.push(JSON.stringify(request).slice(0, 2000))
		return "Unknown scripted request."
	}
	const openAI = await startFakeOpenAIResponsesServer((request) => {
		const reply = workflowReply?.(request.lastUserText)
		if (reply !== undefined) {
			return { kind: "reply", text: reply }
		}
		return (
			productOpenAIAnswer(request) ?? {
				kind: "http_error",
				status: 400,
				message: unknown(request.body),
			}
		)
	})
	return { openAI, unexpected }
}

export interface AutomationHandoffActions {
	readonly create: (body: typeof CreateAutomationBody.Encoded, key: string) => Promise<string>
	readonly run: (id: string, key: string) => Promise<HandoffRun>
	readonly answer: (session: string, body: typeof SendSessionEventsBody.Encoded) => Promise<void>
}

type HandoffRun = Pick<typeof AutomationRunResource.Encoded, "id" | "run" | "session_id">

export const createHandoffAutomation = async (
	apiJson: ReturnType<typeof piSessionHelpers>["apiJson"],
	body: typeof CreateAutomationBody.Encoded,
	key: string,
) => {
	const opened = await apiJson<{ readonly id: string }>("/v1/automations", {
		method: "POST",
		headers: { "idempotency-key": key },
		body,
	})
	expect([201, 202], JSON.stringify(opened.body)).toContain(opened.status)
	return opened.body.id
}

const stopReason = (event: SessionEventItem | undefined) =>
	event?.type === "session.status_terminated" ? "terminated" : event?.stop_reason?.type

export const runProductJourney = async (
	helpers: ReturnType<typeof piSessionHelpers>,
	engine: { readonly harness: AgentHarness; readonly model: string },
	mcp: FakeMcpServer,
	bind?: (agent: string, environment: string) => Promise<AutomationHandoffActions>,
	recovery?: {
		readonly prompt: string
		readonly beforeAnswer: (session: string) => Promise<void>
	},
) => {
	const {
		createResource,
		apiJson,
		apiFetch,
		pollResourceReady,
		uploadFile,
		listAllEvents,
		storedMemories,
		outputsAt,
		fileBytes,
	} = helpers
	const agent = await createResource("/v1/agents", {
		name: "Handoff agent",
		...engine,
		system: productJourneyInstructions,
		mcp_servers: [{ type: "url", name: "handoff", url: mcp.url }],
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: "handoff",
				default_config: { permission_policy: { type: "always_allow" } },
			},
			{
				type: "openapi_toolset",
				name: "orders",
				base_url: "https://orders.example.com",
				default_config: { permission_policy: { type: "always_ask" } },
				operations: [
					{
						name: "lookup",
						description: "Look up the latest order.",
						method: "get",
						path: "/lookup",
						parameters: [],
						input_schema: { type: "object", properties: {}, additionalProperties: false },
					},
				],
			},
			{
				type: "custom",
				name: "handoff_receipt",
				description: "Get a receipt from the application.",
				input_schema: { type: "object", properties: {} },
			},
		],
	})
	const environment = await createResource("/v1/environments", productJourneyEnvironment)
	const skill = await createResource("/v1/artifacts", {
		name: "Handoff skill",
		files: [
			{
				path: "SKILL.md",
				content: `---\nname: handoff\ndescription: Build a handoff.\n---\n${skillText}\n`,
			},
		],
	})
	const inputArtifact = await createResource("/v1/artifacts", {
		name: inputArtifactName,
		files: [{ path: inputArtifactPath, content: inputArtifactText }],
	})
	const memory = await createResource("/v1/memory_stores", { name: "Handoff Notes" })
	await createResource(`/v1/memory_stores/${memory.id}/memories`, {
		path: "/facts.md",
		content: memoryText,
	})
	const uploaded = await uploadFile(
		"filename=source.txt",
		new TextEncoder().encode(productJourneyFileText),
	)
	expect(uploaded.status, await uploaded.clone().text()).toBe(201)
	const file = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await uploaded.json())
	const actions: AutomationHandoffActions = (await bind?.(agent.id, environment.id)) ?? {
		create: (body, key) => createHandoffAutomation(apiJson, body, key),
		run: async (id, key) => {
			const run = () =>
				apiJson<HandoffRun>(`/v1/automations/${id}/run`, {
					method: "POST",
					headers: { "idempotency-key": key },
				})
			const queued = await run()
			expect(queued.status, JSON.stringify(queued.body)).toBe(201)
			const retried = await run()
			expect(retried.status).toBe(queued.status)
			expect(retried.body).toEqual(queued.body)
			return queued.body
		},
		answer: async (session, body) => {
			const submitted = await apiJson(`/v1/sessions/${session}/events`, { method: "POST", body })
			expect(submitted.status).toBe(200)
		},
	}
	const id = await actions.create(
		{
			name: "Scheduled handoff report",
			agent: { type: "agent", id: agent.id, version: 1 },
			environment_id: environment.id,
			custom_tools: "wait",
			schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
			initial_events: [
				{
					type: "user.message",
					content: [{ type: "text", text: recovery?.prompt ?? productJourneyPrompt }],
				},
			],
			resources: [
				{
					type: "github_repository",
					url: `https://github.com/${productJourneyRepo}`,
					access: "read_only",
				},
				{ type: "skill", artifact_id: skill.id },
				{ type: "artifact", artifact_id: inputArtifact.id, version: 1 },
				{ type: "memory_store", memory_store_id: memory.id, access: "read_write" },
				{ type: "file", file_id: file.id, mount_path: "source.txt" },
			],
		},
		`handoff-${agent.id}`,
	)
	const automationPath = `/v1/automations/${id}`
	const savedAutomation = await pollResourceReady(automationPath)
	expect(savedAutomation).toMatchObject({
		agent: { id: agent.id, version: 1 },
		environment_id: environment.id,
		custom_tools: "wait",
	})
	const run = await actions.run(id, `handoff-run-${id}`)
	const started = await pollResourceReady<HandoffRun>(
		`${automationPath}/runs/${run.run}`,
		(row) => typeof row.session_id === "string",
	)
	expect(started).toMatchObject({ id: run.id, run: run.run, session_id: run.session_id })
	const session = started.session_id
	if (session === null) {
		throw new Error("The handoff run did not start a Session.")
	}
	const publishedSession = await pollResourceReady<typeof SessionResource.Encoded>(
		`/v1/sessions/${session}`,
	)
	expect(publishedSession).toMatchObject({
		agent: { id: agent.id, version: 1, harness: engine.harness },
		environment_id: environment.id,
	})
	expect(publishedSession.resources.find(({ type }) => type === "artifact")).toMatchObject({
		artifact_id: inputArtifact.id,
		version: 1,
	})
	const stopQuery = new URLSearchParams({ order: "desc", limit: "1" })
	stopQuery.append("types[]", "session.status_idle")
	stopQuery.append("types[]", "session.status_terminated")
	const readStop = async () => {
		const page = await apiJson<{ readonly data: ReadonlyArray<SessionEventItem> }>(
			`/v1/sessions/${session}/events?${stopQuery}`,
		)
		expect(page.status).toBe(200)
		return stopReason(page.body.data[0])
	}
	const stopped = async () => {
		const events = await listAllEvents(session)
		const terminal = events.findLast(
			({ type }) => type === "session.status_idle" || type === "session.status_terminated",
		)
		return { stop: stopReason(terminal), events }
	}
	await expect
		.poll(readStop, {
			timeout: 180_000,
			message: `Wait for handoff Session ${session}`,
		})
		.toBeDefined()
	const paused = await stopped()
	expect(paused.stop, JSON.stringify(paused.events)).toBe("requires_action")
	const pending = paused.events.find(({ type }) => type === "agent.custom_tool_use")
	if (pending?.tool_use_id === undefined) {
		throw new Error("Expected the handoff to wait for an application receipt.")
	}
	await recovery?.beforeAnswer(session)
	await actions.answer(session, {
		events: [
			{
				type: "user.custom_tool_result",
				custom_tool_use_id: pending.tool_use_id,
				content: [{ type: "text", text: customText }],
			},
		],
	})
	await expect
		.poll(
			async () => {
				const stop = await readStop()
				return stop === "requires_action" ? undefined : stop
			},
			{ timeout: 90_000 },
		)
		.toBeDefined()
	const { stop, events } = await stopped()
	expect(stop, JSON.stringify(events)).toBe("end_turn")
	expect(events.filter(({ type }) => type === "session.error")).toEqual([])
	const toolUses = events.filter(({ type }) => type === "agent.tool_use")
	expect(toolUses.filter(({ name }) => name === "codemode")).toHaveLength(2)
	expect(
		toolUses.filter(({ name, input }) => name === "write" && input?.["path"] === scriptPath),
	).toEqual([])
	const answer = events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text ?? ""
	expect(answer, JSON.stringify(events.slice(-12))).toMatch(/^Saved "Handoff report" as artifact /u)
	const artifact = /art_[0-9a-f]{32}/u.exec(answer)?.[0]
	if (artifact === undefined) {
		throw new Error(`The handoff reply did not identify its saved Artifact. ${answer}`)
	}
	const saved = await apiJson(`/v1/artifacts/${artifact}/versions/1/file?file=${artifactPath}`)
	expect(saved.status).toBe(200)
	expect(saved.body).toMatchObject({ content: artifactText, encoding: "utf8" })
	const rows = await apiJson<{ readonly data: ReadonlyArray<{ readonly data: Schema.Json }> }>(
		`/v1/artifacts/${artifact}/data/handoffs`,
	)
	expect(rows.status).toBe(200)
	expect(rows.body.data.map(({ data }) => data)).toEqual([artifactData])
	const original = await apiFetch(
		`/v1/artifacts/${inputArtifact.id}/versions/1/content?file=${inputArtifactPath}`,
	)
	expect(original.status).toBe(200)
	expect(Buffer.from(await original.arrayBuffer())).toEqual(Buffer.from(inputArtifactText))
	const outputs = await outputsAt(session, 1)
	expect(outputs).toMatchObject({ turn: 1, status: "saved", skipped: [] })
	expect(outputs.files.map(({ origin }) => origin)).toMatchObject([{ path: artifactPath, turn: 1 }])
	const [output] = outputs.files
	if (output === undefined) {
		throw new Error("The handoff did not publish the automatically captured Session File.")
	}
	expect(await fileBytes(output.id)).toEqual(Buffer.from(artifactText))
	const runs = await apiJson<{ readonly data: ReadonlyArray<HandoffRun> }>(`${automationPath}/runs`)
	expect(runs.status).toBe(200)
	expect(runs.body.data).toMatchObject([{ id: run.id, run: run.run, session_id: session }])
	await expect
		.poll(() => storedMemories(memory.id), {
			timeout: 20_000,
			message: `Read saved Memory Store ${memory.id} for Session ${session}`,
		})
		.toEqual({
			"/facts.md": memoryText,
			"/outcome.md": memoryUpdate,
		})
	expect(mcp.calls).toMatchObject([
		{ tool: "report", arguments: {} },
		{ tool: "report", arguments: { available: false } },
		{ tool: "echo", arguments: { text: echoText } },
	])
	return {
		harness: engine.harness,
		agent: agent.id,
		environment: environment.id,
		artifact,
		artifactPath,
		artifactText,
	}
}

export const verifySavedArtifactReuse = async (
	{ apiJson, apiFetch, createResource, listAllEvents }: ReturnType<typeof piSessionHelpers>,
	{ agent, environment, artifact }: Awaited<ReturnType<typeof runProductJourney>>,
) => {
	const version = await apiJson(`/v1/artifacts/${artifact}/versions`, {
		method: "POST",
		body: { version: 1, files: [{ path: artifactPath, content: revisedArtifactText }] },
	})
	expect(version).toMatchObject({ status: 201, body: { version: 2 } })

	const mount = { type: "artifact", artifact_id: artifact, version: 1 } as const
	const session = await createResource("/v1/sessions", {
		agent,
		environment_id: environment,
		resources: [mount],
		initial_events: [userMessage(artifactReusePrompt)],
	})
	const admitted = await apiJson<typeof SessionResource.Encoded>(`/v1/sessions/${session.id}`)
	expect(admitted).toMatchObject({ status: 200, body: { resources: [mount] } })

	await expect
		.poll(
			async () =>
				(await listAllEvents(session.id)).some(({ type }) => type === "session.status_idle"),
			{ timeout: 90_000, message: `Wait for Session ${session.id} to read the saved report` },
		)
		.toBe(true)
	const events = await listAllEvents(session.id)
	expect(events.filter(({ type }) => type === "session.error")).toEqual([])
	expect(events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type).toBe(
		"end_turn",
	)
	expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
		{ type: "text", text: artifactReuseReply },
	])
	const calls = events.filter(
		({ type, input }) =>
			type === "agent.tool_use" && JSON.stringify(input ?? "").includes(savedReportPath),
	)
	expect(calls.length, JSON.stringify(events)).toBe(3)
	const results = calls.map(({ tool_use_id }) =>
		events.find((event) => event.type === "agent.tool_result" && event.tool_use_id === tool_use_id),
	)
	expect(results[0]?.is_error).toBe(false)
	expect(results[2]?.is_error).toBe(false)
	expect(extractReadText(results[0]?.content?.[0]?.text ?? "")).toContain(artifactText.trimEnd())
	expect(extractReadText(results[1]?.content?.[0]?.text ?? "")).toMatch(READ_ONLY_ARTIFACT_ERROR)
	expect(extractReadText(results[2]?.content?.[0]?.text ?? "")).toContain(artifactText.trimEnd())

	for (const [number, contents] of [
		[1, artifactText],
		[2, revisedArtifactText],
	] as const) {
		const file = await apiFetch(
			`/v1/artifacts/${artifact}/versions/${number}/content?file=${artifactPath}`,
		)
		expect(file.status).toBe(200)
		expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(contents))
	}
}

export const verifyAutomationTriggers = async (
	{
		createResource,
		apiJson,
		apiFetch,
		pollResourceReady,
		uploadFile,
		listAllEvents,
		fileBytes,
		storedMemories,
	}: ReturnType<typeof piSessionHelpers>,
	baseUrl: string,
	engine: { readonly harness: AgentHarness; readonly model: string },
	{
		expect: check,
		signal,
		onTestFinished,
	}: Pick<TestContext, "expect" | "signal" | "onTestFinished">,
) => {
	type Run = typeof AutomationRunResource.Encoded
	type Automation = typeof AutomationResource.Encoded
	type Session = typeof SessionResource.Encoded
	type Agent = typeof AgentResource.Encoded

	const scheduleToken = "trigger-schedule-credential"
	const webhookToken = "trigger-webhook-credential"
	const mcp = await startFakeMcpServer([scheduleToken, webhookToken], { modern: true })
	onTestFinished(() => mcp.close())
	const createCredential = async (name: string, token: string) => {
		const vault = await createResource("/v1/vaults", { display_name: name })
		const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
			display_name: name,
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [mcp.url] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token,
			},
		})
		return { mcp_server_name: "trigger_docs", credential_id: credential.id, vault_id: vault.id }
	}
	const scheduledCredential = await createCredential("Scheduled reports", scheduleToken)
	const webhookCredential = await createCredential("Webhook reports", webhookToken)
	const credentials = ({ vault_id, ...binding }: typeof scheduledCredential) => ({
		vault_ids: [vault_id],
		mcp_server_credentials: [binding],
	})
	const agent = await createResource("/v1/agents", {
		name: "Triggered report agent",
		...engine,
		mcp_servers: [{ type: "url", name: "trigger_docs", url: mcp.url }],
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: "trigger_docs",
				default_config: { permission_policy: { type: "always_allow" } },
			},
		],
	})
	const environment = await createResource("/v1/environments", productJourneyEnvironment)
	const memory = await createResource("/v1/memory_stores", { name: "Trigger Notes" })
	const uploaded = await uploadFile(
		"filename=source.txt",
		new TextEncoder().encode(productJourneyFileText),
	)
	check(uploaded.status, await uploaded.clone().text()).toBe(201)
	const file = (await uploaded.json()) as { readonly id: string }
	const pinnedAgent = { id: agent.id, version: 1 }
	const firing = upcomingAutomationFiring()
	const automationId = await createHandoffAutomation(
		apiJson,
		{
			name: "Triggered report",
			agent: { type: "agent", ...pinnedAgent },
			environment_id: environment.id,
			...credentials(scheduledCredential),
			initial_events: [userMessage(automationTriggerPrompt)],
			resources: [
				{ type: "file", file_id: file.id, mount_path: "source.txt" },
				{ type: "memory_store", memory_store_id: memory.id, access: "read_write" },
			],
			schedule: { type: "cron", expression: automationCron(firing), timezone: "UTC" },
		},
		`triggered-report-${agent.id}`,
	)
	const path = `/v1/automations/${automationId}`
	try {
		const automation = await pollResourceReady<Automation>(path, undefined, 15_000, signal)
		check(automation.upcoming_runs_at[0]).toBe(firing.toISOString())
		const updated = await apiJson(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { harness: "pi", model: "gpt-4o" },
			signal,
		})
		check([200, 202], JSON.stringify(updated.body)).toContain(updated.status)
		const latest = await pollResourceReady<Agent>(
			`/v1/agents/${agent.id}?version=2`,
			undefined,
			15_000,
			signal,
		)
		check(latest).toMatchObject({ version: 2, harness: "pi", model: { id: "gpt-4o" } })

		const verifyRun = async (
			run: Run,
			expectedNumber: number,
			expectedPrompt: string,
			expectedCredential: typeof scheduledCredential,
		) => {
			check(run.run).toBe(expectedNumber)
			const started =
				run.session_id !== null
					? run
					: await pollResourceReady<Run>(
							`/v1/automation_runs/${run.id}`,
							(row) => typeof row.session_id === "string",
							30_000,
							signal,
						)
			if (started.session_id === null) {
				throw new Error(`Automation run ${run.id} did not start a Session.`)
			}
			const session = await pollResourceReady<Session>(
				`/v1/sessions/${started.session_id}`,
				undefined,
				15_000,
				signal,
			)
			check(session).toMatchObject({
				agent: { ...pinnedAgent, harness: engine.harness, model: { id: engine.model } },
				environment_id: environment.id,
				mcp_server_credentials: [expectedCredential],
			})
			await check
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
							?.stop_reason?.type,
					{ timeout: 120_000 },
				)
				.toBe("end_turn")
			const events = await listAllEvents(session.id)
			check(events.filter(({ type }) => type === "session.error")).toEqual([])
			check(events.find(({ type }) => type === "user.message")?.content?.[0]?.text).toBe(
				expectedPrompt,
			)
			check(
				events
					.findLast(({ type }) => type === "agent.message")
					?.content?.map(({ text }) => text)
					.join(""),
			).toBe(automationTriggerReply)
			await check
				.poll(
					async () => {
						const usage = await apiJson<{
							data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
						}>(`/v1/sessions/${session.id}/usage/requests`, { signal })
						return {
							status: usage.status,
							models:
								usage.status === 200
									? [...new Set(usage.body.data.map((receipt) => receipt.model))]
									: [],
						}
					},
					{
						timeout: 30_000,
						interval: 200,
						message: `Read the pinned ${engine.harness} model receipts for Automation run ${run.id}`,
					},
				)
				.toEqual({ status: 200, models: [engine.model] })
			check(JSON.stringify([session, events])).not.toContain(scheduleToken)
			check(JSON.stringify([session, events])).not.toContain(webhookToken)
			return session.id
		}

		const scheduled = await pollResourceReady<Run>(`${path}/runs/1`, undefined, 120_000, signal)
		check(scheduled.trigger).toEqual({ type: "schedule", scheduled_at: firing.toISOString() })
		const scheduledSession = await verifyRun(
			scheduled,
			1,
			automationTriggerPrompt,
			scheduledCredential,
		)
		check(await storedMemories(memory.id)).toEqual({ "/scheduled.md": automationScheduleNote })
		const calls = () => mcp.calls.map(({ tool, arguments: args, token }) => ({ tool, args, token }))
		const scheduledCall = {
			tool: "echo",
			args: { text: automationScheduleEcho },
			token: scheduleToken,
		}
		check(calls()).toEqual([scheduledCall])
		const edit = await apiJson(path, {
			method: "POST",
			body: {
				revision: automation.revision,
				...credentials(webhookCredential),
				initial_events: [userMessage(automationWebhookPrompt)],
			},
			signal,
		})
		check([200, 202], JSON.stringify(edit.body)).toContain(edit.status)
		const edited = await pollResourceReady<Automation>(
			path,
			(saved) => saved.revision > automation.revision,
			15_000,
			signal,
		)
		check(edited).toMatchObject({ agent: pinnedAgent, ...credentials(webhookCredential) })

		const webhook = await createResource<{
			readonly id: string
			readonly path: string
			readonly signing_secret: string
		}>("/v1/inbound_bindings", { type: "webhook", automation_id: automationId })
		try {
			const body = '{ "event": "report" }\n'
			const headers = {
				"content-type": "application/json",
				...signedWebhookHeaders(
					webhook.signing_secret,
					"triggered-report",
					Math.floor(Date.now() / 1000),
					body,
				),
			}
			const post = () => fetch(baseUrl + webhook.path, { method: "POST", body, headers, signal })
			const [accepted, duplicate] = await Promise.all([post(), post()])
			check(accepted.status, await accepted.clone().text()).toBe(200)
			check(duplicate.status, await duplicate.clone().text()).toBe(200)
			const delivery = (await accepted.json()) as {
				readonly run_id: string
				readonly session_id: string
			}
			check(await duplicate.json()).toEqual(delivery)
			const inbound = await pollResourceReady<Run>(
				`/v1/automation_runs/${delivery.run_id}`,
				undefined,
				30_000,
				signal,
			)
			check(inbound.session_id).toBe(delivery.session_id)
			check(await verifyRun(inbound, 2, automationWebhookPrompt, webhookCredential)).not.toBe(
				scheduledSession,
			)
			check(calls()).toEqual([
				scheduledCall,
				{ tool: "echo", args: { text: automationWebhookEcho }, token: webhookToken },
			])
			check(await storedMemories(memory.id)).toEqual({
				"/scheduled.md": automationScheduleNote,
				"/webhook.md": automationWebhookNote,
			})
			check((await apiJson(`/v1/sessions/${scheduledSession}`)).body).toMatchObject({
				agent: { ...pinnedAgent, harness: engine.harness },
				mcp_server_credentials: [scheduledCredential],
			})
			const runs = await apiJson<{ readonly data: ReadonlyArray<Run> }>(`${path}/runs`)
			check(runs.status).toBe(200)
			check(runs.body.data.map(({ id }) => id).sort()).toEqual([scheduled.id, inbound.id].sort())
			check(await fileBytes(file.id)).toEqual(Buffer.from(productJourneyFileText))
		} finally {
			check(
				(await apiFetch(`/v1/inbound_bindings/${webhook.id}`, { method: "DELETE" })).status,
			).toBe(200)
		}
	} finally {
		const latest = await pollResourceReady<Automation>(path)
		const archived = await apiFetch(`${path}/archive?revision=${latest.revision}`, {
			method: "POST",
		})
		check([200, 202]).toContain(archived.status)
	}
}
