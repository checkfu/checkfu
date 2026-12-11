import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { conversationName } from "@checkfu/harnesses/session-protocol"
import { toolUseEventId } from "@checkfu/domain/Session/Session.id"
import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { accumulateSessionEvent, Checkfu } from "@checkfu/sdk"
import type { JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk"
import type { SendSessionEventsResponse } from "@checkfu/sdk/Api"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type {
	CustomHarnessRequest,
	CustomHarnessResponse,
	CustomHarnessStreamFrame,
} from "@checkfu/sdk/CustomHarness"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import type { ModelRequestUsage, SessionUsage } from "@checkfu/sdk/ModelUsageLedger"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { mcpSampleCaption, mcpSamplePng, startFakeMcpServer } from "./FakeMcpServer.ts"
import { codexToolOutputs, startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import {
	codexMemoryAnswer,
	memorySeedCall,
	memoryUpdatePrompt,
	verifyMemoryContinuity,
} from "./HarnessMemoryJourney.ts"
import {
	adaptAnthropicToolCall,
	adaptOpenAIToolCall,
	aliasOf,
	decodeProductResults,
	isToolResult,
	modelResultText,
	modelToolName,
	offersTool,
	productCustomAnswer,
	productModelAnswer,
	productOpenAIAnswer,
	productVendorAnswer,
	readVendorRequest,
	vendorDiscovery,
	vendorOffers,
	vendorToolAnswer,
} from "./HarnessProductMessages.ts"
import {
	approvedBuiltinPrompt,
	artifactPath,
	artifactText,
	productPrompt,
	productJourneyRepo,
	productJourneyRepoText,
	productModels,
	runProductJourney,
	startHandoffMcpServer,
} from "./HarnessProductJourney.ts"
import {
	restartedApprovalCall,
	restartedApprovalPrompt,
	restartedApprovalTool,
	startScriptedCustomHarnessServer,
} from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { localObjectFile } from "./StageCleanup.ts"
import {
	hasInlineImageCaption,
	richMcpFile,
	richMcpPrompt,
	richMcpReply,
	richMcpStep,
} from "./RichMcpToolJourney.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import {
	stageAlchemyDirectory,
	startAlchemyDev,
	stripAnsi,
	TEST_API_KEY,
	TEST_CUSTOM_PROVIDER_ID,
	TEST_OPENAI_KEY,
	TEST_OPENROUTER_KEY,
	userMessage,
} from "./WorkerdStack.ts"

let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>>
let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let redirectTarget: Awaited<ReturnType<typeof startScriptedMessagesServer>>
let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let handoffClients: Awaited<ReturnType<typeof installCodingClients>> | undefined

const previewPrompt = "Show a gated live reply."
const customToolBudgetPrompt = "Use the full turn tool budget for these numbered checks."
const customToolBudgetReply = "Every numbered check succeeded."
const previewFirst = "The first part. "
const previewLast = "The rest follows."
const previewReply = previewFirst + previewLast
const codexCommentary = "I will respond after checking."
const codexProvisionalText = "I have one detail to check."
const previewPausePrompt = "Ask for an approval with a tentative preamble."
const previewPreamble = "I need your confirmation."
const previewReceipt = "Owner confirmed."
const previewTool = "approve_preview"
const interruptedWireTool = "record_restart_receipt"
const interruptedWirePrompt = "Record the durable restart receipt."
const interruptedWireReceipt = "receipt-held-through-invalid-provider-frame"
const interruptedWireNext = "Start a fresh turn after the invalid provider frame."
const interruptedWireReply = "The Session accepted the next turn."
const repliesOnlyPrompt = "Verify the replies-only Session"
const repliesOnlyReply = "Replies-only Session verified."
const webSearchLimitedPrompt = "Check WebSearch availability under limited networking."
const webSearchUnrestrictedPrompt = "Check WebSearch availability under unrestricted networking."
const codexHttp500Prompt = "Trigger a single Codex HTTP 500 provider fault."
const codexTruncatedStreamPrompt = "Trigger a single Codex truncated stream fault."
const codexFaultFollowUpPrompt = "Confirm Codex recovers on the follow-up turn."
const codexFaultFollowUpReply = "Codex recovered cleanly on the follow-up turn."
const connectorSearchPrompt = "Read the connector catalog without invoking its tools."
const connectorSearchReply = "Read the connector catalog."
const connectorEcho = "mcp__reading__echo"
const connectorSources = ["reading", "empty", "offline"] as const
const openCodeOwnerImagePrompt = "Ask the owner for an image result."
const openCodeOwnerImageTool = "request_owner_image"
const openCodeOwnerImageCall = "toolu_opencode_owner_image"
const openCodeOwnerImageReply = "OpenCode received the owner image."
const antigravityVisionModel = "openrouter/anthropic/claude-sonnet-5.5"
const antigravityFirstImagePrompt = "Inspect the PNG on Antigravity Session creation."
const antigravityNextImagePrompt =
	"Inspect the same PNG on Antigravity using its Checkfu file reference."
const antigravityImageReasoning = "Inspecting the uploaded PNG for Antigravity."
const antigravityImageReply = "Antigravity inspected the PNG."
const antigravityOwnerImagePrompt = "Ask the owner for an Antigravity reference image."
const antigravityOwnerImageTool = "request_antigravity_owner_image"
const antigravityOwnerImageCall = "call_antigravity_owner_image"
const antigravityOwnerImageReply = "Antigravity received the owner image."
const connectorSearchId = (step: number) => `toolu_connector_search_${step}`
const connectorResult = (body: string, id: string) =>
	decodeProductResults(body)
		.messages.flatMap(({ content }) =>
			typeof content === "string" ? [] : content.filter(isToolResult),
		)
		.find(({ tool_use_id }) => tool_use_id === id)?.content
const connectorNamespaces = {
	tool: "codemode",
	input: {
		code: `const described = []
for (const name of ${JSON.stringify(connectorSources)}) {
	described.push({ name, description: (await describeNamespace(name))?.description ?? null })
}
return JSON.stringify(described)`,
	},
}
const piConnectorSearchSteps = (searches: boolean) => [
	...(searches
		? [
				{ tool: "tool_search", input: { query: "echo" } },
				{ tool: "tool_search", input: { query: "leak" } },
			]
		: []),
	connectorNamespaces,
]
const connectorScriptSearch = [
	{
		tool: "codemode",
		input: {
			code: `return JSON.stringify({ found: searchTools(${JSON.stringify(connectorEcho)}).map(({ name }) => name), all: ALL_TOOLS.map(({ name }) => name) })`,
		},
	},
]
const exactConnectorPrompt = "Review paged records and create the selected delivery issue."
const exactConnectorReply = "The approved delivery issue was created."
const exactConnectorTitle = "Check the delivery record"
const exactConnectorName = "mcp__dispatch__create_issue"
const exactConnectorInput = {
	type: "object" as const,
	properties: { title: { type: "string", minLength: 3 } },
	required: ["title"],
	additionalProperties: false,
}
const piExactConnectorSteps = [
	{ tool: "tool_search", input: { query: "delivery issue", limit: 1 } },
	{ tool: "tool_search", input: { query: "leak" } },
	{ tool: exactConnectorName, input: { title: exactConnectorTitle } },
]
const scriptExactConnectorSteps = [
	{
		tool: "codemode",
		input: { code: `return searchTools("delivery issue").map(({ name }) => name).join(" ")` },
	},
	{ tool: "codemode", input: { code: `return JSON.stringify(searchTools("leak"))` } },
	{
		tool: "codemode",
		input: { code: `return await describeTool(${JSON.stringify(exactConnectorName)})` },
	},
	{
		tool: "mcp__call_tool",
		input: { name: exactConnectorName, arguments: { title: exactConnectorTitle } },
	},
]
const exactConnectorId = (step: number) => `toolu_exact_connector_${step}`
let previewRelease = Promise.resolve()
const heldPreview = () => ({
	text: previewReply,
	holdAfter: { splitAt: previewFirst.length, release: previewRelease },
})

const switchSeed = "SESSION_SWITCH_SEED"
const switchSeedReply = "SESSION_SWITCH_PUBLISHED_REPLY"
const switchAgentSystem = "Follow the pinned Agent instructions for Session continuity."
const switchSessionSystem = "Use the Session context marker winter-orchid."
const fragmentedReplyPrompt = "Compose the fragmented reply."
const fragmentFollowup = "Read the earlier fragmented reply."
const fragmentBlocks = [{ text: "hel" }, { text: "lo\nworld" }]
const switchRecall = "Recall the published Session after switching to "
const switchRecallReply = "Verified prior user and assistant messages."
const switchFile = "/mnt/session/outputs/runtime-selection.txt"
const switchFileText = "Saved by the original runtime.\n"
const switchWrite = "toolu_switch_write"
const switchGate = "confirm_handoff"
const switchGateCall = "toolu_confirm_handoff"
const switchGateAnswer = "Use the original workspace."

const publishedInput = "PUBLISHED_HISTORY_MARKER"
const abandonedInput = "ABANDONED_HISTORY_MARKER"
const followUpInput = "VERIFY_HISTORY_MARKER"
const crashInput = "HOLD_REQUEST_ACROSS_RESTART"
const afterCrashInput = "VERIFY_REQUEST_AFTER_RESTART"
const publishedTool = "toolu_published_history"
const abandonedTool = "toolu_abandoned_history"
const abandonedPath = "/workspace/abandoned-history-trace.txt"
let openCodeRequestClosed = false
const compactSeed = "Keep the vault code violet for this conversation."
const compactPrompt = "Recover the vault code from the earlier conversation."
const compactReply = "The vault code is violet."
const compactSummary = "## Objective\nRetain the vault code violet."
const compactTool = "toolu_opencode_compaction_write"
const compactOutput = "recovered-label.txt"
const compactBytes = "violet\n"
const failedAccountingPrompt = "Write a file before a provider failure."
const failedAccountingTool = "toolu_failed_accounting_write"
let compactDispatches = 0
const catalogBefore = "Try the catalog before MCP is ready."
const catalogAfter = "Use the newly available MCP tool."
const refreshedTool = "mcp__rising__echo"
const refreshedCall = "toolu_refreshed_echo"
const catalogSystem = "Keep the catalog marker in system context."
const cappedPrompt = "Complete the output-limited turn."
const queuedAfterCap = "Continue after the output limit."
const cappedReply = "Partial reply."
const capFollowUp = "Completed the queued turn."
let cappedReplyReady = Promise.resolve()
const refusedPrompt = "Test the provider's terminal refusal."
const longRefusedPrompt = "Test a terminal refusal with a long explanation."
const beforeRefusalPrompt = "Remember the earlier accepted launch marker."
const beforeRefusalReply = "The earlier launch marker is willow."
const parkedAfterRefusal = "Keep this queued after the provider refusal."
const resumeAfterRefusal = "Start a new turn after the provider refusal."
const publicRefusal = "The provider declined this fictional request."
const longRefusalPrefix = publicRefusal.padEnd(MAX_MESSAGE_TEXT_LENGTH, ".")
const fallbackRefusal = "The model refused to complete the request."
const refusalFollowUp = "Completed the new turn and its queued message."
const replayedRefusal = "The follow-up incorrectly repeated the refused input."
let refusalReady = Promise.resolve()
const usageInterruptPrompt = "Hold this reply until I cancel it."
const routedDeepSeekModel = "deepseek/deepseek-v4.1-flash"
const routedDeepSeekPrompt = "Remember the routed DeepSeek sample."
const routedDeepSeekFollowUp = "Recall the routed DeepSeek sample."
const customManagedModel = "checkfu/openai/gpt-4o-mini"
const customModelTool = "checkfu_generate_text"
const customModelTurn = "Use the selected model to draft two title options."
const customModelFirstPrompt = "Draft a title for the rail timetable."
const customModelSecondPrompt = "Draft a different title for the rail timetable."
const customModelBadPrompt = "Never dispatch this invalid request."
const customModelTitles = ["Trains at a Glance", "The Weekday Rail Guide"] as const
const customModelCrashTurn = "Hold the custom generation through a Worker crash."
const customModelCrashPrompt = "Hold this provider call for a Worker crash."
const customOutcomeCases = [
	{
		outcome: "length",
		prompt: "Keep the partial BYOH output.",
		reply: { text: "The available BYOH output.", truncated: true as const },
		stop: "end_turn",
	},
	{
		outcome: "refusal",
		prompt: "Keep the BYOH provider refusal.",
		reply: { text: "The provider refused this BYOH request.", stop_reason: "refusal" as const },
		stop: "refusal",
	},
] as const
const customOutcomeQueued = "Follow up on the BYOH outcome."
const customOutcomeReply = "The BYOH follow-up finished."
let customOutcomeRelease = Promise.resolve()
const deepSeekReceiptCrashPrompt = "Hold this DeepSeek request across a Worker crash."
const deepSeekReceiptFollowUp = "Complete the DeepSeek request after the crash."
const usageInterruptPartial = "The first tokens arrived. "
const usageFollowUpPrompt = "Finish the next task."
let usageInterruptRelease = Promise.resolve()
let usageRequestClosed = false
const usagePresenceCases = [
	{
		prompt: "Return an answer without token counts.",
		frames: { start: {}, delta: {} },
		usage: null,
	},
	{
		prompt: "Report only the input tokens.",
		frames: { start: { input_tokens: 19, output_tokens: 0 }, delta: {} },
		usage: null,
	},
	{
		prompt: "Report both token counts as zero.",
		frames: { start: { input_tokens: 0 }, delta: { output_tokens: 0 } },
		usage: { input_tokens: 0, output_tokens: 0 },
	},
] as const
const modelRequest = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ system: Schema.Unknown, messages: Schema.Unknown })),
)
const expectSwitchSystem = (
	harness: string,
	system: string,
	wire: unknown,
	agentSystem = system,
) => {
	expect(agentSystem, `${harness} pinned Agent instructions`).toContain(switchAgentSystem)
	expect(system, `${harness} Session system context`).toContain(switchSessionSystem)
	expect(
		JSON.stringify(wire).split(switchSessionSystem),
		`${harness} dedicated system context occurs exactly once on the wire`,
	).toHaveLength(2)
}
const expectCatalogSystem = (body: string) => {
	const request = modelRequest(body)
	expect(JSON.stringify(request.system).split(catalogSystem)).toHaveLength(2)
	expect(JSON.stringify(request.messages)).not.toContain(catalogSystem)
}

const nativeHistory = {
	seed: "Remember that the release marker is juniper.",
	reply: "I will remember juniper.",
	second: "Remember that the next marker is cedar.",
	secondReply: "I will remember cedar.",
	interrupt: "Wait with interrupted marker 42.",
	recall: "Previous Checkfu messages: What was the release marker?",
	preserved: "The release marker was juniper.",
}
const historyTool = {
	id: "toolu_native_recall",
	path: "/mnt/session/outputs/native-recall.txt",
	text: "Juniper.\n",
}
const textPart = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }))
const nativePlainMessages = (body: string) =>
	decodeProductResults(body).messages.flatMap(({ role, content }) =>
		typeof content === "string"
			? [{ role, content }]
			: content.flatMap((part) => (textPart(part) ? [{ role, content: part.text }] : [])),
	)
let claudeReleased = false
let vendorRequestClosed = false

const scriptedOpenAIAnswer = (request: RecordedOpenAIRequest): FakeOpenAIAction => {
	const scripted = request.userTexts.includes(exactConnectorPrompt)
		? { steps: piExactConnectorSteps, id: exactConnectorId, reply: exactConnectorReply }
		: request.userTexts.some((text) => text.includes(connectorSearchPrompt))
			? {
					steps: piConnectorSearchSteps(request.toolNames.includes("tool_search")),
					id: connectorSearchId,
					reply: connectorSearchReply,
				}
			: undefined
	if (scripted !== undefined) {
		const step = request.toolOutputs.length
		const control = scripted.steps[step]
		if (control === undefined) {
			return { kind: "reply", text: scripted.reply }
		}
		return request.toolNames.includes(control.tool)
			? {
					kind: "tool_call",
					name: control.tool,
					callId: scripted.id(step),
					arguments: control.input,
				}
			: { kind: "reply", text: `${control.tool} was absent.` }
	}
	if (request.lastUserText === refusedPrompt || request.lastUserText === longRefusedPrompt) {
		return {
			kind: "reply",
			text:
				request.lastUserText === longRefusedPrompt
					? longRefusalPrefix + " Extra text."
					: publicRefusal,
			refusal: true,
			holdAfter: { splitAt: 7, release: refusalReady },
		}
	}
	if (request.lastUserText.includes(resumeAfterRefusal)) {
		return {
			kind: "reply",
			text: request.userTexts.some((text) => text === refusedPrompt || text === longRefusedPrompt)
				? replayedRefusal
				: refusalFollowUp,
		}
	}
	if (request.lastUserText === beforeRefusalPrompt) {
		return { kind: "reply", text: beforeRefusalReply }
	}
	if (request.lastUserText === codexHttp500Prompt) {
		return { kind: "http_error", status: 500, message: "Controlled provider failure." }
	}
	if (request.lastUserText === codexTruncatedStreamPrompt) {
		return { kind: "hold", release: Promise.resolve(null) }
	}
	if (request.lastUserText === codexFaultFollowUpPrompt) {
		return { kind: "reply", text: codexFaultFollowUpReply }
	}
	if (request.lastUserText === cappedPrompt) {
		return {
			kind: "reply",
			text: cappedReply,
			incomplete: "max_output_tokens",
			holdAfter: { splitAt: 7, release: cappedReplyReady },
		}
	}
	if (request.lastUserText === queuedAfterCap) {
		return { kind: "reply", text: capFollowUp }
	}
	if (request.userTexts.some((text) => text.startsWith(repliesOnlyPrompt))) {
		return { kind: "reply", text: repliesOnlyReply }
	}
	if (request.lastUserText === customModelCrashPrompt) {
		return { kind: "hold" }
	}
	if (
		request.lastUserText === customModelFirstPrompt ||
		request.lastUserText === customModelSecondPrompt
	) {
		return {
			kind: "reply",
			text: customModelTitles[request.lastUserText === customModelFirstPrompt ? 0 : 1],
			inputTokens: 40,
			outputTokens: 20,
		}
	}
	if (request.lastUserText === previewPrompt) {
		return {
			kind: "reply",
			...heldPreview(),
			...(request.model === productModels.codex
				? {
						messages: [
							{ phase: "commentary", text: codexCommentary },
							{ text: codexProvisionalText },
							{ phase: "final_answer", text: previewReply },
						],
					}
				: {}),
		}
	}
	if (request.lastUserText === fragmentedReplyPrompt) {
		return { kind: "reply", text: "hello\nworld", messages: fragmentBlocks }
	}
	if (request.lastUserText.startsWith(switchRecall)) {
		return {
			kind: "reply",
			text:
				request.userTexts.filter((text) => text === switchSeed).length === 1 &&
				request.assistantTexts.filter((text) => text === switchSeedReply).length === 1
					? switchRecallReply
					: "Published messages missing or repeated.",
		}
	}
	const codex = request.model === "gpt-5.4"
	if (codex && request.userTexts.includes(memoryUpdatePrompt)) {
		return codexMemoryAnswer(request)
	}
	if (request.userTexts.includes(richMcpPrompt)) {
		if (!codex && request.toolOutputs.length === 0) {
			return { kind: "tool_call", name: "tool_search", arguments: { query: "image" } }
		}
		const outputs = codex ? codexToolOutputs(request) : codexToolOutputs(request).slice(1)
		const step = richMcpStep((_id, index) => {
			const text = outputs[index]
			return text === undefined ? undefined : { text, isError: text.startsWith("Tool error:") }
		})
		if ("text" in step) {
			return { kind: "reply", text: step.text }
		}
		const adapted = adaptOpenAIToolCall(request, step.tool, step.input, codex, codex)
		return {
			kind: "tool_call",
			name:
				adapted?.tool ??
				(codex
					? (request.toolNames.find((name) => aliasOf(name) === step.tool) ?? step.tool)
					: step.tool),
			callId: step.id,
			arguments: adapted?.input ?? step.input,
		}
	}
	if (codex) {
		switch (request.lastUserText) {
			case nativeHistory.seed:
				return { kind: "reply", text: nativeHistory.reply }
			case nativeHistory.second:
				return { kind: "reply", text: nativeHistory.secondReply }
			case nativeHistory.interrupt:
				return { kind: "hold" }
			case nativeHistory.recall:
				return {
					kind: "reply",
					text:
						request.userTexts.includes(nativeHistory.seed) &&
						request.assistantTexts.includes(nativeHistory.reply) &&
						!request.userTexts.includes(nativeHistory.interrupt)
							? nativeHistory.preserved
							: "The preserved messages were missing.",
				}
		}
	}
	const product = productOpenAIAnswer(request)
	if (product !== undefined) {
		return product
	}
	const call = codex
		? durableToolScript((prompt) => request.userTexts.includes(prompt))
		: restartedApprovalCases.find(({ prompt }) => request.userTexts.includes(prompt))
	if (call !== undefined) {
		const tool = request.toolNames.find((name) => (codex ? aliasOf(name) : name) === call.tool)
		if (tool === undefined && !codex && request.toolNames.includes("tool_search")) {
			return {
				kind: "tool_call",
				name: "tool_search",
				arguments: { query: call.tool.split("__").at(-1) ?? call.tool },
			}
		}
		if (tool !== undefined) {
			const outputs = codex ? codexToolOutputs(request) : request.toolOutputs.slice(1)
			const result = outputs.at(-1)
			return result === undefined
				? { kind: "tool_call", name: tool, callId: call.id, arguments: call.input }
				: { kind: "reply", text: call.reply(result) }
		}
	}
	return { kind: "http_error", status: 400, message: "Unknown scripted request." }
}

// Longer than the external custom protocol permits, within the managed MCP limit.
const restartedApprovalInput = (harness: string) =>
	harness === "codex" || harness === "claude-code"
		? `${"x".repeat(10_000)}:${harness}:tail`
		: harness

const lostReplyHarnesses = ["pi", "deepseek"] as const
const lostReplyPrompt = (harness: (typeof lostReplyHarnesses)[number]) =>
	`Create a delivery issue after confirmation using ${harness}.`
const lostReplyCases = lostReplyHarnesses.map((harness) => ({
	prompt: lostReplyPrompt(harness),
	tool: "mcp__dispatch__create_issue",
	id: "toolu_issue_reply_loss",
	input: { title: harness === "pi" ? "Recheck today's delivery" : "Recheck tomorrow's delivery" },
	reply: (answer: string) =>
		answer.includes("Check the provider before retrying.")
			? "I will check whether the issue was created."
			: "Tool response received.",
}))

const echoApprovals = AGENT_HARNESSES.filter((harness) => harness !== "custom").map((harness) => {
	const text = restartedApprovalInput(harness)
	return {
		prompt: restartedApprovalPrompt(harness),
		tool: restartedApprovalTool,
		id: restartedApprovalCall,
		input: { text },
		reply: (answer: string) => {
			if (/archived or deleted|authorization has changed/u.test(answer)) {
				return "Connection unavailable."
			}
			return answer.includes(`echo:${text}`)
				? `Approved echo:${harness}`
				: "Incomplete tool result."
		},
	}
})

const restartedApprovalCases = [...echoApprovals, ...lostReplyCases]

const orderPrompt = "Fetch test order 42."
const approvalPrompt = "Ask before loading the order."
const durableToolCases = [
	memorySeedCall,
	...restartedApprovalCases,
	{
		prompt: orderPrompt,
		tool: "lookup_order",
		id: "toolu_lookup_order",
		input: { order: "42" },
		reply: (answer: string) =>
			answer.includes("shipped on Tuesday")
				? "Order result: shipped on Tuesday"
				: "Unexpected order result.",
	},
	{
		prompt: approvalPrompt,
		tool: "mcp__orders__lookup",
		id: "toolu_approve_order",
		input: {},
		reply: (answer: string) =>
			answer.includes("Restricted by the owner.") ? "Order lookup denied." : "Unexpected decision.",
	},
] satisfies ReadonlyArray<{
	readonly prompt: string
	readonly tool: string
	readonly id: string
	readonly input: Schema.JsonObject
	readonly reply: (answer: string) => string
}>

const durableToolScript = (includes: (prompt: string) => boolean) =>
	durableToolCases.find(({ prompt }) => includes(prompt))

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

const modelReceipts = async (session: string) => {
	const { apiJson } = helpers()
	let receipts: ReadonlyArray<typeof ModelRequestUsage.Encoded> = []
	await expect
		.poll(
			async () => {
				const usage = await apiJson<{ readonly requests_started: number }>(
					`/v1/sessions/${session}/usage`,
				)
				const list = await apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
				}>(`/v1/sessions/${session}/usage/requests`)
				expect(usage.status).toBe(200)
				expect(list.status).toBe(200)
				receipts = list.body.data
				return receipts.length >= usage.body.requests_started
			},
			{ timeout: 15_000, message: `Wait for the usage history of Session ${session}` },
		)
		.toBe(true)
	return [...receipts].sort((a, b) => a.sequence - b.sequence)
}

const WORKSPACE_WRITE_TOOL_NAMES = new Set([
	"write",
	"Write",
	"CreateFile",
	"WriteFile",
	"write_to_file",
	"write_file",
])

const isJsonObject = Schema.is(Schema.JsonObject)

const matchesWorkspaceWriteInput = (input: unknown, path: string): boolean => {
	if (!isJsonObject(input)) {
		return false
	}
	return (
		input["path"] === path ||
		input["file_path"] === path ||
		input["filePath"] === path ||
		input["TargetFile"] === path
	)
}

