import { nativeToolAliases } from "@checkfu/harnesses/native-protocol"
import type { CustomHarnessRequest, CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import { codexToolOutputs } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { harnessTable, promptOf, replyOf } from "./ToolContract.ts"
import {
	artifactText,
	journeyIdPrefix,
	productJourneyInstructions,
	productJourneyMountDescriptions,
	productJourneyPrompt,
	preloadsEcho,
	productJourneyStep,
	productJourneySteps,
	productPrompt,
	workflowChildPrompt,
	workflowChildReply,
} from "./HarnessProductJourney.ts"
import type { Step } from "./HarnessProductJourney.ts"

interface DeclaredTool {
	readonly name: string
	readonly properties?: Schema.JsonObject | undefined
}

const isJsonObject = Schema.is(Schema.JsonObject)

const propertiesOf = (schema: unknown): Schema.JsonObject | undefined => {
	if (!isJsonObject(schema)) {
		return undefined
	}
	const props = schema["properties"]
	return isJsonObject(props) ? props : undefined
}

const declaredAnthropicTools = (body: string): ReadonlyArray<DeclaredTool> => {
	const parsed = JSON.parse(body) as unknown
	if (!isJsonObject(parsed) || !Array.isArray(parsed["tools"])) {
		return []
	}
	const rawTools: ReadonlyArray<unknown> = parsed["tools"]
	const result: Array<DeclaredTool> = []
	for (const tool of rawTools) {
		if (!isJsonObject(tool)) {
			continue
		}
		const name = tool["name"]
		if (typeof name !== "string") {
			continue
		}
		result.push({
			name,
			properties: propertiesOf(tool["input_schema"] ?? tool["parameters"]),
		})
	}
	return result
}

const declaredOpenAITools = (body: Schema.JsonObject): ReadonlyArray<DeclaredTool> => {
	if (!Array.isArray(body["tools"])) {
		return []
	}
	const rawTools: ReadonlyArray<unknown> = body["tools"]
	const result: Array<DeclaredTool> = []
	for (const tool of rawTools) {
		if (!isJsonObject(tool)) {
			continue
		}
		const name = tool["name"]
		if (typeof name !== "string") {
			continue
		}
		result.push({
			name,
			properties: propertiesOf(tool["parameters"]),
		})
	}
	return result
}

const NATIVE_READ_NAMES = ["Read", "ReadFile", "view_file", "read_file", "read"] as const
const NATIVE_WRITE_NAMES = [
	"Write",
	"CreateFile",
	"create_file",
	"WriteFile",
	"write_to_file",
	"write_file",
	"write",
] as const
const NATIVE_SHELL_NAMES = [
	"Bash",
	"Shell",
	"bash",
	"shell",
	"exec_command",
	"shell_command",
	"local_shell",
	"ExecuteShell",
	"run_command",
	"RunCommand",
] as const

export const offersTool = (body: string, name: string) =>
	declaredAnthropicTools(body).some((tool) => tool.name === name)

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

const findNativeTool = (
	tools: ReadonlyArray<DeclaredTool>,
	canonical: string,
): DeclaredTool | undefined => {
	const candidates =
		canonical === "read"
			? NATIVE_READ_NAMES
			: canonical === "write"
				? NATIVE_WRITE_NAMES
				: canonical === "bash"
					? NATIVE_SHELL_NAMES
					: undefined
	if (candidates === undefined) {
		return undefined
	}
	for (const candidate of candidates) {
		const found = tools.find((tool) => tool.name === candidate)
		if (found !== undefined) {
			return found
		}
	}
	return undefined
}

const findDeclaredTool = (
	tools: ReadonlyArray<DeclaredTool>,
	canonical: string,
	nativeAliased: boolean,
): { readonly tool: DeclaredTool; readonly isNative: boolean } | undefined => {
	if (nativeAliased) {
		const aliased = tools.find(({ name }) => aliases(name, canonical))
		if (aliased !== undefined) {
			return { tool: aliased, isNative: false }
		}
	} else {
		const exact = tools.find(({ name }) => name === canonical)
		if (exact !== undefined) {
			return { tool: exact, isNative: false }
		}
	}
	const nativeTool = findNativeTool(tools, canonical)
	if (nativeTool !== undefined) {
		return { tool: nativeTool, isNative: true }
	}
	return undefined
}

const adaptShellInput = (tool: DeclaredTool, command: string, cwd?: string): Schema.JsonObject => {
	const props = tool.properties
	if (props !== undefined) {
		if ("CommandLine" in props) {
			return {
				CommandLine: command,
				Cwd: cwd ?? "/workspace",
				WaitMsBeforeAsync: 5000,
				SafeToAutoRun: true,
			}
		}
		if ("cmd" in props) {
			return {
				cmd: command,
				...(cwd === undefined ? {} : { workdir: cwd }),
			}
		}
		const commandProp = props["command"]
		if (isJsonObject(commandProp) && commandProp["type"] === "array") {
			return {
				command: ["bash", "-lc", command],
				...(cwd === undefined ? {} : { workdir: cwd }),
			}
		}
		if ("workdir" in props) {
			return {
				...("description" in props ? { description: "Run workspace command" } : {}),
				command,
				...(cwd === undefined ? {} : { workdir: cwd }),
			}
		}
		if ("working_directory" in props) {
			return {
				command,
				...(cwd === undefined ? {} : { working_directory: cwd }),
			}
		}
		if ("cwd" in props) {
			return {
				command,
				...(cwd === undefined ? {} : { cwd }),
			}
		}
		if ("Command" in props) {
			return {
				Command: cwd === undefined ? command : `cd ${JSON.stringify(cwd)} && ${command}`,
			}
		}
	}
	return {
		command: cwd === undefined ? command : `cd ${JSON.stringify(cwd)} && ${command}`,
	}
}

const shellReadCommand = (path: string) => `cat -- ${JSON.stringify(path)}`

const shellWriteCommand = (path: string, content: string) =>
	`node -e 'const fs=require("node:fs"),p=require("node:path");fs.mkdirSync(p.dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],Buffer.from(process.argv[2],"base64"));console.log("wrote "+process.argv[1])' -- ${JSON.stringify(path)} ${Buffer.from(content, "utf8").toString("base64")}`

export const adaptDeclaredToolCall = (
	tools: ReadonlyArray<DeclaredTool>,
	canonical: string,
	input: Schema.JsonObject,
	nativeAliased: boolean,
	allowShellFallback = false,
):
	| { readonly tool: string; readonly input: Schema.JsonObject; readonly isNative: boolean }
	| undefined => {
	const found = findDeclaredTool(tools, canonical, nativeAliased)
	if (found !== undefined) {
		const { tool, isNative } = found
		const props = tool.properties
		if (canonical === "read") {
			const path = String(input["path"] ?? "")
			if (props !== undefined) {
				if ("AbsolutePath" in props) {
					return { tool: tool.name, input: { AbsolutePath: path }, isNative }
				}
				if ("file_path" in props) {
					return { tool: tool.name, input: { file_path: path }, isNative }
				}
				if ("filePath" in props && !("path" in props)) {
					return { tool: tool.name, input: { filePath: path }, isNative }
				}
			}
			return { tool: tool.name, input, isNative }
		}
		if (canonical === "write") {
			const path = String(input["path"] ?? "")
			const content = String(input["content"] ?? "")
			if (props !== undefined) {
				if ("TargetFile" in props) {
					if (!content.endsWith("\n")) {
						const shell = findNativeTool(tools, "bash")
						if (shell !== undefined) {
							return {
								tool: shell.name,
								input: adaptShellInput(shell, shellWriteCommand(path, content)),
								isNative: true,
							}
						}
					}
					return {
						tool: tool.name,
						input: {
							TargetFile: path,
							CodeContent: content,
							Overwrite: true,
							EmptyFile: false,
						},
						isNative,
					}
				}
				if ("contents" in props) {
					return {
						tool: tool.name,
						input: {
							...("file_path" in props ? { file_path: path } : { path }),
							contents: content,
							...("overwrite" in props ? { overwrite: true } : {}),
						},
						isNative,
					}
				}
				if ("file_path" in props) {
					return { tool: tool.name, input: { file_path: path, content }, isNative }
				}
				if ("filePath" in props && !("path" in props)) {
					return { tool: tool.name, input: { filePath: path, content }, isNative }
				}
			}
			return { tool: tool.name, input, isNative }
		}
		if (canonical === "bash") {
			const command = String(input["command"] ?? "")
			const cwd = typeof input["cwd"] === "string" ? input["cwd"] : undefined
			return { tool: tool.name, input: adaptShellInput(tool, command, cwd), isNative }
		}
		return { tool: tool.name, input, isNative }
	}
	if (allowShellFallback && (canonical === "read" || canonical === "write")) {
		const shell = findNativeTool(tools, "bash")
		if (shell !== undefined) {
			const path = String(input["path"] ?? "")
			const command =
				canonical === "read"
					? shellReadCommand(path)
					: shellWriteCommand(path, String(input["content"] ?? ""))
			return { tool: shell.name, input: adaptShellInput(shell, command), isNative: true }
		}
	}
	return undefined
}

export const modelToolName = (body: string, canonical: string, native: boolean) =>
	findDeclaredTool(declaredAnthropicTools(body), canonical, native)?.tool.name

export const adaptAnthropicToolCall = (
	body: string,
	canonical: string,
	input: Schema.JsonObject,
	native: boolean,
) => adaptDeclaredToolCall(declaredAnthropicTools(body), canonical, input, native)

export const adaptOpenAIToolCall = (
	request: RecordedOpenAIRequest,
	canonical: string,
	input: Schema.JsonObject,
	native: boolean,
	allowShellFallback = false,
) =>
	adaptDeclaredToolCall(
		declaredOpenAITools(request.body),
		canonical,
		input,
		native,
		allowShellFallback,
	)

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

export const latestAnthropicPrompt = (body: string): string | undefined => {
	let messages: ReadonlyArray<{
		readonly role: string
		readonly content: string | ReadonlyArray<unknown>
	}>
	try {
		messages = decodeProductResults(body).messages
	} catch {
		return undefined
	}
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]
		if (message === undefined || message.role !== "user") {
			continue
		}
		const text = modelResultText(message.content)
		if (text === "") {
			continue
		}
		const matched = productPrompt((prompt) => text.includes(prompt))
		if (matched !== undefined) {
			return matched
		}
	}
	return undefined
}

