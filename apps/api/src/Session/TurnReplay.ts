import type { TurnReplayCall } from "@checkfu/pi/session-protocol"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SessionEventRow } from "./SessionStore.ts"

const TextContent = Schema.Array(
	Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
)

const ToolUse = Schema.Struct({
	tool_use_id: Schema.String,
	name: Schema.String,
	input: Schema.Record(Schema.String, Schema.Json),
	mcp_server_name: Schema.optionalKey(Schema.String),
})
const ToolResult = Schema.Struct({
	tool_use_id: Schema.optionalKey(Schema.String),
	custom_tool_use_id: Schema.optionalKey(Schema.String),
	content: Schema.optionalKey(TextContent),
	is_error: Schema.optionalKey(Schema.Boolean),
	spilled: Schema.optionalKey(Schema.Boolean),
})
const UserMessage = Schema.Struct({ content: TextContent })

const decodeUse = Schema.decodeUnknownOption(Schema.fromJsonString(ToolUse))
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(ToolResult))
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(UserMessage))

const USES = new Set(["agent.tool_use", "agent.mcp_tool_use", "agent.custom_tool_use"])
const RESULTS = new Set(["agent.tool_result", "agent.mcp_tool_result", "user.custom_tool_result"])

const textOf = (content: typeof TextContent.Type | undefined): string =>
	(content ?? []).flatMap((block) => (block.text === undefined ? [] : [block.text])).join("\n")

/** What a replay of one recorded turn needs: the message that opened it, and each tool call with its result. */
export interface RecordedTurn {
	readonly message: { readonly seq: number; readonly text: string } | null
	readonly calls: ReadonlyArray<TurnReplayCall>
	/** Whether a result came without its content, which is stored apart from its event. */
	readonly missing_result: boolean
}

/**
 * Reads a turn's events into its opening message and its tool calls, each by the name the model called it (an MCP
 * tool as `mcp__<server>__<tool>`) with the text of its result. A call with no result is left out.
 */
export const recordedTurn = (events: ReadonlyArray<SessionEventRow>): RecordedTurn => {
	let message: RecordedTurn["message"] = null
	let missing_result = false
	const uses: Array<typeof ToolUse.Type> = []
	const results = new Map<string, { readonly content: string; readonly is_error: boolean }>()
	for (const event of events) {
		if (event.type === "user.message" && message === null) {
			const decoded = Option.getOrUndefined(decodeMessage(event.payloadJson))
			if (decoded !== undefined) {
				message = { seq: event.seq, text: textOf(decoded.content) }
			}
		} else if (USES.has(event.type)) {
			const use = Option.getOrUndefined(decodeUse(event.payloadJson))
			if (use !== undefined && !uses.some((known) => known.tool_use_id === use.tool_use_id)) {
				uses.push(use)
			}
		} else if (RESULTS.has(event.type)) {
			const result = Option.getOrUndefined(decodeResult(event.payloadJson))
			const id = result?.tool_use_id ?? result?.custom_tool_use_id
			missing_result ||= result?.spilled === true
			if (result !== undefined && id !== undefined) {
				results.set(id, { content: textOf(result.content), is_error: result.is_error === true })
			}
		}
	}
	return {
		message,
		missing_result,
		calls: uses.flatMap((use) => {
			const result = results.get(use.tool_use_id)
			return result === undefined
				? []
				: [
						{
							name:
								use.mcp_server_name === undefined
									? use.name
									: `mcp__${use.mcp_server_name}__${use.name}`,
							input: use.input,
							...result,
						},
					]
		}),
	}
}