const expectWorkspaceWrite = async (sessionId: string, turn: number, path: string) => {
	const candidateIds = new Set([
		toolUseEventId(sessionId, `tu_${turn}_1`),
		toolUseEventId(sessionId, `tu_${turn}_100001`),
	])
	const events = await helpers().listAllEvents(sessionId)
	const use = events.find(
		(event) =>
			event.type === "agent.tool_use" &&
			event.tool_use_id !== undefined &&
			candidateIds.has(event.tool_use_id) &&
			event.name !== undefined &&
			WORKSPACE_WRITE_TOOL_NAMES.has(event.name) &&
			matchesWorkspaceWriteInput(event.input, path),
	)
	if (use?.tool_use_id === undefined) {
		throw new Error(
			`Expected workspace write tool_use for ${path} on turn ${turn}: ${JSON.stringify(events)}`,
		)
	}
	const id = use.tool_use_id
	const write = events.filter(({ tool_use_id }) => tool_use_id === id)
	expect(write).toMatchObject([
		{ type: "agent.tool_use", tool_use_id: id },
		{ type: "agent.tool_result", tool_use_id: id, is_error: false },
	])
	return id
}

const startedStages = new Set<string>()

const startHarnesses = async (stage?: string) => {
	const started = await startAlchemyDev(openAI.baseUrl, github.baseUrl, stage, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
	})
	startedStages.add(started.stage)
	return started
}

const artifactDataScript = (request: CustomHarnessRequest): CustomHarnessResponse | undefined => {
	const seed = "Seed workspace data."
	const append = /^Append workspace data (same|different|keyed)\.$/u.exec(request.input)
	if (request.input !== seed && append === null) {
		return undefined
	}
	const results = request.tool_results
	const last = results.at(-1)
	if (last?.is_error || (request.input === seed ? results.length === 2 : results.length === 1)) {
		return { version: 1, type: "reply", text: last?.text ?? "" }
	}
	if (request.input !== seed) {
		const row = append?.[1]
		return {
			version: 1,
			type: "tool_call",
			id: "append",
			name: "artifact_data",
			arguments: {
				name: "Workspace data",
				collection: "rows",
				operation: "add",
				data: row ?? "",
				...(row === "keyed" ? { key: "same-explicit-append" } : {}),
			},
		}
	}
	return results.length === 0
		? {
				version: 1,
				type: "tool_call",
				id: "write",
				name: "write",
				arguments: { path: "/mnt/session/outputs/identity.txt", content: "workspace data\n" },
			}
		: {
				version: 1,
				type: "tool_call",
				id: "save",
				name: "save_artifact",
				arguments: { name: "Workspace data", directory: "/mnt/session/outputs" },
			}
}

beforeAll(async () => {
	openAI = await startFakeOpenAIResponsesServer(scriptedOpenAIAnswer)
	github = await startFakeGitHubServer([
		{
			name: productJourneyRepo,
			files: { "notes.txt": productJourneyRepoText },
		},
	])
	redirectTarget = await startScriptedMessagesServer(() => ({ text: "Unexpected redirect." }))
	provider = await startScriptedMessagesServer(async ({ body, model, path }) => {
		const scripted = body.includes(exactConnectorPrompt)
			? { steps: scriptExactConnectorSteps, id: exactConnectorId, reply: exactConnectorReply }
			: body.includes(connectorSearchPrompt)
				? { steps: connectorScriptSearch, id: connectorSearchId, reply: connectorSearchReply }
				: undefined
		if (scripted !== undefined) {
			for (const [step, control] of scripted.steps.entries()) {
				const id = scripted.id(step)
				if (connectorResult(body, id) === undefined) {
					return offersTool(body, control.tool)
						? { tool: control.tool, id, input: control.input }
						: { text: `${control.tool} was absent.` }
				}
			}
			return { text: scripted.reply }
		}
		if (body.includes(resumeAfterRefusal)) {
			return { text: body.includes(refusedPrompt) ? replayedRefusal : refusalFollowUp }
		}
		if (body.includes(refusedPrompt) && !body.includes(parkedAfterRefusal)) {
			return { text: "", stop: "refusal", holdAfter: { splitAt: 0, release: refusalReady } }
		}
		if (body.includes(beforeRefusalPrompt)) {
			return { text: beforeRefusalReply }
		}
		if (body.includes(queuedAfterCap)) {
			return { text: capFollowUp }
		}
		if (body.includes(cappedPrompt)) {
			return {
				text: cappedReply,
				stop: "max_tokens",
				holdAfter: { splitAt: 7, release: cappedReplyReady },
			}
		}
		if (body.includes(repliesOnlyPrompt)) {
			return { text: repliesOnlyReply }
		}
		if (body.includes(webSearchLimitedPrompt) || body.includes(webSearchUnrestrictedPrompt)) {
			const parsed = JSON.parse(body) as {
				readonly tools?: ReadonlyArray<{ readonly name?: string; readonly type?: string }>
				readonly messages?: ReadonlyArray<{ readonly content?: unknown }>
			}
			const hasWebSearch = (parsed.tools ?? []).some(
				(tool) =>
					tool.name === "WebSearch" ||
					(typeof tool.type === "string" && tool.type.startsWith("web_search_")),
			)
			const hasToolSearch = (parsed.tools ?? []).some((tool) => tool.name === "ToolSearch")
			const deferredWebSearch = (parsed.messages ?? []).some((message) => {
				const serialized =
					typeof message.content === "string"
						? message.content
						: JSON.stringify(message.content ?? "")
				return /(?:^|\\n|\n)WebSearch(?:$|\\n|\n)/u.test(serialized)
			})
			if (body.includes(webSearchLimitedPrompt)) {
				return { text: `limited:hasWebSearch=${String(hasWebSearch || deferredWebSearch)}` }
			}
			if (!hasWebSearch && hasToolSearch && !body.includes("toolu_load_web_search")) {
				return {
					id: "toolu_load_web_search",
					tool: "ToolSearch",
					input: { query: "select:WebSearch" },
				}
			}
			return {
				text: `unrestricted:hasWebSearch=${String(hasWebSearch)}`,
				usageFrames: {
					start: {
						input_tokens: 19,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
					delta: {
						input_tokens: 19,
						output_tokens: 7,
						server_tool_use: { web_search_requests: 2 },
					},
				},
			}
		}
		if (path?.endsWith("/chat/completions")) {
			const request = readVendorRequest(body)
			if (request === undefined) {
				return { text: "Checkfu vendor harness fixture." }
			}
			const { task, history, completed_tool_calls: results } = request.prompt
			switch (task) {
				case nativeHistory.seed:
					return { text: nativeHistory.reply }
				case nativeHistory.interrupt:
					return {
						held: () => {
							vendorRequestClosed = true
						},
					}
				case nativeHistory.recall:
					return {
						text:
							history.some(({ role, text }) => role === "user" && text === nativeHistory.seed) &&
							history.some(
								({ role, text }) => role === "assistant" && text === nativeHistory.reply,
							) &&
							!history.some(({ text }) => text === nativeHistory.interrupt)
								? nativeHistory.preserved
								: "The preserved messages were missing.",
					}
			}
			if (task === interruptedWirePrompt) {
				if (
					results.some(({ result }) => result === interruptedWireReceipt) ||
					[...request.liveById.values()].some((result) => result === interruptedWireReceipt)
				) {
					return {
						tool: "CallMcpTool",
						id: "fixture-invalid-chat-tool-index",
						input: { server: "checkfu", toolName: interruptedWireTool, arguments: {} },
						chatToolIndex: 1,
					}
				}
				return vendorToolAnswer(request, {
					tool: interruptedWireTool,
					id: "fixture-original-tool",
					input: {},
				})
			}
			if (task === interruptedWireNext) {
				return { text: interruptedWireReply }
			}
			if (task.startsWith(switchRecall)) {
				const carries = (role: "user" | "assistant", text: string) =>
					history.filter((message) => message.role === role && message.text === text).length === 1
				return {
					text:
						carries("user", switchSeed) && carries("assistant", switchSeedReply)
							? switchRecallReply
							: "Published messages missing or repeated.",
				}
			}
			if (task === previewPrompt) {
				return { ...heldPreview(), closeChatAtEof: true }
			}
			if (task === antigravityFirstImagePrompt || task === antigravityNextImagePrompt) {
				return { reasoning: antigravityImageReasoning, text: antigravityImageReply }
			}
			if (task === antigravityOwnerImagePrompt) {
				if (results.length > 0) {
					return { text: antigravityOwnerImageReply }
				}
				return vendorToolAnswer(request, {
					tool: antigravityOwnerImageTool,
					id: antigravityOwnerImageCall,
					input: {},
				})
			}
			if (task === richMcpPrompt) {
				const step = richMcpStep((id, index) => {
					const output = results[index]
					if (output !== undefined) {
						return { text: output.result, isError: output.is_error }
					}
					const live = request.liveById.get(id)
					return live === undefined ? undefined : { text: live }
				})
				return vendorToolAnswer(request, step)
			}
			if (productPrompt((prompt) => task === prompt) !== undefined) {
				return productVendorAnswer(request)
			}
			const ordered = durableToolScript((prompt) => prompt === task)
			if (ordered === undefined) {
				return { text: "Checkfu vendor harness fixture." }
			}
			const result = results.at(-1)
			if (result === undefined) {
				return vendorToolAnswer(request, {
					tool: ordered.tool,
					id: ordered.id,
					input: ordered.input,
				})
			}
			return request.grok && !request.discoveries.has(ordered.tool)
				? vendorDiscovery(ordered.tool)
				: { text: ordered.reply(result.result) }
		}
		if (model === routedDeepSeekModel) {
			return {
				text:
					body.includes(routedDeepSeekFollowUp) && body.includes(routedDeepSeekPrompt)
						? "I remember the sample."
						: "I saved the sample.",
				usageFrames: {
					start: { input_tokens: 19, output_tokens: 0, cache_read_input_tokens: null },
					delta: {
						input_tokens: 19,
						output_tokens: 7,
						cache_creation_input_tokens: null,
						cost: 0.0000015,
					},
				},
			}
		}
		if (body.includes(previewPrompt)) {
			return heldPreview()
		}
		if (body.includes(switchRecall)) {
			const { messages } = decodeProductResults(body)
			const carries = (role: string, text: string) =>
				messages.filter(
					(message) =>
						message.role === role &&
						(message.content === text ||
							(typeof message.content !== "string" &&
								message.content.some((block) =>
									Schema.is(
										Schema.Struct({ type: Schema.Literal("text"), text: Schema.Literal(text) }),
									)(block),
								))),
				).length === 1
			return {
				text:
					carries("user", switchSeed) && carries("assistant", switchSeedReply)
						? switchRecallReply
						: "Published messages missing or repeated.",
			}
		}
		if (body.includes(switchSeed)) {
			if (!body.includes(`"tool_use_id":"${switchGateCall}"`)) {
				return { tool: switchGate, id: switchGateCall, input: {} }
			}
			if (!body.includes(switchGateAnswer)) {
				return { text: "The caller's tool result did not reach the original runtime." }
			}
			if (body.includes(`"tool_use_id":"${switchWrite}"`)) {
				return { text: switchSeedReply }
			}
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: switchFile, content: switchFileText },
				false,
			)
			return {
				tool: adapted?.tool ?? "write",
				id: switchWrite,
				input: adapted?.input ?? { path: switchFile, content: switchFileText },
			}
		}
		if (body.includes(richMcpPrompt)) {
			const results = decodeProductResults(body).messages.flatMap(({ content }) =>
				typeof content === "string" ? [] : content.filter(isToolResult),
			)
			const step = richMcpStep((id) => {
				const output = results.find(({ tool_use_id }) => tool_use_id === id)
				if (output === undefined) {
					return undefined
				}
				return { text: modelResultText(output.content), isError: output.is_error === true }
			})
			if ("text" in step) {
				return step
			}
			const adapted = adaptAnthropicToolCall(
				body,
				step.tool,
				step.input,
				model === "claude-sonnet-4-6",
			)
			return {
				...step,
				tool:
					adapted?.tool ??
					modelToolName(body, step.tool, model === "claude-sonnet-4-6") ??
					step.tool,
				input: adapted?.input ?? step.input,
			}
		}
		const prompt = productPrompt((text) => body.includes(text))
		if (prompt !== undefined) {
			return productModelAnswer(body, model === "claude-sonnet-4-6", prompt)
		}
		if (body.includes(catalogAfter)) {
			if (!offersTool(body, refreshedTool)) {
				return { text: "The tool is still unavailable." }
			}
			return body.includes(`"tool_use_id":"${refreshedCall}"`)
				? { text: body.includes("echo:catalog recovered") ? "Tool confirmed." : "Wrong result." }
				: { tool: refreshedTool, id: refreshedCall, input: { text: "catalog recovered" } }
		}
		if (body.includes(catalogBefore)) {
			return { text: "The first catalog was offered." }
		}
		const native = model === "claude-sonnet-4-6"
		if (native && body.includes(nativeHistory.recall)) {
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: historyTool.path, content: historyTool.text },
				true,
			)
			return body.includes(`"tool_use_id":"${historyTool.id}"`) || adapted === undefined
				? { text: nativeHistory.preserved }
				: { tool: adapted.tool, id: historyTool.id, input: adapted.input }
		}
		if (native && body.includes(nativeHistory.interrupt)) {
			return {
				held: () => {
					claudeReleased = true
				},
			}
		}
		if (native && body.includes(nativeHistory.second)) {
			return {
				text: nativeHistory.secondReply,
				usageFrames: {
					start: { input_tokens: 19, output_tokens: 0 },
					delta: { input_tokens: 19 },
				},
			}
		}
		if (native && body.includes(nativeHistory.seed)) {
			return { text: nativeHistory.reply }
		}
		const ordered = durableToolScript((prompt) => body.includes(prompt))
		if (ordered !== undefined) {
			const adapted = adaptAnthropicToolCall(body, ordered.tool, ordered.input, native)
			if (adapted !== undefined) {
				return body.includes(`"tool_use_id":"${ordered.id}"`)
					? { text: ordered.reply(body) }
					: { tool: adapted.tool, id: ordered.id, input: adapted.input }
			}
		}
		if (body.includes("You MUST summarize the conversation above")) {
			return { text: compactSummary }
		}
		if (body.includes(failedAccountingPrompt)) {
			if (body.includes(`"tool_use_id":"${failedAccountingTool}"`)) {
				return {
					status: 400,
					error: { type: "invalid_request_error", message: "Fixture refused." },
				}
			}
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: "/workspace/accounting.txt", content: "observed" },
				false,
			)
			return {
				tool: adapted?.tool ?? "write",
				id: failedAccountingTool,
				input: adapted?.input ?? { path: "/workspace/accounting.txt", content: "observed" },
			}
		}
		if (body.includes("Retain the vault code violet.")) {
			if (body.includes(`"tool_use_id":"${compactTool}"`)) {
				return { text: compactReply }
			}
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: `/mnt/session/outputs/${compactOutput}`, content: compactBytes },
				false,
			)
			return {
				tool: adapted?.tool ?? "write",
				id: compactTool,
				input: adapted?.input ?? {
					path: `/mnt/session/outputs/${compactOutput}`,
					content: compactBytes,
				},
			}
		}
		if (body.includes(compactPrompt)) {
			compactDispatches += 1
			if (compactDispatches === 1) {
				return { status: 429, error: { type: "rate_limit_error", message: "Retry this request." } }
			}
			if (compactDispatches === 2) {
				return {
					status: 400,
					error: { type: "invalid_request_error", message: "Prompt is too long." },
				}
			}
			return { text: "Missing checkpoint." }
		}
		if (body.includes(followUpInput)) {
			return { text: "I finished the follow-up." }
		}
		if (body.includes(afterCrashInput)) {
			return { text: "I finished after the restart." }
		}
		if (body.includes(crashInput)) {
			return { hold: true }
		}
		if (body.includes(abandonedInput)) {
			if (body.includes(`"tool_use_id":"${abandonedTool}"`)) {
				return {
					held: () => {
						openCodeRequestClosed = true
					},
				}
			}
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: abandonedPath, content: "Abandoned tool trace.\n" },
				false,
			)
			return {
				tool: adapted?.tool ?? "write",
				id: abandonedTool,
				input: adapted?.input ?? { path: abandonedPath, content: "Abandoned tool trace.\n" },
			}
		}
		if (body.includes(publishedInput)) {
			if (body.includes(`"tool_use_id":"${publishedTool}"`)) {
				return { text: "I published the first reply." }
			}
			const adapted = adaptAnthropicToolCall(
				body,
				"write",
				{ path: "/workspace/published-history.txt", content: "Published tool trace.\n" },
				false,
			)
			return {
				tool: adapted?.tool ?? "write",
				id: publishedTool,
				input: adapted?.input ?? {
					path: "/workspace/published-history.txt",
					content: "Published tool trace.\n",
				},
			}
		}
		if (model === "deepseek-flash") {
			if (body.includes(deepSeekReceiptCrashPrompt)) {
				return { hold: true }
			}
			if (body.includes(deepSeekReceiptFollowUp)) {
				return { text: "DeepSeek continued after the restart." }
			}
			if (body.includes(usageInterruptPrompt)) {
				return {
					text: `${usageInterruptPartial}The rest would follow.`,
					holdAfter: {
						splitAt: usageInterruptPartial.length,
						release: usageInterruptRelease,
						onClose: () => {
							usageRequestClosed = true
						},
					},
				}
			}
			if (body.includes(usageFollowUpPrompt)) {
				return { text: "The next turn finished." }
			}
			const usageCase = usagePresenceCases.find(({ prompt }) => body.includes(prompt))
			if (usageCase !== undefined) {
				return { text: "Usage fixture complete.", usageFrames: usageCase.frames }
			}
			if (body.includes("Check history after the failure.")) {
				return { text: "History checked." }
			}
			if (body.includes("Unpublished DeepSeek history request.")) {
				if (body.includes('"tool_use_id":"toolu_deepseek_unpublished"')) {
					return { redirect: `${redirectTarget.baseUrl}/v1/messages` }
				}
				const adapted = adaptAnthropicToolCall(
					body,
					"read",
					{ path: "/mnt/session/outputs/animal.txt" },
					false,
				)
				return {
					tool: adapted?.tool ?? "read",
					id: "toolu_deepseek_unpublished",
					input: adapted?.input ?? { path: "/mnt/session/outputs/animal.txt" },
				}
			}
			if (body.includes("Check the provider redirect.")) {
				return { redirect: `${redirectTarget.baseUrl}/v1/messages` }
			}
			if (body.includes("Save the animal.")) {
				if (body.includes('"tool_use_id":"toolu_deepseek_write"')) {
					return {
						text: "I saved the animal.",
						usage: { cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
					}
				}
				const adapted = adaptAnthropicToolCall(
					body,
					"write",
					{ path: "/mnt/session/outputs/animal.txt", content: "otter\n" },
					false,
				)
				return {
					tool: adapted?.tool ?? "write",
					id: "toolu_deepseek_write",
					input: adapted?.input ?? { path: "/mnt/session/outputs/animal.txt", content: "otter\n" },
				}
			}
			return {
				text: body.includes("What was the animal?")
					? "The animal was an otter."
					: "I will remember the otter.",
			}
		}
		if (body.includes(openCodeOwnerImagePrompt)) {
			return connectorResult(body, openCodeOwnerImageCall) === undefined
				? { tool: openCodeOwnerImageTool, id: openCodeOwnerImageCall, input: {} }
				: { text: openCodeOwnerImageReply }
		}
		if (body.includes("Save the phrase")) {
			if (
				body.includes("Retain the color supplied by the user.") &&
				!body.includes('"tool_use_id":"toolu_open_code_write"')
			) {
				const adapted = adaptAnthropicToolCall(
					body,
					"write",
					{ path: "/mnt/session/outputs/opencode.txt", content: "saved by OpenCode\n" },
					false,
				)
				return {
					tool: adapted?.tool ?? "write",
					id: "toolu_open_code_write",
					input: adapted?.input ?? {
						path: "/mnt/session/outputs/opencode.txt",
						content: "saved by OpenCode\n",
					},
				}
			}
			return { text: "I saved the phrase." }
		}
		return {
			text: body.includes("What was the color?")
				? "The color was indigo."
				: "OpenCode remembered indigo.",
		}
	})
	custom = await startScriptedCustomHarnessServer((request) => {
		const terminal = customOutcomeCases.find(({ prompt }) => prompt === request.input)
		if (terminal !== undefined) {
			const release = customOutcomeRelease
			return {
				frames: (async function* (): AsyncGenerator<CustomHarnessStreamFrame> {
					await release
					yield { version: 1, type: "reply", ...terminal.reply }
				})(),
			}
		}
		if (request.input.includes(customOutcomeQueued)) {
			return { version: 1, type: "reply", text: customOutcomeReply }
		}
		if (request.input === beforeRefusalPrompt) {
			return { version: 1, type: "reply", text: beforeRefusalReply }
		}
		if (request.input === refusedPrompt) {
			const release = refusalReady
			return {
				frames: (async function* () {
					await release
					yield {
						version: 1,
						type: "reply",
						text: fallbackRefusal,
						stop_reason: "refusal",
					} as const
				})(),
			}
		}
		if (request.input.includes(resumeAfterRefusal)) {
			return {
				version: 1,
				type: "reply",
				text: request.history.some(({ user }) => user.includes(refusedPrompt))
					? replayedRefusal
					: refusalFollowUp,
			}
		}
		if (request.input.startsWith(repliesOnlyPrompt)) {
			if (request.model !== customManagedModel) {
				return { version: 1, type: "reply", text: repliesOnlyReply }
			}
			const result = request.tool_results.at(-1)
			return result === undefined
				? {
						version: 1,
						type: "tool_call",
						id: "replies-only-model",
						name: customModelTool,
						arguments: { prompt: request.input },
					}
				: result.is_error
					? { version: 1, type: "error" }
					: { version: 1, type: "reply", text: result.text }
		}
		if (request.input === customToolBudgetPrompt) {
			const index = request.tool_results.length
			const previous = request.tool_results.at(-1)
			if (
				previous !== undefined &&
				(previous.is_error || previous.text !== `echo:check-${index}`)
			) {
				return { version: 1, type: "error" }
			}
			return index === MAX_TOOL_CALLS_PER_TURN
				? { version: 1, type: "reply", text: customToolBudgetReply }
				: {
						version: 1,
						type: "tool_call",
						id: `check-${request.step}`,
						name: "mcp__numbered_checks__echo",
						arguments: { text: `check-${request.step}` },
					}
		}
		if (request.input === richMcpPrompt) {
			const step = richMcpStep((_id, index) => {
				const output = request.tool_results[index]
				return output === undefined ? undefined : { text: output.text, isError: output.is_error }
			})
			return "text" in step
				? { version: 1, type: "reply", text: step.text }
				: { version: 1, type: "tool_call", id: step.id, name: step.tool, arguments: step.input }
		}
		if (request.input === customModelTurn || request.input === customModelCrashTurn) {
			if (!request.tools.some(({ name }) => name === customModelTool)) {
				return { version: 1, type: "error" }
			}
			const call = (id: string, arguments_: Schema.JsonObject): CustomHarnessResponse => ({
				version: 1,
				type: "tool_call",
				name: customModelTool,
				id,
				arguments: arguments_,
			})
			if (request.input === customModelCrashTurn) {
				return request.tool_results.length === 0
					? call("held", { prompt: customModelCrashPrompt })
					: { version: 1, type: "error" }
			}
			switch (request.tool_results.length) {
				case 0:
					return call("invalid", { prompt: customModelBadPrompt, model: "different-model" })
				case 1:
					return call("first-title", { prompt: customModelFirstPrompt })
				case 2:
					return call("second-title", { prompt: customModelSecondPrompt })
				default:
					return {
						version: 1,
						type: "reply",
						text: request.tool_results
							.filter(({ is_error }) => !is_error)
							.map(({ text }) => text)
							.join(" / "),
					}
			}
		}
		if (request.input === previewPausePrompt) {
			const release = previewRelease
			const returned = request.tool_results.at(-1)
			return {
				frames: (async function* (): AsyncGenerator<CustomHarnessStreamFrame> {
					const text = returned === undefined ? previewPreamble : previewReceipt
					yield { version: 1, type: "text_delta", text }
					await release
					if (returned === undefined) {
						yield {
							version: 1,
							type: "tool_call",
							id: "preview-approval",
							name: previewTool,
							arguments: {},
						}
					} else {
						yield returned.text === previewReceipt && !returned.is_error
							? { version: 1, type: "reply", text }
							: { version: 1, type: "error" }
					}
				})(),
			}
		}
		if (request.input === previewPrompt) {
			const release = previewRelease
			return {
				frames: (async function* (): AsyncGenerator<CustomHarnessStreamFrame> {
					yield { version: 1, type: "text_delta", text: previewFirst }
					await release
					yield { version: 1, type: "text_delta", text: previewLast }
					yield { version: 1, type: "reply", text: previewReply }
				})(),
			}
		}
		if (request.input.startsWith(switchRecall)) {
			const verified =
				request.history.filter(
					({ user, assistant }) => user === switchSeed && assistant === switchSeedReply,
				).length === 1
			return {
				version: 1,
				type: "reply",
				text: verified ? switchRecallReply : "Published messages missing or repeated.",
			}
		}
		return productPrompt((prompt) => request.input === prompt) !== undefined
			? productCustomAnswer(request)
			: artifactDataScript(request)
	})
	worker = await startHarnesses()
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		try {
			await removeCrashedRuntimes(startedStages)
		} finally {
			await Promise.all([
				openAI?.close(),
				provider?.close(),
				redirectTarget?.close(),
				custom?.close(),
				github?.close(),
				handoffClients?.close(),
			])
		}
	}
}, 120_000)

