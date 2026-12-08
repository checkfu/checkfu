import { nativeToolAliases } from "@checkfu/harnesses/native-protocol"
import type { CustomHarnessRequest, CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import { codexToolOutputs } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { harnessTable, promptOf, replyOf } from "./ToolContract.ts"
import {
	productJourneyInstructions,
	productJourneyMountDescriptions,
	productJourneyPrompt,
	preloadsEcho,
	productJourneyStep,
	productPrompt,
	workflowChildPrompt,
	workflowChildReply,
} from "./HarnessProductJourney.ts"

const declaredTools = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
		}),
	),
)
export const offersTool = (body: string, name: string) =>
	declaredTools(body).tools?.some((tool) => tool.name === name) === true

const messageContent = Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])
export const decodeProductResults = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			system: Schema.optionalKey(messageContent),
			messages: Schema.Array(Schema.Struct({ role: Schema.String, content: messageContent })),
		}),
	),
)
export const isToolResult = Schema.is(
	Schema.Struct({
		type: Schema.Literal("tool_result"),
		tool_use_id: Schema.String,
		content: Schema.Unknown,
		is_error: Schema.optionalKey(Schema.Boolean),
	}),
)

export const aliasOf = (name: string) => /^(?:mcp__checkfu__)?cf\d+_(.*)$/u.exec(name)?.[1]

const aliases = (declared: string, canonical: string) => {
	const [native] = nativeToolAliases([{ name: canonical, description: "", parameters: {} }])
	return native !== undefined && aliasOf(declared) === aliasOf(native.alias)
}

export const modelToolName = (body: string, canonical: string, native: boolean) =>
	declaredTools(body).tools?.find(({ name }) =>
		native ? aliases(name, canonical) : name === canonical,
	)?.name

const missingHandoffContext = (
	instructions: string,
	mounts = instructions,
	repositoryCheckout?: string,
) => {
	if (!instructions.includes(productJourneyInstructions)) {
		return "The provider request was missing the handoff Agent instructions."
	}
	const missingMount = productJourneyMountDescriptions(repositoryCheckout).find(
		(description) => !mounts.includes(description),
	)
	return missingMount === undefined
		? undefined
		: `The provider request was missing this mount description: ${missingMount}`
}

export const productModelAnswer = (
	body: string,
	native = false,
	prompt?: string,
	repositoryCheckout?: string,
) => {
	const { messages, system } = decodeProductResults(body)
	if (prompt === undefined || prompt === productJourneyPrompt) {
		const instructions = modelResultText(system)
		const missing = missingHandoffContext(instructions, instructions, repositoryCheckout)
		if (missing !== undefined) {
			return { text: missing }
		}
	}
	const results = messages.flatMap(({ content }) =>
		typeof content === "string" ? [] : content.filter(isToolResult),
	)
	const step = productJourneyStep(
		(id) => {
			const result = results.find(({ tool_use_id }) => tool_use_id === id)
			return result === undefined
				? undefined
				: { text: modelResultText(result.content), isError: result.is_error === true }
		},
		(name) => modelToolName(body, name, native) !== undefined,
		prompt,
	)
	return "tool" in step
		? { ...step, tool: modelToolName(body, step.tool, native) ?? step.tool }
		: step
}

const decodeChat = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			messages: Schema.Array(Schema.JsonObject),
			tools: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						function: Schema.Struct({ name: Schema.String }),
					}),
				),
			),
		}),
	),
)

const decodeVendorPrompt = Schema.decodeUnknownResult(
	Schema.fromJsonString(
		Schema.Struct({
			task: Schema.String,
			history: Schema.Array(
				Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
			),
			completed_tool_calls: Schema.Array(
				Schema.Struct({ result: Schema.String, is_error: Schema.Boolean }),
			),
		}),
	),
)

const isTextBlock = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }))
const isContentArray = Schema.is(Schema.Array(Schema.Json))

export const modelResultText = (content: unknown): string =>
	typeof content === "string"
		? content
		: isContentArray(content)
			? content
					.filter(isTextBlock)
					.map(({ text }) => text)
					.join("\n")
			: ""

