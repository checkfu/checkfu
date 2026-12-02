import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionStatusTerminated } from "./ArchiveSession.command.ts"
import { TurnAbandoned } from "./AbandonTurn.command.ts"
import { SessionStatusIdle } from "./CommitModelReply.command.ts"
import { TurnContinued } from "./PauseTurn.command.ts"
import { SessionStatusRunning } from "./SendUserMessage.command.ts"
import { UserInterrupt } from "./SendUserInterrupt.command.ts"
import { PublishedTurn, retainPublishedTurn } from "./PublishedTurn.ts"
import { SessionRuntime } from "./SessionRuntime.ts"
import { Session } from "./Session.aggregate.ts"
import { SessionResources } from "./SessionResource.ts"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MessageText,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	Unattended,
} from "./SessionTypes.ts"
import { truncateText } from "./TextBounds.ts"

export const TurnInputState = Schema.Struct({
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	resources: SessionResources,
	turn: NonNegativeInt,
	input: Schema.Array(MessageText),
	system_context: Schema.optionalKey(Schema.String),
	turn_system_context: Schema.NullOr(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	unsent: Schema.Array(MessageText),
	last_reply_turn: NonNegativeInt,
	segment: PositiveInt,
	runtime: Schema.optionalKey(SessionRuntime),
	published: Schema.Array(PublishedTurn),
	pending_reply: Schema.optionalKey(MessageText),
})
export type TurnInputState = typeof TurnInputState.Type

export const systemContextForSegment = (state: TurnInputState): string | undefined =>
	state.turn_system_context ?? undefined

export const modelHistoryBoundary = (state: TurnInputState) => {
	const lastContextTurn = state.published.at(-1)?.turn ?? 0
	return lastContextTurn === state.last_reply_turn ? {} : { last_context_turn: lastContextTurn }
}

export class TurnInput extends Domain.View("TurnInput", {
	version: 15,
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
		"session.created": (state, e) =>
			state !== null
				? state
				: {
						agent_id: e.agent_id,
						agent_version: e.agent_version,
						environment_id: e.environment_id,
						...(e.unattended === undefined ? {} : { unattended: e.unattended }),
						resources: e.resources,
						turn: 0,
						input: [],
						turn_system_context: null,
						unsent: [],
						last_reply_turn: 0,
						segment: 1,
						published: [],
					},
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
		"user.message": (state, event) => {
			if (state === null) {
				return null
			}
			const text = event.content.map((block) => block.text).join("\n")
			return { ...state, unsent: [...state.unsent, text] }
		},
		"session.status_running": (state, e) =>
			state === null
				? null
				: e.turn === state.turn
					? { ...state, segment: state.segment + 1 }
					: {
							...state,
							turn: e.turn,
							...(e.runtime === undefined ? {} : { runtime: e.runtime }),
							input: state.unsent,
							turn_system_context: state.system_context ?? null,
							unsent: [],
							segment: 1,
						},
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
			const { pending_reply, ...closed } = state
			return {
				...closed,
				input: [],
				published:
					pending_reply === undefined || e.stop_reason.type === "refusal"
						? state.published
						: retainPublishedTurn(state.published, state.turn, state.input, pending_reply),
			}
		},
		"session.status_terminated": (state) => {
			if (state === null) {
				return null
			}
			const { pending_reply: _, ...closed } = state
			return { ...closed, input: [], unsent: [] }
		},
	},
	emit: {
		"session.status_terminated": (event, { before }) =>
			before !== null && before.input.length > 0 ? event : undefined,
	},
}) {}