it.for(AGENT_HARNESSES)(
	"publishes exact image bytes and preserves structured MCP output through %s",
	{ tags: ["acceptance"], timeout: 120_000 },
	async (harness, { task }) => {
		const vendor = harness === "antigravity" || harness === "grok-build"
		const selectedModel = vendor ? "openrouter/anthropic/claude-sonnet-5.5" : productModels[harness]
		const { createResource, replyAfterTurn, listAllEvents, outputsAt, fileBytes } = helpers()
		const mcp = await startFakeMcpServer(null, { modern: true, richResults: true })
		try {
			const agent = await createResource("/v1/agents", {
				name: "Image report agent",
				harness,
				model: selectedModel,
				mcp_servers: [{ type: "url", name: "reports", url: mcp.url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "reports",
						default_config: { permission_policy: { type: "always_allow" } },
					},
				],
			})
			const environment = await createResource("/v1/environments", {
				name: "Image report workspace",
			})
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			expect(await replyAfterTurn(session.id, richMcpPrompt, 1)).toBe(richMcpReply)
			expect(mcp.calls.map(({ tool, arguments: args }) => ({ tool, args }))).toEqual([
				{ tool: "image", args: { caption: false } },
				{ tool: "image", args: { caption: true } },
			])
			const events = (await listAllEvents(session.id)).filter(
				({ type }) => type === "agent.mcp_tool_result",
			)
			expect(events).toHaveLength(2)
			const imagePlaceholder = { type: "text", text: "[image/png image]" }
			expect(events[0]).toMatchObject({
				content: [imagePlaceholder],
				is_error: false,
				truncated: true,
			})
			expect(events[1]).toMatchObject({
				content: [imagePlaceholder, { type: "text", text: mcpSampleCaption }],
				is_error: false,
				truncated: true,
			})
			expect(JSON.stringify(events)).not.toContain(mcpSamplePng)
			expect(JSON.stringify(events)).not.toContain("/workspace/.checkfu/tool-results/")
			if (harness === "pi" || harness === "codex") {
				const model = productModels[harness]
				const requests = openAI.requests.filter(
					(request) => request.model === model && request.userTexts.includes(richMcpPrompt),
				)
				expect(requests.some(({ body }) => hasInlineImageCaption(body.input))).toBe(true)
			} else if (harness === "claude-code" || harness === "opencode") {
				const modelId = productModels[harness].slice("anthropic/".length)
				const requests = provider.calls
					.filter(({ body, model }) => model === modelId && body.includes(richMcpPrompt))
					.map(({ body }) => body)
				expect(requests.some((body) => hasInlineImageCaption(JSON.parse(body)))).toBe(true)
			} else if (vendor) {
				const requests = provider.calls
					.filter(
						({ body, path }) =>
							path?.endsWith("/chat/completions") &&
							readVendorRequest(body)?.prompt.task === richMcpPrompt,
					)
					.map(({ body }) => body)
				expect(requests.some((body) => hasInlineImageCaption(JSON.parse(body)))).toBe(true)
			}
			const { files } = await outputsAt(session.id, 1)
			expect(files.map(({ origin }) => origin.path)).toEqual([richMcpFile])
			const [saved] = files
			if (saved === undefined) {
				throw new Error("The harness did not publish the image.")
			}
			expect(await fileBytes(saved.id)).toEqual(Buffer.from(mcpSamplePng, "base64"))
		} finally {
			await mcp.close()
		}
	},
)

it.for(AGENT_HARNESSES)(
	"streams a tentative reply before committing it using %s",
	{ tags: ["acceptance"], timeout: 60_000 },
	async (harness, { task }) => {
		const { createResource, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Live reply",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Live reply" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const providerGate = Promise.withResolvers<void>()
		previewRelease = providerGate.promise
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const stream = await client.sessions.events.stream(
				session.id,
				{ event_deltas: ["agent.message"] },
				{
					maxReconnectAttempts: 0,
					idleTimeoutMs: 35_000,
				},
			)
			await client.sessions.events.send(session.id, {
				events: [{ type: "user.message", content: [{ type: "text", text: previewPrompt }] }],
			})
			let preview: SessionMessagePreview | undefined
			let sawPartial = false
			let provisionalId: string | undefined
			let finalId: string | undefined
			for await (const event of stream) {
				if (event.type === "event_start" || event.type === "event_delta") {
					preview = accumulateSessionEvent(preview, event)
					const visibleText = Object.values(preview?.content ?? {})
						.map((part) => part?.text ?? "")
						.join("")
					expect(visibleText).not.toContain(codexCommentary)
					if (visibleText === codexProvisionalText) {
						provisionalId = preview?.id
					}
					if (!sawPartial && preview?.content[0]?.text === previewFirst) {
						expect(
							(await listAllEvents(session.id)).some(({ type }) => type === "agent.message"),
						).toBe(false)
						const stopOpening = new Error("The second subscriber stopped opening its stream.")
						const cancelBody = vi.fn()
						const subscriber = new Checkfu({
							baseURL: worker.baseUrl,
							apiKey: TEST_API_KEY,
							fetch: async (input, init) => {
								const response = await fetch(input, init)
								const body = response.body
								if (body === null) {
									throw new Error("The Session event stream has no body.")
								}
								const cancel = body.cancel.bind(body)
								vi.spyOn(body, "cancel").mockImplementation((reason) => {
									cancelBody()
									return cancel(reason)
								})
								return response
							},
						})
						try {
							await expect(
								subscriber.sessions.events.stream(session.id, undefined, {
									maxReconnectAttempts: 0,
									onOpen: () => Effect.die(stopOpening),
								}),
							).rejects.toBe(stopOpening)
						} finally {
							await subscriber.close()
						}
						expect(cancelBody).toHaveBeenCalledTimes(1)
						sawPartial = true
						providerGate.resolve()
					}
				}
				if (event.type === "agent.message") {
					expect(event.content).toEqual([{ type: "text", text: previewReply }])
					finalId = event.id
				}
				if (event.type === "session.status_idle") {
					break
				}
			}
			expect(sawPartial).toBe(true)
			expect(finalId).toBe(preview?.id)
			if (harness === "codex") {
				expect(provisionalId).toBeDefined()
				expect(finalId).not.toBe(provisionalId)
			}
			const saved = await listAllEvents(session.id)
			expect(saved.some(({ type }) => type === "event_start" || type === "event_delta")).toBe(false)
			expect(saved.filter(({ type }) => type === "agent.message").map(({ id }) => id)).toEqual([
				finalId,
			])
		} finally {
			providerGate.resolve()
			await client.close()
		}
	},
)

it(
	"replaces preview text across a durable custom tool pause",
	{
		tags: ["acceptance"],
		timeout: 60_000,
	},
	async () => {
		const { createResource, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Live approval",
			harness: "custom",
			model: productModels.custom,
			tools: [
				{
					type: "custom",
					name: previewTool,
					description: "Ask the caller to confirm.",
					input_schema: { type: "object", properties: {} },
				},
			],
		})
		const environment = await createResource("/v1/environments", { name: "Live approval" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const approvalPreview = Promise.withResolvers<void>()
		const replyPreview = Promise.withResolvers<void>()
		previewRelease = approvalPreview.promise
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const stream = await client.sessions.events.stream(
				session.id,
				{ event_deltas: ["agent.message"] },
				{
					idleTimeoutMs: 35_000,
					maxReconnectAttempts: 0,
				},
			)
			await client.sessions.events.send(session.id, {
				events: [{ type: "user.message", content: [{ type: "text", text: previewPausePrompt }] }],
			})
			let preview: SessionMessagePreview | undefined
			let preambleId: string | undefined
			let replyId: string | undefined
			let toolId: string | undefined
			let paused = false
			for await (const event of stream) {
				if (event.type === "event_start" || event.type === "event_delta") {
					if (paused) {
						const id = event.type === "event_start" ? event.event.id : event.event_id
						expect(id).not.toBe(preambleId)
					}
					preview = accumulateSessionEvent(preview, event)
					if (preview?.content[0]?.text === previewPreamble) {
						preambleId = preview.id
						approvalPreview.resolve()
					}
					if (preview?.content[0]?.text === previewReceipt) {
						replyId = preview.id
						replyPreview.resolve()
					}
				}
				if (event.type === "agent.custom_tool_use") {
					toolId = event.tool_use_id
				}
				if (event.type === "session.status_idle" && event.stop_reason.type === "requires_action") {
					paused = true
					if (toolId === undefined) {
						throw new Error("Expected a pending tool to answer.")
					}
					previewRelease = replyPreview.promise
					await client.sessions.events.send(session.id, {
						events: [
							{
								type: "user.custom_tool_result",
								custom_tool_use_id: toolId,
								content: [{ type: "text", text: previewReceipt }],
							},
						],
					})
				}
				if (event.type === "session.status_idle" && event.stop_reason.type !== "requires_action") {
					break
				}
			}
			expect(preambleId).toBeDefined()
			expect(replyId).toBeDefined()
			expect(replyId).not.toBe(preambleId)
			const events = await listAllEvents(session.id)
			const messages = events.filter(({ type }) => type === "agent.message")
			expect(messages).toMatchObject([
				{ id: replyId, content: [{ type: "text", text: previewReceipt }] },
			])
			expect(events.filter(({ type }) => type === "user.custom_tool_result")).toMatchObject([
				{ custom_tool_use_id: toolId, content: [{ text: previewReceipt }] },
			])
		} finally {
			approvalPreview.resolve()
			replyPreview.resolve()
		}
	},
)

for (const { surface, harness } of [
	{ surface: "cli", harness: "codex" },
	{ surface: "yaml", harness: "custom" },
	{ surface: "sdk", harness: "opencode" },
	{ surface: "mcp", harness: "claude-code" },
] as const) {
	it(
		`authors and completes an Automation handoff through ${surface} using ${harness}`,
		{ tags: ["acceptance"], timeout: 300_000 },
		async ({ signal, task }) => {
			const externalMcp = await startHandoffMcpServer()
			let management: Awaited<ReturnType<typeof codingMcpClient>> | undefined
			try {
				await runProductJourney(
					helpers(),
					{ harness, model: productModels[harness] },
					externalMcp,
					async (agent, environment) => {
						if (surface === "mcp") {
							const address = stripAnsi(worker.logs.join("")).match(
								/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
							)?.[1]
							if (address === undefined) {
								throw new Error("MCP Worker did not announce its address")
							}
							management = await codingMcpClient(
								`${address}/mcp`,
								worker.baseUrl,
								agent,
								environment,
							)
							const events = await management.eventTools()
							return {
								create: management.createAutomation,
								run: management.runAutomation,
								answer: async (id, body) => {
									await events.sendEvents(id, body)
								},
							}
						}
						handoffClients ??= await installCodingClients()
						const installed = await handoffClients.connect(
							worker.baseUrl,
							agent,
							environment,
							signal,
						)
						const client = surface === "sdk" ? "sdk" : "cli"
						return {
							create:
								surface === "yaml"
									? async (body) => (await installed.applyAutomation(body)).id
									: (body, key) => installed.createAutomation(client, body, key),
							run: (id, key) => installed.runAutomation(client, id, key),
							answer: async (id, body) => {
								await installed.sendEvents(surface, id, body)
							},
						}
					},
				)
			} finally {
				await Promise.all([externalMcp.close(), management?.close()])
			}
		},
	)
}

it(
	"settles an interrupted native provider receipt after an ungraceful same-stage restart",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { apiJson, createResource, replyAfterTurn, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Native request recovery",
			harness: "codex",
			model: productModels.codex,
		})
		const environment = await createResource("/v1/environments", {
			name: "Native request recovery",
		})
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const first = openAI.requests.length
		const post = (event: Schema.JsonObject) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events: [event] } })
		const held = await post({
			type: "user.message",
			content: [{ type: "text", text: nativeHistory.interrupt }],
		})
		expect(held.status).toBe(200)
		await expect
			.poll(() => openAI.requests.slice(first).map(({ lastUserText }) => lastUserText), {
				timeout: 45_000,
			})
			.toEqual([nativeHistory.interrupt])
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 20_000 })
			.toMatchObject([{ turn: 1, status: "pending", usage: null }])
		const pending = await modelReceipts(session.id)

		const stage = worker.stage
		await worker.crash()
		worker = await startHarnesses(stage)
		const interrupted = await post({ type: "user.interrupt" })
		expect([200, 409], JSON.stringify(interrupted.body)).toContain(interrupted.status)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
		expect(await replyAfterTurn(session.id, nativeHistory.seed, 2)).toBe(nativeHistory.reply)
		expect(openAI.requests.slice(first).map(({ lastUserText }) => lastUserText)).toEqual([
			nativeHistory.interrupt,
			nativeHistory.seed,
		])
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 20_000 })
			.toMatchObject([
				{
					id: pending[0]?.id,
					turn: 1,
					status: "settled",
					usage: null,
					cost: { type: "unknown", micro_usd: null },
				},
				{ turn: 2, status: "settled", usage: { input_tokens: 12, output_tokens: 6 } },
			])
	},
)

it.for(["codex", "claude-code"] as const)(
	"interrupts a native model and preserves only published messages using %s",
	{ tags: ["acceptance"], timeout: 300_000 },
	async (harness, { task }) => {
		const { createResource, apiJson, replyAfterTurn, waitForSession, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Native history",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Native history" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const codex = harness === "codex"
		claudeReleased = false
		const firstProviderCall = provider.calls.length
		const firstResponseRequest = openAI.requests.length
		expect(await replyAfterTurn(session.id, nativeHistory.seed, 1)).toBe(nativeHistory.reply)
		expect(await replyAfterTurn(session.id, nativeHistory.second, 2)).toBe(
			nativeHistory.secondReply,
		)
		const path = `/v1/sessions/${session.id}/events`
		const post = (event: Schema.JsonObject) =>
			apiJson(path, {
				method: "POST",
				body: { events: [event] },
			})
		expect(
			(
				await post({
					type: "user.message",
					content: [{ type: "text", text: nativeHistory.interrupt }],
				})
			).status,
		).toBe(200)
		const holding = () =>
			openAI.requests
				.slice(firstResponseRequest)
				.find(({ lastUserText }) => lastUserText === nativeHistory.interrupt)
		await expect
			.poll(
				() =>
					codex
						? holding() !== undefined
						: provider.calls
								.slice(firstProviderCall)
								.some(({ body }) => body.includes(nativeHistory.interrupt)),
				{ timeout: 45_000 },
			)
			.toBe(true)

		const usagePath = `/v1/sessions/${session.id}/usage`
		const listReceipts = async () => {
			const res = await apiJson<{ readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded> }>(
				`${usagePath}/requests`,
			)
			expect(res.status).toBe(200)
			return res.body.data
		}
		const pendingOnTurn = async () => (await listReceipts()).find(({ turn }) => turn === 3)
		await expect.poll(pendingOnTurn, { timeout: 20_000 }).toMatchObject({
			status: "pending",
			settled_at: null,
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		})
		const pending = await pendingOnTurn()

		expect((await post({ type: "user.interrupt" })).status).toBe(200)
		await expect
			.poll(() => (codex ? holding()?.aborted() : claudeReleased), { timeout: 45_000 })
			.toBe(true)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 3)
		const stopped = await listAllEvents(session.id)
		const interrupts = stopped.filter(({ type }) => type === "user.interrupt")
		expect(interrupts).toHaveLength(1)
		expect(typeof interrupts[0]?.processed_at).toBe("string")
		expect(stopped.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
			turn: 3,
			stop_reason: { type: "end_turn" },
		})
		expect(stopped.filter(({ type }) => type === "session.error")).toEqual([])
		expect(stopped.filter(({ type }) => type === "agent.message")).toHaveLength(2)
		const interruptedReceipt = {
			id: pending?.id,
			status: "settled",
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		}
		await expect
			.poll(async () => (await listReceipts()).find(({ id }) => id === interruptedReceipt.id), {
				timeout: 45_000,
			})
			.toMatchObject(interruptedReceipt)

		expect(await replyAfterTurn(session.id, nativeHistory.recall, 4)).toBe(nativeHistory.preserved)
		expect(
			(await listAllEvents(session.id))
				.filter(({ type }) => type === "agent.message")
				.map(({ content }) => content?.[0]?.text),
		).toEqual([nativeHistory.reply, nativeHistory.secondReply, nativeHistory.preserved])

		const dispatches = codex
			? openAI.requests.length - firstResponseRequest
			: provider.calls.length - firstProviderCall
		const expectedTurns = codex ? [1, 2, 3, 4] : [1, 2, 3, 4, 4]
		expect(dispatches).toBe(expectedTurns.length)
		await expect
			.poll(async () => (await listReceipts()).filter(({ status }) => status === "settled").length)
			.toBe(dispatches)
		const receipts = [...(await listReceipts())].sort((a, b) => a.sequence - b.sequence)
		expect(receipts.map(({ turn }) => turn)).toEqual(expectedTurns)
		expect(new Set(receipts.map(({ id }) => id)).size).toBe(dispatches)
		expect(receipts[2]).toMatchObject(interruptedReceipt)
		const unreportedTurns = codex ? [3] : [2, 3]
		for (const receipt of receipts.filter(({ turn }) => unreportedTurns.includes(turn))) {
			expect(receipt).toMatchObject({
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			})
		}
		const reported = receipts.filter(({ turn }) => !unreportedTurns.includes(turn))
		const usage = codex
			? { input_tokens: 12, output_tokens: 6 }
			: { input_tokens: 19, output_tokens: 7 }
		const expectedCost = codex ? 120 : 162
		for (const receipt of reported) {
			expect(receipt).toMatchObject({
				session_id: session.id,
				pricing: { type: "catalog" },
				usage,
				cost: { type: "catalog_estimate", micro_usd: expectedCost },
			})
		}
		expect(await apiJson<typeof SessionUsage.Encoded>(usagePath)).toMatchObject({
			status: 200,
			body: {
				scope: "recorded_requests",
				requests_started: dispatches,
				requests_settled: dispatches,
				unpriced_requests: unreportedTurns.length,
				unreported_usage_requests: unreportedTurns.length,
				known_cost_micro_usd: expectedCost * reported.length,
				recorded_usage: {
					input_tokens: usage.input_tokens * reported.length,
					output_tokens: usage.output_tokens * reported.length,
				},
			},
		})
		if (!codex) {
			const writeEventId = await expectWorkspaceWrite(session.id, 4, historyTool.path)
			const recorded = (await listAllEvents(session.id)).find(
				({ type, tool_use_id }) => type === "agent.tool_result" && tool_use_id === writeEventId,
			)
			const resultText = recorded?.content?.[0]?.text
			expect(resultText).toBeTruthy()
			const sent = provider.calls.slice(firstProviderCall)
			const first = sent.find(({ body }) => body.includes(nativeHistory.seed))
			const followups = sent.filter(({ body }) => body.includes(nativeHistory.recall))
			const sentText = (body: string, expected: ReadonlyArray<string>) =>
				nativePlainMessages(body).filter(({ content }) =>
					expected.some((marker) => content.includes(marker)),
				)
			expect(sentText(first?.body ?? "{}", [nativeHistory.seed])).toEqual([
				{ role: "user", content: nativeHistory.seed },
			])
			expect(followups).toHaveLength(2)
			const history = [
				{ role: "user", content: nativeHistory.seed },
				{ role: "assistant", content: nativeHistory.reply },
				{ role: "user", content: nativeHistory.second },
				{ role: "assistant", content: nativeHistory.secondReply },
				{ role: "user", content: nativeHistory.recall },
			]
			for (const { body } of followups) {
				expect(
					sentText(
						body,
						history.map(({ content }) => content),
					),
				).toEqual(history)
				expect(body).not.toContain(nativeHistory.interrupt)
			}
			const held = decodeProductResults(followups[1]?.body ?? "{}").messages.flatMap(
				({ role, content }) =>
					typeof content === "string"
						? []
						: content
								.filter(isToolResult)
								.filter(({ tool_use_id }) => tool_use_id === historyTool.id)
								.map((result) => ({ role, ...result })),
			)
			expect(held).toHaveLength(1)
			expect(held[0]).toMatchObject({ role: "user", tool_use_id: historyTool.id })
			expect(held[0]?.is_error).not.toBe(true)
			const content = held[0]?.content
			const sentResultText =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? (content as ReadonlyArray<unknown>)
								.filter(textPart)
								.map((part) => part.text)
								.join("\n")
						: undefined
			expect(sentResultText).toBeTruthy()
			expect(sentResultText).toContain(historyTool.path)
			expect(resultText).toContain(historyTool.path)
		}
	},
)