export const productModelAnswer = (
	body: string,
	native = false,
	prompt?: string,
	repositoryCheckout?: string,
) => {
	const { messages, system } = decodeProductResults(body)
	const tools = declaredAnthropicTools(body)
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
		(name) => findDeclaredTool(tools, name, native) !== undefined,
		prompt,
	)
	if (!("tool" in step)) {
		return step
	}
	const adapted = adaptDeclaredToolCall(tools, step.tool, step.input, native)
	return adapted === undefined ? step : { ...step, tool: adapted.tool, input: adapted.input }
}

const decodeChat = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			messages: Schema.Array(Schema.JsonObject),
			tools: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						function: Schema.Struct({
							name: Schema.String,
							parameters: Schema.optionalKey(Schema.Unknown),
						}),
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
				Schema.Struct({
					name: Schema.optionalKey(Schema.String),
					result: Schema.String,
					is_error: Schema.Boolean,
				}),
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

const unwrapJsonString = (text: string): string => {
	const trimmed = text.trim()
	if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
		return text
	}
	try {
		const parsed: unknown = JSON.parse(trimmed)
		return typeof parsed === "string" ? parsed : text
	} catch {
		return text
	}
}

const normalizeLiveToolResult = (text: string): string =>
	unwrapJsonString(text).replace(/^Created At: [^\n]*\nCompleted At: [^\n]*\n/u, "")

