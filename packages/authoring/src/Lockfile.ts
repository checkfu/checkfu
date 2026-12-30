import { AgentProfileName, InboundChannelId } from "@checkfu/sdk/Api"
import {
	AgentId,
	EnvironmentId,
	CredentialId,
	PositiveInt,
	ResourceId,
	VaultId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { ChannelDefinition } from "./Channel.ts"
import { duplicateJsonMember } from "./JsonMembers.ts"
import { resourceKinds } from "./Project.ts"

export const projectLockfileName = "checkfu-lock.json"

const fingerprint = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))
const validateResourceKey = (path: string) =>
	path.startsWith("./") &&
	path
		.slice(2)
		.split("/")
		.every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\\"))
		? true
		: `Expected a canonical project-relative resource path, got ${JSON.stringify(path)}.`
const resourceKey = Schema.String.check(
	Schema.makeFilter(validateResourceKey, {
		expected: "a canonical project-relative resource path",
	}),
)
const resourceId = Schema.String.check(
	Schema.isPattern(/^(?:agent|env|auto|memstore|vlt|whe|bdg)_[A-Za-z0-9_-]+$/u),
)

const ownerPrefix = {
	agent: "agent_",
	environment: "env_",
	automation: "auto_",
	memory_store: "memstore_",
	vault: "vlt_",
	webhook: "whe_",
	budget: "bdg_",
} as const

const ResourceEntry = Schema.Struct({
	kind: Schema.Literals(resourceKinds),
	id: resourceId,
	hash: fingerprint,
}).check(
	Schema.makeFilter(
		({ kind, id }) =>
			id.startsWith(ownerPrefix[kind]) ||
			`Expected a ${kind} resource ID, got ${JSON.stringify(id)}.`,
	),
)

/** A channel, the vault credential its bot token was stored as, and the variables its secrets were read from. */
const ChannelEntry = Schema.Struct({
	kind: Schema.Literal("channel"),
	id: InboundChannelId,
	hash: fingerprint,
	credential: Schema.Struct({ vault_id: VaultId, credential_id: CredentialId }),
	external_credential: Schema.optionalKey(Schema.Literal(true)),
	token_env: ChannelDefinition.fields.token_env,
	signing_secret_env: ChannelDefinition.fields.signing_secret_env,
	verification_token_env: ChannelDefinition.fields.verification_token_env,
})
export type ChannelLockEntry = typeof ChannelEntry.Type

const LockEntry = Schema.Union([ResourceEntry, ChannelEntry])
export type LockEntry = typeof LockEntry.Type

const resourceOwners = <Entry>(identityOf: (entry: Entry) => string) =>
	Schema.makeFilter((resources: Readonly<Record<string, Entry>>) => {
		const owners = new Map<string, string>()
		for (const path of Object.keys(resources).sort()) {
			const validKey = validateResourceKey(path)
			if (validKey !== true) {
				return validKey
			}
			const entry = resources[path]
			if (entry === undefined) {
				continue
			}
			const identity = identityOf(entry)
			const previous = owners.get(identity)
			if (previous !== undefined) {
				return `${identity} is owned by both ${previous} and ${path}.`
			}
			owners.set(identity, path)
		}
		return true
	})

const settledResources = Schema.Record(Schema.String, LockEntry).check(
	resourceOwners((entry: LockEntry) => `${entry.kind} ${entry.id}`),
)