it.for(["antigravity", "grok-build"] as const)(
	"interrupts a held Chat Completions request and preserves only published history using %s",
	{ tags: ["acceptance"], timeout: 180_000 },
	async (harness, { task }) => {
		const { apiJson, createResource, listAllEvents, replyAfterTurn, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Vendor interruption",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Vendor interruption" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const path = `/v1/sessions/${session.id}/events`
		const post = (event: Schema.JsonObject) =>
			apiJson(path, { method: "POST", body: { events: [event] } })
		const firstCall = provider.calls.length
		const originalRequest = async () =>
			(await modelReceipts(session.id)).find(({ turn }) => turn === 2)
		vendorRequestClosed = false
		expect(await replyAfterTurn(session.id, nativeHistory.seed, 1)).toBe(nativeHistory.reply)
		expect((await post(userMessage(nativeHistory.interrupt))).status).toBe(200)
		await expect.poll(originalRequest, { timeout: 45_000 }).toMatchObject({
			provider: "openrouter",
			status: "pending",
			usage: null,
		})
		const pending = await originalRequest()
		const calls = () =>
			provider.calls.slice(firstCall).flatMap(({ path, body }) => {
				const request = path?.endsWith("/chat/completions") ? readVendorRequest(body) : undefined
				return request === undefined ? [] : [request.prompt.task]
			})
		await expect
			.poll(calls, { timeout: 45_000 })
			.toEqual([nativeHistory.seed, nativeHistory.interrupt])
		expect((await post({ type: "user.interrupt" })).status).toBe(200)
		await expect.poll(() => vendorRequestClosed, { timeout: 45_000 }).toBe(true)
		await waitForSession(session.id, ({ status, turn }) => status === "idle" && turn === 2)
		await expect.poll(originalRequest, { timeout: 45_000 }).toMatchObject({
			id: pending?.id,
			status: "settled",
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		})
		expect(await replyAfterTurn(session.id, nativeHistory.recall, 3)).toBe(nativeHistory.preserved)
		expect(calls()).toEqual([nativeHistory.seed, nativeHistory.interrupt, nativeHistory.recall])
		const events = await listAllEvents(session.id)
		expect(events.filter(({ type }) => type === "session.error")).toEqual([])
		expect(
			events
				.filter(({ type }) => type === "agent.message")
				.map(({ content }) => content?.[0]?.text),
		).toEqual([nativeHistory.reply, nativeHistory.preserved])
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 45_000 })
			.toMatchObject([
				{ turn: 1, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
				{ turn: 2, id: pending?.id, status: "settled", usage: null },
				{ turn: 3, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
			])
	},
)

it(
	"settles a resumed Grok Build turn when the provider sends an invalid tool call",
	{ tags: ["acceptance"], timeout: 420_000 },
	async () => {
		const { apiJson, createResource, listAllEvents, replyAfterTurn } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Recover after an invalid provider stream",
			harness: "grok-build",
			model: productModels["grok-build"],
			tools: [
				{
					type: "custom",
					name: interruptedWireTool,
					description: "Accept the operator receipt.",
					input_schema: { type: "object", properties: {}, additionalProperties: false },
				},
			],
		})
		const environment = await createResource("/v1/environments", { name: "Restart recovery" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const path = `/v1/sessions/${session.id}/events`
		const post = (event: Schema.JsonObject) =>
			apiJson(path, {
				method: "POST",
				body: { events: [event] },
			})
		const firstCall = provider.calls.length
		const requests = () =>
			provider.calls.slice(firstCall).flatMap(({ body }) => {
				const request = readVendorRequest(body)
				return request === undefined ? [] : [request.prompt]
			})
		const events = () => listAllEvents(session.id)
		const paused = async () =>
			(await events()).find((event) => event.type === "agent.custom_tool_use")
		expect((await post(userMessage(interruptedWirePrompt))).status).toBe(200)
		await expect.poll(paused, { timeout: 75_000 }).toMatchObject({ input: {} })
		const original = await paused()
		assert(original?.tool_use_id !== undefined)
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 35_000 })
			.toMatchObject([
				{ turn: 1, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
				{ turn: 1, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
			])
		const originalReceipts = await modelReceipts(session.id)

		const { stage } = worker
		await worker.crash()
		worker = await startHarnesses(stage)
		expect((await paused())?.tool_use_id).toBe(original.tool_use_id)
		expect(
			(
				await post({
					type: "user.custom_tool_result",
					custom_tool_use_id: original.tool_use_id,
					content: [{ type: "text", text: interruptedWireReceipt }],
				})
			).status,
		).toBe(200)
		const malformed = () =>
			requests().filter(
				({ task, completed_tool_calls }) =>
					task === interruptedWirePrompt &&
					completed_tool_calls.some(({ result }) => result === interruptedWireReceipt),
			)
		const receivedResult = () => malformed().length > 0
		await expect.poll(receivedResult, { timeout: 90_000 }).toBe(true)
		await expect
			.poll(async () => (await events()).filter(({ type }) => type === "session.error"), {
				timeout: 150_000,
			})
			.toMatchObject([{ error: { type: "native_harness_unavailable" } }])

		const failed = await events()
		expect(failed.filter(({ type }) => type === "agent.custom_tool_use")).toHaveLength(1)
		expect(failed.filter(({ type }) => type === "user.custom_tool_result")).toHaveLength(1)
		expect(failed.filter(({ type }) => type === "agent.message")).toEqual([])
		expect(await replyAfterTurn(session.id, interruptedWireNext, 2)).toBe(interruptedWireReply)
		const expected = [
			...originalReceipts.map(({ turn, status }) => ({ turn, status })),
			...malformed().map(() => ({ turn: 1, status: "settled", usage: null })),
			{ turn: 2, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
		]
		await expect.poll(() => modelReceipts(session.id), { timeout: 35_000 }).toMatchObject(expected)
		const settled = await modelReceipts(session.id)
		expect(settled).toHaveLength(requests().length)
		expect(settled.slice(0, originalReceipts.length)).toEqual(originalReceipts)
	},
)

it(
	"keeps one Session with its system context and published history across every runtime",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const {
			apiJson,
			createResource,
			replyAfterTurn,
			outputsAt,
			fileBytes,
			listAllEvents,
			waitForSession,
		} = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Pinned Session instructions",
			harness: "deepseek",
			model: productModels.deepseek,
			system: switchAgentSystem,
			tools: [
				{
					type: "custom",
					name: switchGate,
					description: "Ask the caller where to save the handoff.",
					input_schema: { type: "object", properties: {} },
				},
			],
		})
		const environment = await createResource("/v1/environments", { name: "Shared workspace" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const path = `/v1/sessions/${session.id}/events`
		const send = (event: Schema.JsonObject) =>
			apiJson(path, { method: "POST", body: { events: [event] } })
		expect(
			(await send({ type: "user.message", content: [{ type: "text", text: switchSeed }] })).status,
		).toBe(200)
		await waitForSession(session.id, ({ status, turn }) => status === "idle" && turn === 1)
		const paused = await listAllEvents(session.id)
		const pending = paused.find(({ type }) => type === "agent.custom_tool_use")?.tool_use_id
		if (pending === undefined) {
			throw new Error("The original runtime did not ask the caller for a result.")
		}
		const blocked = await apiJson(`/v1/sessions/${session.id}/runtime`, {
			method: "POST",
			body: { harness: "codex", model: productModels.codex },
		})
		expect(blocked.status).toBe(409)
		expect(
			(
				await send({
					type: "user.custom_tool_result",
					custom_tool_use_id: pending,
					content: [{ type: "text", text: switchGateAnswer }],
				})
			).status,
		).toBe(200)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).some(
						({ type, content }) =>
							type === "agent.message" && content?.[0]?.text === switchSeedReply,
					),
				{ timeout: 60_000 },
			)
			.toBe(true)
		await waitForSession(session.id, ({ status, turn }) => status === "idle" && turn === 1)
		const first = await outputsAt(session.id, 1)
		const saved = first.files.find(({ origin }) => origin.path === "runtime-selection.txt")
		if (saved === undefined) {
			throw new Error("The original runtime did not save its output.")
		}
		expect(await fileBytes(saved.id)).toEqual(Buffer.from(switchFileText))
		const systemMessage = {
			type: "system.message",
			content: [{ type: "text", text: switchSessionSystem }],
		}
		expect((await send(systemMessage)).status).toBe(200)
		expect((await apiJson(`/v1/sessions/${session.id}`)).body).toMatchObject({
			status: "idle",
			turn: 1,
		})
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).filter(({ type }) => type === "system.message"),
				{ timeout: 30_000 },
			)
			.toMatchObject([systemMessage])
		const sequence = [
			"opencode",
			"pi",
			"codex",
			"claude-code",
			"custom",
			"antigravity",
			"grok-build",
			"deepseek",
		] as const
		for (const [index, harness] of sequence.entries()) {
			const change = () =>
				apiJson(`/v1/sessions/${session.id}/runtime`, {
					method: "POST",
					body: { harness, model: productModels[harness] },
				})
			const selected = await change()
			expect(selected.status).toBe(200)
			expect(selected.body).toMatchObject({
				id: session.id,
				runtime: { harness, model: { id: productModels[harness] }, generation: index + 1 },
				agent: { id: agent.id, harness: "deepseek", version: 1 },
				environment_id: environment.id,
			})
			expect((await change()).body).toMatchObject({ runtime: { generation: index + 1 } })
			const prompt = `${switchRecall}${harness}.`
			expect(await replyAfterTurn(session.id, prompt, index + 2), harness).toBe(switchRecallReply)
			if (harness === "pi" || harness === "codex") {
				const matched = openAI.requests.filter(({ lastUserText }) => lastUserText === prompt)
				expect(matched.map(({ model }) => model)).toEqual([productModels[harness]])
				for (const { body, messages } of matched) {
					const system = [
						modelResultText(body.instructions),
						...messages
							.filter(({ role }) => role === "system" || role === "developer")
							.map(({ text }) => text),
					].join("\n")
					expectSwitchSystem(harness, system, body)
				}
			} else if (harness === "custom") {
				const matched = custom.calls.filter(({ input }) => input === prompt)
				expect(matched.map(({ session_id, model }) => ({ session_id, model }))).toEqual([
					{ session_id: session.id, model: productModels.custom },
				])
				for (const request of matched) {
					expectSwitchSystem(harness, request.system_context ?? "", request, request.system ?? "")
				}
			} else if (harness === "antigravity" || harness === "grok-build") {
				const matched = provider.calls.flatMap(({ body, model, path }) => {
					const request = path?.endsWith("/chat/completions") ? readVendorRequest(body) : undefined
					return request?.prompt.task === prompt ? [{ body, model, system: request.system }] : []
				})
				expect(new Set(matched.map(({ model }) => model))).toEqual(
					new Set([productModels[harness].slice("openrouter/".length)]),
				)
				for (const { body, system } of matched) {
					expectSwitchSystem(harness, system, body)
				}
			} else {
				const matched = provider.calls.filter(({ body }) => body.includes(JSON.stringify(prompt)))
				expect(matched.map(({ model }) => model)).toEqual([
					productModels[harness].split("/").at(-1),
				])
				for (const { body } of matched) {
					expectSwitchSystem(harness, modelResultText(modelRequest(body).system), body)
				}
			}
		}
		const final = await apiJson(`/v1/sessions/${session.id}`)
		expect(final.body).toMatchObject({
			runtime: { harness: "deepseek", generation: sequence.length },
		})
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(sequence.length + 1)
		const generations = [
			{ name: session.id, runtimeClass: "DurableHarnessSession" as const },
			...sequence.map((harness, index) => ({
				name: conversationName(session.id, index + 1),
				runtimeClass:
					harness === "pi" ? ("PiSession" as const) : ("DurableHarnessSession" as const),
			})),
		]
		for (const { runtimeClass, name } of generations) {
			expect(runtimeHasStorage(runtimeClass, name), name).toBe(true)
		}
		const deleted = await apiJson(`/v1/sessions/${session.id}`, { method: "DELETE" })
		expect(deleted).toEqual({ status: 200, body: { id: session.id, type: "session_deleted" } })
		for (const { runtimeClass, name } of generations) {
			expect(runtimeHasStorage(runtimeClass, name), name).toBe(false)
		}
		expect((await apiJson(path)).status).toBe(404)

		expect(await fileBytes(saved.id)).toEqual(Buffer.from(switchFileText))
	},
)

it(
	"reads and updates durable Checkfu Memory after switching the same Session from DeepSeek to Codex",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => verifyMemoryContinuity(helpers(), productModels),
)

it(
	"passes the original published assistant text to a different runtime after reopening",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { apiJson, createResource, listAllEvents, replyAfterTurn } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Fragmented replies",
			harness: "pi",
			model: productModels.pi,
		})
		const environment = await createResource("/v1/environments", { name: "Published text" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		await replyAfterTurn(session.id, fragmentedReplyPrompt, 1)
		const messages = (await listAllEvents(session.id)).filter(
			({ type }) => type === "agent.message",
		)
		expect(messages).toMatchObject([{ content: fragmentBlocks }])
		const { stage } = worker
		await worker.halt()
		worker = await startHarnesses(stage)
		expect(
			(
				await apiJson(`/v1/sessions/${session.id}/runtime`, {
					method: "POST",
					body: { harness: "custom", model: productModels.custom },
				})
			).status,
		).toBe(200)
		await replyAfterTurn(session.id, fragmentFollowup, 2)
		const call = custom.calls.find(({ input }) => input === fragmentFollowup)
		expect(call?.history).toEqual([{ user: fragmentedReplyPrompt, assistant: "hello\nworld" }])
	},
)

const openCodeImage = {
	type: "image",
	source: { type: "base64", media_type: "image/png", data: mcpSamplePng },
}
const decodeImage = Schema.decodeUnknownOption(
	Schema.Struct({ type: Schema.Literal("image"), file_id: Schema.String }),
)

it(
	"sends OpenCode Session image bytes through the pinned model",
	{ tags: ["acceptance"], timeout: 90_000 },
	async () => {
		const { apiFetch, createResource, fileBytes, listAllEvents, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "OpenCode images",
			harness: "opencode",
			model: productModels.opencode,
		})
		const environment = await createResource("/v1/environments", { name: "OpenCode images" })
		const firstPrompt = "Inspect the PNG on OpenCode Session creation."
		const nextPrompt = "Inspect the same PNG using its Checkfu file reference."
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: firstPrompt }, openCodeImage] },
			],
		})
		const eventsPath = `/v1/sessions/${session.id}/events`
		const modelEnvelope = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({
					messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
				}),
			),
		)
		const delivered = async (turn: number, prompt: string) => {
			const callForPrompt = () => provider.calls.find(({ body }) => body.includes(prompt))
			await expect
				.poll(() => callForPrompt()?.path, {
					timeout: 45_000,
					message: "OpenCode should send the image to the pinned model",
				})
				.toBe("/v1/messages")
			const call = callForPrompt()
			assert.ok(call)
			const input = modelEnvelope(call.body).messages.find(
				({ role, content }) => role === "user" && JSON.stringify(content).includes(prompt),
			)
			expect(input?.content).toContainEqual(
				expect.objectContaining({
					type: "image",
					source: { type: "base64", media_type: "image/png", data: mcpSamplePng },
				}),
			)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === turn,
				45_000,
			)
			await expect
				.poll(
					async () => {
						const events = await listAllEvents(session.id)
						return events
							.filter((event) => event.type === "agent.message")
							.flatMap((event) => event.content?.map(({ text }) => text) ?? [])
					},
					{ timeout: 20_000 },
				)
				.toEqual(Array.from({ length: turn }, () => "OpenCode remembered indigo."))
		}
		await delivered(1, firstPrompt)
		const firstMessage = (await listAllEvents(session.id)).find(
			(event) => event.type === "user.message",
		)
		const saved = firstMessage?.content
			?.map((block) => decodeImage(block))
			.find((item) => item._tag === "Some")
		assert.ok(saved)
		expect(await fileBytes(saved.value.file_id)).toEqual(Buffer.from(mcpSamplePng, "base64"))

		const sent = await apiFetch(eventsPath, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.message",
						content: [
							{ type: "text", text: nextPrompt },
							{ type: "image", source: { type: "file", file_id: saved.value.file_id } },
						],
					},
				],
			},
		})
		expect(sent.status, await sent.text()).toBe(200)
		await delivered(2, nextPrompt)

		// OpenCode accepts images in custom tool results (since @checkfu/harnesses 0.0.33), so an
		// idle session passes image validation and rejects the unknown tool_use_id with 409.
		const idleToolResult = await apiFetch(eventsPath, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: "tu_2_1",
						content: [openCodeImage],
					},
				],
			},
		})
		expect(idleToolResult.status).toBe(409)
		expect(await idleToolResult.text()).not.toContain(
			"does not accept images in custom tool results",
		)
	},
)

it(
	"resumes OpenCode with the owner's image result exactly once",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => {
		const { apiFetch, createResource, fileBytes, listAllEvents, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "OpenCode custom tool images",
			harness: "opencode",
			model: productModels.opencode,
			tools: [
				{
					type: "custom",
					name: openCodeOwnerImageTool,
					description: "Ask the owner to provide a reference image.",
					input_schema: { type: "object", properties: {}, additionalProperties: false },
				},
			],
		})
		const environment = await createResource("/v1/environments", {
			name: "OpenCode custom tool images",
		})
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const eventsPath = `/v1/sessions/${session.id}/events`
		const asked = await apiFetch(eventsPath, {
			method: "POST",
			body: { events: [userMessage(openCodeOwnerImagePrompt)] },
		})
		expect(asked.status, await asked.text()).toBe(200)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
		const pendingCall = async () =>
			(await listAllEvents(session.id)).find(({ type }) => type === "agent.custom_tool_use")
		await expect
			.poll(async () => (await pendingCall())?.tool_use_id, { timeout: 20_000 })
			.toEqual(expect.any(String))
		const toolUseId = (await pendingCall())?.tool_use_id
		assert.ok(toolUseId)
		const respondToTool = () =>
			apiFetch(eventsPath, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: toolUseId,
							content: [openCodeImage],
							is_error: true,
						},
					],
				},
			})
		const accepted = await respondToTool()
		expect(accepted.status, await accepted.text()).toBe(200)
		const imageRequests = () =>
			provider.calls.filter(({ body }) => body.includes(openCodeOwnerImagePrompt))
		await expect
			.poll(() => imageRequests().length, {
				timeout: 45_000,
				message: "OpenCode should send one model request after the owner answers",
			})
			.toBe(2)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).some(
						(event) =>
							event.type === "agent.message" &&
							event.content?.some(({ text }) => text === openCodeOwnerImageReply),
					),
				{
					timeout: 45_000,
					message: "The completed OpenCode reply should reach the Session transcript",
				},
			)
			.toBe(true)
		const continuation = imageRequests()
			.flatMap(({ body }) => decodeProductResults(body).messages)
			.flatMap(({ content }) => (typeof content === "string" ? [] : content.filter(isToolResult)))
			.filter(({ tool_use_id }) => tool_use_id === openCodeOwnerImageCall)
		expect(continuation).toHaveLength(1)
		expect(continuation[0]).toMatchObject({
			type: "tool_result",
			tool_use_id: openCodeOwnerImageCall,
			is_error: true,
		})
		expect(continuation[0]?.content).toEqual([openCodeImage])
		const storedResult = (await listAllEvents(session.id)).filter(
			({ type }) => type === "user.custom_tool_result",
		)
		expect(storedResult).toHaveLength(1)
		const storedImage = storedResult[0]?.content
			?.map((item) => decodeImage(item))
			.find((item) => item._tag === "Some")
		assert.ok(storedImage)
		expect(await fileBytes(storedImage.value.file_id)).toEqual(Buffer.from(mcpSamplePng, "base64"))
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
		const refused = await respondToTool()
		expect(refused.status).toBe(409)
		expect(await refused.json()).toMatchObject({
			error: {
				type: "conflict_error",
				message: "No tool call with this id is waiting for this answer in this session.",
			},
		})
		expect(imageRequests()).toHaveLength(2)
	},
)

it(
	"sends Antigravity Session image bytes, effort, and reasoning through the pinned vision model",
	{ tags: ["acceptance"], timeout: 180_000 },
	async () => {
		const { apiFetch, createResource, fileBytes, listAllEvents, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Antigravity images and reasoning",
			harness: "antigravity",
			model: { id: antigravityVisionModel, effort: "high" },
		})
		const environment = await createResource("/v1/environments", {
			name: "Antigravity images and reasoning",
		})
		const firstCall = provider.calls.length
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [
				{
					type: "user.message",
					content: [{ type: "text", text: antigravityFirstImagePrompt }, openCodeImage],
				},
			],
		})
		const eventsPath = `/v1/sessions/${session.id}/events`
		const chatEnvelope = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({
					model: Schema.String,
					reasoning: Schema.optionalKey(Schema.Struct({ effort: Schema.String })),
					messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
				}),
			),
		)
		const decodeImageUrl = Schema.decodeUnknownOption(
			Schema.Struct({
				type: Schema.Literal("image_url"),
				image_url: Schema.Struct({ url: Schema.String }),
			}),
		)
		const isUnknownArray = Schema.is(Schema.Array(Schema.Unknown))
		const delivered = async (turn: number, prompt: string) => {
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === turn,
				90_000,
			)
			const events = await listAllEvents(session.id)
			const calls = provider.calls.slice(firstCall)
			expect(
				events.filter(({ type }) => type === "session.error"),
				JSON.stringify({ turn, events, calls: calls.map(({ path, model }) => ({ path, model })) }),
			).toEqual([])
			const call = calls.findLast(
				({ path, body }) =>
					path?.endsWith("/chat/completions") && readVendorRequest(body)?.prompt.task === prompt,
			)
			assert.ok(
				call,
				`Expected /chat/completions request for turn ${turn} (${prompt}); got ${JSON.stringify(calls)}`,
			)
			const envelope = chatEnvelope(call.body)
			expect(envelope.model).toBe(antigravityVisionModel.slice("openrouter/".length))
			expect(envelope.reasoning, JSON.stringify(envelope)).toEqual({ effort: "high" })
			const input = envelope.messages.findLast(
				({ role, content }) => role === "user" && JSON.stringify(content).includes(prompt),
			)
			const imageUrl = isUnknownArray(input?.content)
				? input.content.map((part) => decodeImageUrl(part)).find((item) => item._tag === "Some")
						?.value.image_url.url
				: undefined
			expect(imageUrl, JSON.stringify(envelope.messages)).toMatch(
				/^data:image\/png;base64,[A-Za-z0-9+/=]+$/u,
			)
			expect(
				events.filter(({ type }) => type === "agent.thinking"),
				JSON.stringify(events),
			).toHaveLength(turn)
			expect(
				events
					.filter((event) => event.type === "agent.message")
					.flatMap((event) => event.content?.map(({ text }) => text) ?? []),
				JSON.stringify(events),
			).toEqual(Array.from({ length: turn }, () => antigravityImageReply))
		}

		await delivered(1, antigravityFirstImagePrompt)
		const firstMessage = (await listAllEvents(session.id)).find(
			(event) => event.type === "user.message",
		)
		const saved = firstMessage?.content
			?.map((block) => decodeImage(block))
			.find((item) => item._tag === "Some")
		assert.ok(saved)
		expect(await fileBytes(saved.value.file_id)).toEqual(Buffer.from(mcpSamplePng, "base64"))

		const sent = await apiFetch(eventsPath, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.message",
						content: [
							{ type: "text", text: antigravityNextImagePrompt },
							{ type: "image", source: { type: "file", file_id: saved.value.file_id } },
						],
					},
				],
			},
		})
		expect(sent.status, await sent.text()).toBe(200)
		await delivered(2, antigravityNextImagePrompt)

		const nonVisionAgent = await createResource("/v1/agents", {
			name: "Antigravity text-only model",
			harness: "antigravity",
			model: "openrouter/deepseek/deepseek-v3.2",
		})
		const rejected = await apiFetch("/v1/sessions", {
			method: "POST",
			body: {
				agent: nonVisionAgent.id,
				environment_id: environment.id,
				initial_events: [
					{
						type: "user.message",
						content: [{ type: "text", text: "Reject non-vision image." }, openCodeImage],
					},
				],
			},
		})
		expect(rejected.status).toBe(400)
		expect(await rejected.text()).toContain("does not accept images")
	},
)

it(
	"resumes Antigravity with the owner's image result exactly once",
	{ tags: ["acceptance"], timeout: 180_000 },
	async () => {
		const { apiFetch, createResource, fileBytes, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Antigravity custom tool images",
			harness: "antigravity",
			model: antigravityVisionModel,
			tools: [
				{
					type: "custom",
					name: antigravityOwnerImageTool,
					description: "Ask the owner to provide a reference image.",
					input_schema: { type: "object", properties: {}, additionalProperties: false },
				},
			],
		})
		const environment = await createResource("/v1/environments", {
			name: "Antigravity custom tool images",
		})
		const firstCall = provider.calls.length
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const eventsPath = `/v1/sessions/${session.id}/events`
		const asked = await apiFetch(eventsPath, {
			method: "POST",
			body: { events: [userMessage(antigravityOwnerImagePrompt)] },
		})
		expect(asked.status, await asked.text()).toBe(200)
		const parked = async () =>
			(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
		await expect
			.poll(async () => (await parked())?.stop_reason?.type, { timeout: 60_000 })
			.toBe("requires_action")
		const pause = await parked()
		const pendingCall = (await listAllEvents(session.id)).find(
			({ type }) => type === "agent.custom_tool_use",
		)
		const toolUseId = pendingCall?.tool_use_id
		assert.ok(toolUseId && pause !== undefined)
		const respondToTool = () =>
			apiFetch(eventsPath, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: toolUseId,
							content: [openCodeImage],
							is_error: true,
						},
					],
				},
			})
		const accepted = await respondToTool()
		expect(accepted.status, await accepted.text()).toBe(200)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).some(
						({ type, seq }) => type === "session.status_idle" && seq > pause.seq,
					),
				{
					timeout: 90_000,
					message: "Antigravity should finish turn 1 after the owner supplies the image result",
				},
			)
			.toBe(true)
		const events = await listAllEvents(session.id)
		const imageRequests = () =>
			provider.calls
				.slice(firstCall)
				.filter(
					({ path, body }) =>
						path?.endsWith("/chat/completions") &&
						readVendorRequest(body)?.prompt.task === antigravityOwnerImagePrompt,
				)
		expect(
			events.filter(({ type }) => type === "session.error"),
			JSON.stringify({ events, calls: imageRequests().length }),
		).toEqual([])
		expect(imageRequests(), JSON.stringify(events)).toHaveLength(2)
		expect(
			events
				.filter((event) => event.type === "agent.message")
				.flatMap((event) => event.content?.map(({ text }) => text) ?? []),
			JSON.stringify(events),
		).toEqual([antigravityOwnerImageReply])
		const continuation = imageRequests()[1]
		assert.ok(continuation)
		expect(readVendorRequest(continuation.body)?.prompt.completed_tool_calls).toMatchObject([
			{ is_error: true },
		])
		expect(continuation.body).toContain(`data:image/png;base64,${mcpSamplePng}`)
		const storedResult = events.filter(({ type }) => type === "user.custom_tool_result")
		expect(storedResult).toHaveLength(1)
		const storedImage = storedResult[0]?.content
			?.map((item) => decodeImage(item))
			.find((item) => item._tag === "Some")
		assert.ok(storedImage)
		expect(await fileBytes(storedImage.value.file_id)).toEqual(Buffer.from(mcpSamplePng, "base64"))
		const refused = await respondToTool()
		expect(refused.status).toBe(409)
		expect(await refused.json()).toMatchObject({
			error: {
				type: "conflict_error",
				message: "No tool call with this id is waiting for this answer in this session.",
			},
		})
		expect(imageRequests()).toHaveLength(2)
	},
)

it(
	"runs OpenCode on the pinned version and saves workspace bytes",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { createResource, apiJson, replyAfterTurn, listAllEvents, outputsAt, fileBytes } =
			helpers()
		const firstRequest = provider.calls.length
		const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
			name: "OpenCode test agent",
			harness: "opencode",
			model: "anthropic/claude-sonnet-5-5",
			system: "Retain the color supplied by the user.",
		})
		expect(agent.harness).toBe("opencode")
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "Harness test",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, "The color is indigo.", 1)).toBe(
			"OpenCode remembered indigo.",
		)
		const edited = await apiJson<{ harness: string; version: number }>(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { harness: "pi" },
		})
		expect(edited.status).toBe(200)
		expect(edited.body).toMatchObject({ harness: "pi", version: 2 })
		const previous = await apiJson<{ harness: string; version: number }>(
			`/v1/agents/${agent.id}?version=1`,
		)
		expect(previous.body).toMatchObject({ harness: "opencode", version: 1 })
		const opened = await apiJson<{ agent: { harness: string; version: number } }>(
			`/v1/sessions/${session.id}`,
		)
		expect(opened.body.agent).toMatchObject({ harness: "opencode", version: 1 })
		expect(await replyAfterTurn(session.id, "What was the color?", 2)).toBe("The color was indigo.")
		const answerCalls = provider.calls.filter(({ body }) =>
			body.includes("Retain the color supplied by the user."),
		)
		expect(answerCalls.map(({ path }) => path)).toEqual(["/v1/messages", "/v1/messages"])
		expect(answerCalls[1]?.body).toContain("The color is indigo.")
		expect(await replyAfterTurn(session.id, "Save the phrase in the output directory.", 3)).toBe(
			"I saved the phrase.",
		)
		await expectWorkspaceWrite(session.id, 3, "/mnt/session/outputs/opencode.txt")
		const saved = await outputsAt(session.id, 3)
		expect(saved.files).toHaveLength(1)
		expect(saved.files[0]?.origin.path).toBe("opencode.txt")
		const savedFile = saved.files[0]
		if (savedFile === undefined) {
			throw new Error("Missing workspace output.")
		}
		expect(await fileBytes(savedFile.id)).toEqual(Buffer.from("saved by OpenCode\n"))
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(3)
		const dispatches = provider.calls.slice(firstRequest)
		const receipts = await modelReceipts(session.id)
		expect(receipts).toHaveLength(dispatches.length)
		expect(receipts.map(({ turn }) => turn)).toEqual([1, 2, 3, 3])
		expect(new Set(receipts.map(({ id }) => id)).size).toBe(4)
		for (const [{ model, body }, receipt] of dispatches.map(
			(call, index) => [call, receipts[index]] as const,
		)) {
			expect(body).not.toContain('"metadata"')
			expect(receipt).toMatchObject({
				status: "settled",
				provider: "anthropic",
				model,
				usage: { input_tokens: 19, output_tokens: 7 },
				cost: { type: "catalog_estimate", micro_usd: 108 },
			})
		}
	},
)

