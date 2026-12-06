import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { EMPTY_RESOURCE_METADATA, StoredResourceMetadata } from "../ResourceMetadata.ts"
import { ArchiveWorkspace, WorkspaceArchivedEvent } from "./ArchiveWorkspace.command.ts"
import { BeginWorkspaceErasure, WorkspaceErasureBegun } from "./BeginWorkspaceErasure.command.ts"
import { CompleteWorkspaceErasure, WorkspaceErased } from "./CompleteWorkspaceErasure.command.ts"
import { CreateWorkspace, WorkspaceCreated } from "./CreateWorkspace.command.ts"
import { DefaultWorkspaceProtected } from "./DefaultWorkspaceProtected.rejection.ts"
import { RestoreWorkspace, WorkspaceRestored } from "./RestoreWorkspace.command.ts"
import { UpdateWorkspace, WorkspaceUpdated } from "./UpdateWorkspace.command.ts"
import { WorkspaceAlreadyExists } from "./WorkspaceAlreadyExists.rejection.ts"
import { WorkspaceArchived } from "./WorkspaceArchived.rejection.ts"
import { WorkspaceErasing } from "./WorkspaceErasing.rejection.ts"
import { WorkspaceId } from "./Workspace.id.ts"
import { WorkspaceNotFound } from "./WorkspaceNotFound.rejection.ts"
import { DEFAULT_WORKSPACE_ID_VALUE, NonNegativeInt } from "./WorkspaceTypes.ts"

export const WorkspaceState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived", "erasing", "erased"]),
	name: Schema.String,
	description: Schema.String,
	metadata: StoredResourceMetadata,
	is_default: Schema.Boolean,
	revision: NonNegativeInt,
	created_at: NonNegativeInt,
	updated_at: NonNegativeInt,
	archived_at: NonNegativeInt,
})
export type WorkspaceState = typeof WorkspaceState.Type

export const WORKSPACE_STATE_SCHEMA_VERSION = 1 as const

export const WorkspaceStateSnapshot = versionedSnapshot({
	current: WORKSPACE_STATE_SCHEMA_VERSION,
	schema: WorkspaceState,
})

