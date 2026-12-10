import { PublishedTurn } from "@checkfu/harnesses/session-protocol"
import * as Domain from "@alchemy.run/domain"
import { withAgentSkillMounts } from "../Agent/AgentSkills.ts"
import * as Schema from "effect/Schema"
import { SessionStatusTerminated } from "./ArchiveSession.command.ts"
import { TurnAbandoned } from "./AbandonTurn.command.ts"
import { SessionStatusIdle } from "./CommitModelReply.command.ts"
import { TurnContinued } from "./PauseTurn.command.ts"
import { MessageImage, MessageLineText, SessionStatusRunning } from "./SendUserMessage.command.ts"
import { UserInterrupt } from "./SendUserInterrupt.command.ts"
import { retainPublishedTurn } from "./PublishedTurn.ts"
import { SessionRuntime } from "./SessionRuntime.ts"
import { Session } from "./Session.aggregate.ts"
import { SessionResources } from "./SessionResource.ts"
import { withAddedResource, withoutResource } from "./SessionFiles.command.ts"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MessageText,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	Unattended,
} from "./SessionTypes.ts"
import { truncateText } from "@checkfu/sdk/Schemas"

export const TurnInputState = Schema.Struct({
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	resources: SessionResources,
	turn: NonNegativeInt,
	input: Schema.Array(MessageLineText),
	input_images: Schema.optionalKey(Schema.Array(MessageImage)),
	system_context: Schema.optionalKey(Schema.String),
	turn_system_context: Schema.NullOr(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	unsent: Schema.Array(MessageLineText),
	unsent_images: Schema.optionalKey(Schema.Array(MessageImage)),
	unsent_command_ids: Schema.optionalKey(Schema.Array(Schema.String)),
	last_reply_turn: NonNegativeInt,
	last_context_turn: NonNegativeInt,
	segment: PositiveInt,
	runtime: Schema.optionalKey(SessionRuntime),
	published: Schema.Array(PublishedTurn),
	pending_reply: Schema.optionalKey(MessageText),
})
export type TurnInputState = typeof TurnInputState.Type

export const systemContextForSegment = (state: TurnInputState): string | undefined =>
	state.turn_system_context ?? undefined

export class TurnInput extends Domain.View("TurnInput", {
	version: 19,
	from: [Session],
	key: Session,
	state: Schema.NullOr(TurnInputState),
	initial: null,
	events: [
		SessionStatusRunning,
		TurnContinued,
		SessionStatusIdle,
		UserInterrupt,
		TurnAbandoned,
		SessionStatusTerminated,
	],
	evolve: {
		"session.created": (state, e, ctx) =>
			state !== null
				? state
				: {
						agent_id: e.agent_id,
						agent_version: e.agent_version,
						environment_id: e.environment_id,
						...(e.unattended === undefined ? {} : { unattended: e.unattended }),
						resources: withAgentSkillMounts(ctx.key.id, e.resources, e.agent_skills),
						turn: 0,
						input: [],
						turn_system_context: null,
						unsent: [],
						last_reply_turn: 0,
						last_context_turn: 0,
						segment: 1,
						published: [],
					},
		"session.resource_added": (state, { resource }) =>
			state === null ? null : { ...state, resources: withAddedResource(state.resources, resource) },
		"session.resource_removed": (state, { resource_id }) =>
			state === null
				? null
				: { ...state, resources: withoutResource(state.resources, resource_id) },
		"system.message": (state, event) => {
			if (state === null) {
				return null
			}
			const text = event.content.map((block) => block.text).join("\n")
			return {
				...state,
				system_context:
					state.system_context === undefined ? text : `${state.system_context}\n\n${text}`,
			}
		},
		"user.message": (state, event, { envelope }) => {
			if (state === null) {
				return null
			}
			const text = event.content.map((block) => block.text).join("\n")
			return {
				...state,
				unsent: [...state.unsent, text],
				unsent_command_ids: [...(state.unsent_command_ids ?? []), envelope.commandId],
				...(event.images === undefined
					? {}
					: { unsent_images: [...(state.unsent_images ?? []), ...event.images] }),
			}
		},
		"session.status_running": (state, e) =>
			state === null
				? null
				: e.turn === state.turn
					? { ...state, segment: state.segment + 1 }
					: (() => {
							const { unsent_images, input_images: _, unsent_command_ids: __, ...rest } = state
							return {
								...rest,
								turn: e.turn,
								...(e.runtime === undefined ? {} : { runtime: e.runtime }),
								input: state.unsent,
								...(unsent_images === undefined ? {} : { input_images: unsent_images }),
								turn_system_context: state.system_context ?? null,
								unsent: [],
								segment: 1,
							}
						})(),
		"turn.continued": (state, e) =>
			state === null || e.turn !== state.turn ? state : { ...state, segment: e.segment },
		// A reply stays staged until its stop reason determines whether it enters model history.
		"agent.message": (state, message) =>
			state === null || state.input.length === 0
				? state
				: {
						...state,
						last_reply_turn: state.turn,
						pending_reply: truncateText(
							message.content.map(({ text }) => text).join(""),
							MAX_MESSAGE_TEXT_LENGTH,
						),
					},
		"session.status_idle": (state, e) => {
			if (state === null || e.turn !== state.turn || e.stop_reason.type === "requires_action") {
				return state
			}
			const { pending_reply, input_images: _, ...remaining } = state
			const closed = { ...remaining, input: [] }
			if (pending_reply === undefined || e.stop_reason.type === "refusal") {
				return closed
			}
			return {
				...closed,
				last_context_turn: state.turn,
				published: retainPublishedTurn(state.published, state.turn, state.input, pending_reply),
			}
		},
		"session.status_terminated": (state) => {
			if (state === null) {
				return null
			}
			const {
				pending_reply: _,
				input_images: __,
				unsent_images: ___,
				unsent_command_ids: ____,
				...closed
			} = state
			return { ...closed, input: [], unsent: [] }
		},
	},
	emit: {
		"session.status_terminated": (event, { before }) =>
			before !== null && before.input.length > 0 ? event : undefined,
	},
}) {}
