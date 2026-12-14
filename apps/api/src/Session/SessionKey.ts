import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import { SessionId } from "@checkfu/domain/Session"

const utf8 = new TextEncoder()

/** The ID of the one session a workspace keeps under a caller's key. */
export const keyedSessionId = (
	digest: Digest.Digest["Service"],
	key: string,
	workspaceId: WorkspaceId,
): Effect.Effect<SessionId> =>
	Effect.map(
		digest.digestHex(
			Digest.sha256,
			utf8.encode(
				JSON.stringify([
					"key",
					"session",
					"id",
					...(workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]),
					key,
				]),
			),
		),
		(hash) => SessionId.make(`sess_${hash}`),
	)