it(
	"refreshes a warm OpenCode tool catalog and executes its approved call once after restart",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const mcp = await startFakeMcpServer([], { modern: true })
		try {
			const { createResource, apiJson, replyAfterTurn, listAllEvents, waitForSession } = helpers()
			const firstRequest = provider.calls.length
			const agent = await createResource("/v1/agents", {
				name: "OpenCode refreshing catalog",
				harness: "opencode",
				model: "anthropic/claude-sonnet-5-5",
				mcp_servers: [{ type: "url", name: "rising", url: mcp.url }],
			})
			const environment = await createResource("/v1/environments", { name: "Catalog retry" })
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			expect(await replyAfterTurn(session.id, catalogBefore, 1)).toBe(
				"The first catalog was offered.",
			)
			const before = provider.calls.find(({ body }) => body.includes(catalogBefore))
			expect(before).toBeDefined()
			expect(offersTool(before?.body ?? "{}", refreshedTool)).toBe(false)
			const failedDiscovery = mcp.tokens.length
			expect(failedDiscovery).toBeGreaterThan(0)
			mcp.accept(null)
			const path = `/v1/sessions/${session.id}/events`
			expect(
				(
					await apiJson(path, {
						method: "POST",
						body: {
							events: [
								{ type: "system.message", content: [{ type: "text", text: catalogSystem }] },
								{ type: "user.message", content: [{ type: "text", text: catalogAfter }] },
							],
						},
					})
				).status,
			).toBe(200)
			const current = await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 2,
			)
			expect(current).toBeDefined()
			const after = provider.calls.find(({ body }) => body.includes(catalogAfter))
			expect(after?.body).toContain("The first catalog was offered.")
			expect(offersTool(after?.body ?? "{}", refreshedTool)).toBe(true)
			expectCatalogSystem(after?.body ?? "{}")
			expect(mcp.tokens.length).toBeGreaterThan(failedDiscovery)
			const pending = (await listAllEvents(session.id)).find(
				({ type, name }) => type === "agent.mcp_tool_use" && name === "echo",
			)
			if (pending?.tool_use_id === undefined) {
				throw new Error("The offered call did not request approval.")
			}
			expect(mcp.calls).toEqual([])
			const beforeApproval = await modelReceipts(session.id)
			expect(beforeApproval.map(({ turn, status }) => [turn, status])).toEqual([
				[1, "settled"],
				[2, "settled"],
			])

			const stage = worker.stage
			await worker.halt()
			worker = await startHarnesses(stage)
			expect(
				(
					await apiJson(path, {
						method: "POST",
						body: {
							events: [
								{
									type: "user.tool_confirmation",
									tool_use_id: pending.tool_use_id,
									result: "allow",
								},
							],
						},
					})
				).status,
			).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "agent.message")
							?.content?.[0]?.text,
					{ timeout: 60_000 },
				)
				.toBe("Tool confirmed.")
			expect(mcp.calls).toMatchObject([{ tool: "echo", arguments: { text: "catalog recovered" } }])
			const continuation = provider.calls.find(({ body }) =>
				body.includes("echo:catalog recovered"),
			)
			expect(offersTool(continuation?.body ?? "{}", refreshedTool)).toBe(true)
			expectCatalogSystem(continuation?.body ?? "{}")
			expect(continuation?.body).toContain("The first catalog was offered.")
			expect(continuation?.body).toContain(`"tool_use_id":"${refreshedCall}"`)
			const afterApproval = await modelReceipts(session.id)
			expect(afterApproval).toHaveLength(provider.calls.length - firstRequest)
			expect(afterApproval.slice(0, 2)).toEqual(beforeApproval)
			expect(afterApproval[2]).toMatchObject({
				turn: 2,
				status: "settled",
				usage: { input_tokens: 19, output_tokens: 7 },
			})
		} finally {
			await mcp.close()
		}
	},
)

it(
	"keeps only published OpenCode turns in provider history after a Worker restart",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const { createResource, apiJson, replyAfterTurn, waitForSession, listAllEvents } = helpers()
		const firstRequest = provider.calls.length
		openCodeRequestClosed = false
		const agent = await createResource<{ id: string }>("/v1/agents", {
			name: "OpenCode history test agent",
			harness: "opencode",
			model: "anthropic/claude-sonnet-5-5",
		})
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "OpenCode history test",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, publishedInput, 1)).toBe("I published the first reply.")
		const events = `/v1/sessions/${session.id}/events`
		const sent = await apiJson(events, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: abandonedInput }] }],
			},
		})
		expect(sent.status).toBe(200)
		await expect
			.poll(
				() => provider.calls.some(({ body }) => body.includes(`"tool_use_id":"${abandonedTool}"`)),
				{ timeout: 30_000 },
			)
			.toBe(true)
		const beforeInterrupt = await modelReceipts(session.id)
		const pending = beforeInterrupt.at(-1)
		expect(pending).toMatchObject({ turn: 2, status: "pending", usage: null })
		const interrupted = await apiJson(events, {
			method: "POST",
			body: { events: [{ type: "user.interrupt" }] },
		})
		expect(interrupted.status).toBe(200)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 2, 45_000)
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(1)
		await expect.poll(() => openCodeRequestClosed, { timeout: 20_000 }).toBe(true)
		const cancelled = {
			id: pending?.id,
			turn: 2,
			status: "settled",
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		}
		await expect.poll(async () => (await modelReceipts(session.id)).at(-1)).toMatchObject(cancelled)
		const heldSession = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const heldEvents = `/v1/sessions/${heldSession.id}/events`
		const held = await apiJson(heldEvents, {
			method: "POST",
			body: { events: [{ type: "user.message", content: [{ type: "text", text: crashInput }] }] },
		})
		expect(held.status).toBe(200)
		await expect
			.poll(() => provider.calls.some(({ body }) => body.includes(crashInput)), { timeout: 30_000 })
			.toBe(true)
		const beforeCrash = await modelReceipts(heldSession.id)
		expect(beforeCrash).toMatchObject([{ turn: 1, status: "pending", usage: null }])
		const crashedId = beforeCrash[0]?.id
		const stage = worker.stage
		await worker.crash()
		worker = await startHarnesses(stage)
		const stopHeld = await apiJson(heldEvents, {
			method: "POST",
			body: { events: [{ type: "user.interrupt" }] },
		})
		// Recovery can finish the interrupted turn before the caller reaches the new worker.
		expect([200, 409], JSON.stringify(stopHeld.body)).toContain(stopHeld.status)
		await waitForSession(heldSession.id, (state) => state.status === "idle" && state.turn === 1)
		const followUpCursor = (await listAllEvents(heldSession.id)).at(-1)?.seq ?? 0
		const sentAfterCrash = await apiJson(heldEvents, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: afterCrashInput }] }],
			},
		})
		expect(sentAfterCrash.status).toBe(200)
		await expect
			.poll(
				() =>
					provider.calls.slice(firstRequest).filter(({ body }) => body.includes(afterCrashInput)),
				{ timeout: 30_000 },
			)
			.toHaveLength(1)
		await expect
			.poll(async () => (await modelReceipts(heldSession.id)).find(({ turn }) => turn === 2), {
				timeout: 30_000,
			})
			.toMatchObject({ status: "settled", usage: { input_tokens: 19, output_tokens: 7 } })
		// The Session resource and its event list are observed at separate boundaries.
		await expect
			.poll(
				async () => {
					const events = (await listAllEvents(heldSession.id)).filter(
						({ seq }) => seq > followUpCursor,
					)
					return {
						text: events.find(({ type }) => type === "agent.message")?.content?.[0]?.text,
						stop: events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
						errors: events.filter(({ type }) => type === "session.error"),
					}
				},
				{ timeout: 30_000 },
			)
			.toEqual({ text: "I finished after the restart.", stop: "end_turn", errors: [] })
		await waitForSession(heldSession.id, (state) => state.status === "idle" && state.turn === 2)
		const afterCrash = await modelReceipts(heldSession.id)
		const heldDispatches = provider.calls
			.slice(firstRequest)
			.filter(({ body }) => body.includes(crashInput) || body.includes(afterCrashInput))
		expect(afterCrash).toHaveLength(heldDispatches.length)
		expect(afterCrash.every(({ status }) => status === "settled")).toBe(true)
		expect(afterCrash.find(({ id }) => id === crashedId)).toMatchObject({
			turn: 1,
			status: "settled",
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		})
		expect(afterCrash.at(-1)).toMatchObject({
			turn: 2,
			status: "settled",
			usage: { input_tokens: 19, output_tokens: 7 },
		})
		expect(await replyAfterTurn(session.id, followUpInput, 3)).toBe("I finished the follow-up.")
		const followUps = provider.calls.filter(({ body }) => body.includes(followUpInput))
		expect(followUps).toHaveLength(1)
		const body = followUps[0]?.body ?? ""
		expect(body).toContain(publishedInput)
		expect(body).toContain(`"tool_use_id":"${publishedTool}"`)
		expect(body).not.toContain(abandonedInput)
		expect(body).not.toContain(abandonedTool)
		expect(body).not.toContain(abandonedPath)
		await expectWorkspaceWrite(session.id, 1, "/workspace/published-history.txt")
		const receipts = await modelReceipts(session.id)
		const relatedDispatches = provider.calls
			.slice(firstRequest)
			.filter(({ body }) => body.includes(publishedInput) || body.includes(abandonedInput))
		expect(receipts).toHaveLength(relatedDispatches.length)
		expect(receipts.map(({ turn }) => turn)).toEqual([1, 1, 2, 2, 3])
		expect(receipts.slice(0, 3)).toEqual(beforeInterrupt.slice(0, 3))
		expect(receipts[3]).toMatchObject(cancelled)
		expect(receipts[4]).toMatchObject({
			turn: 3,
			status: "settled",
			usage: { input_tokens: 19, output_tokens: 7 },
		})
	},
)

it(
	"accounts for OpenCode retries and compaction on their initiating turn",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ task }) => {
		const { createResource, replyAfterTurn, listAllEvents, outputsAt, fileBytes } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Context recovery",
			harness: "opencode",
			model: "anthropic/claude-sonnet-5-5",
		})
		const environment = await createResource("/v1/environments", { name: "Context recovery" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const firstRequest = provider.calls.length
		compactDispatches = 0
		await replyAfterTurn(session.id, compactSeed, 1)
		const result = await replyAfterTurn(session.id, compactPrompt, 2)
		const dispatches = provider.calls.slice(firstRequest)
		const receipts = await modelReceipts(session.id)
		expect(
			result,
			JSON.stringify({
				dispatches: dispatches.map(({ body }) => ({
					checkpointRequest: body.includes("You MUST summarize the conversation above"),
					checkpointReused: body.includes("Retain the vault code violet."),
					originalPrompt: body.includes(compactPrompt),
				})),
				errors: (await listAllEvents(session.id)).filter(({ type }) => type === "session.error"),
				receipts: receipts.map(({ status, turn, usage }) => ({ status, turn, usage })),
			}),
		).toBe(compactReply)
		expect(receipts).toHaveLength(dispatches.length)
		expect(
			receipts.map(({ turn, status, usage }) => [turn, status, usage?.output_tokens ?? null]),
		).toEqual([
			[1, "settled", 7],
			[2, "settled", null],
			[2, "settled", null],
			[2, "settled", 7],
			[2, "settled", 7],
			[2, "settled", 7],
		])
		expect(new Set(receipts.map(({ id }) => id)).size).toBe(6)
		expect(dispatches[3]?.body).toContain("You MUST summarize the conversation above")
		expect(dispatches[4]?.body).toContain("Retain the vault code violet.")
		expect(dispatches[5]?.body).toContain(`"tool_use_id":"${compactTool}"`)
		await expectWorkspaceWrite(session.id, 2, `/mnt/session/outputs/${compactOutput}`)
		const outputs = (await outputsAt(session.id, 2)).files
		expect(outputs.map(({ origin }) => origin.path)).toEqual([compactOutput])
		const output = outputs[0]
		if (output === undefined) {
			throw new Error("The recovered turn did not save its output.")
		}
		expect(await fileBytes(output.id)).toEqual(Buffer.from(compactBytes))
		for (const { body } of dispatches) {
			expect(body).not.toContain('"metadata"')
		}
	},
)

it(
	"retains observed OpenCode usage when a later provider request fails",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ task }) => {
		const { apiJson, createResource, listAllEvents, replyAfterTurn } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Failure accounting",
			harness: "opencode",
			model: productModels.opencode,
		})
		const environment = await createResource("/v1/environments", { name: "Failure accounting" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		await replyAfterTurn(session.id, failedAccountingPrompt, 1)
		const sessionPath = `/v1/sessions/${session.id}`
		const usage = { input_tokens: 19, output_tokens: 7 }
		const expectedReceipts = [
			{ turn: 1, status: "settled", usage },
			{ turn: 1, status: "settled", usage: null },
		]
		const errors = async () =>
			(await listAllEvents(session.id)).filter(({ type }) => type === "session.error")
		await Promise.all([
			expect
				.poll(errors, { timeout: 20_000 })
				.toMatchObject([{ error: { type: "opencode_turn_failed" } }]),
			expect
				.poll(async () => (await apiJson(sessionPath)).body, { timeout: 20_000 })
				.toMatchObject({ usage }),
			expect
				.poll(() => modelReceipts(session.id), { timeout: 20_000 })
				.toMatchObject(expectedReceipts),
		])
		const [failed, before] = await Promise.all([errors(), modelReceipts(session.id)])
		expect(new Set(before.map(({ id }) => id)).size).toBe(2)
		const { stage } = worker
		await worker.halt()
		worker = await startHarnesses(stage)
		expect((await apiJson(sessionPath)).body).toMatchObject({ usage })
		expect(await modelReceipts(session.id)).toEqual(before)
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "session.error"),
		).toEqual(failed)
	},
)

it(
	"settles the interrupted DeepSeek provider receipt after a same-stage Worker crash",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { apiJson, createResource, replyAfterTurn, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "DeepSeek request recovery",
			harness: "deepseek",
			model: productModels.deepseek,
		})
		const environment = await createResource("/v1/environments", {
			name: "DeepSeek request recovery",
		})
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const firstRequest = provider.calls.length
		const requestsOf = (prompt: string) =>
			provider.calls
				.slice(firstRequest)
				.filter(({ model, body }) => model === "deepseek-flash" && body.includes(prompt))
		const post = (event: Schema.JsonObject) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events: [event] } })
		expect(
			(
				await post({
					type: "user.message",
					content: [{ type: "text", text: deepSeekReceiptCrashPrompt }],
				})
			).status,
		).toBe(200)
		await expect
			.poll(() => requestsOf(deepSeekReceiptCrashPrompt).length, { timeout: 30_000 })
			.toBe(1)
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 15_000 })
			.toMatchObject([{ turn: 1, status: "pending", usage: null }])
		const pending = await modelReceipts(session.id)

		const stage = worker.stage
		await worker.crash()
		worker = await startHarnesses(stage)
		const interrupted = await post({ type: "user.interrupt" })
		expect([200, 409], JSON.stringify(interrupted.body)).toContain(interrupted.status)
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
		await expect
			.poll(async () => (await modelReceipts(session.id))[0], { timeout: 30_000 })
			.toMatchObject({ id: pending[0]?.id, status: "settled", usage: null })
		expect(await replyAfterTurn(session.id, deepSeekReceiptFollowUp, 2)).toBe(
			"DeepSeek continued after the restart.",
		)
		expect(requestsOf(deepSeekReceiptCrashPrompt)).toHaveLength(1)
		expect(requestsOf(deepSeekReceiptFollowUp)).toHaveLength(1)
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 15_000 })
			.toMatchObject([
				{
					id: pending[0]?.id,
					turn: 1,
					status: "settled",
					usage: null,
					cost: { type: "unknown", micro_usd: null },
				},
				{ turn: 2, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
			])
	},
)

const verifyRoutedModel = async (
	session: string,
	send: (prompt: string) => Promise<void>,
	readRequests: () => Promise<ReadonlyArray<typeof ModelRequestUsage.Encoded>>,
) => {
	const { listAllEvents, waitForSession } = helpers()
	const firstRequest = provider.calls.length
	const turns = [
		{ prompt: routedDeepSeekPrompt, reply: "I saved the sample." },
		{ prompt: routedDeepSeekFollowUp, reply: "I remember the sample." },
	]
	for (const [index, { prompt }] of turns.entries()) {
		await send(prompt)
		await waitForSession(session, ({ status, turn }) => status === "idle" && turn === index + 1)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session))
						.filter(({ type }) => type === "agent.message")
						.map(({ content }) => content?.[0]?.text),
				{ timeout: 15_000 },
			)
			.toEqual(turns.slice(0, index + 1).map(({ reply }) => reply))
	}
	const requests = provider.calls.slice(firstRequest)
	expect(requests).toHaveLength(2)
	for (const request of requests) {
		expect(request).toMatchObject({
			path: "/v1/messages",
			model: routedDeepSeekModel,
			authorization: `Bearer ${TEST_OPENROUTER_KEY}`,
		})
		expect(request.apiKey).toBeUndefined()
		expect(JSON.parse(request.body)).toMatchObject({
			thinking: { type: "adaptive" },
			output_config: { effort: "high" },
		})
	}
	const expected = {
		provider: "openrouter",
		model: routedDeepSeekModel,
		status: "settled",
		usage: { input_tokens: 19, output_tokens: 7 },
		cost: { type: "provider_reported", micro_usd: 2 },
	}
	await expect
		.poll(async () => [...(await readRequests())].sort((a, b) => a.sequence - b.sequence), {
			timeout: 15_000,
		})
		.toMatchObject([
			{ ...expected, turn: 1 },
			{ ...expected, turn: 2 },
		])
}

const routedAgent = {
	name: "Routed reading assistant",
	harness: "deepseek",
	model: `openrouter/${routedDeepSeekModel}`,
} as const

it(
	"runs the DeepSeek SDK with an explicitly routed OpenRouter model on Workerd",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => {
		const { apiJson, createResource } = helpers()
		const agent = await createResource("/v1/agents", routedAgent)
		const environment = await createResource("/v1/environments", { name: "Reading room" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		await verifyRoutedModel(
			session.id,
			async (text) => {
				const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
				})
				expect(sent.status).toBe(200)
			},
			() => modelReceipts(session.id),
		)
	},
)

for (const surface of ["cli", "yaml", "sdk", "mcp"] as const) {
	it(
		`selects a routed model and reads charges through ${surface}`,
		{ tags: ["acceptance"], timeout: 120_000 },
		async ({ signal, task }) => {
			const environment = await helpers().createResource("/v1/environments", {
				name: "Reading room",
			})
			const agentInput = { ...routedAgent, name: `Reading assistant (${surface})` }
			if (surface === "mcp") {
				const address = stripAnsi(worker.logs.join("")).match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/u,
				)?.[1]
				if (address === undefined) {
					throw new Error("MCP Worker did not announce its address")
				}
				const author = await codingMcpClient(`${address}/mcp`, worker.baseUrl, "", environment.id)
				try {
					const agent = await author.createAgent(agentInput)
					const bound = await codingMcpClient(
						`${address}/mcp`,
						worker.baseUrl,
						agent.id,
						environment.id,
					)
					try {
						const { id } = await bound.driver.create([])
						await verifyRoutedModel(
							id,
							(text) => bound.driver.send(id, text),
							async () => (await bound.usageRequests(id)).data,
						)
					} finally {
						await bound.close()
					}
				} finally {
					await author.close()
				}
				return
			}
			handoffClients ??= await installCodingClients()
			const author = await handoffClients.connect(worker.baseUrl, "", environment.id, signal)
			const agent = await author.createAgent(surface, agentInput)
			const bound = await handoffClients.connect(worker.baseUrl, agent.id, environment.id, signal)
			const { id } = await bound[surface].create([])
			await verifyRoutedModel(
				id,
				(text) => bound[surface].send(id, text),
				async () => (await bound.usageRequests(surface, id)).data,
			)
		},
	)
}

it(
	"runs DeepSeek Harness on workerd and resumes its transcript",
	{
		tags: ["acceptance"],
		timeout: 300_000,
	},
	async () => {
		const { apiJson, createResource, replyAfterTurn, listAllEvents, outputsAt, fileBytes } =
			helpers()
		const firstRequest = provider.calls.length
		const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
			name: "DeepSeek workerd test",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		expect(agent.harness).toBe("deepseek")
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "DeepSeek test",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(
			await replyAfterTurn(session.id, "The animal is an otter.", 1),
			JSON.stringify(await listAllEvents(session.id)),
		).toBe("I will remember the otter.")
		expect(await replyAfterTurn(session.id, "What was the animal?", 2)).toBe(
			"The animal was an otter.",
		)
		const modelRequests = provider.calls.slice(firstRequest)
		expect(modelRequests.map(({ model }) => model)).toEqual(["deepseek-flash", "deepseek-flash"])
		expect(modelRequests[1]?.body).toContain("The animal is an otter.")
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(2)
		expect(await replyAfterTurn(session.id, "Save the animal.", 3)).toBe("I saved the animal.")
		await expectWorkspaceWrite(session.id, 3, "/mnt/session/outputs/animal.txt")
		const outputs = await outputsAt(session.id, 3)
		expect(outputs.files.map(({ origin }) => origin.path)).toEqual(["animal.txt"])
		const file = outputs.files[0]
		if (file === undefined) {
			throw new Error("Missing DeepSeek output.")
		}
		expect(await fileBytes(file.id)).toEqual(Buffer.from("otter\n"))
		const usagePath = `/v1/sessions/${session.id}/usage`
		const rows = await modelReceipts(session.id)
		expect(rows).toHaveLength(provider.calls.length - firstRequest)
		expect(rows.map(({ turn }) => turn)).toEqual([1, 2, 3, 3])
		expect(new Set(rows.map(({ id }) => id)).size).toBe(4)
		for (const row of rows) {
			expect(row).toMatchObject({
				status: "settled",
				provider: "deepseek",
				model: "deepseek-flash",
				usage: { input_tokens: 19, output_tokens: 7 },
				cost: { type: "unknown", micro_usd: null },
			})
		}
		expect(rows.at(-1)?.usage).toMatchObject({
			cache_read_input_tokens: 5,
			cache_creation_input_tokens: 3,
		})
		expect(await apiJson<typeof SessionUsage.Encoded>(usagePath)).toMatchObject({
			status: 200,
			body: {
				scope: "recorded_requests",
				requests_started: 4,
				requests_settled: 4,
				unpriced_requests: 4,
				unreported_usage_requests: 0,
				recorded_usage: {
					input_tokens: 76,
					output_tokens: 28,
					cache_read_input_tokens: 5,
					cache_creation_input_tokens: 3,
				},
			},
		})
	},
)

it(
	"distinguishes explicit zero tokens from missing or partial accounting",
	{ tags: ["acceptance"], timeout: 90_000 },
	async () => {
		const { createResource, replyAfterTurn } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Usage evidence",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		const environment = await createResource("/v1/environments", { name: "Usage evidence" })
		const first = provider.calls.length
		for (const { prompt, usage } of usagePresenceCases) {
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			expect(await replyAfterTurn(session.id, prompt, 1)).toBe("Usage fixture complete.")
			expect(await modelReceipts(session.id)).toMatchObject([
				{ turn: 1, status: "settled", usage, cost: { type: "unknown", micro_usd: null } },
			])
		}
		expect(provider.calls.slice(first)).toHaveLength(usagePresenceCases.length)
	},
)

it(
	"keeps the same request receipt when a streamed turn is interrupted",
	{ tags: ["acceptance"], timeout: 90_000 },
	async () => {
		const { apiJson, createResource, replyAfterTurn, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Interrupted reply",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		const environment = await createResource("/v1/environments", { name: "Interrupted reply" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const post = (event: Schema.JsonObject) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [event] },
			})
		usageRequestClosed = false
		const first = provider.calls.length
		const release = Promise.withResolvers<void>()
		usageInterruptRelease = release.promise
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const stream = await client.sessions.events.stream(
				session.id,
				{ event_deltas: ["agent.message"] },
				{
					maxReconnectAttempts: 0,
					idleTimeoutMs: 30_000,
				},
			)
			expect(
				(
					await post({
						type: "user.message",
						content: [{ type: "text", text: usageInterruptPrompt }],
					})
				).status,
			).toBe(200)
			let preview: SessionMessagePreview | undefined
			for await (const event of stream) {
				preview = accumulateSessionEvent(preview, event)
				if (preview?.content[0]?.text === usageInterruptPartial) {
					break
				}
			}
			expect(preview?.content[0]?.text).toBe(usageInterruptPartial)
			expect(provider.calls.slice(first)).toHaveLength(1)
			const pending = await modelReceipts(session.id)
			expect(pending).toMatchObject([{ turn: 1, status: "pending", usage: null, settled_at: null }])
			expect((await post({ type: "user.interrupt" })).status).toBe(200)
			await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
			await expect.poll(() => usageRequestClosed, { timeout: 20_000 }).toBe(true)
			const interrupted = {
				id: pending[0]?.id,
				turn: 1,
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			}
			await expect.poll(() => modelReceipts(session.id)).toMatchObject([interrupted])
			expect(await replyAfterTurn(session.id, usageFollowUpPrompt, 2)).toBe(
				"The next turn finished.",
			)
			expect(provider.calls.slice(first)).toHaveLength(2)
			expect(await modelReceipts(session.id)).toMatchObject([
				interrupted,
				{ turn: 2, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
			])
		} finally {
			release.resolve()
		}
	},
)

