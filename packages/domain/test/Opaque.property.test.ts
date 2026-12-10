import { PublishedTurn } from "@checkfu/harnesses/session-protocol"
import { describe, expect, it } from "@effect/vitest"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { decodeMachineCredentials } from "../src/Session/MachineCredentials.ts"
import { retainPublishedTurn } from "../src/Session/PublishedTurn.ts"
import {
	decodeToolResult,
	encodeToolResult,
	isToolResultJson,
	ToolResultContent,
	toolResultImages,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import {
	decodeSystemMessage,
	encodeSystemMessage,
} from "../src/Session/SendSystemMessage.command.ts"
import { addToolUseId, removeToolUseId, SessionEventFields } from "../src/Session/SessionTypes.ts"

// The Session proof treats each of these functions as an unknown function. That holds only if the
// function is total on the values a Session can hold and gives the same output for the same input.
const deterministic = <A>(call: () => A) => {
	expect(call()).toEqual(call())
}

const SystemContent = SessionEventFields["system.message"].content
// The command accepts system message JSON only when it decodes, so that is the proof's domain.
const acceptsSystemMessage = Schema.decodeUnknownOption(Schema.fromJsonString(SystemContent))
const OptionalText = Schema.UndefinedOr(Schema.String)

describe("functions the Session proof assumes total and deterministic", () => {
	it.prop(
		"JSON-text readers accept any text",
		[Schema.String, Schema.Json, OptionalText],
		([text, json, optional]) => {
			for (const input of [text, JSON.stringify(json), JSON.stringify([json])]) {
				deterministic(() => decodeMcpServers(input))
				deterministic(() => decodeAgentTools(input))
				deterministic(() => decodeMcpServerCredentials(input))
				deterministic(() => decodeMachineCredentials(input))
			}
			deterministic(() => decodeMcpServerCredentials(optional))
			deterministic(() => decodeMachineCredentials(optional))
		},
	)

	it.prop(
		"tool use IDs add and remove on any text",
		[Schema.String, Schema.String],
		([text, id]) => {
			deterministic(() => addToolUseId(text, id))
			deterministic(() => removeToolUseId(text, id))
			const added = addToolUseId(removeToolUseId(text, id), id)
			expect(removeToolUseId(added, id)).toBe(removeToolUseId(text, id))
			expect(addToolUseId(added, id)).toBe(added)
		},
	)

	it.prop(
		"system message content decodes wherever the command accepts it",
		[SystemContent, Schema.String],
		([content, text]) => {
			for (const input of [encodeSystemMessage(content), text]) {
				if (Option.isSome(acceptsSystemMessage(input))) {
					deterministic(() => decodeSystemMessage(input))
				}
			}
		},
	)

	it.prop(
		"tool result content decodes wherever isToolResultJson accepts it",
		[ToolResultContent, Schema.String],
		([content, text]) => {
			const encoded = encodeToolResult(content)
			expect(isToolResultJson(encoded)).toBe(true)
			for (const input of [encoded, text]) {
				deterministic(() => isToolResultJson(input))
				if (isToolResultJson(input)) {
					deterministic(() => decodeToolResult(input))
				}
			}
			deterministic(() => toolResultText(content))
			deterministic(() => toolResultImages(content))
		},
	)

	it.prop(
		"the published-turn history keeps the newest turn for any history",
		[Schema.Array(PublishedTurn), Schema.Int, Schema.Array(Schema.String), Schema.String],
		([history, turn, input, reply]) => {
			deterministic(() => retainPublishedTurn(history, turn, input, reply))
			expect(retainPublishedTurn(history, turn, input, reply).at(-1)?.turn).toBe(turn)
		},
	)
})
