import { PublishedTurn } from "@checkfu/pi/session-protocol"
import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { decodeMachineCredentials } from "../src/Session/MachineCredentials.ts"
import { retainPublishedTurn } from "../src/Session/PublishedTurn.ts"
import {
	addToolUseId,
	decodeToolResult,
	encodeToolResult,
	isToolResultJson,
	removeToolUseId,
	ToolResultContent,
	toolResultImages,
	toolResultText,
} from "../src/Session/SessionTypes.ts"

const deterministic = <A>(call: () => A) => {
	expect(call()).toEqual(call())
}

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
