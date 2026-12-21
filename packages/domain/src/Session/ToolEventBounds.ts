import type { ToolCall, ToolEvent, ToolResult } from "./SessionTypes.ts"

export { boundToolEvents, toolUseId, toolUseOf, turnCalls } from "@checkfu/pi/session-protocol"
export type {
	McpToolOf,
	ToolEventBounds,
	TranscriptToolResult,
	TranscriptToolUse,
	TurnCalls,
} from "@checkfu/pi/session-protocol"

export type ToolRecord =
	| { readonly type: "call"; readonly call: ToolCall }
	| { readonly type: "result"; readonly result: ToolResult }

export const toolRecordsOf = (events: ReadonlyArray<ToolEvent>): Array<ToolRecord> => {
	const records: Array<ToolRecord> = []
	for (const [index, event] of events.entries()) {
		if (event.type === "tool_result") {
			const use = events[index - 1]
			if (use?.type !== "tool_use" || use.tool_use_id !== event.tool_use_id) {
				records.push({ type: "result", result: event })
			}
			continue
		}
		const result = events[index + 1]
		if (result?.type !== "tool_result" || result.tool_use_id !== event.tool_use_id) {
			continue
		}
		records.push({
			type: "call",
			call: {
				tool_use_id: event.tool_use_id,
				name: event.name,
				kind: event.tool_kind === undefined ? {} : { tool_kind: event.tool_kind },
				input: event.input,
				...(event.truncated === true ? { input_truncated: true as const } : {}),
				...(event.mcp_server_name === undefined ? {} : { mcp_server_name: event.mcp_server_name }),
				...(event.evaluated_permission === undefined
					? {}
					: { evaluated_permission: event.evaluated_permission }),
				display: {
					...(event.tool_title === undefined ? {} : { tool_title: event.tool_title }),
					...(event.tool_annotations === undefined
						? {}
						: { tool_annotations: event.tool_annotations }),
					...(event.permission_rule === undefined
						? {}
						: { permission_rule: event.permission_rule }),
					...(event.permission_source === undefined
						? {}
						: { permission_source: event.permission_source }),
				},
				content: result.content,
				is_error: result.is_error,
				...(result.truncated === true ? { result_truncated: true as const } : {}),
				...(result.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(result.rejected === undefined ? {} : { rejected: result.rejected }),
				...(event.subagent_id === undefined ? {} : { subagent_id: event.subagent_id }),
			},
		})
	}
	return records
}

export const toolCallsOf = (events: ReadonlyArray<ToolEvent>): Array<ToolCall> =>
	toolRecordsOf(events).flatMap((record) => (record.type === "call" ? [record.call] : []))
