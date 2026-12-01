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
