import * as Domain from "@alchemy.run/domain"
import { InitialMessagesPending } from "./InitialMessagesPending.rejection.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionRuntime, SessionRuntimeSelection } from "./SessionRuntime.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"

export class SessionRuntimeBusy extends Domain.Rejection(
	"SessionRuntimeBusy",
	{ session_id: SessionId },
	{
		httpApiStatus: 409,
		description:
			"The Session must finish or interrupt its current turn before changing the harness.",
	},
) {}

export class SessionRuntimeSelected extends Domain.Event(
	"session.runtime_selected",
	SessionRuntime.fields,
) {}

export class SelectSessionRuntime extends Domain.Command("SelectSessionRuntime", {
	input: { session_id: SessionId, ...SessionRuntimeSelection.fields },
	events: [SessionRuntimeSelected],
	rejects: [SessionNotFound, SessionTerminated, SessionRuntimeBusy, InitialMessagesPending],
}) {}