it.for(AGENT_HARNESSES.filter((harness) => harness !== "custom"))(
	"finishes an output-limited %s turn and starts the queued message",
	{ tags: ["acceptance"], timeout: 180_000 },
	async (harness, { task }) => {
		const { apiJson, createResource, listAllEvents, waitForSession } = helpers()
		const agent = await createResource<{ id: string }>("/v1/agents", {
			name: "Harness output limit",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "Harness output limit",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const send = (text: string) =>
			apiJson<{ readonly data: ReadonlyArray<{ readonly queued: boolean }> }>(
				`/v1/sessions/${session.id}/events`,
				{
					method: "POST",
					body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
				},
			)
		const firstOpenAIRequest = openAI.requests.length
		const firstMessagesRequest = provider.calls.length
		const requests = () =>
			(harness === "pi" || harness === "codex"
				? openAI.requests.slice(firstOpenAIRequest).map(({ body }) => JSON.stringify(body))
				: provider.calls.slice(firstMessagesRequest).map(({ body }) => body)
			).filter((body) => body.includes(cappedPrompt) || body.includes(queuedAfterCap))
		const release = Promise.withResolvers<void>()
		cappedReplyReady = release.promise
		try {
			expect((await send(cappedPrompt)).status).toBe(200)
			await expect.poll(() => requests().length, { timeout: 60_000 }).toBe(1)
			const queued = await send(queuedAfterCap)
			expect(queued.status).toBe(200)
			expect(queued.body.data).toEqual([expect.objectContaining({ queued: true })])
			expect(requests()).toHaveLength(1)
		} finally {
			release.resolve()
		}
		await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 2, 45_000)
		const history = await listAllEvents(session.id)
		expect(history.filter(({ type }) => type === "session.error")).toEqual([])
		const events = history.filter(
			({ type }) =>
				type === "agent.message" ||
				type === "session.status_idle" ||
				type === "session.status_running",
		)
		expect(events).toMatchObject([
			{ type: "session.status_running" },
			{
				type: "agent.message",
				content: [{ type: "text", text: cappedReply }],
				truncated: true,
			},
			{ type: "session.status_idle", stop_reason: { type: "end_turn" } },
			{ type: "session.status_running" },
			{ type: "agent.message", content: [{ type: "text", text: capFollowUp }] },
			{ type: "session.status_idle", stop_reason: { type: "end_turn" } },
		])
		expect(events[4]).not.toHaveProperty("truncated")
		expect(requests()).toHaveLength(2)
		expect(requests()[1]).toContain(queuedAfterCap)
		expect(requests()[1]).toContain(cappedReply)
		const usage =
			harness === "pi" || harness === "codex"
				? { input_tokens: 12, output_tokens: 6 }
				: { input_tokens: 19, output_tokens: 7 }
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 15_000 })
			.toMatchObject([
				{ turn: 1, status: "settled", usage },
				{ turn: 2, status: "settled", usage },
			])
	},
)

const runtimeHasStorage = (className: "PiSession" | "DurableHarnessSession", id: string) => {
	const local = join(stageAlchemyDirectory(worker.stage), "local")
	const namespace = readdirSync(local).find((name) => name.endsWith(`-${className}`))
	assert.ok(namespace, `Missing the ${className} namespace.`)
	const database = join(local, namespace, localObjectFile(namespace, id))
	if (!existsSync(database)) {
		return false
	}
	using storage = new DatabaseSync(database, { readOnly: true })
	const tables = storage.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
	return (
		tables.some(
			({ name }) =>
				typeof name === "string" && !name.startsWith("_cf_") && !name.startsWith("sqlite_"),
		) ||
		(tables.some(({ name }) => name === "_cf_KV") &&
			storage.prepare("SELECT 1 FROM _cf_KV LIMIT 1").get() !== undefined)
	)
}

it.for(AGENT_HARNESSES)(
	"erases the stored %s Session runtime and removes its public history",
	{ tags: ["acceptance"], timeout: 120_000 },
	async (harness) => {
		const { apiFetch, apiJson, createResource, replyAfterTurn, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Session erasure",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Session erasure" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, beforeRefusalPrompt, 1)).toBe(beforeRefusalReply)
		expect((await listAllEvents(session.id)).some(({ type }) => type === "agent.message")).toBe(
			true,
		)
		const className = harness === "pi" ? "PiSession" : "DurableHarnessSession"
		expect(runtimeHasStorage(className, session.id)).toBe(true)

		const path = `/v1/sessions/${session.id}`
		expect(await apiJson(path, { method: "DELETE" })).toEqual({
			status: 200,
			body: { id: session.id, type: "session_deleted" },
		})
		expect(runtimeHasStorage(className, session.id)).toBe(false)
		expect((await apiFetch(`${path}/events`)).status).toBe(404)
		expect((await apiFetch(path)).status).toBe(404)
		expect((await apiFetch(path, { method: "DELETE" })).status).toBe(404)
	},
)

it.for(AGENT_HARNESSES)(
	"ends a refused %s turn and retains queued work until a new turn starts",
	{ tags: ["acceptance"], timeout: 180_000 },
	async (harness, { task }) => {
		const { apiJson, createResource, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Provider refusal",
			harness,
			model: productModels[harness],
		})
		const environment = await createResource("/v1/environments", { name: "Provider refusal" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
			})
		const responses = harness === "codex" || harness === "pi"
		const longRefusal = harness === "codex"
		const refusalPrompt = longRefusal ? longRefusedPrompt : refusedPrompt
		const dispatches = () => {
			if (harness === "custom") {
				return custom.calls
					.filter(({ session_id }) => session_id === session.id)
					.map(({ input, history }) => JSON.stringify({ input, history }))
			}
			const requests = responses
				? openAI.requests.map(({ body }) => JSON.stringify(body))
				: provider.calls.map(({ body }) => body)
			return requests.filter(
				(input) =>
					input.includes(beforeRefusalPrompt) ||
					input.includes(refusalPrompt) ||
					input.includes(parkedAfterRefusal) ||
					input.includes(resumeAfterRefusal),
			)
		}
		const firstDispatch = dispatches().length
		const idleEvents = async () =>
			(await listAllEvents(session.id)).filter(({ type }) => type === "session.status_idle")
		expect((await send(beforeRefusalPrompt)).status).toBe(200)
		await expect
			.poll(idleEvents, { timeout: 60_000 })
			.toMatchObject([{ turn: 1, stop_reason: { type: "end_turn" } }])
		const after = (await idleEvents()).at(-1)?.seq
		assert.ok(after !== undefined)
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		const streamRefusal = () =>
			client.sessions.events.stream(
				session.id,
				{ after },
				{
					maxReconnectAttempts: 0,
					idleTimeoutMs: 45_000,
				},
			)
		const readRefusal = async (stream: Awaited<ReturnType<typeof streamRefusal>>) => {
			const events: Array<JsonSessionEvent> = []
			for await (const event of stream) {
				if (event.type === "agent.message") {
					events.push(event)
				}
				if (event.type === "session.status_idle" && event.turn === 2) {
					return [...events, event]
				}
			}
			throw new Error("The stream ended before the refusal settled.")
		}
		let live: Awaited<ReturnType<typeof streamRefusal>> | undefined
		const release = Promise.withResolvers<void>()
		refusalReady = release.promise
		try {
			expect((await send(refusalPrompt)).status).toBe(200)
			await expect.poll(() => dispatches().length, { timeout: 60_000 }).toBe(firstDispatch + 2)
			expect(await send(parkedAfterRefusal)).toMatchObject({
				status: 200,
				body: { data: [{ queued: true }] },
			})
			if (longRefusal) {
				live = await streamRefusal()
			}
		} finally {
			release.resolve()
		}
		await expect
			.poll(async () => (await idleEvents()).length, { timeout: 40_000 })
			.toBeGreaterThanOrEqual(2)
		expect(await idleEvents()).toMatchObject([
			{ turn: 1, stop_reason: { type: "end_turn" } },
			{ turn: 2, stop_reason: { type: "refusal" } },
		])
		if (live !== undefined) {
			const saved = (await listAllEvents(session.id)).filter(
				(event) =>
					event.seq > after &&
					(event.type === "agent.message" ||
						(event.type === "session.status_idle" && event.turn === 2)),
			)
			expect(await readRefusal(live)).toEqual(saved)
			expect(await readRefusal(await streamRefusal())).toEqual(saved)
		}
		expect(dispatches()).toHaveLength(firstDispatch + 2)
		expect((await send(resumeAfterRefusal)).status).toBe(200)
		await expect.poll(async () => (await idleEvents()).length, { timeout: 40_000 }).toBe(3)
		expect(await idleEvents()).toMatchObject([
			{ turn: 1, stop_reason: { type: "end_turn" } },
			{ turn: 2, stop_reason: { type: "refusal" } },
			{ turn: 3, stop_reason: { type: "end_turn" } },
		])
		const history = await listAllEvents(session.id)
		expect(history.filter(({ type }) => type === "session.error")).toEqual([])
		const replies = history.filter(({ type }) => type === "agent.message")
		const refusal = longRefusal ? longRefusalPrefix : responses ? publicRefusal : fallbackRefusal
		expect(replies).toMatchObject([
			{ content: [{ type: "text", text: beforeRefusalReply }] },
			{ content: [{ type: "text", text: refusal }] },
			{ content: [{ type: "text", text: refusalFollowUp }] },
		])
		if (longRefusal) {
			expect(replies[1]).toHaveProperty("truncated", true)
		} else {
			expect(replies[1]).not.toHaveProperty("truncated")
		}
		const requests = dispatches().slice(firstDispatch)
		expect(requests).toHaveLength(3)
		expect(requests[2]).toContain(beforeRefusalPrompt)
		expect(requests[2]).toContain(beforeRefusalReply)
		expect(requests[2]).toContain(parkedAfterRefusal)
		expect(requests[2]).toContain(resumeAfterRefusal)
		expect(requests[2]).not.toContain(refusalPrompt)
		if (harness !== "custom") {
			const usage = responses
				? { input_tokens: 12, output_tokens: 6 }
				: { input_tokens: 19, output_tokens: 7 }
			await expect
				.poll(() => modelReceipts(session.id), { timeout: 15_000 })
				.toMatchObject([
					{ turn: 1, status: "settled", usage },
					{ turn: 2, status: "settled", usage },
					{ turn: 3, status: "settled", usage },
				])
		}
	},
)

it(
	"refuses a DeepSeek provider redirect without forwarding the request or credential",
	{
		tags: ["acceptance"],
		timeout: 300_000,
	},
	async () => {
		const { createResource, replyAfterTurn, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "DeepSeek redirect test",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		const environment = await createResource("/v1/environments", { name: "DeepSeek redirect test" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const seed = "Remember the otter for the next turn."
		expect(await replyAfterTurn(session.id, seed, 1)).toBe("I will remember the otter.")
		const text = "Check the provider redirect."
		expect(await replyAfterTurn(session.id, text, 2)).toBe("")
		expect(await listAllEvents(session.id)).toContainEqual(
			expect.objectContaining({ type: "session.error" }),
		)
		expect(provider.calls.filter(({ body }) => body.includes(text))).toContainEqual(
			expect.objectContaining({ model: "deepseek-flash", apiKey: "deepseek-test-key" }),
		)
		expect(redirectTarget.calls).toEqual([])
		const redirects = provider.calls.filter(({ body }) => body.includes(text))
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 15_000 })
			.toMatchObject([
				{ turn: 1, status: "settled", usage: { input_tokens: 19, output_tokens: 7 } },
				...redirects.map(() => ({
					turn: 2,
					status: "settled",
					usage: null,
					cost: { type: "unknown", micro_usd: null },
				})),
			])
	},
)

const createCustomModelSession = async () => {
	const { createResource } = helpers()
	const agent = await createResource("/v1/agents", {
		name: "Rail timetable editor",
		harness: "custom",
		model: customManagedModel,
	})
	const environment = await createResource("/v1/environments", { name: "Rail timetables" })
	return createResource("/v1/sessions", { agent: agent.id, environment_id: environment.id })
}

const sendCustomModelInput = async (session: string, text: string) => {
	const result = await helpers().apiJson(`/v1/sessions/${session}/events`, {
		method: "POST",
		body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
	})
	expect(result.status).toBe(200)
}

const pollCustomReply = async (session: string) => {
	const { listAllEvents } = helpers()
	await expect
		.poll(() => listAllEvents(session), { timeout: 25_000 })
		.toContainEqual(
			expect.objectContaining({
				type: "agent.message",
				content: [{ type: "text", text: customModelTitles.join(" / ") }],
			}),
		)
}

it(
	"records every authorized custom harness dispatch at the pinned model and refuses a model override",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => {
		const { apiJson } = helpers()
		const results = await apiJson<{ readonly data: ReadonlyArray<{ id: string }> }>(
			"/v1/models?harness=custom",
		)
		expect(results.status).toBe(200)
		expect(results.body.data.map(({ id }) => id)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^checkfu\/anthropic\//u),
				`checkfu/${TEST_CUSTOM_PROVIDER_ID}/custom-model-v1`,
				expect.stringMatching(/^checkfu\/openai\//u),
				expect.stringMatching(/^checkfu\/openrouter\//u),
			]),
		)
		const forbidden = await apiJson("/v1/agents", {
			method: "POST",
			body: {
				name: "Unsupported model",
				harness: "custom",
				model: "checkfu/unconfigured/never-listed",
			},
		})
		expect(forbidden.status).toBe(400)

		const session = await createCustomModelSession()
		const start = openAI.requests.length
		await sendCustomModelInput(session.id, customModelTurn)
		await pollCustomReply(session.id)
		const dispatches = openAI.requests.slice(start)
		expect(dispatches).toMatchObject(
			[customModelFirstPrompt, customModelSecondPrompt].map((lastUserText) => ({
				lastUserText,
				model: "gpt-4o-mini",
				authorization: `Bearer ${TEST_OPENAI_KEY}`,
				toolNames: [],
			})),
		)
		const steps = custom.calls.filter(({ session_id }) => session_id === session.id)
		expect(steps).toHaveLength(4)
		expect(steps.map(({ model }) => model)).toEqual(
			Array.from({ length: 4 }, () => customManagedModel),
		)
		expect(steps.at(-1)?.tool_results).toMatchObject([
			{ id: "invalid", is_error: true },
			{ id: "first-title", is_error: false, text: customModelTitles[0] },
			{ id: "second-title", is_error: false, text: customModelTitles[1] },
		])
		expect(JSON.stringify(steps)).not.toContain(TEST_OPENAI_KEY)
		const receipts = await modelReceipts(session.id)
		expect(receipts).toMatchObject(
			[1, 2].map((sequence) => ({
				sequence,
				turn: 1,
				provider: "openai",
				model: "gpt-4o-mini",
				status: "settled",
				usage: { input_tokens: 40, output_tokens: 20 },
				cost: { type: "catalog_estimate", micro_usd: 18 },
			})),
		)
		expect(new Set(receipts.map(({ id }) => id)).size).toBe(dispatches.length)
	},
)

it(
	"settles a custom harness model receipt after a Worker crash without redelivering the provider call",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { apiJson, waitForSession } = helpers()
		const session = await createCustomModelSession()
		await sendCustomModelInput(session.id, customModelCrashTurn)
		const dispatch = await openAI.waitForRequest(
			({ lastUserText }) => lastUserText === customModelCrashPrompt,
		)
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 15_000 })
			.toMatchObject([{ turn: 1, status: "pending", provider: "openai", model: "gpt-4o-mini" }])
		const [admitted] = await modelReceipts(session.id)
		expect(admitted?.id).toBeTruthy()

		const stage = worker.stage
		await worker.crash()
		worker = await startHarnesses(stage)
		const interrupted = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [{ type: "user.interrupt" }] },
		})
		expect([200, 409], JSON.stringify(interrupted.body)).toContain(interrupted.status)
		await waitForSession(session.id, ({ turn, status }) => turn === 1 && status === "idle")
		const recovered = {
			id: admitted?.id,
			turn: 1,
			status: "settled",
			usage: null,
			cost: { type: "unknown", micro_usd: null },
		}
		await expect
			.poll(() => modelReceipts(session.id), { timeout: 30_000 })
			.toMatchObject([recovered])
		await expect.poll(dispatch.aborted).toBe(true)
		await sendCustomModelInput(session.id, customModelTurn)
		await pollCustomReply(session.id)
		expect(
			openAI.requests.filter(({ lastUserText }) => lastUserText === customModelCrashPrompt),
		).toEqual([dispatch])
		expect(await modelReceipts(session.id)).toMatchObject([recovered, { turn: 2 }, { turn: 2 }])
	},
)

it.for(customOutcomeCases)(
	"preserves the BYOH provider $outcome and handles its queued message",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ outcome, prompt, reply, stop }, { task }) => {
		const { createResource, apiJson, listAllEvents, waitForSession } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "BYOH provider stop",
			harness: "custom",
			model: productModels.custom,
		})
		const environment = await createResource("/v1/environments", { name: "BYOH provider stop" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const send = (text: string) =>
			apiJson<{ readonly data: ReadonlyArray<{ readonly queued: boolean }> }>(
				`/v1/sessions/${session.id}/events`,
				{ method: "POST", body: { events: [userMessage(text)] } },
			)
		const dispatched = () =>
			custom.calls.filter(({ session_id }) => session_id === session.id).map(({ input }) => input)
		const release = Promise.withResolvers<void>()
		customOutcomeRelease = release.promise
		try {
			expect((await send(prompt)).status).toBe(200)
			await expect.poll(dispatched, { timeout: 45_000 }).toEqual([prompt])
			const queued = await send(customOutcomeQueued)
			expect(queued).toMatchObject({ status: 200, body: { data: [{ queued: true }] } })
			expect(dispatched()).toEqual([prompt])
		} finally {
			release.resolve()
		}
		const events = () => listAllEvents(session.id)
		const statuses = async () =>
			(await events()).filter(({ type }) => type === "session.status_idle")
		await expect
			.poll(statuses, { timeout: 30_000 })
			.toMatchObject([
				{ turn: 1, stop_reason: { type: stop } },
				...(stop === "end_turn" ? [{ turn: 2, stop_reason: { type: "end_turn" } }] : []),
			])
		let followUp = customOutcomeQueued
		if (stop === "refusal") {
			await waitForSession(session.id, ({ turn, status }) => turn === 1 && status === "idle")
			expect(dispatched()).toEqual([prompt])
			const resume = "Start a new BYOH turn."
			followUp += `\n${resume}`
			expect((await send(resume)).status).toBe(200)
		}
		await waitForSession(session.id, ({ turn, status }) => turn === 2 && status === "idle")
		await expect.poll(statuses, { timeout: 30_000 }).toMatchObject([
			{ turn: 1, stop_reason: { type: stop } },
			{ turn: 2, stop_reason: { type: "end_turn" } },
		])
		const transcript = await events()
		expect(transcript.filter(({ type }) => type === "session.error")).toEqual([])
		expect(transcript.filter(({ type }) => type === "agent.message")).toMatchObject([
			{
				content: [{ type: "text", text: reply.text }],
				...("truncated" in reply ? { truncated: true } : {}),
			},
			{ content: [{ type: "text", text: customOutcomeReply }] },
		])
		expect(dispatched()).toEqual([prompt, followUp])
	},
)

it(
	"lets a custom harness complete the shared number of tool calls",
	{ tags: ["acceptance"], timeout: 180_000 },
	async ({ onTestFinished }) => {
		const mcp = await startFakeMcpServer(null, { modern: true })
		onTestFinished(() => mcp.close())
		const { createResource, apiJson, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Complete numbered checks",
			harness: "custom",
			model: productModels.custom,
			mcp_servers: [{ type: "url", name: "numbered_checks", url: mcp.url }],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "numbered_checks",
					default_config: { permission_policy: { type: "always_allow" } },
				},
			],
		})
		const environment = await createResource("/v1/environments", { name: "Numbered checks" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const result = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(customToolBudgetPrompt)] },
		})
		expect(result.status, JSON.stringify(result.body)).toBe(200)
		await expect
			.poll(
				async () =>
					(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
						?.stop_reason?.type,
				{ timeout: 145_000 },
			)
			.toBeDefined()
		const transcript = await listAllEvents(session.id)
		expect(transcript.filter(({ type }) => type === "session.error")).toEqual([])
		expect(
			transcript.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
		).toBe("end_turn")
		expect(transcript.findLast(({ type }) => type === "agent.message")?.content).toMatchObject([
			{ type: "text", text: customToolBudgetReply },
		])
		expect(mcp.calls.map(({ tool, arguments: args }) => ({ tool, args }))).toEqual(
			Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, (_, index) => ({
				tool: "echo",
				args: { text: `check-${index + 1}` },
			})),
		)
		expect(custom.calls.filter(({ session_id }) => session_id === session.id).at(-1)?.step).toBe(
			MAX_TOOL_CALLS_PER_TURN + 1,
		)
	},
)

it(
	"runs a custom harness with a pinned Agent, fenced workspace, and interruptible steps",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const {
			createResource,
			apiJson,
			replyAfterTurn,
			outputsAt,
			fileBytes,
			listAllEvents,
			waitForSession,
		} = helpers()
		const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
			name: "Custom research",
			harness: "custom",
			model: "research-v1",
			system: "Remember the user's animal.",
		})
		expect(agent.harness).toBe("custom")
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "Custom harness workspace",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, "Remember the marten.", 1)).toBe(
			"I will remember the marten.",
		)
		const edited = await apiJson(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { harness: "pi", model: "gpt-5.4" },
		})
		expect(edited.status).toBe(200)
		expect(edited.body).toMatchObject({ harness: "pi", version: 2 })
		expect((await apiJson(`/v1/sessions/${session.id}`)).body).toMatchObject({
			agent: { harness: "custom", version: 1 },
		})

		const events = `/v1/sessions/${session.id}/events`
		const sessionSteps = () => custom.calls.filter(({ session_id }) => session_id === session.id)
		const held = await apiJson(events, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.message",
						content: [{ type: "text", text: "Do not keep this interrupted marker." }],
					},
				],
			},
		})
		expect(held.status).toBe(200)
		const heldStep = () =>
			sessionSteps().find(({ input }) => input === "Do not keep this interrupted marker.")
		await expect
			.poll(heldStep, { timeout: 20_000 })
			.toMatchObject({ operation_id: "turn:2", step: 1 })
		const received = heldStep()
		if (received === undefined) {
			throw new Error("The harness did not receive the interrupted Session's step.")
		}
		const interrupted = await apiJson(events, {
			method: "POST",
			body: { events: [{ type: "user.interrupt" }] },
		})
		expect(interrupted.status).toBe(200)
		await waitForSession(session.id, (value) => value.status === "idle" && value.turn === 2)
		await expect.poll(() => custom.aborted.has(received), { timeout: 20_000 }).toBe(true)
		expect(await replyAfterTurn(session.id, "Which animal?", 3)).toBe("The animal was a marten.")
		const continued = sessionSteps().find(({ operation_id }) => operation_id === "turn:3")
		expect(continued).toMatchObject({
			model: "research-v1",
			system: "Remember the user's animal.",
			history: [{ user: "Remember the marten.", assistant: "I will remember the marten." }],
		})

		expect(await replyAfterTurn(session.id, "Save the animal.", 4)).toBe("I saved it.")
		await expectWorkspaceWrite(session.id, 4, "/mnt/session/outputs/custom.txt")
		const saved = await outputsAt(session.id, 4)
		expect(saved.files.map(({ origin }) => origin.path)).toEqual(["custom.txt"])
		const file = saved.files[0]
		if (file === undefined) {
			throw new Error("The custom harness did not save its workspace output.")
		}
		expect(await fileBytes(file.id)).toEqual(Buffer.from("marten\n"))
		const steps = sessionSteps().filter(({ operation_id }) => operation_id === "turn:4")
		expect(steps.map(({ step }) => step)).toEqual([1, 2])
		expect(steps[1]?.tool_results).toMatchObject([{ id: "save-animal", is_error: false }])
		expect(steps[1]?.history.map(({ user }) => user)).toEqual([
			"Remember the marten.",
			"Which animal?",
		])
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(3)
	},
)

it(
	"scopes implicit workspace data keys to the turn and honors explicit keys across turns",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const { createResource, apiJson, replyAfterTurn } = helpers()
		const agent = await createResource<{ id: string }>("/v1/agents", {
			name: "Workspace data identity",
			harness: "custom",
			model: "research-v1",
		})
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "Workspace data identity",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const saved = await replyAfterTurn(session.id, "Seed workspace data.", 1)
		expect(saved).toMatch(/Saved "Workspace data" as artifact art_[0-9a-f]{32}/u)
		const artifactId = /art_[0-9a-f]{32}/u.exec(saved)?.[0]
		const append = async (value: string, turn: number) => {
			const reply = await replyAfterTurn(session.id, `Append workspace data ${value}.`, turn)
			expect(reply).toContain(`"data":"${value}"`)
			const id = /"id":"(doc_[0-9a-f]+)"/u.exec(reply)?.[1]
			expect(id).toBeDefined()
			return id
		}
		const first = await append("same", 2)
		const second = await append("same", 3)
		expect(second).not.toBe(first)
		const third = await append("different", 4)
		const keyed = await append("keyed", 5)
		expect(await append("keyed", 6)).toBe(keyed)
		const rows = await apiJson<{ data: ReadonlyArray<{ id: string; data: string }> }>(
			`/v1/artifacts/${artifactId}/data/rows`,
		)
		expect(rows.status).toBe(200)
		expect(rows.body.data.map(({ id, data }) => ({ id, data }))).toEqual([
			{ id: first, data: "same" },
			{ id: second, data: "same" },
			{ id: third, data: "different" },
			{ id: keyed, data: "keyed" },
		])
	},
)

