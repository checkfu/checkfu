import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"

/** The session's workspace could not be reached to send the machine's request. */
export class WorkspaceRelayFailed extends Data.TaggedError("WorkspaceRelayFailed")<{
	readonly cause: unknown
}> {}

/**
 * Sends one request of a self-hosted session's machine out through that session's workspace, which
 * applies the environment's allowed hosts and adds its repository and machine credentials.
 */
export interface WorkspaceRelayService {
	readonly relay: (
		sessionId: string,
		request: Request,
	) => Effect.Effect<Response, WorkspaceRelayFailed>
}

export const WorkspaceRelay = Context.Reference<WorkspaceRelayService>(
	"@checkfu/api/WorkspaceRelay",
	{
		defaultValue: () => ({
			relay: () =>
				Effect.fail(
					new WorkspaceRelayFailed({ cause: "Machine relays are not wired in this runtime." }),
				),
		}),
	},
)
