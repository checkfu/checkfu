import { AGENT_HARNESSES, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { AgentMetadata, NonEmptyString, NonNegativeInt } from "./AgentTypes.ts"
import { AgentId } from "./Agent.id.ts"
import {
	NO_AGENT_SKILLS,
	NO_SKILL_HISTORY,
	MAX_AGENT_SKILLS_TEXT_LENGTH,
	appendSkillHistory,
} from "./AgentSkills.ts"
import { NO_AGENT_SUBAGENTS } from "./AgentSubagents.ts"
import { AgentNotFound } from "./AgentNotFound.rejection.ts"
import { AgentArchived, ArchiveAgent } from "./ArchiveAgent.command.ts"
import { AgentCreated } from "./CreateAgent.command.ts"
import { AgentUpdated } from "./UpdateAgent.command.ts"

export const AgentState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived"]),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	version: NonNegativeInt,
	current_version_id: Schema.String,
	name: Schema.String,
	harness: NonEmptyString,
	replies_only: Schema.optionalKey(Schema.Boolean),
	model_id: Schema.String,
	provider_credential_id: Schema.String,
	model_effort: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
	has_system: Schema.Boolean,
	system: Schema.String,
	has_description: Schema.Boolean,
	description: Schema.String,
	mcp_servers: Schema.String,
	tools: Schema.String,
	skills: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(NO_AGENT_SKILLS))),
	skill_history: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(NO_SKILL_HISTORY)),
	),
	subagents: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(NO_AGENT_SUBAGENTS))),
	metadata: AgentMetadata,
	...resourceTimestampFields,
})
export type AgentState = typeof AgentState.Type

export const AGENT_STATE_SCHEMA_VERSION = 4 as const

export const AgentStateSnapshot = versionedSnapshot({
	current: AGENT_STATE_SCHEMA_VERSION,
	schema: AgentState,
})

export class Agent extends Domain.Aggregate("Agent", {
	id: AgentId,
	state: AgentStateSnapshot,
	initial: {
		status: "",
		workspace_id: "",
		version: 0,
		current_version_id: "",
		name: "",
		harness: "pi",
		model_id: "",
		provider_credential_id: "",
		model_effort: "",
		has_system: false,
		system: "",
		has_description: false,
		description: "",
		mcp_servers: "",
		tools: "",
		skills: NO_AGENT_SKILLS,
		skill_history: NO_SKILL_HISTORY,
		subagents: NO_AGENT_SUBAGENTS,
		metadata: EMPTY_RESOURCE_METADATA,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	commands: [ArchiveAgent],
	events: [AgentCreated, AgentUpdated],
	keyOf: (cmd) => cmd.agent_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "archived"].some((ok) => ok),
		HarnessIsNamed: (s) => s.harness.length > 0,
		StoredSkillsFitInSession: (s) => s.skills.length <= MAX_AGENT_SKILLS_TEXT_LENGTH,
		CreatedExactlyWhenVersioned: (s) =>
			[
				[
					s.status === "",
					s.workspace_id === "",
					s.version === 0,
					s.current_version_id === "",
					s.name === "",
					s.harness === "pi",
					s.model_id === "",
					s.provider_credential_id === "",
					s.model_effort === "",
					!s.has_system,
					s.system === "",
					!s.has_description,
					s.description === "",
				].every((ok) => ok),
				[
					s.status !== "",
					s.workspace_id !== "",
					s.version >= 1,
					s.current_version_id !== "",
					s.name !== "",
					s.model_id !== "",
					[s.has_system, s.system === ""].some((ok) => ok),
					[s.has_description, s.description === ""].some((ok) => ok),
				].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		VersionChangesUseAnAvailableHarness: ({ before, after }) =>
			[
				before.version === after.version,
				AGENT_HARNESSES.some((name) => name === after.harness),
			].some((ok) => ok),
		ConfigurationIsStableWithinAVersion: ({ before, after }) =>
			[
				before.status === "",
				after.version !== before.version,
				[
					after.current_version_id === before.current_version_id,
					after.name === before.name,
					after.harness === before.harness,
					after.replies_only === before.replies_only,
					after.model_id === before.model_id,
					after.provider_credential_id === before.provider_credential_id,
					after.model_effort === before.model_effort,
					after.has_system === before.has_system,
					after.system === before.system,
					after.has_description === before.has_description,
					after.description === before.description,
					after.mcp_servers === before.mcp_servers,
					after.tools === before.tools,
					after.skills === before.skills,
					after.skill_history === before.skill_history,
					after.subagents === before.subagents,
					after.metadata === before.metadata,
				].every((ok) => ok),
			].some((ok) => ok),
		CreatedAgentNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		ArchivedAgentStaysArchived: ({ before, after }) =>
			[
				before.status !== "archived",
				[
					after.status === "archived",
					after.version === before.version,
					after.current_version_id === before.current_version_id,
					after.name === before.name,
					after.harness === before.harness,
					after.replies_only === before.replies_only,
					after.model_id === before.model_id,
					after.provider_credential_id === before.provider_credential_id,
					after.model_effort === before.model_effort,
					after.has_system === before.has_system,
					after.system === before.system,
					after.has_description === before.has_description,
					after.description === before.description,
				].every((ok) => ok),
			].some((ok) => ok),
		VersionGrowsByOneOrNotAtAll: ({ before, after }) =>
			[
				before.status === "",
				[
					after.status !== "",
					[
						after.version === before.version,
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
		ArchiveAgent: (state, _cmd, ctx) => {
			if (state.status === "") {
				return new AgentNotFound({ agent_id: ctx.id })
			}
			if (state.status === "archived") {
				return []
			}
			return [new AgentArchived()]
		},
	},
	evolve: {
		"agent.created": (state, e, envelope) =>
			state.status === ""
				? {
						status: "active" as const,
						workspace_id: e.workspace_id,
						version: e.version,
						current_version_id: e.version_id,
						name: e.name,
						harness: e.harness,
						...(e.replies_only === undefined ? {} : { replies_only: e.replies_only }),
						model_id: e.model.id,
						provider_credential_id: e.model.provider_credential_id,
						model_effort: e.model.effort,
						has_system: e.system !== null,
						system: e.system ?? "",
						has_description: e.description !== null,
						description: e.description ?? "",
						mcp_servers: e.mcp_servers,
						tools: e.tools,
						skills: e.skills,
						skill_history: appendSkillHistory(
							state.skill_history,
							state.skills,
							e.version,
							e.skills,
						),
						subagents: e.subagents,
						metadata: e.metadata,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"agent.updated": (state, e, envelope) =>
			state.status === "active"
				? {
						...state,
						version: e.version,
						current_version_id: e.version_id,
						name: e.name,
						harness: e.harness,
						...(e.replies_only === undefined ? {} : { replies_only: e.replies_only }),
						model_id: e.model.id,
						provider_credential_id: e.model.provider_credential_id,
						model_effort: e.model.effort,
						has_system: e.system !== null,
						system: e.system ?? "",
						has_description: e.description !== null,
						description: e.description ?? "",
						mcp_servers: e.mcp_servers,
						tools: e.tools,
						skills: e.skills,
						skill_history: appendSkillHistory(
							state.skill_history,
							state.skills,
							e.version,
							e.skills,
						),
						subagents: e.subagents,
						metadata: e.metadata,
						updated_at: millisOf(envelope),
					}
				: state,
		"agent.archived": (state, _e, envelope) =>
			state.status === "active"
				? {
						...state,
						status: "archived" as const,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
					}
				: state,
	},
}) {}
