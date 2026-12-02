import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { verifyAutomationTriggers } from "./HarnessAutomationTriggerJourney.ts"
import {
	productJourneyRepo,
	productJourneyRepoText,
	productModels,
	productPrompt,
	runProductJourney,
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
import { startAlchemyDev } from "./WorkerdStack.ts"

// The Automation journeys on every harness, split from Harnesses.workerd.ts so each file fits
// one CI runner's time budget.
let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>>
let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const startedStages = new Set<string>()

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

beforeAll(async () => {
	openAI = await startFakeOpenAIResponsesServer(
		(request) =>
			productOpenAIAnswer(request) ?? {
				kind: "http_error",
				status: 400,
				message: "Unknown scripted request.",
			},
	)
	github = await startFakeGitHubServer([
		{ name: productJourneyRepo, files: { "notes.txt": productJourneyRepoText } },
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

it.for(AGENT_HARNESSES)(
	"completes the same Automation handoff using %s",
	{ tags: ["acceptance", "harness-automation-handoff"], timeout: 300_000 },
	async (harness, { task }) => {
		Object.assign(task.meta, { contractClause: harness })
		const mcp = await startFakeMcpServer(null, { modern: true })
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
			context,
		)
	},
)
