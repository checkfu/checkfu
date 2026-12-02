import { SystemMessage } from "./SendSystemMessage.command.ts"
import * as Domain from "@alchemy.run/domain"
import { SessionSnapshot } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { SessionErrorEvent } from "./AbandonTurn.command.ts"
import { SessionArchived, SessionStatusTerminated } from "./ArchiveSession.command.ts"
import {
	AgentMessage,
	AgentThinking,
	SessionStatusIdle,
	SpanModelRequestEnd,
} from "./CommitModelReply.command.ts"
import { SpanModelRequestStart } from "./RecordModelRequestStart.command.ts"
import { UserToolConfirmation } from "./ConfirmTool.command.ts"
import { UserCustomToolResult } from "./ReturnCustomToolResult.command.ts"
import {
	AgentCustomToolUse,
	AgentMcpToolResult,
	AgentMcpToolUse,
	AgentToolResult,
	AgentToolUse,
} from "./RecordToolCall.command.ts"
import { UserInterrupt } from "./SendUserInterrupt.command.ts"
import { SessionStatusRunning, UserMessage } from "./SendUserMessage.command.ts"
import { decodeMcpServerCredentials } from "../Mcp/McpServers.ts"
import { decodeMachineCredentials } from "./MachineCredentials.ts"
import { Session } from "./Session.aggregate.ts"
import { addModelUsage } from "./SessionTypes.ts"
import { sessionModelSpendLimitOf } from "./SetSessionModelSpendLimit.command.ts"

export { SessionSnapshot }

export class SessionView extends Domain.View("SessionView", {
	version: 12,
	from: [Session],
	key: Session,
	state: Schema.NullOr(SessionSnapshot),
	initial: null,
	emit: {
		"turn.pending_tool_answers_changed": (event) =>
			new SessionStatusIdle({
				turn: event.turn,
				stop_reason: { type: "requires_action" },
				event_ids: event.event_ids,
			}),
		"user.message": (event, { before }) =>
			before === null ? event : new UserMessage({ content: event.content, turn: before.turn + 1 }),
	},
	events: [
		SystemMessage,
		UserMessage,
		UserInterrupt,
		UserToolConfirmation,
		UserCustomToolResult,
		SessionStatusRunning,
		SpanModelRequestStart,
		AgentToolUse,
		AgentToolResult,
		AgentMcpToolUse,
		AgentMcpToolResult,
		AgentCustomToolUse,
		AgentThinking,
		AgentMessage,
		SpanModelRequestEnd,
		SessionStatusIdle,
		SessionErrorEvent,
		SessionStatusTerminated,
		SessionArchived,
	],
	evolve: {
		"session.created": (state, e, ctx) =>
			state !== null
				? state
				: {
						id: ctx.key.id,
						type: "session" as const,
						status: "idle" as const,
						agent_id: e.agent_id,
						agent_version: e.agent_version,
						environment_id: e.environment_id,
						...(e.automation_run === undefined ? {} : { automation_run: e.automation_run }),
						title: e.title,
						...sessionModelSpendLimitOf(e),
						resources: e.resources,
						turn: 0,
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
						mcp_server_credentials: decodeMcpServerCredentials(e.mcp_server_credentials),
						machine_credentials: decodeMachineCredentials(e.machine_credentials),
						created_at: ctx.at,
						updated_at: ctx.at,
						archived_at: null,
					},
		"session.model_spend_limit_changed": (state, { limit_micro_usd }, ctx) => {
			if (state === null) {
				return null
			}
			const { model_spend_limit_micro_usd: _previous, ...rest } = state
			return limit_micro_usd === null
				? { ...rest, updated_at: ctx.at }
				: { ...rest, model_spend_limit_micro_usd: limit_micro_usd, updated_at: ctx.at }
		},
		"session.runtime_selected": (state, event, ctx) =>
			state === null
				? null
				: {
						...state,
						runtime: { harness: event.harness, model: event.model, generation: event.generation },
						updated_at: ctx.at,
					},
		"system.message": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"user.message": (state, _e, ctx) => (state === null ? null : { ...state, updated_at: ctx.at }),
		"user.interrupt": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"user.tool_confirmation": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"user.custom_tool_result": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.custom_tool_use": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"session.status_running": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						status: "running" as const,
						turn: e.turn,
						updated_at: ctx.at,
					},
		"span.model_request_start": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.tool_use": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.tool_result": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.mcp_tool_use": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.mcp_tool_result": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.thinking": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.message": (state, _e, ctx) => (state === null ? null : { ...state, updated_at: ctx.at }),
		"span.model_request_end": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						usage: addModelUsage(state.usage, e.model_usage),
						updated_at: ctx.at,
					},
		"session.status_idle": (state, _e, ctx) =>
			state === null
				? null
				: {
						...state,
						status: "idle" as const,
						updated_at: ctx.at,
					},
		"session.error": (state, _e, ctx) => (state === null ? null : { ...state, updated_at: ctx.at }),
		"session.archived": (state, _e, ctx) =>
			state === null
				? null
				: {
						...state,
						archived_at: state.archived_at ?? ctx.at,
						updated_at: ctx.at,
					},
		"session.status_terminated": (state, _e, ctx) =>
			state === null
				? null
				: {
						...state,
						status: "terminated" as const,
						updated_at: ctx.at,
					},
	},
}) {}