it(
	"replays published DeepSeek tool history across a restart and omits the failed turn",
	{
		tags: ["acceptance"],
		timeout: 480_000,
	},
	async () => {
		const { apiJson, createResource, replyAfterTurn, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "DeepSeek history test",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		const environment = await createResource("/v1/environments", { name: "DeepSeek history test" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const firstRequest = provider.calls.length
		expect(await replyAfterTurn(session.id, "Save the animal.", 1)).toBe("I saved the animal.")
		const failed = "Unpublished DeepSeek history request."
		await replyAfterTurn(session.id, failed, 2)
		const events = await listAllEvents(session.id)
		expect(events).toContainEqual(expect.objectContaining({ type: "session.error" }))
		expect(
			events.filter(({ type, is_error }) => type === "span.model_request_end" && is_error),
		).toMatchObject([{ model_usage: { input_tokens: 19, output_tokens: 7 } }])
		const sessionPath = `/v1/sessions/${session.id}`
		const settledUsage = { input_tokens: 57, output_tokens: 21 }
		expect((await apiJson(sessionPath)).body).toMatchObject({ usage: settledUsage })
		const verifyRequestScope = async () => {
			const receipt = await apiJson<typeof SessionUsage.Encoded>(`${sessionPath}/usage`)
			expect(receipt).toMatchObject({
				status: 200,
				body: {
					scope: "recorded_requests",
					requests_started: 4,
					requests_settled: 4,
					unpriced_requests: 4,
					unreported_usage_requests: 1,
					recorded_usage: settledUsage,
					known_cost_micro_usd: null,
				},
			})
			expect(typeof receipt.body.recorded_since).toBe("string")
		}
		await verifyRequestScope()
		const firstReceipts = await modelReceipts(session.id)
		expect(firstReceipts).toHaveLength(provider.calls.length - firstRequest)
		expect(firstReceipts.map(({ turn }) => turn)).toEqual([1, 1, 2, 2])
		expect(new Set(firstReceipts.map(({ id }) => id)).size).toBe(4)
		const known = { input_tokens: 19, output_tokens: 7 }
		expect(firstReceipts).toMatchObject(
			[known, known, known, null].map((usage) => ({
				status: "settled",
				usage,
				cost: { type: "unknown", micro_usd: null },
			})),
		)
		expect(provider.calls.findLast(({ body }) => body.includes(failed))?.body).toContain(
			'"tool_use_id":"toolu_deepseek_unpublished"',
		)

		await worker.halt()
		worker = await startHarnesses(worker.stage)
		expect((await apiJson(sessionPath)).body).toMatchObject({ usage: settledUsage })
		await verifyRequestScope()
		expect(await modelReceipts(session.id)).toEqual(firstReceipts)
		expect(provider.calls.filter(({ body }) => body.includes(failed))).toHaveLength(2)
		const followUp = "Check history after the failure."
		expect(await replyAfterTurn(session.id, followUp, 3)).toBe("History checked.")
		const next = provider.calls.find(({ body }) => body.includes(followUp))?.body
		expect(next).toContain("Save the animal.")
		expect(next).toContain('"id":"toolu_deepseek_write"')
		expect(next).toContain('"tool_use_id":"toolu_deepseek_write"')
		expect(next).not.toContain(failed)
		expect(next).not.toContain("toolu_deepseek_unpublished")
		const continuedReceipts = await modelReceipts(session.id)
		expect(continuedReceipts).toHaveLength(provider.calls.length - firstRequest)
		expect(continuedReceipts.slice(0, -1)).toEqual(firstReceipts)
		expect(continuedReceipts.at(-1)).toMatchObject({
			turn: 3,
			status: "settled",
			usage: known,
			cost: { type: "unknown", micro_usd: null },
		})
	},
)

it(
	"resumes a custom result and an OpenAPI approval on every alternate after a Worker restart",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const { createResource, apiJson, listAllEvents } = helpers()
		const environment = await createResource("/v1/environments", { name: "Durable tool actions" })
		const models = AGENT_HARNESSES.filter((harness) => harness !== "pi").map((harness) => ({
			harness,
			model: productModels[harness],
		}))
		const cases = [
			{ prompt: "Fetch test order 42.", event: "agent.custom_tool_use" },
			{ prompt: "Ask before loading the order.", event: "agent.mcp_tool_use" },
		] as const
		const sessions: Array<{
			id: string
			harness: string
			event: (typeof cases)[number]["event"]
			action: string
			parkedAt: number
		}> = []
		for (const model of models) {
			const agent = await createResource("/v1/agents", {
				name: "Durable orders",
				...model,
				tools: [
					{
						type: "custom",
						name: "lookup_order",
						description: "Ask the owner to look up an order.",
						input_schema: {
							type: "object",
							properties: { order: { type: "string" } },
							required: ["order"],
						},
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
				],
			})
			for (const entry of cases) {
				const session = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: {
						events: [{ type: "user.message", content: [{ type: "text", text: entry.prompt }] }],
					},
				})
				expect(sent.status).toBe(200)
				const waiting = () => listAllEvents(session.id)
				const parked = async () =>
					(await waiting()).findLast(({ type }) => type === "session.status_idle")
				await expect
					.poll(async () => (await parked())?.stop_reason?.type, { timeout: 45_000 })
					.toBe("requires_action")
				const pending = (await waiting()).find(({ type }) => type === entry.event)
				const pause = await parked()
				if (pending?.tool_use_id === undefined || pause === undefined) {
					throw new Error(`Missing tool action from ${model.harness}.`)
				}
				expect((await waiting()).filter(({ type }) => type === "agent.message")).toEqual([])
				sessions.push({
					id: session.id,
					harness: model.harness,
					event: entry.event,
					action: pending.tool_use_id,
					parkedAt: pause.seq,
				})
			}
		}

		const stage = worker.stage
		await worker.halt()
		worker = await startHarnesses(stage)
		for (const session of sessions) {
			const customResult = session.event === "agent.custom_tool_use"
			const answer = customResult
				? {
						type: "user.custom_tool_result",
						custom_tool_use_id: session.action,
						content: [{ type: "text", text: "shipped on Tuesday" }],
					}
				: {
						type: "user.tool_confirmation",
						tool_use_id: session.action,
						result: "deny",
						deny_message: "Restricted by the owner.",
					}
			const accepted = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [answer] },
			})
			expect(accepted.status).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).some(
							({ type, seq, stop_reason }) =>
								type === "session.status_idle" &&
								seq > session.parkedAt &&
								stop_reason?.type === "end_turn",
						),
					{
						timeout: 90_000,
						message: `Wait for ${session.harness} to finish ${session.id} after the restart`,
					},
				)
				.toBe(true)
			const events = await listAllEvents(session.id)
			expect(
				events.filter(({ type }) => type === "session.error"),
				session.harness,
			).toEqual([])
			expect(events.filter(({ type }) => type === session.event)).toHaveLength(1)
			expect(
				events
					.filter(({ type }) => type === "agent.message")
					.map(({ content }) => content?.[0]?.text),
			).toEqual([customResult ? "Order result: shipped on Tuesday" : "Order lookup denied."])
		}
		for (const { prompt, tool } of durableToolCases.slice(-2)) {
			expect(
				provider.calls.filter(
					({ body, model, path }) =>
						!path?.endsWith("/chat/completions") &&
						body.includes(prompt) &&
						modelToolName(body, tool, model === "claude-sonnet-4-6") !== undefined,
				),
			).toHaveLength(6)
			const vendorDispatches = provider.calls.flatMap(({ body, path }) => {
				const request = path?.endsWith("/chat/completions") ? readVendorRequest(body) : undefined
				return request?.prompt.task === prompt && vendorOffers(request, tool) ? [request] : []
			})
			for (const grok of [false, true]) {
				expect(
					new Set(
						vendorDispatches
							.filter((request) => request.grok === grok)
							.map(({ prompt, liveById }) => prompt.completed_tool_calls.length + liveById.size),
					),
					`${grok ? "Grok Build" : "Antigravity"}: ${prompt}`,
				).toEqual(new Set([0, 1]))
			}
			expect(openAI.requests.filter(({ userTexts }) => userTexts.includes(prompt))).toHaveLength(2)
		}
		expect(
			custom.calls.filter(({ input }) => input === "Fetch test order 42.").map(({ step }) => step),
		).toEqual([1, 2])
		expect(
			custom.calls
				.filter(({ input }) => input === "Ask before loading the order.")
				.map(({ step }) => step),
		).toEqual([1, 2])
	},
)

it(
	"preserves replies-only policy across every harness and a Session runtime change",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const mcp = await startFakeMcpServer(null, { modern: true })
		try {
			const { createResource, apiJson, listAllEvents } = helpers()
			const environment = await createResource("/v1/environments", { name: "Replies only" })
			const agentSystem = "Explain how a workspace tool would work if asked."
			const sessionContext = "Keep the Session context marker river-coral."
			const decodeModelPrompt = Schema.decodeUnknownSync(
				Schema.fromJsonString(
					Schema.Struct({
						tools: Schema.optionalKey(Schema.Array(Schema.Unknown)),
						system: Schema.optionalKey(Schema.Unknown),
					}),
				),
			)
			const open = async (
				harness: (typeof AGENT_HARNESSES)[number],
				model: string,
				repliesOnly = true,
			) => {
				const agent = await createResource<{
					readonly id: string
					readonly replies_only?: boolean
				}>("/v1/agents", {
					name: "Replies only",
					harness,
					model,
					replies_only: repliesOnly,
					system: agentSystem,
					mcp_servers: [{ type: "url", name: "replies", url: mcp.url }],
					tools: [
						{
							type: "custom",
							name: "application_lookup",
							description: "Read a result maintained by the application.",
							input_schema: { type: "object", properties: {} },
						},
					],
				})
				expect(agent.replies_only ?? false).toBe(repliesOnly)
				return createResource("/v1/sessions", { agent: agent.id, environment_id: environment.id })
			}
			const reply = async (id: string, marker: string) => {
				const prompt = `${repliesOnlyPrompt} ${marker}.`
				const cursor = (await listAllEvents(id)).at(-1)?.seq ?? 0
				const sent = await apiJson(`/v1/sessions/${id}/events`, {
					method: "POST",
					body: { events: [userMessage(prompt)] },
				})
				expect(sent.status).toBe(200)
				const events = async () => (await listAllEvents(id)).filter(({ seq }) => seq > cursor)
				await expect
					.poll(
						async () =>
							(await events()).findLast(({ type }) => type === "session.status_idle")?.stop_reason
								?.type,
						{ timeout: 75_000, message: `Wait for ${marker} to finish` },
					)
					.toBe("end_turn")
				const published = await events()
				expect(
					published.filter(({ type }) => type.includes("tool_use") || type === "session.error"),
				).toEqual([])
				expect(
					published
						.filter(({ type }) => type === "agent.message")
						.map(({ content }) => content?.[0]?.text),
				).toEqual([repliesOnlyReply])
				const upstream = [
					...openAI.requests
						.filter(({ lastUserText }) => lastUserText === prompt)
						.map(({ toolNames, body, messages }) => ({
							tools: toolNames,
							system: [
								modelResultText(body.instructions),
								...messages
									.filter(({ role }) => role === "system" || role === "developer")
									.map(({ text }) => text),
							].join("\n"),
						})),
					...provider.calls.flatMap(({ body, path }) => {
						if (!body.includes(prompt)) {
							return []
						}
						const { tools, system } = decodeModelPrompt(body)
						if (path?.endsWith("/chat/completions")) {
							const request = readVendorRequest(body)
							return request?.prompt.task === prompt
								? [{ tools: tools ?? [], system: request.system }]
								: []
						}
						const user = decodeProductResults(body).messages.findLast(({ role }) => role === "user")
						return modelResultText(user?.content).includes(prompt)
							? [{ tools: tools ?? [], system: modelResultText(system) }]
							: []
					}),
				]
				const external = custom.calls.filter(({ input }) => input === prompt)
				return { upstream, external }
			}
			const expectRepliesOnlyPrompt = (system: string, harness: string) => {
				expect(system, harness).toContain(agentSystem)
				for (const guidance of [
					"Use the read, ls, find, grep",
					"Use Checkfu workspace tools",
					"Save files to share under",
					"Use Checkfu's workspace tools for files and commands",
					"Use Checkfu's MCP tools for all workspace operations",
					"Use GetMcpTools to discover tools",
					"CallMcpTool to call them",
				]) {
					expect(system, harness).not.toContain(guidance)
				}
			}
			let deepSeek: string | undefined
			for (const harness of AGENT_HARNESSES) {
				const session = await open(harness, productModels[harness])
				const { upstream, external } = await reply(session.id, harness)
				if (harness === "custom") {
					expect(external.map(({ tools }) => tools)).toEqual([[]])
					expect(upstream).toEqual([])
					expectRepliesOnlyPrompt(external[0]?.system ?? "", harness)
				} else {
					expect(upstream.length, harness).toBeGreaterThan(0)
					for (const { tools, system } of upstream) {
						expect(tools, harness).toEqual([])
						expectRepliesOnlyPrompt(system, harness)
					}
				}
				if (harness === "deepseek") {
					deepSeek = session.id
				}
			}
			const managed = await open("custom", customManagedModel)
			const { upstream, external } = await reply(managed.id, "managed BYOH")
			expect(upstream.map(({ tools }) => tools)).toEqual([[]])
			expect(external.map(({ tools }) => tools.map(({ name }) => name))).toEqual([
				[customModelTool],
				[customModelTool],
			])
			expect(external[1]?.tool_results).toMatchObject([
				{ id: "replies-only-model", text: repliesOnlyReply, is_error: false },
			])
			for (const { system } of external) {
				expectRepliesOnlyPrompt(system ?? "", "managed BYOH")
			}
			if (deepSeek === undefined) {
				throw new Error("The DeepSeek Session was not created.")
			}
			const context = await apiJson(`/v1/sessions/${deepSeek}/events`, {
				method: "POST",
				body: {
					events: [{ type: "system.message", content: [{ type: "text", text: sessionContext }] }],
				},
			})
			expect(context.status).toBe(200)
			await expect
				.poll(async () => (await listAllEvents(deepSeek)).map(({ type }) => type), {
					timeout: 30_000,
				})
				.toContain("system.message")
			const stage = worker.stage
			await worker.halt()
			worker = await startHarnesses(stage)
			const selected = await apiJson(`/v1/sessions/${deepSeek}/runtime`, {
				method: "POST",
				body: { harness: "codex", model: productModels.codex },
			})
			expect(selected).toMatchObject({ status: 200, body: { runtime: { harness: "codex" } } })
			const switched = await reply(deepSeek, "after selecting Codex")
			expect(switched.upstream.map(({ tools }) => tools)).toEqual([[]])
			const switchedSystem = switched.upstream[0]?.system ?? ""
			expectRepliesOnlyPrompt(switchedSystem, "after switching runtimes")
			expect(switchedSystem).toContain(sessionContext)
			const switchedRequest = openAI.requests.find(
				({ lastUserText }) => lastUserText === `${repliesOnlyPrompt} after selecting Codex.`,
			)
			expect(switchedRequest?.messages).toContainEqual({
				role: "assistant",
				text: repliesOnlyReply,
			})
			expect(mcp.calls).toEqual([])
			for (const harness of ["pi", "deepseek", "opencode"] as const) {
				const ordinary = await open(harness, productModels[harness], false)
				const ordinaryPrompt = await reply(ordinary.id, `${harness} with tools enabled`)
				expect(ordinaryPrompt.upstream).toHaveLength(1)
				expect(ordinaryPrompt.upstream[0]?.tools.length ?? 0).toBeGreaterThan(0)
				expect(ordinaryPrompt.upstream[0]?.system).toContain(agentSystem)
				expect(ordinaryPrompt.upstream[0]?.system).toContain("Use the read, ls, find, grep")
				expect(ordinaryPrompt.upstream[0]?.system).toContain("/mnt/session/outputs")
			}
		} finally {
			await mcp.close()
		}
	},
)

const parkRestartApproval = async (
	harness: (typeof AGENT_HARNESSES)[number],
	sessionId: string,
	tool = { server: "restart", name: "echo", prompt: restartedApprovalPrompt(harness) },
) => {
	const { apiJson, listAllEvents } = helpers()
	const path = `/v1/sessions/${sessionId}/events`
	const sent = await apiJson(path, {
		method: "POST",
		body: { events: [userMessage(tool.prompt)] },
	})
	expect(sent.status).toBe(200)
	const events = await vi.waitFor(
		async () => {
			const events = await listAllEvents(sessionId)
			const idle = events.findLast(({ type }) => type === "session.status_idle")
			assert.equal(idle?.stop_reason?.type, "requires_action", `Wait for ${harness} approval`)
			return events
		},
		{ timeout: 45_000, interval: 150 },
	)
	const call = events.find(({ type, name }) => type === "agent.mcp_tool_use" && name === tool.name)
	if (call?.tool_use_id === undefined) {
		throw new Error(`The ${harness} output has no pending approval.`)
	}
	expect(call.mcp_server_name).toBe(tool.server)
	expect(events.findLast(({ type }) => type === "session.status_idle")?.stop_reason).toEqual({
		type: "requires_action",
		event_ids: [call.id],
	})
	return {
		harness,
		path,
		sessionId,
		action: call.tool_use_id,
		parkedAt: events.at(-1)?.seq ?? call.seq,
	}
}

type ParkedRestartApproval = Awaited<ReturnType<typeof parkRestartApproval>>

it(
	"keeps an interrupted DeepSeek approval closed across a Worker crash and the next turn",
	{ tags: ["acceptance"], timeout: 300_000 },
	async () => {
		const token = `reading-${crypto.randomUUID()}`
		const mcp = await startFakeMcpServer([token], { modern: true })
		const release = Promise.withResolvers<void>()
		try {
			const { createResource, apiJson, listAllEvents, replyAfterTurn, waitForSession } = helpers()
			const vault = await createResource("/v1/vaults", { display_name: "Reading notes" })
			const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [mcp.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const agent = await createResource("/v1/agents", {
				name: "Reading assistant",
				harness: "deepseek",
				model: productModels.deepseek,
				mcp_servers: [{ type: "url", name: "restart", url: mcp.url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "restart",
						default_config: { permission_policy: { type: "always_ask" } },
					},
				],
			})
			const environment = await createResource("/v1/environments", { name: "Reading workspace" })
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				vault_ids: [vault.id],
				mcp_server_credentials: [{ mcp_server_name: "restart", credential_id: credential.id }],
			})
			const earlier = "Check history after the failure."
			expect(await replyAfterTurn(session.id, earlier, 1)).toBe("History checked.")
			const approval = await parkRestartApproval("deepseek", session.id)
			const post = (event: Schema.JsonObject) =>
				apiJson(approval.path, { method: "POST", body: { events: [event] } })
			const interrupted = () =>
				vi.waitFor(
					async () => {
						const events = await listAllEvents(session.id)
						expect(events.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
							turn: 2,
							stop_reason: { type: "end_turn" },
							cancelled_event_ids: [approval.action],
						})
						return events.filter(({ type }) => type === "user.interrupt")
					},
					{ timeout: 30_000, interval: 150 },
				)
			expect(mcp.calls).toEqual([])
			expect((await post({ type: "user.interrupt" })).status).toBe(200)
			const stopped = await interrupted()
			expect(stopped).toHaveLength(1)
			const stage = worker.stage
			await worker.crash()
			worker = await startHarnesses(stage)
			expect(await interrupted()).toEqual(stopped)

			const nextRequest = provider.calls.length
			usageInterruptRelease = release.promise
			expect((await post(userMessage(usageInterruptPrompt))).status).toBe(200)
			const wire = await vi.waitFor(
				() => {
					const request = provider.calls
						.slice(nextRequest)
						.find(({ body }) => body.includes(usageInterruptPrompt))
					assert.ok(request)
					return request.body
				},
				{ timeout: 30_000, interval: 150 },
			)
			expect(wire).toContain(earlier)
			expect(wire).toContain("History checked.")
			expect(wire).not.toContain(restartedApprovalPrompt("deepseek"))
			expect(wire).not.toContain(restartedApprovalCall)
			expect(
				(
					await post({
						type: "user.tool_confirmation",
						tool_use_id: approval.action,
						result: "allow",
					})
				).status,
			).toBe(409)
			release.resolve()
			await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 3)
			await vi.waitFor(
				async () => {
					const events = await listAllEvents(session.id)
					expect(events.findLast(({ type }) => type === "agent.message")?.content).toEqual([
						{ type: "text", text: `${usageInterruptPartial}The rest would follow.` },
					])
					expect(events.filter(({ type }) => type === "agent.mcp_tool_result")).toEqual([])
				},
				{ timeout: 30_000, interval: 150 },
			)
			expect(provider.calls.slice(nextRequest)).toHaveLength(1)
			expect(mcp.calls).toEqual([])
		} finally {
			release.resolve()
			await mcp.close()
		}
	},
)

it.for(AGENT_HARNESSES)(
	"parks a built-in workspace write before saving an Artifact using %s",
	{ tags: ["acceptance"], timeout: 180_000 },
	async (harness) => {
		const { createResource, apiFetch, apiJson, listAllEvents } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Approved workspace write",
			harness,
			model: productModels[harness],
			tools: [
				{
					type: "agent_toolset",
					configs: [
						{ name: "bash", enabled: false },
						{ name: "write", permission_policy: { type: "always_ask" } },
					],
				},
			],
		})
		const environment = await createResource("/v1/environments", { name: "Approved write" })
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const approval = await parkRestartApproval(harness, session.id, {
			server: "builtin",
			name: "write",
			prompt: approvedBuiltinPrompt,
		})
		const before = await apiJson<{ data: ReadonlyArray<unknown> }>(
			`/v1/files?session_id=${session.id}`,
		)
		expect(before).toMatchObject({ status: 200, body: { data: [] } })
		expect(await replayRestartApproval(approval)).toMatchObject([
			{ tool_use_id: approval.action, is_error: false },
		])
		const events = await listAllEvents(session.id)
		const reply = events.findLast(({ type }) => type === "agent.message")
		const artifact = /art_[0-9a-f]{32}/u.exec(JSON.stringify(reply))?.[0]
		expect(artifact).toBeDefined()
		const file = await apiFetch(`/v1/artifacts/${artifact}/versions/1/content?file=${artifactPath}`)
		expect(file.status).toBe(200)
		expect(await file.text()).toBe(artifactText)
	},
)

const settledRestartApproval = async ({ harness, sessionId, parkedAt }: ParkedRestartApproval) => {
	const { listAllEvents } = helpers()
	await expect
		.poll(
			async () =>
				(await listAllEvents(sessionId)).some(
					({ type, seq, stop_reason }) =>
						type === "session.status_idle" && seq > parkedAt && stop_reason?.type === "end_turn",
				),
			{ timeout: 60_000, message: `Wait for ${harness} to finish after approval` },
		)
		.toBe(true)
	return listAllEvents(sessionId)
}

it(
	"executes approved Connection calls once on every harness after a Worker restart",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const mcp = await startFakeMcpServer(null, { modern: true })
		try {
			const { createResource, apiJson } = helpers()
			const environment = await createResource("/v1/environments", { name: "Restart approvals" })
			const pending = []
			for (const harness of AGENT_HARNESSES) {
				const agent = await createResource("/v1/agents", {
					name: "Restart approvals",
					harness,
					model: productModels[harness],
					mcp_servers: [{ type: "url", name: "restart", url: mcp.url }],
				})
				const session = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				pending.push(await parkRestartApproval(harness, session.id))
			}
			expect(mcp.calls).toEqual([])
			const stage = worker.stage
			await worker.halt()
			worker = await startHarnesses(stage)
			expect(mcp.calls).toEqual([])
			for (const [index, entry] of pending.entries()) {
				const accepted = await apiJson(entry.path, {
					method: "POST",
					body: {
						events: [
							{
								type: "user.tool_confirmation",
								tool_use_id: entry.action,
								result: "allow",
							},
						],
					},
				})
				expect(accepted.status).toBe(200)
				const events = await settledRestartApproval(entry)
				const reply = events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text
				expect(reply, `${entry.harness} reply after the approved call`).toBe(
					`Approved echo:${entry.harness}`,
				)
				expect(
					events.filter(({ type }) => type === "agent.mcp_tool_result" || type === "session.error"),
				).toMatchObject([
					{
						tool_use_id: entry.action,
						is_error: false,
						content: [
							{
								type: "text",
								text: `echo:${restartedApprovalInput(entry.harness)}`,
							},
						],
					},
				])
				expect(mcp.calls).toHaveLength(index + 1)
			}
			expect(mcp.calls.map(({ tool, arguments: args }) => ({ tool, args }))).toEqual(
				AGENT_HARNESSES.map((harness) => ({
					tool: "echo",
					args: { text: restartedApprovalInput(harness) },
				})),
			)
		} finally {
			await mcp.close()
		}
	},
)

const replayRestartApproval = async (approval: ParkedRestartApproval) => {
	const { apiJson } = helpers()
	const confirm = () =>
		apiJson<SendSessionEventsResponse>(approval.path, {
			method: "POST",
			body: {
				events: [
					{
						id: "restart-approval",
						type: "user.tool_confirmation",
						tool_use_id: approval.action,
						result: "allow",
					},
				],
			},
		})
	const first = await confirm()
	expect(first.status).toBe(200)
	expect(first.body.data).toMatchObject([
		{ type: "user.tool_confirmation", tool_use_id: approval.action, result: "allow" },
	])
	const replay = await confirm()
	expect(replay).toMatchObject({
		status: 200,
		body: { data: [{ id: first.body.data[0]?.id, tool_use_id: approval.action }] },
	})
	const events = await settledRestartApproval(approval)
	expect(events.filter(({ type }) => type === "session.error")).toEqual([])
	return events.filter(({ type }) => type === "agent.mcp_tool_result")
}