const isSyntheticToolAttachment = (text: string): boolean =>
	text.trimStart().startsWith("Results from completed Checkfu tool call ")

const liveToolResultsById = (messages: ReadonlyArray<Schema.JsonObject>) =>
	new Map(
		messages.flatMap((message) => {
			if (message["role"] !== "tool") {
				return []
			}
			const id = message["tool_call_id"]
			if (typeof id !== "string" || id.startsWith(discoveryPrefix) || id.startsWith("schema-")) {
				return []
			}
			return [[id, normalizeLiveToolResult(modelResultText(message["content"]))] as const]
		}),
	)

const cleanVendorText = (text: string, system: string): string => {
	const withoutMetadata = text
		.replaceAll(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gu, "")
		.replaceAll(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>\s*/gu, "")
		.replaceAll(/<user_info>[\s\S]*?<\/user_info>\s*/gu, "")
		.replaceAll(/<agent_transcripts>[\s\S]*?<\/agent_transcripts>\s*/gu, "")
		.replaceAll(/<rules>[\s\S]*?<\/rules>\s*/gu, "")
		.replaceAll(/<agent_skills>[\s\S]*?<\/agent_skills>\s*/gu, "")
		.replaceAll(/<mcp_server_catalog>[\s\S]*?<\/mcp_server_catalog>\s*/gu, "")
		.trim()
	const queryMatch =
		/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u.exec(withoutMetadata) ??
		/<user_query>\s*([\s\S]*?)\s*<\/user_query>/u.exec(withoutMetadata)
	let cleaned = (queryMatch?.[1] ?? withoutMetadata).trim()
	while (cleaned.includes("\n\n")) {
		const splitAt = cleaned.indexOf("\n\n")
		const head = cleaned.slice(0, splitAt).trim()
		if (head === "" || !system.includes(head)) {
			break
		}
		cleaned = cleaned.slice(splitAt + 2).trim()
	}
	return cleaned
}

