import * as Domain from "@alchemy.run/domain"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	EMPTY_RESOURCE_METADATA,
	ResourceConfigurationVersion,
	StoredResourceMetadata,
} from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { ArchiveMemoryStore, MemoryStoreArchived } from "./ArchiveMemoryStore.command.ts"
import {
	CreateMemoryStore,
	MemoryStoreAlreadyExists,
	MemoryStoreCreated,
} from "./CreateMemoryStore.command.ts"
import { MemoryRemoved } from "./DeleteMemory.command.ts"
import { DeleteMemoryStore, MemoryStoreDeleted } from "./DeleteMemoryStore.command.ts"
import { MemoryStoreId } from "./MemoryStore.id.ts"
import { MemoryStoreArchivedError } from "./MemoryStoreArchived.rejection.ts"
import { MemoryStoreNotFound } from "./MemoryStoreNotFound.rejection.ts"
import { MAX_MEMORIES_PER_STORE, NonNegativeInt } from "./MemoryTypes.ts"
import {
	MemoryStoreConfigurationConflict,
	MemoryStoreUpdated,
	UpdateMemoryStore,
} from "./UpdateMemoryStore.command.ts"
import { MemoryAdded } from "./WriteMemory.command.ts"

export const MemoryStoreState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived", "deleted"]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	name: Schema.String,
	description: Schema.String,
	metadata: StoredResourceMetadata,
	configuration_version: ResourceConfigurationVersion,
	memory_count: NonNegativeInt,
	layout_version: NonNegativeInt,
	...resourceTimestampFields,
})
export type MemoryStoreState = typeof MemoryStoreState.Type

export const MEMORY_STORE_STATE_SCHEMA_VERSION = 1 as const

export const MemoryStoreStateSnapshot = versionedSnapshot({
	current: MEMORY_STORE_STATE_SCHEMA_VERSION,
	schema: MemoryStoreState,
})

