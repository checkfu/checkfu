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

/** Workspace role evaluated whenever a member-bound credential is used. */
export const MemberRole = Schema.Literals(["owner", "admin", "member", "viewer"])
export type MemberRole = typeof MemberRole.Type

export const WORKSPACE_DEFAULT_MODEL = "workspace-default"
export const WORKSPACE_FAST_MODEL = "workspace-fast"
export type WorkspaceModelAlias = typeof WORKSPACE_DEFAULT_MODEL | typeof WORKSPACE_FAST_MODEL

/** Whether an agent's model id names its workspace's model instead of a model. */
export const isWorkspaceModelAlias = (modelId: string): modelId is WorkspaceModelAlias =>
	modelId === WORKSPACE_DEFAULT_MODEL || modelId === WORKSPACE_FAST_MODEL

/** The ID of a model itself, never the name of a workspace's setting. */
export const ConcreteModelId = Schema.String.check(Schema.isMinLength(1))
	.annotate({
		description: "Model ID, as an agent names one.",
	})
	.check(Schema.makeFilter((id: string) => !isWorkspaceModelAlias(id) || "Name a model."))
	.pipe(Schema.brand("ConcreteModelId"))

export const WorkspaceModel = Schema.Struct({
	id: ConcreteModelId,
	provider_credential_id: Schema.NullOr(Schema.String).annotate({
		description: "The saved credential the model runs on. Null uses deployment credentials.",
	}),
})
export type WorkspaceModel = typeof WorkspaceModel.Type