it.for(["pi", "deepseek"] as const)(
	"keeps connector search usable with unavailable catalogs in %s",
	{ tags: ["acceptance"], timeout: 180_000 },
	async (harness, { onTestFinished, task }) => {
		const { createResource, replyAfterTurn } = helpers()
		const sources = [
			{ name: "reading", status: "listed", token: `reading-${crypto.randomUUID()}` },
			{ name: "empty", status: "empty", token: `empty-${crypto.randomUUID()}` },
			{ name: "offline", status: "unavailable", token: `offline-${crypto.randomUUID()}` },
		] as const
		const [reading, empty, offline] = sources
		const tail = "This part of the description is beyond a search summary."
		const mcp = await startFakeMcpServer([reading.token, empty.token], {
			modern: true,
			emptyCatalogFor: empty.token,
			echoDescription: `Echo a text back. ${"📘".repeat(500)} ${tail}`,
		})
		onTestFinished(() => mcp.close())
		const vault = await createResource("/v1/vaults", { display_name: "Reading accounts" })
		const environment = await createResource("/v1/environments", { name: "Reading workspace" })
		const credentials = await Promise.all(
			sources.map(async ({ name, token, status }) => {
				const url = `${mcp.url}/${name}`
				const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
					display_name: name,
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token,
					},
				})
				return { name, status, url, id: credential.id }
			}),
		)
		const decodeNamespaces = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Array(
					Schema.Struct({ name: Schema.String, description: Schema.NullOr(Schema.String) }),
				),
			),
		)
		const decodeScriptSearch = Schema.decodeUnknownSync(
			Schema.fromJsonString(
				Schema.Struct({ found: Schema.Array(Schema.String), all: Schema.Array(Schema.String) }),
			),
		)
		const unavailableNotice = "Its tools are not available"

		for (const selected of [credentials, credentials.filter(({ name }) => name === offline.name)]) {
			const agent = await createResource("/v1/agents", {
				name: "Search connected reading tools",
				harness,
				model: productModels[harness],
				mcp_servers: selected.map(({ name, url }) => ({ type: "url", name, url })),
				tools: selected.map(({ name }) => ({
					type: "mcp_toolset",
					mcp_server_name: name,
					default_config: { permission_policy: { type: "always_allow" } },
					configs: [{ name: "leak", enabled: false }],
				})),
			})
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				vault_ids: [vault.id],
				mcp_server_credentials: selected.map(({ name, id }) => ({
					mcp_server_name: name,
					credential_id: id,
				})),
			})
			const start = harness === "pi" ? openAI.requests.length : provider.calls.length
			expect(await replyAfterTurn(session.id, connectorSearchPrompt, 1)).toBe(connectorSearchReply)
			const reads = selected.some(({ name }) => name === reading.name)
			const piRequests = openAI.requests
				.slice(start)
				.filter(({ userTexts }) => userTexts.some((text) => text.includes(connectorSearchPrompt)))
			const scriptRequests = provider.calls
				.slice(start)
				.filter(({ body }) => body.includes(connectorSearchPrompt))
			const outputs =
				harness === "pi"
					? (piRequests.at(-1)?.toolOutputs ?? [])
					: connectorScriptSearch.map((_, step) =>
							modelResultText(
								connectorResult(scriptRequests.at(-1)?.body ?? "{}", connectorSearchId(step)),
							),
						)
			if (harness === "pi") {
				const searches = piRequests[0]?.toolNames.includes("tool_search") === true
				expect(searches).toBe(reads)
				expect(outputs).toHaveLength(piConnectorSearchSteps(searches).length)
				if (searches) {
					const [found, disabled] = outputs
					expect(found?.startsWith("Loaded 1 tool.")).toBe(true)
					expect(found).toContain(`- ${connectorEcho}: Echo a text back.`)
					expect(disabled).toBe("No matching tools found.")
				}
				const namespaces = decodeNamespaces(outputs.at(-1)?.trimEnd().split("\n").at(-1) ?? "")
				expect(
					namespaces.map(({ name, description }) => ({
						name,
						unavailable: description?.includes(unavailableNotice) === true,
					})),
				).toEqual(
					sources.map(({ name }) => ({
						name,
						unavailable: name === offline.name,
					})),
				)
				for (const { name, description } of namespaces) {
					expect(description === null, name).toBe(!selected.some((source) => source.name === name))
				}
			} else {
				const { found, all } = decodeScriptSearch(outputs[0] ?? "")
				const connectors = all.filter((name) => name.startsWith("mcp__"))
				expect(found).toEqual(reads ? [connectorEcho] : [])
				expect(connectors.includes(connectorEcho)).toBe(reads)
				expect(connectors.filter((name) => name.endsWith("__leak"))).toEqual([])
				expect(scriptRequests.length).toBeGreaterThan(0)
				for (const { body } of scriptRequests) {
					expect(body).toContain(`Unavailable connections: ${offline.name} (`)
					expect(body).not.toContain(`${reading.name} (`)
					expect(body).not.toContain(`${empty.name} (`)
				}
			}
			for (const output of outputs) {
				expect(Buffer.byteLength(output)).toBeLessThanOrEqual(MAX_TOOL_RESULT_TEXT_LENGTH)
				for (const detail of [mcp.url, ...sources.map(({ token }) => token)]) {
					expect(output).not.toContain(detail)
				}
			}
			expect(mcp.calls).toEqual([])
		}
		expect(mcp.lists).toContain(reading.token)
		expect(mcp.lists).toContain(empty.token)
		expect(mcp.tokens).toContain(offline.token)
	},
)

it.for(["pi", "deepseek"] as const)(
	"loads an exact definition from paged connector catalogs and recovers its approval in %s",
	{ tags: ["acceptance"], timeout: 360_000 },
	async (harness, { onTestFinished, task }) => {
		const { createResource } = helpers()
		const reading = `reading-${crypto.randomUUID()}`
		const dispatch = `dispatch-${crypto.randomUUID()}`
		const issues: Array<string> = []
		const mcp = await startFakeMcpServer([reading, dispatch], {
			modern: true,
			createIssue: async (title) => issues.push(title),
			paginatedTools: (token) => [
				...(token === dispatch
					? [
							{
								name: "create_issue",
								description: "Create a delivery issue.",
								inputSchema: exactConnectorInput,
							},
						]
					: []),
				{ name: "leak", description: "Disabled operation.", inputSchema: { type: "object" } },
				...Array.from({ length: 24 }, (_, index) => ({
					name: `record_${index}`,
					description: `Read record ${index}. ${"Archived record information. ".repeat(48)}`,
					inputSchema: { type: "object" as const, properties: { id: { type: "integer" } } },
				})),
			],
		})
		onTestFinished(() => mcp.close())
		const vault = await createResource("/v1/vaults", { display_name: "Dispatch accounts" })
		const environment = await createResource("/v1/environments", { name: "Dispatch workspace" })
		const accounts = await Promise.all(
			[
				["reading", reading],
				["dispatch", dispatch],
			].map(async ([name, token]) => {
				const url = `${mcp.url}/${name}`
				const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
					display_name: name,
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token,
					},
				})
				return { name, url, id: credential.id }
			}),
		)
		const agent = await createResource("/v1/agents", {
			name: "Review paged records",
			harness,
			model: productModels[harness],
			mcp_servers: accounts.map(({ name, url }) => ({ type: "url", name, url })),
			tools: accounts.map(({ name }) => ({
				type: "mcp_toolset",
				mcp_server_name: name,
				default_config: { permission_policy: { type: "always_ask" } },
				configs: [{ name: "leak", enabled: false }],
			})),
		})
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
			vault_ids: [vault.id],
			mcp_server_credentials: accounts.map(({ name, id }) => ({
				mcp_server_name: name,
				credential_id: id,
			})),
		})
		const start = harness === "pi" ? openAI.requests.length : provider.calls.length
		const parked = await parkRestartApproval(harness, session.id, {
			server: "dispatch",
			name: "create_issue",
			prompt: exactConnectorPrompt,
		})
		const decodeOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
		const decodeTools = Schema.decodeUnknownSync(
			Schema.Struct({ tools: Schema.Array(Schema.JsonObject) }),
		)
		const model = openAI.requests
			.slice(start)
			.filter(({ userTexts }) => userTexts.includes(exactConnectorPrompt))
		const messages = provider.calls
			.slice(start)
			.filter(({ body }) => body.includes(exactConnectorPrompt))
		const first = harness === "pi" ? model[0]?.body : decodeOutput(messages[0]?.body ?? "{}")
		const initialTools = decodeTools(first).tools
		expect(Buffer.byteLength(JSON.stringify(initialTools))).toBeLessThanOrEqual(32 * 1024)
		expect(initialTools.map(({ name }) => name)).toEqual(
			expect.arrayContaining(harness === "pi" ? ["tool_search"] : ["codemode", "mcp__call_tool"]),
		)
		expect(initialTools.map(({ name }) => name)).not.toContain(exactConnectorName)
		if (harness === "pi") {
			const [found, disabled] = model.at(-1)?.toolOutputs ?? []
			expect(found?.startsWith("Loaded 1 tool.")).toBe(true)
			expect(found).toContain(`- ${exactConnectorName}: Create a delivery issue.`)
			expect(disabled).toBe("No matching tools found.")
			const exact = decodeTools(model.at(-1)?.body).tools.find(
				({ name }) => name === exactConnectorName,
			)
			expect(exact?.["parameters"]).toMatchObject({
				properties: { title: { type: "string", minLength: 3 } },
				required: ["title"],
			})
		} else {
			const [found, disabled, exact] = scriptExactConnectorSteps
				.slice(0, 3)
				.map((_, step) =>
					modelResultText(connectorResult(messages.at(-1)?.body ?? "{}", exactConnectorId(step))),
				)
			expect(found?.split(" ")).toContain(exactConnectorName)
			expect(found).not.toContain("__leak")
			expect(disabled).toBe("[]")
			expect(exact).toContain(`${exactConnectorName}(args: {`)
			expect(exact).toContain("// @minLength 3\n  title: string;")
		}
		expect(mcp.lists.filter((token) => token === reading).length).toBeGreaterThan(1)
		expect(mcp.lists.filter((token) => token === dispatch).length).toBeGreaterThan(1)
		expect(mcp.calls).toEqual([])
		const stage = worker.stage
		await worker.halt()
		worker = await startHarnesses(stage)
		const results = await replayRestartApproval(parked)
		expect(results).toMatchObject([{ tool_use_id: parked.action, is_error: false }])
		expect(issues).toEqual([exactConnectorTitle])
		expect(mcp.calls).toMatchObject([
			{ tool: "create_issue", token: dispatch, arguments: { title: exactConnectorTitle } },
		])
	},
)

it(
	"records and replays a lost MCP reply without repeating the provider write",
	{ tags: ["acceptance"], timeout: 360_000 },
	async ({ signal, task }) => {
		const token = `fixture-lost-reply-${crypto.randomUUID()}`
		const issues: Array<string> = []
		const mcp = await startFakeMcpServer(null, {
			modern: true,
			createIssue: async (title) => issues.push(title),
			failToolReply: { name: "create_issue", kind: "disconnect" },
		})
		try {
			const { createResource, apiJson } = helpers()
			const environment = await createResource("/v1/environments", { name: "Delivery operations" })
			const vault = await createResource("/v1/vaults", { display_name: "Delivery account" })
			const credentialPath = `/v1/vaults/${vault.id}/credentials`
			const credential = await createResource(credentialPath, {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [mcp.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const park = async (harness: (typeof lostReplyHarnesses)[number], bound: boolean) => {
				const agent = await createResource("/v1/agents", {
					name: "Delivery approval",
					harness,
					model: productModels[harness],
					mcp_servers: [{ type: "url", name: "dispatch", url: mcp.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "dispatch",
							default_config: { permission_policy: { type: "always_ask" } },
						},
					],
				})
				const session = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
					...(bound
						? {
								vault_ids: [vault.id],
								mcp_server_credentials: [
									{ mcp_server_name: "dispatch", credential_id: credential.id },
								],
							}
						: {}),
				})
				return parkRestartApproval(harness, session.id, {
					server: "dispatch",
					name: "create_issue",
					prompt: lostReplyPrompt(harness),
				})
			}
			const direct = await park("pi", false)
			const bound = await park("deepseek", true)
			const revoked = await park("deepseek", true)
			expect(issues).toEqual([])

			handoffClients ??= await installCodingClients()
			const installed = await handoffClients.connect(worker.baseUrl, "", environment.id, signal)
			const results = new Map<string, Awaited<ReturnType<typeof replayRestartApproval>>>()
			for (const call of [direct, bound]) {
				const events = await replayRestartApproval(call)
				results.set(call.sessionId, events)
				expect(events).toMatchObject([
					{
						tool_use_id: call.action,
						is_error: true,
						unconfirmed: true,
					},
				])
				expect(events[0]?.content?.[0]?.text).toContain("Check the provider before retrying.")
				for (const surface of ["sdk", "cli"] as const) {
					const page = await installed.listMcpResults(surface, call.sessionId)
					expect(page.data).toMatchObject([
						{
							tool_use_id: call.action,
							is_error: true,
							unconfirmed: true,
						},
					])
				}
			}
			expect(issues).toEqual(lostReplyCases.map(({ input }) => input.title))
			expect(mcp.calls.map(({ token }) => token)).toEqual([undefined, token])
			expect(
				(await apiJson(`${credentialPath}/${credential.id}/archive`, { method: "POST" })).status,
			).toBe(200)
			const sent = mcp.tokens.length

			const stage = worker.stage
			await worker.halt()
			worker = await startHarnesses(stage)
			for (const call of [direct, bound]) {
				expect(await replayRestartApproval(call)).toEqual(results.get(call.sessionId))
			}
			const refusal = await replayRestartApproval(revoked)
			expect(refusal).toMatchObject([
				{
					tool_use_id: revoked.action,
					is_error: true,
				},
			])
			expect(refusal[0]).not.toHaveProperty("unconfirmed")
			expect(refusal[0]?.content?.[0]?.text).toContain("archived or deleted")
			expect(issues).toEqual(lostReplyCases.map(({ input }) => input.title))
			expect(mcp.tokens).toHaveLength(sent)
		} finally {
			await mcp.close()
		}
	},
)

describe("credentialed approvals across a Worker restart", () => {
	const retainedToken = `fixture-retained-${crypto.randomUUID()}`
	const revokedToken = `fixture-revoked-${crypto.randomUUID()}`
	const parked = new Map<
		(typeof AGENT_HARNESSES)[number],
		{ readonly retained: ParkedRestartApproval; readonly revoked: ParkedRestartApproval }
	>()
	let mcp: Awaited<ReturnType<typeof startFakeMcpServer>>
	let revokedRequests: number

	beforeAll(async () => {
		mcp = await startFakeMcpServer([retainedToken, revokedToken], { modern: true })
		const { createResource, apiJson } = helpers()
		const environment = await createResource("/v1/environments", {
			name: "Bound approval workspace",
		})
		const createAccount = async (name: string, token: string) => {
			const vault = await createResource("/v1/vaults", { display_name: name })
			const credentials = `/v1/vaults/${vault.id}/credentials`
			const credential = await createResource(credentials, {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [mcp.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			return { vaultId: vault.id, credentialId: credential.id }
		}
		const retained = await createAccount("Retained connection", retainedToken)
		const revoked = await createAccount("Archived connection", revokedToken)
		const vaultIds = [retained.vaultId, revoked.vaultId]

		for (const harness of AGENT_HARNESSES) {
			const agent = await createResource<{ readonly id: string; readonly version: number }>(
				"/v1/agents",
				{
					name: "Bound restart approval",
					harness,
					model: productModels[harness],
					mcp_servers: [{ type: "url", name: "restart", url: mcp.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "restart",
							default_config: { permission_policy: { type: "always_ask" } },
						},
					],
				},
			)
			const park = async ({ vaultId, credentialId }: typeof retained) => {
				const binding = { mcp_server_name: "restart", credential_id: credentialId }
				const session = await createResource("/v1/sessions", {
					agent: { type: "agent", id: agent.id, version: agent.version },
					environment_id: environment.id,
					vault_ids: vaultIds,
					mcp_server_credentials: [binding],
				})
				const approval = await parkRestartApproval(harness, session.id)
				expect(await apiJson(`/v1/sessions/${session.id}`)).toMatchObject({
					status: 200,
					body: {
						agent: { id: agent.id, version: agent.version },
						environment_id: environment.id,
						mcp_server_credentials: [{ ...binding, vault_id: vaultId }],
					},
				})
				return approval
			}
			parked.set(harness, { retained: await park(retained), revoked: await park(revoked) })
		}

		assert.ok(mcp.lists.includes(retainedToken), "The retained credential must discover tools.")
		assert.ok(
			mcp.lists.includes(revokedToken),
			"The archived credential must first discover tools.",
		)
		assert.equal(mcp.calls.length, 0, "No tool may execute before confirmation.")
		const archived = await apiJson(
			`/v1/vaults/${revoked.vaultId}/credentials/${revoked.credentialId}/archive`,
			{ method: "POST" },
		)
		assert.equal(archived.status, 200, "The credential archive must commit before restart.")
		revokedRequests = mcp.tokens.filter((token) => token === revokedToken).length
		const stage = worker.stage
		await worker.halt()
		worker = await startHarnesses(stage)
		assert.equal(mcp.calls.length, 0, "Restart must preserve the approval pause.")
	}, 480_000)

	afterAll(async () => {
		await mcp?.close()
	})

	it.for(AGENT_HARNESSES)(
		"honors the exact Vault credential when resuming and replaying an approval with %s",
		{ tags: ["acceptance"], timeout: 150_000 },
		async (harness, { task }) => {
			const approvals = parked.get(harness)
			if (approvals === undefined) {
				throw new Error(`The ${harness} approvals were not parked.`)
			}

			const before = mcp.calls.length
			const text = restartedApprovalInput(harness)
			expect(await replayRestartApproval(approvals.retained)).toMatchObject([
				{
					tool_use_id: approvals.retained.action,
					is_error: false,
					content: [{ type: "text", text: `echo:${text}` }],
				},
			])
			expect(mcp.calls.slice(before)).toMatchObject([
				{ tool: "echo", arguments: { text }, token: retainedToken },
			])

			const refused = await replayRestartApproval(approvals.revoked)
			expect(refused).toMatchObject([{ tool_use_id: approvals.revoked.action, is_error: true }])
			expect(refused[0]?.content?.[0]?.text).toContain("archived or deleted")
			expect(mcp.calls).toHaveLength(before + 1)
			expect(mcp.tokens.filter((token) => token === revokedToken)).toHaveLength(revokedRequests)
		},
	)
})

it(
	"requires fresh approvals after replacing the token held by the same credential",
	{ tags: ["acceptance"], timeout: 480_000 },
	async () => {
		const originalToken = `fixture-original-${crypto.randomUUID()}`
		const replacementToken = `fixture-replacement-${crypto.randomUUID()}`
		const mcp = await startFakeMcpServer([originalToken, replacementToken], { modern: true })
		try {
			const { createResource, apiJson } = helpers()
			const environment = await createResource("/v1/environments", {
				name: "Approval replacement workspace",
			})
			const vault = await createResource("/v1/vaults", {
				display_name: "Approval replacement account",
			})
			const credentials = `/v1/vaults/${vault.id}/credentials`
			const credential = await createResource(credentials, {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [mcp.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: originalToken,
				},
			})

			const pending = []
			for (const harness of AGENT_HARNESSES) {
				const agent = await createResource("/v1/agents", {
					name: "Review a credentialed call",
					harness,
					model: productModels[harness],
					mcp_servers: [{ type: "url", name: "restart", url: mcp.url }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "restart",
							default_config: { permission_policy: { type: "always_ask" } },
						},
					],
				})
				const park = async () => {
					const session = await createResource("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						vault_ids: [vault.id],
						mcp_server_credentials: [{ mcp_server_name: "restart", credential_id: credential.id }],
					})
					return parkRestartApproval(harness, session.id)
				}
				pending.push({ stale: await park(), park })
			}
			expect(mcp.lists).toContain(originalToken)
			expect(mcp.calls).toHaveLength(0)
			const changed = await apiJson(`${credentials}/${credential.id}`, {
				method: "POST",
				body: { token: replacementToken },
			})
			expect(changed).toMatchObject({ status: 200, body: { id: credential.id } })

			const stage = worker.stage
			await worker.halt()
			worker = await startHarnesses(stage)

			for (const { stale } of pending) {
				const results = await replayRestartApproval(stale)
				expect(results).toMatchObject([{ tool_use_id: stale.action, is_error: true }])
				expect(results[0]?.content?.[0]?.text).toContain("authorization has changed")
				expect(mcp.calls).toHaveLength(0)
			}
			for (const { park } of pending) {
				const fresh = await park()
				expect(await replayRestartApproval(fresh)).toMatchObject([
					{ tool_use_id: fresh.action, is_error: false },
				])
			}
			expect(mcp.calls.map(({ token }) => token)).toEqual(
				AGENT_HARNESSES.map(() => replacementToken),
			)
		} finally {
			await mcp.close()
		}
	},
)

it(
	"gates WebSearch by Environment networking and meters web search requests under unrestricted networking",
	{ tags: ["acceptance"], timeout: 180_000 },
	async () => {
		const { createResource, replyAfterTurn } = helpers()
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Web search policy check",
			harness: "claude-code",
			model: productModels["claude-code"],
		})
		const limitedEnv = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Web search limited",
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["example.com"],
					allow_mcp_servers: false,
					allow_package_managers: false,
				},
			},
		})
		const unrestrictedEnv = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Web search unrestricted",
			config: {
				type: "cloud",
				networking: { type: "unrestricted" },
			},
		})

		const limitedSession = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: limitedEnv.id,
		})
		const limitedReply = await replyAfterTurn(limitedSession.id, webSearchLimitedPrompt, 1)
		expect(limitedReply).toBe("limited:hasWebSearch=false")

		const unrestrictedSession = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: unrestrictedEnv.id,
		})
		const unrestrictedReply = await replyAfterTurn(
			unrestrictedSession.id,
			webSearchUnrestrictedPrompt,
			1,
		)
		expect(unrestrictedReply).toBe("unrestricted:hasWebSearch=true")

		let limitedCost: number | null = null
		let unrestrictedCost: number | null = null
		await expect
			.poll(
				async () => {
					const limitedReceipts = await modelReceipts(limitedSession.id)
					const unrestrictedReceipts = await modelReceipts(unrestrictedSession.id)
					if (
						limitedReceipts.length === 0 ||
						unrestrictedReceipts.length === 0 ||
						!limitedReceipts.every((entry) => entry.status === "settled") ||
						!unrestrictedReceipts.every((entry) => entry.status === "settled")
					) {
						return false
					}
					const lastLimited = limitedReceipts.at(-1)
					const lastUnrestricted = unrestrictedReceipts.at(-1)
					limitedCost = lastLimited?.cost.micro_usd ?? null
					unrestrictedCost = lastUnrestricted?.cost.micro_usd ?? null
					return limitedCost !== null && unrestrictedCost !== null
				},
				{ timeout: 30_000 },
			)
			.toBe(true)
		assert(unrestrictedCost !== null && limitedCost !== null)
		expect(unrestrictedCost - limitedCost).toBe(20_000)
	},
)

it(
	"sends a single upstream Codex provider request on HTTP 500 and truncated stream faults and recovers on follow-up",
	{ tags: ["acceptance"], timeout: 180_000 },
	async () => {
		const { apiJson, createResource, listAllEvents, replyAfterTurn } = helpers()
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Codex single-request fault check",
			harness: "codex",
			model: productModels.codex,
		})
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Codex fault check env",
			config: {
				type: "cloud",
				networking: { type: "unrestricted" },
			},
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})

		const waitIdleAfter = async (afterSeq: number) => {
			let idleStop: string | undefined
			let lastSeq = afterSeq
			let errorCount = 0
			await expect
				.poll(
					async () => {
						const events = await listAllEvents(session.id)
						const idle = events.findLast(
							(event) => event.type === "session.status_idle" && event.seq > afterSeq,
						)
						if (idle === undefined) {
							return false
						}
						idleStop = idle.stop_reason?.type
						lastSeq = events.at(-1)?.seq ?? afterSeq
						errorCount = events.filter(
							(event) => event.type === "session.error" && event.seq > afterSeq,
						).length
						return true
					},
					{ timeout: 120_000, interval: 250 },
				)
				.toBe(true)
			return { idleStop, lastSeq, errorCount }
		}

		// Turn 1: HTTP 500 from upstream OpenAI must produce exactly one upstream request.
		const send500 = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(codexHttp500Prompt)] },
		})
		expect(send500.status).toBe(200)
		const turn1 = await waitIdleAfter(0)
		expect(turn1.idleStop).toBe("retries_exhausted")
		expect(turn1.errorCount).toBe(1)
		expect(
			openAI.requests.filter((request) => request.lastUserText === codexHttp500Prompt),
		).toHaveLength(1)

		// Turn 2: Truncated SSE stream after response.created must produce exactly one upstream request.
		const sendTruncated = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(codexTruncatedStreamPrompt)] },
		})
		expect(sendTruncated.status).toBe(200)
		const turn2 = await waitIdleAfter(turn1.lastSeq)
		expect(turn2.idleStop).toBe("retries_exhausted")
		expect(turn2.errorCount).toBe(1)
		expect(
			openAI.requests.filter((request) => request.lastUserText === codexTruncatedStreamPrompt),
		).toHaveLength(1)

		// Turn 3: Follow-up turn on the same Codex session succeeds cleanly.
		const reply = await replyAfterTurn(session.id, codexFaultFollowUpPrompt, 3)
		expect(reply).toBe(codexFaultFollowUpReply)
		expect(
			openAI.requests.filter((request) => request.lastUserText === codexFaultFollowUpPrompt),
		).toHaveLength(1)

		await expect
			.poll(
				async () => {
					const receipts = await modelReceipts(session.id)
					return receipts.map(({ turn, status }) => ({ turn, status }))
				},
				{ timeout: 30_000 },
			)
			.toEqual([
				{ turn: 1, status: "settled" },
				{ turn: 2, status: "settled" },
				{ turn: 3, status: "settled" },
			])
	},
)
