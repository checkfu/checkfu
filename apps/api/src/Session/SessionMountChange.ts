import { SessionResources } from "@checkfu/domain/Session"
import type { FileMount } from "@checkfu/domain/Session"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import type { artifactsOf } from "@checkfu/sdk/Schemas"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { decodeSessionExtendedContext, decodeSessionResourcesJson } from "./SessionSnapshotCodec.ts"
import type { SessionDetailsRecord } from "./SessionRuntimeStore.ts"

/** One change to a session's mounts, made on the mounts as they are when it is stored. */
export type SessionMountChange =
	| { readonly type: "add"; readonly file: FileMount; readonly at: number }
	| { readonly type: "remove"; readonly id: string }
	| {
			readonly type: "move"
			readonly id: string
			readonly to: Pick<
				ReturnType<typeof artifactsOf>[number],
				"version" | "manifest" | "older_copies"
			>
	  }

type Stored = Pick<SessionDetailsRecord, "resources_json" | "system_context_json">

const decodeResources = Schema.decodeUnknownResult(SessionResources)

/** The details to store for a change, or why its file cannot be added. */
export const changeMounts = (
	details: Stored,
	change: SessionMountChange,
): Result.Result<Partial<Stored>, string> => {
	const mounts = decodeSessionResourcesJson(details.resources_json)
	switch (change.type) {
		case "add": {
			const { file, at } = change
			const context = decodeSessionExtendedContext(details.system_context_json)
			return Result.mapBoth(decodeResources([...mounts, file]), {
				onFailure: requestSchemaMessage,
				onSuccess: (resources) => ({
					resources_json: JSON.stringify(resources),
					system_context_json: JSON.stringify({
						...context,
						resources_added_at: { ...context.resources_added_at, [file.id]: at },
					}),
				}),
			})
		}
		case "remove":
			return Result.succeed({
				resources_json: JSON.stringify(mounts.filter(({ id }) => id !== change.id)),
			})
		case "move":
			return Result.succeed({
				resources_json: JSON.stringify(
					mounts.map((mount) => (mount.id === change.id ? { ...mount, ...change.to } : mount)),
				),
			})
	}
}
