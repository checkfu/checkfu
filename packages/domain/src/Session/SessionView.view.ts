import { SystemMessage } from "./SendSystemMessage.command.ts"
import * as Domain from "@alchemy.run/domain"
import { withAgentSkillMounts } from "../Agent/AgentSkills.ts"
import { ModelUsage, SessionSnapshot } from "@checkfu/sdk/Schemas"
import type * as DateTime from "effect/DateTime"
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
import { segmentKey } from "./RunTurn.saga.ts"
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
import type { SessionCreated } from "./CreateSession.command.ts"
import { Session } from "./Session.aggregate.ts"
import { modelEventId } from "./Session.id.ts"
import type { SessionId } from "./Session.id.ts"
import { addModelUsage } from "./SessionTypes.ts"
import { SessionOverridesText } from "./SessionRuntime.ts"
import { sessionModelSpendLimitOf } from "./MarkSessionModelSpendBlocked.command.ts"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { withAddedResource, withoutResource } from "./SessionFiles.command.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"

const SessionPreviewState = Schema.Struct({
	request_id: Schema.NullOr(Schema.String),
	stopped_request_id: Schema.NullOr(Schema.String),
	finished_message_id: Schema.NullOr(Schema.String),
	finished_thinking_id: Schema.NullOr(Schema.String),
})
type SessionPreviewState = typeof SessionPreviewState.Type

export const SessionViewSnapshot = Schema.Struct({
	...SessionSnapshot.fields,
	workspace_id: StoredWorkspaceId,
	overrides: Schema.optionalKey(SessionOverridesText),
	metadata: StoredResourceMetadata,
	preview: SessionPreviewState,
	turn_usage: ModelUsage,
	resources_added_at: Schema.optionalKey(Schema.Record(Schema.String, Schema.DateTimeUtc)),
})
export type SessionViewSnapshot = typeof SessionViewSnapshot.Type

const noModelUsage = { input_tokens: 0, output_tokens: 0 } satisfies ModelUsage

export const emptySessionPreview = {
	request_id: null,
	stopped_request_id: null,
	finished_message_id: null,
	finished_thinking_id: null,
} satisfies SessionPreviewState

const closePreview = (preview: SessionPreviewState) => ({
	...emptySessionPreview,
	stopped_request_id: preview.stopped_request_id,
})

const finishPreview = (
	preview: SessionPreviewState,
	event: AgentMessage | AgentThinking,
	id: SessionId,
) => {
	const origin = event.preview_origin
	if (origin === undefined || preview.request_id === null) {
		return preview
	}
	const finished = modelEventId(id, origin.turn, origin.started_at, event._tag)
	return event._tag === "agent.message"
		? { ...preview, finished_message_id: finished }
		: { ...preview, finished_thinking_id: finished }
}

export const createdSessionSnapshot = (
	id: SessionId,
	e: SessionCreated,
	at: DateTime.Utc,
): SessionViewSnapshot => ({
	id,
	type: "session" as const,
	workspace_id: e.workspace_id,
	status: "idle" as const,
	requires_action: false,
	agent_id: e.agent_id,
	agent_version: e.agent_version,
	environment_id: e.environment_id,
	...(e.automation_run === undefined ? {} : { automation_run: e.automation_run }),
	...(e.overrides === undefined ? {} : { overrides: e.overrides }),
	title: e.title,
	...sessionModelSpendLimitOf(e),
	resources: withAgentSkillMounts(id, e.resources, e.agent_skills),
	turn: 0,
	usage: noModelUsage,
	turn_usage: noModelUsage,
	mcp_server_credentials: decodeMcpServerCredentials(e.mcp_server_credentials),
	machine_credentials: decodeMachineCredentials(e.machine_credentials),
	vault_ids: e.vault_ids,
	metadata: e.metadata,
	preview: emptySessionPreview,
	created_at: at,
	updated_at: at,
	archived_at: null,
})

