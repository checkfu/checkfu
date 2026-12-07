import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { McpServerCredentialsText } from "../Mcp/McpServers.ts"
import {
	ModelSpendLimitChange,
	SessionModelSpendLimitChanged,
} from "./MarkSessionModelSpendBlocked.command.ts"
import { InitialMessagesPending } from "./InitialMessagesPending.rejection.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionOverridesText } from "./SessionRuntime.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import { SessionTitle } from "./SessionTypes.ts"

export const SessionToolConfiguration = Schema.Struct({
	overrides: Schema.NullOr(SessionOverridesText),
	mcp_server_credentials: McpServerCredentialsText,
})

export class SessionUpdated extends Domain.Event("session.updated", {
	title: Schema.optionalKey(Schema.NullOr(Schema.String)),
	metadata: Schema.optionalKey(Schema.String),
	configuration: Schema.optionalKey(SessionToolConfiguration),
}) {}

export class SessionToolsBusy extends Domain.Rejection(
	"SessionToolsBusy",
	{ session_id: SessionId },
	{
		httpApiStatus: 409,
		description:
			"The Session must finish or interrupt its current turn before changing its MCP servers or tools.",
	},
) {}

export class UpdateSession extends Domain.Command("UpdateSession", {
	input: {
		session_id: SessionId,
		changes: Schema.Struct({
			title: Schema.optionalKey(Schema.NullOr(SessionTitle)),
			metadata: Schema.optionalKey(Schema.String),
			configuration: Schema.optionalKey(SessionToolConfiguration),
			model_spend_limit_micro_usd: Schema.optionalKey(ModelSpendLimitChange),
		}),
	},
	events: [SessionUpdated, SessionModelSpendLimitChanged],
	rejects: [SessionNotFound, SessionTerminated, SessionToolsBusy, InitialMessagesPending],
}) {}