const longScriptRefusal = `over ${harnessTable.codex.argumentLimit} characters`
const retriedLongScript = (outputs: ReadonlyArray<string>) =>
	outputs.length === 1 && outputs[0]?.includes("echo:after") === true

const discoveryPrefix = "fixture-discovery-"
const decodeFinderListing = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.fromJsonString(
			Schema.Struct({
				mode: Schema.Literal("single_tool"),
				tool: Schema.Struct({ tool: Schema.String }),
			}),
		),
	),
)

const finderResults = (messages: ReadonlyArray<Schema.JsonObject>) =>
	new Map(
		messages.flatMap((message) => {
			const id = message["tool_call_id"]
			const content = message["content"]
			return typeof id === "string" && id.startsWith(discoveryPrefix)
				? [
						[
							id.slice(discoveryPrefix.length),
							Option.match(decodeFinderListing(modelResultText(content)), {
								onNone: () => undefined,
								onSome: ({ tool }) => tool.tool,
							}),
						] as const,
					]
				: []
		}),
	)

export const readVendorRequest = (body: string) => {
	const { messages, tools } = decodeChat(body)
	const system = messages
		.flatMap((message) =>
			message["role"] === "system" || message["role"] === "developer"
				? [modelResultText(message["content"])]
				: [],
		)
		.join("\n")
	for (const message of messages.toReversed()) {
		if (message["role"] !== "user") {
			continue
		}
		const content = message["content"]
		const user =
			typeof content === "string"
				? content
				: isContentArray(content)
					? content
							.filter(isTextBlock)
							.map(({ text }) => text)
							.join("\n")
					: ""
		const raw = user.split("\n").find((line) => line.trimStart().startsWith('{"history":'))
		if (raw === undefined) {
			continue
		}
		const prompt = decodeVendorPrompt(raw)
		if (Result.isSuccess(prompt)) {
			const toolNames = tools?.map((tool) => tool.function.name) ?? []
			return {
				prompt: prompt.success,
				system,
				toolNames,
				liveResults: messages.flatMap((entry) =>
					entry["role"] === "tool" ? [modelResultText(entry["content"])] : [],
				),
				grok: toolNames.includes("CallMcpTool"),
				discoveries: finderResults(messages),
			}
		}
	}
	return undefined
}

type VendorRequest = NonNullable<ReturnType<typeof readVendorRequest>>

export const vendorOffers = (
	{ grok, toolNames, system, discoveries }: VendorRequest,
	name: string,
) =>
	grok
		? discoveries.get(name) === name
		: toolNames.includes("call_mcp_tool")
			? system.includes(name)
			: toolNames.includes(`mcp_checkfu_${name}`)

export const vendorDiscovery = (tool: string) => ({
	tool: "GetMcpTools",
	id: `${discoveryPrefix}${tool}`,
	input: { server: "checkfu", toolName: tool },
})

export const vendorToolAnswer = (
	{ grok, discoveries, liveResults, toolNames }: VendorRequest,
	step: ReturnType<typeof productJourneyStep>,
) => {
	if ("text" in step) {
		return step
	}
	const tool = step.tool
	if (toolNames.includes("call_mcp_tool") && toolNames.includes("read_resource")) {
		const uri = `schema://checkfu/tools/${tool}`
		const action = {
			ServerName: "checkfu",
			toolSummary: "Tool schema",
			toolAction: "Checking tool schema",
		}
		return liveResults.some((result) => result.includes(uri) && result.includes("inputSchema"))
			? {
					tool: "call_mcp_tool",
					id: step.id,
					input: { ...action, ToolName: tool, Arguments: step.input },
				}
			: {
					tool: "read_resource",
					id: `schema-${step.id}`,
					input: { ...action, Uri: uri },
				}
	}
	if (!grok) {
		return {
			tool: `mcp_checkfu_${tool}`,
			id: step.id,
			input: step.input,
		}
	}
	if (!discoveries.has(tool)) {
		return vendorDiscovery(tool)
	}
	return discoveries.get(tool) === tool
		? {
				tool: "CallMcpTool",
				id: step.id,
				input: { server: "checkfu", toolName: tool, arguments: step.input },
			}
		: { text: `Missing tool ${tool}.` }
}