const pendingIdentity = {
	key: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u)),
	hash: fingerprint,
}
const PinnedAgentDependency = Schema.Struct({ id: ResourceId, version: PositiveInt })
const validDependencyPaths = Schema.makeFilter(
	(entries: Readonly<Record<string, string | typeof PinnedAgentDependency.Type>>) =>
		Object.keys(entries).every((path) => validateResourceKey(path) === true),
)
const PendingCreate = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("channel"),
		...pendingIdentity,
		credential_key: pendingIdentity.key,
		vault: Schema.optionalKey(
			Schema.Struct({
				id: VaultId,
				credential: Schema.optionalKey(
					Schema.Struct({ action: Schema.Literals(["attach", "discard"]), id: CredentialId }),
				),
			}),
		),
		agent_id: AgentId,
		environment_id: EnvironmentId,
		agent_updates: ChannelDefinition.fields.agent_updates,
		replacing: Schema.optionalKey(InboundChannelId),
		remote_hash: Schema.optionalKey(fingerprint),
	}),
	Schema.Struct({
		kind: Schema.Literals(["environment", "memory_store", "vault"]),
		...pendingIdentity,
	}),
	Schema.Struct({
		kind: Schema.Literals(["webhook", "budget"]),
		...pendingIdentity,
		dependencies: Schema.Struct({
			attachments: Schema.optionalKey(
				Schema.Record(Schema.String, ResourceId).check(validDependencyPaths),
			),
		}),
	}),
	Schema.Struct({
		kind: Schema.Literal("agent"),
		...pendingIdentity,
		dependencies: Schema.optionalKey(
			Schema.Struct({
				subagents: Schema.Record(Schema.String, PinnedAgentDependency).check(validDependencyPaths),
				attachments: Schema.optionalKey(
					Schema.Record(Schema.String, ResourceId).check(validDependencyPaths),
				),
			}),
		),
	}),
	Schema.Struct({
		kind: Schema.Literal("automation"),
		...pendingIdentity,
		dependencies: Schema.Struct({
			agent: Schema.optionalKey(
				Schema.Union([
					Schema.Struct({
						...PinnedAgentDependency.fields,
						path: Schema.optionalKey(resourceKey),
					}),
					Schema.Struct({
						id: ResourceId,
						profile: AgentProfileName,
						path: Schema.optionalKey(resourceKey),
					}),
				]),
			),
			environment_id: Schema.optionalKey(
				Schema.Struct({ id: ResourceId, path: Schema.optionalKey(resourceKey) }),
			),
			attachments: Schema.optionalKey(
				Schema.Record(Schema.String, ResourceId).check(validDependencyPaths),
			),
			node_agents: Schema.optionalKey(
				Schema.Record(Schema.String, PinnedAgentDependency).check(validDependencyPaths),
			),
		}),
	}),
])
export type PendingCreate = typeof PendingCreate.Type

const pendingCreates = Schema.Record(Schema.String, PendingCreate).check(
	resourceOwners((entry: PendingCreate) => `${entry.kind} create request ${entry.key}`),
	resourceOwners((entry: PendingCreate) =>
		entry.kind === "channel"
			? `credential create request ${entry.credential_key}`
			: `${entry.kind} create request ${entry.key}`,
	),
)

const hasChannels = (
	resources: Readonly<Record<string, LockEntry>>,
	pending?: Readonly<Record<string, PendingCreate>>,
) =>
	Object.values(resources).some(({ kind }) => kind === "channel") ||
	Object.values(pending ?? {}).some(({ kind }) => kind === "channel")

export const ProjectLockfile = Schema.String.check(
	Schema.makeFilter((raw) => {
		try {
			return duplicateJsonMember(raw) ?? true
		} catch (error) {
			if (error instanceof RangeError) {
				return "The project lock exceeds JSON parser limits."
			}
			throw error
		}
	}),
).pipe(
	Schema.decodeTo(
		Schema.fromJsonString(
			Schema.Struct({
				// A CLI that predates workspace binding must refuse a bound lock.
				version: Schema.Literals([1, 2, 3]),
				workspace_id: Schema.optionalKey(WorkspaceId),
				base_url: Schema.String,
				resources: settledResources,
				pending_creates: Schema.optionalKey(pendingCreates),
			}).check(
				Schema.makeFilter(
					({ version, workspace_id }) =>
						(version === 3) === (workspace_id !== undefined) ||
						"Only a version 3 project lock can name a workspace, and it must name one.",
				),
				Schema.makeFilter(
					({ version, resources, pending_creates }) =>
						version !== 1 ||
						!hasChannels(resources, pending_creates) ||
						"A version 1 project lock cannot record channels.",
				),
			),
		),
	),
)
export type ProjectLockfile = typeof ProjectLockfile.Type

const sorted = <A>(entries: Readonly<Record<string, A>>) =>
	Object.fromEntries(
		Object.keys(entries)
			.sort()
			.map((key) => [key, entries[key]]),
	)

export const formatProjectLockfile = (state: ProjectLockfile): string => {
	const { workspace_id, pending_creates, resources, base_url } = state
	const body = {
		version: workspace_id !== undefined ? 3 : hasChannels(resources, pending_creates) ? 2 : 1,
		workspace_id,
		base_url,
		resources: sorted(resources),
		...(pending_creates === undefined || Object.keys(pending_creates).length === 0
			? {}
			: { pending_creates: sorted(pending_creates) }),
	}
	return `${JSON.stringify(body, null, 2)}\n`
}
