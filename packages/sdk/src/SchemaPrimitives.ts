import { SINGLE_PATH_SEGMENT_MESSAGE } from "./PathSegment.ts"
import * as Schema from "effect/Schema"

export const MAX_IDENTIFIER_LENGTH = 256
export const MAX_ERROR_TYPE_LENGTH = 128
export const MAX_ERROR_MESSAGE_LENGTH = 4096
export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const ResourceId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
)

export const ErrorType = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ERROR_TYPE_LENGTH),
)
export const ErrorMessage = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ERROR_MESSAGE_LENGTH),
)

export const SinglePathSegmentCheck = Schema.isPattern(/^(?!\.\.?$)[^/\\]+$/, {
	message: SINGLE_PATH_SEGMENT_MESSAGE,
})

export const AgentId = Schema.String.check(Schema.isMinLength(1), SinglePathSegmentCheck).pipe(
	Schema.brand("AgentId"),
)
export type AgentId = typeof AgentId.Type

export const SessionId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

/** The person an input is for, in the caller's own words, such as a user ID or an email. */
export const Actor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
	description:
		"The person this is for, in your own words: a user ID, an email or a name, up to 200 characters.",
})
export type Actor = typeof Actor.Type

/** The person a stored message was for. A channel's sender ID can be longer than an actor a request names. */
export const RecordedActor = Schema.String.annotate({
	description:
		"The person this is for, as the message named them, or the sender's ID in a channel.",
})

/** Workspace role evaluated whenever a member-bound credential is used. */
export const MemberRole = Schema.Literals(["owner", "admin", "member", "viewer"])
export type MemberRole = typeof MemberRole.Type
