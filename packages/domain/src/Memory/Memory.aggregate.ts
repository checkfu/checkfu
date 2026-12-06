import * as Domain from "@alchemy.run/domain"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { MemoryDeleted } from "./DeleteMemory.command.ts"
import { MemoryId } from "./Memory.id.ts"
import { NonNegativeInt } from "./MemoryTypes.ts"
import { MemoryWritten } from "./WriteMemory.command.ts"

export const MemoryState = Schema.Struct({
	status: Schema.Literals(["", "present", "deleted"]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	memory_store_id: Schema.String,
	path: Schema.String,
	content_sha256: Schema.String,
	version: NonNegativeInt,
	...resourceTimestampFields,
})
export type MemoryState = typeof MemoryState.Type

export const MEMORY_STATE_SCHEMA_VERSION = 1 as const

export const MemoryStateSnapshot = versionedSnapshot({
	current: MEMORY_STATE_SCHEMA_VERSION,
	schema: MemoryState,
})

export class Memory extends Domain.Aggregate("Memory", {
	id: MemoryId,
	state: MemoryStateSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		memory_store_id: "",
		path: "",
		content_sha256: "",
		version: 0,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	events: [MemoryWritten, MemoryDeleted],
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "present", s.status === "deleted"].some((ok) => ok),
		PlacedExactlyWhenWritten: (s) =>
			[
				[
					s.status === "",
					s.workspace_id === "",
					s.memory_store_id === "",
					s.path === "",
					s.content_sha256 === "",
					s.version === 0,
				].every((ok) => ok),
				[
					s.status !== "",
					s.workspace_id !== "",
					s.memory_store_id !== "",
					s.path !== "",
					s.version >= 1,
				].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		AMemoryNeverLeavesItsPlace: ({ before, after }) =>
			[
				before.status === "",
				[after.memory_store_id === before.memory_store_id, after.path === before.path].every(
					(ok) => ok,
				),
			].some((ok) => ok),
		VersionGrowsByOneOrNotAtAll: ({ before, after }) =>
			[
				[after.version === before.version, after.status === before.status].every((ok) => ok),
				after.version === before.version + 1,
			].some((ok) => ok),
	},
	evolve: {
		"memory.written": (state, e, envelope) =>
			[
				e.version === state.version + 1,
				[
					state.status === "",
					[
						state.workspace_id === e.workspace_id,
						state.memory_store_id === e.memory_store_id,
						state.path === e.path,
					].every((ok) => ok),
				].some((ok) => ok),
			].every((ok) => ok)
				? {
						status: "present" as const,
						workspace_id: e.workspace_id,
						memory_store_id: e.memory_store_id,
						path: e.path,
						content_sha256: e.content_sha256,
						version: e.version,
						created_at: state.status === "present" ? state.created_at : millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"memory.deleted": (state, e) =>
			[state.status === "present", e.version === state.version + 1].every((ok) => ok)
				? { ...state, status: "deleted" as const, content_sha256: "", version: e.version }
				: state,
	},
}) {}
