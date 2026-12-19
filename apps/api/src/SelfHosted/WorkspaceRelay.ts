import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { HarnessCallFailed } from "../HarnessCall.ts"

/**
 * Sends one request of a self-hosted session's machine out through that session's workspace, which
 * applies the environment's allowed hosts and adds its repository and machine credentials.
 */
export interface WorkspaceRelayService {
	readonly relay: (
		sessionId: string,
		request: Request,
	) => Effect.Effect<Response, HarnessCallFailed>
}

export const WorkspaceRelay = Context.Reference<WorkspaceRelayService>(
	"@checkfu/api/WorkspaceRelay",
	{
		defaultValue: () => ({
			relay: () =>
				Effect.fail(
					new HarnessCallFailed({ cause: "Machine relays are not wired in this runtime." }),
				),
		}),
	},
)
