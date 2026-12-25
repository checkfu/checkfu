import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"

/** What became of a move. `busy` and `unavailable` can be tried again later. */
export type SessionVersionMoveOutcome =
	| { readonly type: "moved" | "busy" | "ended" | "superseded" | "unavailable" }
	/** The session cannot run on that version, and why. */
	| { readonly type: "refused"; readonly message: string }

/** Moves a session to another version of its agent, for a caller that serves no HTTP request. */
export class SessionVersionMover extends Context.Service<
	SessionVersionMover,
	{
		readonly move: (
			session: SessionViewSnapshot,
			version: number,
		) => Effect.Effect<SessionVersionMoveOutcome>
	}
>()("@checkfu/api/Session/SessionVersionMover") {}