export class Workspace extends Domain.Aggregate("Workspace", {
	id: WorkspaceId,
	state: WorkspaceStateSnapshot,
	initial: {
		status: "",
		name: "",
		description: "",
		metadata: EMPTY_RESOURCE_METADATA,
		is_default: false,
		revision: 0,
		created_at: 0,
		updated_at: 0,
		archived_at: 0,
	},
	commands: [
		CreateWorkspace,
		UpdateWorkspace,
		ArchiveWorkspace,
		RestoreWorkspace,
		BeginWorkspaceErasure,
		CompleteWorkspaceErasure,
	],
	events: [
		WorkspaceCreated,
		WorkspaceUpdated,
		WorkspaceArchivedEvent,
		WorkspaceRestored,
		WorkspaceErasureBegun,
		WorkspaceErased,
	],
	keyOf: (cmd) => cmd.workspace_id,
	invariants: {
		StatusIsKnown: (s) =>
			[
				s.status === "",
				s.status === "active",
				s.status === "archived",
				s.status === "erasing",
				s.status === "erased",
			].some((ok) => ok),
		CreatedExactlyWhenRevised: (s) => (s.status === "") === (s.revision === 0),
		UncreatedIsEmpty: (s) =>
			[
				s.status !== "",
				[
					s.name === "",
					s.description === "",
					s.metadata === EMPTY_RESOURCE_METADATA,
					!s.is_default,
					s.created_at === 0,
					s.updated_at === 0,
					s.archived_at === 0,
				].every((ok) => ok),
			].some((ok) => ok),
		LiveWorkspaceHasName: (s) =>
			[s.status === "", s.status === "erased", s.name !== ""].some((ok) => ok),
		ActiveHasNoArchivedAt: (s) => [s.status !== "active", s.archived_at === 0].some((ok) => ok),
		ErasedHoldsNoProfile: (s) =>
			[
				s.status !== "erased",
				[s.name === "", s.description === "", s.metadata === EMPTY_RESOURCE_METADATA].every(
					(ok) => ok,
				),
			].some((ok) => ok),
		DefaultWorkspaceNeverArchived: (s) => [!s.is_default, s.status !== "archived"].some((ok) => ok),
	},
	transitions: {
		CreatedNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		RevisionMonotonic: ({ before, after }) =>
			[after.revision === before.revision, after.revision === before.revision + 1].some((ok) => ok),
		CreatedAtImmutableOnceCreated: ({ before, after }) =>
			[before.status === "", after.created_at === before.created_at].some((ok) => ok),
		DefaultFlagImmutableOnceCreated: ({ before, after }) =>
			[before.status === "", after.is_default === before.is_default].some((ok) => ok),
		ErasingOnlyMovesToErased: ({ before, after }) =>
			[before.status !== "erasing", after.status === "erasing", after.status === "erased"].some(
				(ok) => ok,
			),
		ErasedStaysErased: ({ before, after }) =>
			[before.status !== "erased", after.status === "erased"].some((ok) => ok),
		UpdateKeepsWhatItDoesNotName: ({ before, after, command }) => {
			if (command._tag !== "UpdateWorkspace") {
				return true
			}
			return [
				[command.name !== null, after.name === before.name].some((ok) => ok),
				[command.description !== null, after.description === before.description].some((ok) => ok),
				[command.metadata !== null, after.metadata === before.metadata].some((ok) => ok),
			].every((ok) => ok)
		},
		CompleteErasureRequiresErasing: ({ before, after, command }) => {
			if (command._tag !== "CompleteWorkspaceErasure") {
				return true
			}
			return [before.status === "erasing", after.status === before.status].some((ok) => ok)
		},
	},
	decide: {
		CreateWorkspace: Effect.fn(function* (state, cmd) {
			if (state.status !== "") {
				return yield* new WorkspaceAlreadyExists({ workspace_id: cmd.workspace_id })
			}
			return [
				new WorkspaceCreated({
					name: cmd.name,
					description: cmd.description,
					metadata: cmd.metadata,
					is_default: cmd.workspace_id === DEFAULT_WORKSPACE_ID_VALUE,
				}),
			]
		}),
		UpdateWorkspace: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.status === "erased") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "erasing") {
				return yield* new WorkspaceErasing({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "archived") {
				return yield* new WorkspaceArchived({ workspace_id: cmd.workspace_id })
			}
			const nextName = cmd.name ?? state.name
			const nextDescription = cmd.description ?? state.description
			const nextMetadata = cmd.metadata ?? state.metadata
			if (
				nextName === state.name &&
				nextDescription === state.description &&
				nextMetadata === state.metadata
			) {
				return []
			}
			return [
				new WorkspaceUpdated({
					name: nextName,
					description: nextDescription,
					metadata: nextMetadata,
				}),
			]
		}),
		ArchiveWorkspace: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.status === "erased") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "erasing") {
				return yield* new WorkspaceErasing({ workspace_id: cmd.workspace_id })
			}
			if (state.is_default) {
				return yield* new DefaultWorkspaceProtected({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "archived") {
				return []
			}
			return [new WorkspaceArchivedEvent({})]
		}),
		RestoreWorkspace: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.status === "erased") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "erasing") {
				return yield* new WorkspaceErasing({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "active") {
				return []
			}
			return [new WorkspaceRestored({})]
		}),
		BeginWorkspaceErasure: Effect.fn(function* (state, cmd) {
			if (state.status === "" || state.status === "erased") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			if (state.is_default && !cmd.allow_default) {
				return yield* new DefaultWorkspaceProtected({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "erasing") {
				return []
			}
			return [new WorkspaceErasureBegun({})]
		}),
		CompleteWorkspaceErasure: Effect.fn(function* (state, cmd) {
			if (state.status === "") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			if (state.status === "erased") {
				return []
			}
			if (state.status !== "erasing") {
				return yield* new WorkspaceNotFound({ workspace_id: cmd.workspace_id })
			}
			return [new WorkspaceErased({})]
		}),
	},
	evolve: {
		"workspace.created": (_state, event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				status: "active" as const,
				name: event.name,
				description: event.description,
				metadata: event.metadata,
				is_default: event.is_default,
				revision: 1,
				created_at: at,
				updated_at: at,
				archived_at: 0,
			}
		},
		"workspace.updated": (state, event, envelope) => ({
			...state,
			name: event.name,
			description: event.description,
			metadata: event.metadata,
			revision: state.revision + 1,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"workspace.archived": (state, _event, envelope) => {
			const at = DateTime.toEpochMillis(envelope.at)
			return {
				...state,
				status: "archived" as const,
				revision: state.revision + 1,
				updated_at: at,
				archived_at: at,
			}
		},
		"workspace.restored": (state, _event, envelope) => ({
			...state,
			status: "active" as const,
			revision: state.revision + 1,
			updated_at: DateTime.toEpochMillis(envelope.at),
			archived_at: 0,
		}),
		"workspace.erasure_begun": (state, _event, envelope) => ({
			...state,
			status: "erasing" as const,
			revision: state.revision + 1,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
		"workspace.erased": (state, _event, envelope) => ({
			...state,
			status: "erased" as const,
			name: "",
			description: "",
			metadata: EMPTY_RESOURCE_METADATA,
			revision: state.revision + 1,
			updated_at: DateTime.toEpochMillis(envelope.at),
		}),
	},
}) {}
