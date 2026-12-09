import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as SchemaIssue from "effect/SchemaIssue"
import type { TurnFailed } from "./Harness.external.ts"
import type { McpServerError } from "@checkfu/harnesses/session-protocol"
import { RecordToolCall, RecordToolResult } from "./RecordToolCall.command.ts"
import { ReportMcpServerError } from "./ReportMcpServerError.command.ts"
import { segmentKey } from "./RunTurn.saga.ts"
import { Session } from "./Session.aggregate.ts"
import type { SessionId } from "./Session.id.ts"
import type { ToolCall, ToolEvent, ToolResult } from "./SessionTypes.ts"
import {
	PublishMcpToolResult,
	PublishMcpToolResultDecision,
	canPublishMcpResult,
} from "./PublishMcpToolResult.decision.ts"
import { ToolConfirmation } from "./ToolConfirmation.aggregate.ts"
import { toolConfirmationId } from "./ToolConfirmation.id.ts"

export {
	boundToolEvents,
	toolUseId,
	toolUseOf,
	turnCalls,
	type ToolEventBounds,
	type TranscriptToolResult,
	type TranscriptToolUse,
	type TurnCalls,
} from "@checkfu/harnesses/session-protocol"

const TOOL_EVENTS_NOT_RECORDED: TurnFailed = {
	_tag: "TurnFailed",
	error_type: "tool_events_not_recorded",
	message: "Checkfu could not record this turn's tool calls.",
	terminal: false,
}

// A command that fails validation will never be accepted, so the turn fails instead of retrying.
export const validCommand = <A>(made: Effect.Effect<A, SchemaIssue.Issue>) =>
	made.pipe(
		Effect.catch((error) =>
			Effect.andThen(
				Effect.logError("Tool events failed validation", error),
				Effect.fail(TOOL_EVENTS_NOT_RECORDED),
			),
		),
	)

export const toolCallCommandId = (toolUseId: string): string => `tool:call:${toolUseId}`

export const toolResultCommandId = (toolUseId: string): string => `tool:result:${toolUseId}`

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

export const recordToolEvents = Effect.fn("Session.recordToolEvents")(function* (args: {
	readonly session_id: SessionId
	readonly turn: number
	readonly segment: number
	readonly events: ReadonlyArray<ToolEvent>
}) {
	const sessions = yield* Session
	const confirmations = yield* ToolConfirmation
	const publish = yield* PublishMcpToolResultDecision
	const segment = args.segment
	const requestId = `${segmentKey(args.session_id, args.turn, segment)}:req:${segment}`
	yield* Effect.forEach(
		toolRecordsOf(args.events),
		(record) =>
			Effect.gen(function* () {
				const request = {
					session_id: args.session_id,
					turn: args.turn,
					model_request_start_id: requestId,
				}
				if (record.type === "call") {
					const command = yield* validCommand(
						RecordToolCall.makeEffect({ ...request, call: record.call }),
					)
					return yield* sessions.send(command, {
						commandId: toolCallCommandId(record.call.tool_use_id),
					})
				}
				if (record.result.mcp !== true) {
					return
				}
				const callId = toolConfirmationId(args.session_id, record.result.tool_use_id)
				const command = yield* validCommand(
					PublishMcpToolResult.makeEffect({
						...request,
						confirmation_id: callId,
						result: record.result,
					}),
				)
				const call = yield* confirmations.get(ToolConfirmation.ref(callId))
				if (!canPublishMcpResult(call, command)) {
					return
				}
				// Calls admitted before result tracking keep the original owner receipt.
				if (call.mcp_result_published === undefined) {
					const recorded = yield* validCommand(
						RecordToolResult.makeEffect({ ...request, result: record.result }),
					)
					return yield* sessions.send(recorded, {
						commandId: toolResultCommandId(record.result.tool_use_id),
					})
				}
				yield* publish.send(command, {
					commandId: toolResultCommandId(JSON.stringify([callId, requestId])),
				})
			}).pipe(Effect.catchTag("CommandIdReused", () => Effect.void)),
		{ discard: true },
	).pipe(
		Effect.catchTag(
			["UnknownModelRequest", "SessionNotFound", "SessionNotRunning", "StaleTurn"],
			() => Effect.void,
		),
	)
})

export const mcpServerErrorCommandId = (
	session_id: SessionId,
	turn: number,
	error: McpServerError,
): string => `mcp-error:${session_id}:${turn}:${error.mcp_server_name}:${error.attempt}`

export const recordMcpServerErrors = Effect.fn("Session.recordMcpServerErrors")(function* (args: {
	readonly session_id: SessionId
	readonly turn: number
	readonly errors: ReadonlyArray<McpServerError>
}) {
	const sessions = yield* Session
	yield* Effect.forEach(
		args.errors,
		(error) =>
			Effect.gen(function* () {
				const command = yield* Effect.option(
					ReportMcpServerError.makeEffect({
						session_id: args.session_id,
						turn: args.turn,
						mcp_server_name: error.mcp_server_name,
						error_type: error.type,
						message: error.message,
					}),
				)
				if (Option.isNone(command)) {
					return yield* Effect.logError("MCP server error failed validation", error.mcp_server_name)
				}
				yield* sessions.send(command.value, {
					commandId: mcpServerErrorCommandId(args.session_id, args.turn, error),
				})
			}).pipe(Effect.catchTag("CommandIdReused", () => Effect.void)),
		{ discard: true },
	).pipe(Effect.catchTag(["SessionNotFound", "SessionNotRunning", "StaleTurn"], () => Effect.void))
})
