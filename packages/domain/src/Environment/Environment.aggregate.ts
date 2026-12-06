import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { EMPTY_RESOURCE_METADATA, StoredResourceMetadata } from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { EnvironmentConfig, NonNegativeInt } from "./EnvironmentTypes.ts"
import { ArchiveEnvironment, EnvironmentArchived } from "./ArchiveEnvironment.command.ts"
import {
	CreateEnvironment,
	EnvironmentAlreadyExists,
	EnvironmentCreated,
} from "./CreateEnvironment.command.ts"
import { DeleteEnvironment, EnvironmentDeleted } from "./DeleteEnvironment.command.ts"
import { EnvironmentId } from "./Environment.id.ts"
import { EnvironmentArchivedError } from "./EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "./EnvironmentNotFound.rejection.ts"
import {
	EnvironmentTypeChange,
	EnvironmentUpdated,
	EnvironmentVersionConflict,
	UpdateEnvironment,
} from "./UpdateEnvironment.command.ts"

export const EnvironmentState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived", "deleted"]),
	version: NonNegativeInt,
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	config: Schema.NullOr(EnvironmentConfig),
	metadata: StoredResourceMetadata,
	...resourceTimestampFields,
})
export type EnvironmentState = typeof EnvironmentState.Type

export const ENVIRONMENT_STATE_SCHEMA_VERSION = 1 as const

export const EnvironmentStateSnapshot = versionedSnapshot({
	current: ENVIRONMENT_STATE_SCHEMA_VERSION,
	schema: EnvironmentState,
})