export class SessionView extends Domain.View("SessionView", {
	version: 23,
	from: [Session],
	key: Session,
	state: Schema.NullOr(SessionViewSnapshot),
	initial: null,
	emit: {
		"turn.pending_tool_answers_changed": (event, { before }) =>
			new SessionStatusIdle({
				turn: event.turn,
				stop_reason: { type: "requires_action" },
				event_ids: event.event_ids,
				...(before === null ? {} : { usage: before.turn_usage }),
			}),
		"session.status_idle": (event, { before }) =>
			before === null
				? event
				: new SessionStatusIdle({
						stop_reason: event.stop_reason,
						turn: event.turn,
						event_ids: event.event_ids,
						...(event.interrupted_by_user === undefined
							? {}
							: { interrupted_by_user: event.interrupted_by_user }),
						usage: before.turn_usage,
					}),
		"user.message": (event, { before }) =>
			before === null
				? event
				: new UserMessage({
						content: event.content,
						...(event.images === undefined ? {} : { images: event.images }),
						turn: before.turn + 1,
					}),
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
			state !== null ? state : createdSessionSnapshot(ctx.key.id, e, ctx.at),
		"session.model_spend_limit_changed": (state, { limit_micro_usd }, ctx) => {
			if (state === null) {
				return null
			}
			const { model_spend_limit_micro_usd: _previous, ...rest } = state
			return limit_micro_usd === null
				? { ...rest, updated_at: ctx.at }
				: { ...rest, model_spend_limit_micro_usd: limit_micro_usd, updated_at: ctx.at }
		},
		"session.updated": (state, e, ctx) => {
			if (state === null) {
				return null
			}
			const { overrides: _overrides, ...rest } = state
			const overrides = e.configuration === undefined ? state.overrides : e.configuration.overrides
			return {
				...rest,
				...(overrides === undefined || overrides === null ? {} : { overrides }),
				...(e.configuration === undefined
					? {}
					: {
							mcp_server_credentials: decodeMcpServerCredentials(
								e.configuration.mcp_server_credentials,
							),
						}),
				title: e.title === undefined ? state.title : e.title,
				metadata: e.metadata ?? state.metadata,
				updated_at: ctx.at,
			}
		},
		"session.resource_added": (state, { resource }, ctx) => {
			if (state === null) {
				return null
			}
			const resources = withAddedResource(state.resources, resource)
			return resources === state.resources
				? state
				: {
						...state,
						resources,
						resources_added_at: { ...state.resources_added_at, [resource.id]: ctx.at },
						updated_at: ctx.at,
					}
		},
		"session.resource_removed": (state, { resource_id }, ctx) => {
			if (state === null || !state.resources.some(({ id }) => id === resource_id)) {
				return state
			}
			const { [resource_id]: _removed, ...added } = state.resources_added_at ?? {}
			return {
				...state,
				resources: withoutResource(state.resources, resource_id),
				resources_added_at: added,
				updated_at: ctx.at,
			}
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
		"user.interrupt": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						preview: {
							...closePreview(state.preview),
							stopped_request_id:
								e.turn === null
									? state.preview.stopped_request_id
									: `${segmentKey(ctx.key.id, e.turn, e.segment)}:req:${e.segment}`,
						},
						updated_at: ctx.at,
					},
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
						requires_action: false,
						turn: e.turn,
						turn_usage: e.turn === state.turn ? state.turn_usage : noModelUsage,
						preview: closePreview(state.preview),
						updated_at: ctx.at,
					},
		"span.model_request_start": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						preview: {
							...closePreview(state.preview),
							request_id:
								state.status === "running" &&
								state.preview.stopped_request_id !== e.model_request_start_id
									? e.model_request_start_id
									: null,
						},
						updated_at: ctx.at,
					},
		"agent.tool_use": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.tool_result": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.mcp_tool_use": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.mcp_tool_result": (state, _e, ctx) =>
			state === null ? null : { ...state, updated_at: ctx.at },
		"agent.thinking": (state, e, ctx) =>
			state === null
				? null
				: { ...state, preview: finishPreview(state.preview, e, ctx.key.id), updated_at: ctx.at },
		"agent.message": (state, e, ctx) =>
			state === null
				? null
				: { ...state, preview: finishPreview(state.preview, e, ctx.key.id), updated_at: ctx.at },
		"span.model_request_end": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						usage: addModelUsage(state.usage, e.model_usage),
						turn_usage: addModelUsage(state.turn_usage, e.model_usage),
						preview: {
							...(state.preview.request_id === e.model_request_start_id
								? emptySessionPreview
								: state.preview),
							stopped_request_id: e.model_request_start_id,
						},
						updated_at: ctx.at,
					},
		"session.status_idle": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						status: "idle" as const,
						requires_action: e.stop_reason.type === "requires_action",
						preview: closePreview(state.preview),
						updated_at: ctx.at,
					},
		"session.error": (state, e, ctx) =>
			state === null || e.error.retry_status.type === "retrying"
				? state
				: { ...state, preview: closePreview(state.preview), updated_at: ctx.at },
		"session.archived": (state, _e, ctx) =>
			state === null
				? null
				: {
						...state,
						archived_at: state.archived_at ?? ctx.at,
						preview: closePreview(state.preview),
						updated_at: ctx.at,
					},
		"session.status_terminated": (state, _e, ctx) =>
			state === null
				? null
				: {
						...state,
						status: "terminated" as const,
						requires_action: false,
						preview: closePreview(state.preview),
						updated_at: ctx.at,
					},
	},
}) {}
