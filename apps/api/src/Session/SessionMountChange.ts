import { SessionResources } from "@checkfu/domain/Session"
import type { FileMount, SessionResource } from "@checkfu/domain/Session"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import type { artifactsOf } from "@checkfu/sdk/Schemas"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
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
				"version" | "manifest" | "older_copies" | "saved_in_turn"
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

/**
 * A session's mounts for a copy of it whose files are those of its last ended turn. An artifact the
 * session saved after that turn is newer than the files, so a save from the copy would put back
 * what the session has replaced: the copy mounts it read-only. The token of a repository stays with
 * the session it was given to, so the copy does not wait for one.
 */
export const mountsForCopy = (
	mounts: ReadonlyArray<SessionResource>,
	endedTurn: number,
): ReadonlyArray<SessionResource> =>
	mounts.map((mount) => {
		if (mount.type === "github_repository" && mount.requires_token) {
			return { ...mount, token_not_copied: true as const }
		}
		return mount.type === "artifact" && (mount.saved_in_turn ?? 0) > endedTurn
			? Struct.omit(mount, ["access", "older_copies", "saved_in_turn"])
			: mount
	})
