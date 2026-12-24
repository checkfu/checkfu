import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { refuseInput } from "../ResourceInputError.ts"
import { FileMount, SessionResources } from "@checkfu/domain/Session"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import type { FileMountParams } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { SessionClient } from "./SessionClient.ts"
import { decodeSessionExtendedContext } from "./SessionSnapshotCodec.ts"
import { randomId } from "../ResourceIds.ts"
import { makeSessionInputs } from "./SessionInputs.ts"

const decodeFileMount = Schema.decodeUnknownEffect(FileMount)
const decodeResources = Schema.decodeUnknownEffect(SessionResources)

/**
 * Mounts a workspace File under /mnt/session/uploads in a Session that has not ended. The agent can
 * read it from its next tool call and is told about it from its next turn.
 */
export const makeMountSessionFile = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const random = yield* SecureRandom.SecureRandom
	const { requestedResource } = yield* makeSessionInputs
	return Effect.fnUntraced(function* (
		session: Pick<SessionViewSnapshot, "id" | "workspace_id" | "resources">,
		file: typeof FileMountParams.Type,
	) {
		const resource = yield* decodeFileMount({
			id: yield* randomId(random, "sesrsc"),
			...(yield* requestedResource(file, session.workspace_id)),
		}).pipe(Effect.orDie)
		const nextResources = yield* decodeResources([...session.resources, resource]).pipe(
			Effect.catchTag("SchemaError", (error) =>
				refuseInput("invalid", requestSchemaMessage(error)),
			),
		)
		const stub = sessions.forSession(session.id)
		const details = yield* stub.getDetails()
		const ext = decodeSessionExtendedContext(details.system_context_json)
		const nowMs = yield* Clock.currentTimeMillis
		yield* stub.patchDetails({
			resources_json: JSON.stringify(nextResources),
			system_context_json: JSON.stringify({
				...ext,
				resources_added_at: { ...ext.resources_added_at, [resource.id]: nowMs },
			}),
		})
		return resource
	})
})
