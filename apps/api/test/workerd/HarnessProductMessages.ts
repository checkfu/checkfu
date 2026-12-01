import * as Schema from "effect/Schema"
import { productJourneyStep } from "./HarnessProductJourney.ts"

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

export const modelToolName = (body: string, canonical: string, native: boolean) =>
	declaredTools(body).tools?.find(({ name }) => (native ? aliasOf(name) : name) === canonical)?.name

export const productModelAnswer = (body: string, native = false) => {
	const results = decodeProductResults(body).messages.flatMap(({ content }) =>
		typeof content === "string" ? [] : content.filter(isToolResult),
	)
	const step = productJourneyStep(
		(id) => {
			const result = results.find(({ tool_use_id }) => tool_use_id === id)
			return result === undefined
				? undefined
				: { text: JSON.stringify(result.content), isError: result.is_error === true }
		},
		(name) => modelToolName(body, name, native) !== undefined,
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

const decodeVendorPrompt = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			history: Schema.Array(
				Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
			),
			tools: Schema.Array(Schema.Struct({ name: Schema.String, alias: Schema.String })),
			completed_tool_calls: Schema.Array(
				Schema.Struct({ result: Schema.String, is_error: Schema.Boolean }),
			),
		}),
	),
)

export const vendorPrompt = (messages: ReadonlyArray<Schema.JsonObject>) => {
	const user = messages.find((message) => message["role"] === "user")?.["content"]
	if (typeof user !== "string") {
		throw new Error("The harness did not forward the Checkfu step.")
	}
	return decodeVendorPrompt(user.slice(user.indexOf("{"), user.lastIndexOf("}") + 1))
}

export const productVendorAnswer = (body: string) => {
	const { messages, tools } = decodeChat(body)
	const grok = tools?.some((tool) => tool.function.name === "CallMcpTool") === true
	const request = vendorPrompt(messages)
	const alias = (name: string) => request.tools.find((tool) => tool.name === name)?.alias
	const step = productJourneyStep(
		(_id, index) => {
			const result = request.completed_tool_calls[index]
			return result === undefined ? undefined : { text: result.result, isError: result.is_error }
		},
		(name) => alias(name) !== undefined,
	)
	if ("text" in step) {
		return step
	}
	const tool = alias(step.tool)
	if (tool === undefined) {
		throw new Error("The handoff tool has no engine alias.")
	}
	if (!grok) {
		return {
			tool: "call_mcp_tool",
			id: step.id,
			input: {
				ServerName: "checkfu",
				ToolName: tool,
				Arguments: step.input,
				toolSummary: "Automation handoff",
				toolAction: "Completing handoff",
			},
		}
	}
	return messages.some((message) => message["tool_call_id"] === "fixture-discovery")
		? {
				tool: "CallMcpTool",
				id: step.id,
				input: { server: "checkfu", toolName: tool, arguments: step.input },
			}
		: { tool: "GetMcpTools", id: "fixture-discovery", input: { server: "checkfu", toolName: tool } }
}

export const vendorHistory = (body: string) => vendorPrompt(decodeChat(body).messages).history