export const readVendorRequest = (body: string) => {
	const { messages, tools } = decodeChat(body)
	const system = messages
		.flatMap((message) =>
			message["role"] === "system" || message["role"] === "developer"
				? [modelResultText(message["content"])]
				: [],
		)
		.join("\n")
	const declaredTools: ReadonlyArray<DeclaredTool> =
		tools?.map((tool) => ({
			name: tool.function.name,
			properties: propertiesOf(tool.function.parameters),
		})) ?? []
	const toolNames = declaredTools.map((tool) => tool.name)
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]
		if (message === undefined || message["role"] !== "user") {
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
		if (isSyntheticToolAttachment(user)) {
			continue
		}
		const raw = user.split("\n").find((line) => line.trimStart().startsWith('{"history":'))
		if (raw !== undefined) {
			const prompt = decodeVendorPrompt(raw)
			if (Result.isSuccess(prompt)) {
				return {
					prompt: prompt.success,
					system,
					declaredTools,
					toolNames,
					liveResults: messages.flatMap((entry) =>
						entry["role"] === "tool"
							? [normalizeLiveToolResult(modelResultText(entry["content"]))]
							: [],
					),
					liveById: liveToolResultsById(messages),
					grok: toolNames.includes("CallMcpTool"),
					discoveries: finderResults(messages),
				}
			}
		}
		const task = cleanVendorText(user, system)
		const history: Array<{ readonly role: "user" | "assistant"; readonly text: string }> = []
		for (const prior of messages.slice(0, index)) {
			const role = prior["role"]
			if (role !== "user" && role !== "assistant") {
				continue
			}
			const rawPrior = modelResultText(prior["content"])
			if (role === "user" && isSyntheticToolAttachment(rawPrior)) {
				continue
			}
			const text = cleanVendorText(rawPrior, system)
			if (text !== "") {
				history.push({ role, text })
			}
		}
		return {
			prompt: { task, history, completed_tool_calls: [] },
			system,
			declaredTools,
			toolNames,
			liveResults: messages.flatMap((entry) =>
				entry["role"] === "tool"
					? [normalizeLiveToolResult(modelResultText(entry["content"]))]
					: [],
			),
			liveById: liveToolResultsById(messages),
			grok: toolNames.includes("CallMcpTool"),
			discoveries: finderResults(messages),
		}
	}
	return undefined
}

type VendorRequest = NonNullable<ReturnType<typeof readVendorRequest>>

const vendorCheckfuOffers = (
	{ grok, toolNames, system, discoveries }: VendorRequest,
	name: string,
) =>
	grok
		? discoveries.get(name) === name
		: toolNames.includes("call_mcp_tool")
			? system.includes(name)
			: toolNames.includes(`mcp_checkfu_${name}`)

export const vendorOffers = (request: VendorRequest, name: string) =>
	vendorCheckfuOffers(request, name) || findNativeTool(request.declaredTools, name) !== undefined

export const vendorDiscovery = (tool: string) => ({
	tool: "GetMcpTools",
	id: `${discoveryPrefix}${tool}`,
	input: { server: "checkfu", toolName: tool },
})

