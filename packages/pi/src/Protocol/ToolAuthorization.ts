import * as Schema from "effect/Schema"

export const APPROVAL_AUTHORIZATION_CHANGED =
	"The authorization has changed. Request a new approval before calling this tool."

export const ToolAuthorization = Schema.Struct({
	vaultId: Schema.String,
	credentialId: Schema.String,
	url: Schema.String,
	generation: Schema.String,
})
export type ToolAuthorization = typeof ToolAuthorization.Type