export const productVendorAnswer = (request: VendorRequest) => {
	if (request.prompt.task === productJourneyPrompt) {
		const missing = missingHandoffContext(request.system)
		if (missing !== undefined) {
			return { text: missing }
		}
	}
	const longScript =
		request.prompt.task === promptOf("long-script", "antigravity") ||
		request.prompt.task === promptOf("long-script", "grok-build")
	const results = request.prompt.completed_tool_calls
	if (longScript && retriedLongScript(results.map(({ result }) => result))) {
		return { text: replyOf("long-script") }
	}
	const refusal = longScript
		? request.liveResults.find((text) => text.includes(longScriptRefusal))
		: undefined
	const asked: Array<string> = []
	const step = productJourneyStep(
		(_id, index) => {
			if (index === 0 && refusal !== undefined) {
				return { text: refusal, isError: true }
			}
			const result = results[index]
			return result === undefined ? undefined : { text: result.result, isError: result.is_error }
		},
		(name) => {
			asked.push(name)
			return vendorOffers(request, name)
		},
		request.prompt.task,
	)
	const undiscovered = request.grok
		? asked.find((name) => !request.discoveries.has(name))
		: undefined
	return undiscovered === undefined
		? vendorToolAnswer(request, step)
		: vendorDiscovery(undiscovered)
}

export const productCustomAnswer = (request: CustomHarnessRequest): CustomHarnessResponse => {
	if (request.input === productJourneyPrompt) {
		const missing = missingHandoffContext(request.system ?? "", request.system_context ?? "")
		if (missing !== undefined) {
			return { version: 1, type: "reply", text: missing }
		}
	}
	const step = productJourneyStep(
		(id) => {
			const result = request.tool_results.find((result) => result.id === id)
			return result === undefined ? undefined : { text: result.text, isError: result.is_error }
		},
		(name) => request.tools.some((tool) => tool.name === name),
		request.input,
	)
	return "tool" in step
		? { version: 1, type: "tool_call", id: step.id, name: step.tool, arguments: step.input }
		: { version: 1, type: "reply", text: step.text }
}

// The next Responses action for a product journey prompt, or undefined for any other request.
export const productOpenAIAnswer = (
	request: RecordedOpenAIRequest,
): FakeOpenAIAction | undefined => {
	const prompt = productPrompt((text) => request.userTexts.includes(text))
	if (prompt === undefined) {
		return undefined
	}
	if (prompt === workflowChildPrompt) {
		return { kind: "reply", text: workflowChildReply }
	}
	if (prompt === productJourneyPrompt) {
		const system = [
			modelResultText(request.body.instructions),
			...request.messages.flatMap(({ role, text }) =>
				role === "system" || role === "developer" ? [text] : [],
			),
		].join("\n")
		const missing = missingHandoffContext(system)
		if (missing !== undefined) {
			return { kind: "reply", text: missing }
		}
	}
	const codex = request.model === "gpt-5.4"
	const preload = !codex && preloadsEcho(prompt)
	const outputs = codex ? codexToolOutputs(request) : request.toolOutputs.slice(preload ? 1 : 0)
	// A fresh step replays the tool the host executed. The runner's own refusal
	// was already delivered to the model during the previous step.
	if (codex && prompt === promptOf("long-script", "codex") && retriedLongScript(outputs)) {
		return { kind: "reply", text: replyOf("long-script") }
	}
	if (preload && request.toolOutputs.length === 0) {
		return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
	}
	const actualName = (name: string) =>
		request.toolNames.find((tool) => (codex ? aliases(tool, name) : tool === name))
	const step = productJourneyStep(
		(_id, index) => {
			const text = outputs[index]
			return text === undefined ? undefined : { text }
		},
		(name) => actualName(name) !== undefined,
		prompt,
	)
	return "tool" in step
		? {
				kind: "tool_call",
				name: actualName(step.tool) ?? step.tool,
				arguments: step.input,
				callId: `call_${step.id}`,
			}
		: { kind: "reply", text: step.text }
}
