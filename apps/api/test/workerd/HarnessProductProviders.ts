import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { orderApprovalCases } from "./OpenApiApprovalJourney.ts"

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