export class Environment extends Domain.Aggregate("Environment", {
	id: EnvironmentId,
	state: EnvironmentStateSnapshot,
	initial: {
		status: "",
		version: 0,
		name: "",
		description: null,
		config: null,
		metadata: EMPTY_RESOURCE_METADATA,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	commands: [CreateEnvironment, UpdateEnvironment, ArchiveEnvironment, DeleteEnvironment],
	keyOf: (cmd) => cmd.environment_id,
	invariants: {
		StatusIsKnown: (s) =>
			[
				s.status === "",
				s.status === "active",
				s.status === "archived",
				s.status === "deleted",
			].some((ok) => ok),
		CreatedExactlyWhenVersioned: (s) =>
			[
				[s.status === "", s.version === 0, s.name === ""].every((ok) => ok),
				[s.status !== "", s.version >= 1, s.name !== ""].every((ok) => ok),
			].some((ok) => ok),
		ConfiguredExactlyWhenCreated: (s) =>
			[
				[s.status === "", s.description === null, s.config === null].every((ok) => ok),
				[s.status !== "", s.config !== null].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
		AnUpdateAppliesOnlyAtTheExpectedVersion: ({ before, after, command }) =>
			command._tag !== "UpdateEnvironment" ||
			after.version === before.version ||
			command.expected_version === null ||
			command.expected_version === before.version,
		UpdateKeepsWhatItDoesNotName: ({ before, after, command }) => {
			if (command._tag !== "UpdateEnvironment") {
				return true
			}
			if (after.config === null || before.config === null) {
				return false
			}
			const kept = after.config.networking
			const asked =
				command.changes.config === undefined
					? before.config.networking
					: command.changes.config.networking
			return [
				after.name === (command.changes.name === undefined ? before.name : command.changes.name),
				after.description ===
					(command.changes.description === undefined
						? before.description
						: command.changes.description),
				after.metadata === (command.changes.metadata ?? before.metadata),
				after.config.type === before.config.type,
				kept.type === asked.type,
				kept.type !== "limited" ||
					asked.type !== "limited" ||
					(kept.allow_mcp_servers === asked.allow_mcp_servers &&
						kept.allow_package_managers === asked.allow_package_managers),
			].every((ok) => ok)
		},
		CreatedEnvironmentNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		ArchivedNeverReactivates: ({ before, after }) =>
			[
				before.status !== "archived",
				[
					after.status === "archived",
					after.version === before.version,
					after.name === before.name,
				].every((ok) => ok),
				[
					after.status === "deleted",
					after.version === before.version,
					after.name === before.name,
				].every((ok) => ok),
			].some((ok) => ok),
		DeletedStaysDeleted: ({ before, after }) =>
			[
				before.status !== "deleted",
				[
					after.status === "deleted",
					after.version === before.version,
					after.name === before.name,
				].every((ok) => ok),
			].some((ok) => ok),
		VersionGrowsByOneOrNotAtAll: ({ before, after }) =>
			[
				[
					before.status === "",
					[
						[after.status === "", after.version === 0].every((ok) => ok),
						[after.status === "active", after.version === 1].every((ok) => ok),
					].some((ok) => ok),
				].every((ok) => ok),
				[
					before.status !== "",
					after.status !== "",
					[
						[after.version === before.version, after.name === before.name].every((ok) => ok),
						[
							before.status === "active",
							after.status === "active",
							after.version === before.version + 1,
						].every((ok) => ok),
					].some((ok) => ok),
				].every((ok) => ok),
			].some((ok) => ok),
	},
	decide: {
		CreateEnvironment: (state, cmd, ctx) => {
			if (state.status !== "") {
				return new EnvironmentAlreadyExists({ environment_id: ctx.id })
			}
			return [
				new EnvironmentCreated({
					version: 1,
					name: cmd.name,
					description: cmd.description,
					config: cmd.config,
					metadata: cmd.metadata ?? EMPTY_RESOURCE_METADATA,
				}),
			]
		},
		UpdateEnvironment: (state, cmd, ctx) => {
			if (state.config === null || state.status === "deleted") {
				return new EnvironmentNotFound({ environment_id: ctx.id })
			}
			if (state.status !== "active") {
				return new EnvironmentArchivedError({ environment_id: ctx.id })
			}
			if (cmd.expected_version !== null && cmd.expected_version !== state.version) {
				return new EnvironmentVersionConflict({
					environment_id: ctx.id,
					expected_version: cmd.expected_version,
					current_version: state.version,
				})
			}
			if (cmd.changes.config !== undefined && cmd.changes.config.type !== state.config.type) {
				return new EnvironmentTypeChange({ environment_id: ctx.id })
			}
			return [
				new EnvironmentUpdated({
					version: state.version + 1,
					name: cmd.changes.name === undefined ? state.name : cmd.changes.name,
					description:
						cmd.changes.description === undefined ? state.description : cmd.changes.description,
					config: cmd.changes.config === undefined ? state.config : cmd.changes.config,
					metadata: cmd.changes.metadata ?? state.metadata,
				}),
			]
		},
		ArchiveEnvironment: (state, _cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new EnvironmentNotFound({ environment_id: ctx.id })
			}
			if (state.status === "archived") {
				return []
			}
			return [new EnvironmentArchived()]
		},
		DeleteEnvironment: (state, _cmd, ctx) => {
			if ([state.status === "", state.status === "deleted"].some((gone) => gone)) {
				return new EnvironmentNotFound({ environment_id: ctx.id })
			}
			return [new EnvironmentDeleted()]
		},
	},
	reply: {
		CreateEnvironment: (state) => ({ version: state.version }),
		UpdateEnvironment: (state) => ({ version: state.version }),
	},
	evolve: {
		"environment.created": (state, e, envelope) =>
			state.status === ""
				? {
						status: "active" as const,
						version: e.version,
						name: e.name,
						description: e.description,
						config: e.config,
						metadata: e.metadata,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"environment.updated": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						version: e.version,
						name: e.name,
						description: e.description,
						config: e.config,
						metadata: e.metadata,
						updated_at: millisOf(envelope),
					}
				: state,
		"environment.archived": (state, _e, envelope) =>
			state.status === "active"
				? {
						...state,
						status: "archived" as const,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
					}
				: state,
		"environment.deleted": (state) =>
			[state.status === "active", state.status === "archived"].some((live) => live)
				? {
						...state,
						status: "deleted" as const,
					}
				: state,
	},
}) {}
