import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { SessionId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"

/** The session whose turn `turn` is running, or why that turn may no longer act. */
export const runningTurn = Effect.fnUntraced(function* (sessionId: SessionId, turn: number) {
	const stub = (yield* SessionClient).forSession(sessionId)
	const state = yield* stub.getState()
	const details = yield* stub.getDetails()
	if (details.deleted || details.archived || state.status === "terminated") {
		return { ended: "The session has ended." } as const
	}
	if (state.status !== "running" || state.turn !== turn || details.interrupted) {
		return { ended: "The turn is no longer running." } as const
	}
	/** The session's record and the workspace it acts in. */
	const owner = Effect.gen(function* () {
		const meta = yield* stub.getMeta()
		const workspace =
			meta.tenantId === ""
				? (yield* (yield* TenantClient).resolveSessionWorkspace(sessionId)) || DEFAULT_WORKSPACE_ID
				: meta.tenantId
		return { meta, workspace: WorkspaceId.make(workspace) }
	})
	return { ended: undefined, stub, details, owner }
})
