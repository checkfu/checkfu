import type { SessionResource } from "@checkfu/domain/Session"
import * as Effect from "effect/Effect"
import { SessionClient } from "./Session/SessionClient.ts"
import { decodeSessionResourcesJson } from "./Session/SessionSnapshotCodec.ts"

export const SessionResources = Effect.gen(function* () {
	const sessions = yield* SessionClient
	return (sessionId: string): Effect.Effect<ReadonlyArray<SessionResource>> =>
		Effect.map(sessions.forSession(sessionId).getDetails(), (details) =>
			decodeSessionResourcesJson(details.resources_json),
		).pipe(Effect.orDie)
})