export class MemoryStore extends Domain.Aggregate("MemoryStore", {
	id: MemoryStoreId,
	state: MemoryStoreStateSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		name: "",
		description: "",
		metadata: EMPTY_RESOURCE_METADATA,
		configuration_version: 0,
		memory_count: 0,
		layout_version: 0,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	commands: [CreateMemoryStore, UpdateMemoryStore, ArchiveMemoryStore, DeleteMemoryStore],
	events: [MemoryAdded, MemoryRemoved],
	keyOf: (cmd) => cmd.memory_store_id,
	invariants: {
		StatusIsKnown: (s) =>
			[
				s.status === "",
				s.status === "active",
				s.status === "archived",
				s.status === "deleted",
			].some((ok) => ok),
		NamedExactlyWhenCreated: (s) =>
			[
				[
					s.status === "",
					s.workspace_id === "",
					s.name === "",
					s.description === "",
					s.memory_count === 0,
				].every((ok) => ok),
				[s.status !== "", s.workspace_id !== "", s.name !== ""].every((ok) => ok),
			].some((ok) => ok),
		HoldsNoMoreThanItsLimit: (s) =>
			[s.memory_count >= 0, s.memory_count <= MAX_MEMORIES_PER_STORE].every((ok) => ok),
		EveryHeldMemoryChangedTheLayout: (s) => s.layout_version >= s.memory_count,
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		OnlyAConfigurationUpdateAdvancesItsVersion: ({ before, after, command, events }) =>
			after.configuration_version ===
			before.configuration_version +
				(command._tag === "UpdateMemoryStore" && events.length > 0 ? 1 : 0),
		StaleConfigurationCannotChangeIt: ({ before, after, command, events }) =>
			(command._tag !== "UpdateMemoryStore" && command._tag !== "ArchiveMemoryStore") ||
			command.expected_configuration_version === undefined ||
			command.expected_configuration_version === before.configuration_version ||
			(events.length === 0 &&
				after.configuration_version === before.configuration_version &&
				after.status === before.status),
		CreatedStoreNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		ArchivedStoreNeverReactivates: ({ before, after }) =>
			[before.status !== "archived", after.status === "archived", after.status === "deleted"].some(
				(ok) => ok,
			),
		DeletedStoreStaysDeleted: ({ before, after }) =>
			[before.status !== "deleted", after.status === "deleted"].some((ok) => ok),
		OnlyAnActiveStoreChangesWhatItHolds: ({ before, after }) =>
			[
				before.status === "active",
				[
					after.name === before.name,
					after.description === before.description,
					after.metadata === before.metadata,
					after.memory_count === before.memory_count,
				].every((ok) => ok),
				[before.status === "", after.status === "active", after.memory_count === 0].every(
					(ok) => ok,
				),
			].some((ok) => ok),
		CountMovesByAtMostOne: ({ before, after }) =>
			[
				after.memory_count === before.memory_count,
				after.memory_count === before.memory_count + 1,
				after.memory_count === before.memory_count - 1,
			].some((ok) => ok),
		TheLayoutChangesExactlyWhenTheCountDoes: ({ before, after }) =>
			[
				[
					after.memory_count === before.memory_count,
					after.layout_version === before.layout_version,
				].every((ok) => ok),
				[
					after.memory_count !== before.memory_count,
					after.layout_version === before.layout_version + 1,
				].every((ok) => ok),
			].some((ok) => ok),
		UpdateKeepsWhatItDoesNotName: ({ before, after, command }) => {
			if (command._tag !== "UpdateMemoryStore") {
				return true
			}
			return [
				after.name === (command.changes.name === undefined ? before.name : command.changes.name),
				after.description ===
					(command.changes.description === undefined
						? before.description
						: command.changes.description),
				after.metadata ===
					(command.changes.metadata === undefined ? before.metadata : command.changes.metadata),
				after.memory_count === before.memory_count,
			].every((ok) => ok)
		},
	},
	decide: {
		CreateMemoryStore: (state, cmd, ctx) => {
			if (state.status !== "") {
				return new MemoryStoreAlreadyExists({ memory_store_id: ctx.id })
			}
			return [
				new MemoryStoreCreated({
					workspace_id: cmd.workspace_id ?? DEFAULT_WORKSPACE_ID,
					name: cmd.name,
					description: cmd.description,
					metadata: cmd.metadata ?? EMPTY_RESOURCE_METADATA,
				}),
			]
		},
		UpdateMemoryStore: (state, cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new MemoryStoreNotFound({ memory_store_id: ctx.id })
			}
			if (state.status !== "active") {
				return new MemoryStoreArchivedError({ memory_store_id: ctx.id })
			}
			if (
				cmd.expected_configuration_version !== undefined &&
				cmd.expected_configuration_version !== state.configuration_version
			) {
				return new MemoryStoreConfigurationConflict({ memory_store_id: ctx.id })
			}
			return [
				new MemoryStoreUpdated({
					name: cmd.changes.name === undefined ? state.name : cmd.changes.name,
					description:
						cmd.changes.description === undefined ? state.description : cmd.changes.description,
					...(cmd.changes.metadata === undefined ? {} : { metadata: cmd.changes.metadata }),
				}),
			]
		},
		ArchiveMemoryStore: (state, cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new MemoryStoreNotFound({ memory_store_id: ctx.id })
			}
			if (state.status === "archived") {
				return []
			}
			if (
				cmd.expected_configuration_version !== undefined &&
				cmd.expected_configuration_version !== state.configuration_version
			) {
				return new MemoryStoreConfigurationConflict({ memory_store_id: ctx.id })
			}
			return [new MemoryStoreArchived()]
		},
		DeleteMemoryStore: (state, _cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new MemoryStoreNotFound({ memory_store_id: ctx.id })
			}
			return [new MemoryStoreDeleted()]
		},
	},
	evolve: {
		"memory_store.created": (state, e, envelope) =>
			state.status === ""
				? {
						status: "active" as const,
						workspace_id: e.workspace_id,
						name: e.name,
						description: e.description,
						metadata: e.metadata,
						configuration_version: state.configuration_version,
						memory_count: 0,
						layout_version: state.layout_version,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"memory_store.updated": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						updated_at: millisOf(envelope),
						name: e.name,
						description: e.description,
						metadata: e.metadata ?? state.metadata,
						configuration_version: state.configuration_version + 1,
					}
				: state,
		"memory_store.archived": (state, _e, envelope) =>
			state.status === "active"
				? {
						...state,
						status: "archived" as const,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
					}
				: state,
		"memory_store.deleted": (state) =>
			[state.status === "active", state.status === "archived"].some((live) => live)
				? { ...state, status: "deleted" as const }
				: state,
		"memory_store.memory_added": (state, e) =>
			[
				state.status === "active",
				e.memory_count === state.memory_count + 1,
				e.memory_count <= MAX_MEMORIES_PER_STORE,
			].every((ok) => ok)
				? { ...state, memory_count: e.memory_count, layout_version: state.layout_version + 1 }
				: state,
		"memory_store.memory_removed": (state, e) =>
			[state.status === "active", e.memory_count === state.memory_count - 1].every((ok) => ok)
				? { ...state, memory_count: e.memory_count, layout_version: state.layout_version + 1 }
				: state,
	},
}) {}
