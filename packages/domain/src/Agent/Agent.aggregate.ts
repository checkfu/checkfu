import { AGENT_HARNESSES } from "@checkfu/sdk/Schemas"
import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { EMPTY_RESOURCE_METADATA, StoredResourceMetadata } from "../ResourceMetadata.ts"
import { NonEmptyString, NonNegativeInt } from "./AgentTypes.ts"
import { AgentId } from "./Agent.id.ts"
import { AgentNotFound } from "./AgentNotFound.rejection.ts"
import { AgentArchived, ArchiveAgent } from "./ArchiveAgent.command.ts"
import { AgentCreated } from "./CreateAgent.command.ts"
import { AgentUpdated } from "./UpdateAgent.command.ts"

export const AgentState = Schema.Struct({
	status: Schema.Literals(["", "active", "archived"]),
	version: NonNegativeInt,
	current_version_id: Schema.String,
	name: Schema.String,
	harness: NonEmptyString,
	model_id: Schema.String,
	provider_credential_id: Schema.String,
	has_system: Schema.Boolean,
	system: Schema.String,
	has_description: Schema.Boolean,
	description: Schema.String,
	mcp_servers: Schema.String,
	tools: Schema.String,
	metadata: StoredResourceMetadata,
})
export type AgentState = typeof AgentState.Type

export const AGENT_STATE_SCHEMA_VERSION = 4 as const

const AgentStateV3 = AgentState.mapFields(({ provider_credential_id: _id, ...fields }) => fields)
const AgentStateV2 = AgentStateV3.mapFields(({ metadata: _metadata, ...fields }) => fields)
const AgentStateV1 = AgentStateV2.mapFields(({ harness: _harness, ...fields }) => fields)

export const AgentStateSnapshot = Schema.Union([
	Schema.Struct({ schema_version: Schema.Literal(AGENT_STATE_SCHEMA_VERSION), state: AgentState }),
	Schema.Struct({ schema_version: Schema.Literal(3), state: AgentStateV3 }),
	Schema.Struct({ schema_version: Schema.Literal(2), state: AgentStateV2 }),
	Schema.Struct({ schema_version: Schema.Literal(1), state: AgentStateV1 }),
]).pipe(
	Schema.decodeTo(
		Schema.toType(AgentState),
		SchemaTransformation.transform({
			decode: (snapshot) => {
				if (snapshot.schema_version === AGENT_STATE_SCHEMA_VERSION) {
					return snapshot.state
				}
				const provider_credential_id = ""
				if (snapshot.schema_version === 3) {
					return { ...snapshot.state, provider_credential_id }
				}
				const metadata = EMPTY_RESOURCE_METADATA
				return snapshot.schema_version === 1
					? { ...snapshot.state, harness: "pi", metadata, provider_credential_id }
					: { ...snapshot.state, metadata, provider_credential_id }
			},
			encode: (state) => ({ schema_version: AGENT_STATE_SCHEMA_VERSION, state }),
		}),
	),
)

export class Agent extends Domain.Aggregate("Agent", {
	id: AgentId,
	state: AgentStateSnapshot,
	initial: {
		status: "",
		version: 0,
		current_version_id: "",
		name: "",
		harness: "pi",
		model_id: "",
		provider_credential_id: "",
		has_system: false,
		system: "",
		has_description: false,
		description: "",
		mcp_servers: "",
		tools: "",
		metadata: EMPTY_RESOURCE_METADATA,
	},
	commands: [ArchiveAgent],
	events: [AgentCreated, AgentUpdated],
	keyOf: (cmd) => cmd.agent_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "archived"].some((ok) => ok),
		HarnessIsNamed: (s) => s.harness.length > 0,
		CreatedExactlyWhenVersioned: (s) =>
			[
				[
					s.status === "",
					s.version === 0,
					s.current_version_id === "",
					s.name === "",
					s.harness === "pi",
					s.model_id === "",
					s.provider_credential_id === "",
					!s.has_system,
					s.system === "",
					!s.has_description,
					s.description === "",
				].every((ok) => ok),
				[
					s.status !== "",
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
					after.model_id === before.model_id,
					after.provider_credential_id === before.provider_credential_id,
					after.has_system === before.has_system,
					after.system === before.system,
					after.has_description === before.has_description,
					after.description === before.description,
					after.mcp_servers === before.mcp_servers,
					after.tools === before.tools,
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
					after.model_id === before.model_id,
					after.provider_credential_id === before.provider_credential_id,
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
		"agent.created": (state, e) =>
			state.status === ""
				? {
						status: "active" as const,
						version: e.version,
						current_version_id: e.version_id,
						name: e.name,
						harness: e.harness,
						model_id: e.model.id,
						provider_credential_id: e.model.provider_credential_id ?? "",
						has_system: e.system !== null,
						system: e.system ?? "",
						has_description: e.description !== null,
						description: e.description ?? "",
						mcp_servers: e.mcp_servers,
						tools: e.tools,
						metadata: e.metadata,
					}
				: state,
		"agent.updated": (state, e) =>
			state.status === "active"
				? {
						...state,
						version: e.version,
						current_version_id: e.version_id,
						name: e.name,
						harness: e.harness,
						model_id: e.model.id,
						provider_credential_id: e.model.provider_credential_id ?? "",
						has_system: e.system !== null,
						system: e.system ?? "",
						has_description: e.description !== null,
						description: e.description ?? "",
						mcp_servers: e.mcp_servers,
						tools: e.tools,
						metadata: e.metadata,
					}
				: state,
		"agent.archived": (state) =>
			state.status === "active"
				? {
						...state,
						status: "archived" as const,
					}
				: state,
	},
}) {}