export const vendorToolAnswer = (
	request: VendorRequest,
	step: ReturnType<typeof productJourneyStep>,
) => {
	if ("text" in step) {
		return step
	}
	const { grok, discoveries, liveResults, toolNames, declaredTools } = request
	const tool = step.tool
	const native = !vendorCheckfuOffers(request, tool)
		? adaptDeclaredToolCall(declaredTools, tool, step.input, true)
		: undefined
	if (native !== undefined && native.isNative) {
		return {
			tool: native.tool,
			id: step.id,
			input: native.input,
		}
	}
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

const completedSentinel = (step: Step) => ({
	text:
		typeof step.expected === "string"
			? step.expected
			: step.isError === true
				? "read-only mount at /mnt/artifacts"
				: step.name === "read"
					? artifactText
					: "wrote file success",
	...(step.isError === true ? { isError: true } : {}),
})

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
	if (
		longScript &&
		(retriedLongScript(results.map(({ result }) => result)) ||
			request.liveResults.some((text) => text.includes("echo:after")))
	) {
		return { text: replyOf("long-script") }
	}
	const refusal = longScript
		? request.liveResults.find((text) => text.includes(longScriptRefusal))
		: undefined
	const isNativeStep = (step: Step) =>
		!vendorCheckfuOffers(request, step.name) &&
		findNativeTool(request.declaredTools, step.name) !== undefined
	const { steps } = productJourneySteps((name) => vendorOffers(request, name), request.prompt.task)
	const checkfuSlots = new Map<number, number>()
	let nextCheckfuSlot = 0
	let lastCompletedCheckfuStep = -1
	for (const [index, s] of steps.entries()) {
		if (!isNativeStep(s)) {
			checkfuSlots.set(index, nextCheckfuSlot)
			if (nextCheckfuSlot < results.length) {
				lastCompletedCheckfuStep = index
			}
			nextCheckfuSlot += 1
		}
	}
	const asked: Array<string> = []
	const step = productJourneyStep(
		(id, index, s) => {
			if (index === 0 && refusal !== undefined) {
				return { text: refusal, isError: true }
			}
			const live = request.liveById.get(id)
			if (live !== undefined) {
				return { text: live }
			}
			const slot = checkfuSlots.get(index)
			if (slot !== undefined) {
				const result = results[slot]
				return result === undefined ? undefined : { text: result.result, isError: result.is_error }
			}
			if (index < lastCompletedCheckfuStep) {
				return completedSentinel(s)
			}
			return undefined
		},
		(name) => {
			asked.push(name)
			return vendorOffers(request, name)
		},
		request.prompt.task,
	)
	const undiscovered = request.grok
		? asked.find(
				(name) =>
					findNativeTool(request.declaredTools, name) === undefined &&
					!request.discoveries.has(name),
			)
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

const codexOutputsByCallId = ({ body }: RecordedOpenAIRequest): ReadonlyMap<string, string> => {
	const map = new Map<string, string>()
	if (!Array.isArray(body["input"])) {
		return map
	}
	for (const item of body["input"]) {
		if (!isJsonObject(item) || item["type"] !== "function_call_output") {
			continue
		}
		const callId = item["call_id"]
		if (typeof callId !== "string") {
			continue
		}
		const output = item["output"]
		const text =
			typeof output === "string"
				? output
				: Array.isArray(output)
					? output
							.flatMap((part: unknown) =>
								isJsonObject(part) && typeof part["text"] === "string" ? [part["text"]] : [],
							)
							.join("\n")
					: ""
		map.set(callId, text)
	}
	return map
}

// The next Responses action for a product journey prompt, or undefined for any other request.
export const productOpenAIAnswer = (
	request: RecordedOpenAIRequest,
): FakeOpenAIAction | undefined => {
	let prompt: string | undefined
	for (let index = request.userTexts.length - 1; index >= 0 && prompt === undefined; index -= 1) {
		const userText = request.userTexts[index]
		if (userText !== undefined) {
			prompt = productPrompt((text) => userText === text)
		}
	}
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
	const tools = declaredOpenAITools(request.body)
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
	const offers = (name: string) =>
		adaptDeclaredToolCall(tools, name, {}, codex, codex) !== undefined
	const byCallId = codex ? codexOutputsByCallId(request) : undefined
	const { steps } = productJourneySteps(offers, prompt)
	const idPrefix = journeyIdPrefix(prompt)
	let maxCompletedCodexStep = -1
	if (byCallId !== undefined) {
		for (let i = 0; i < steps.length; i += 1) {
			if (byCallId.has(`call_${idPrefix}${i}`)) {
				maxCompletedCodexStep = i
			}
		}
	}
	const step = productJourneyStep(
		(id, index, s) => {
			if (byCallId !== undefined) {
				const matched = byCallId.get(`call_${id}`)
				if (matched !== undefined) {
					return { text: matched }
				}
				const adapted = adaptDeclaredToolCall(tools, s.name, s.input, true, true)
				if (adapted?.isNative === true && index < maxCompletedCodexStep) {
					return completedSentinel(s)
				}
				return undefined
			}
			const text = outputs[index]
			return text === undefined ? undefined : { text }
		},
		offers,
		prompt,
	)
	if (!("tool" in step)) {
		return { kind: "reply", text: step.text }
	}
	const adapted = adaptDeclaredToolCall(tools, step.tool, step.input, codex, codex)
	return {
		kind: "tool_call",
		name: adapted?.tool ?? step.tool,
		arguments: adapted?.input ?? step.input,
		callId: `call_${step.id}`,
	}
}
