import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import { SessionTitle } from "./SessionTypes.ts"

export class SessionUpdated extends Domain.Event("session.updated", {
	title: Schema.optionalKey(Schema.NullOr(Schema.String)),
	metadata: Schema.optionalKey(Schema.String),
}) {}

export class UpdateSession extends Domain.Command("UpdateSession", {
	input: {
		session_id: SessionId,
		changes: Schema.Struct({
			title: Schema.optionalKey(Schema.NullOr(SessionTitle)),
			metadata: Schema.optionalKey(Schema.String),
		}),
	},
	events: [SessionUpdated],
	rejects: [SessionNotFound, SessionTerminated],
}) {}
