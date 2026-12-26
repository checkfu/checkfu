import { settledVersion, unpinnedVersion } from "./UnpinnedVersion.ts"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { refuseInput } from "../ResourceInputError.ts"
import {
	decodeMachineCredentials,
	encodeMachineCredentials,
	sessionToolConfiguration,
	ARTIFACT_MOUNT_ROOT,
	FileMountPath,
	SessionResources,
	artifactMountPath,
	fileMountPath,
	memoryMountPath,
	skillMountPath,
} from "@checkfu/domain/Session"
import type { SessionId, SessionResource } from "@checkfu/domain/Session"
import { resolveMachineCredentials } from "../Workspace/MachineCredentials.ts"
import type {
	MachineCredentialPlace,
	RequestedMachineCredential,
} from "../Workspace/MachineCredentials.ts"
import { environmentVariableBinding } from "@checkfu/sdk/CredentialRepresentation"
import { allowedHostsOf } from "../Workspace/MachineEgress.ts"
import { credentialBinding } from "@checkfu/sdk/CredentialTarget"
import type { ResourceInputError } from "../ResourceInputError.ts"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type {
	AgentMemoryStores,
	AutomationSessionInputs,
	SessionRemovedResource,
} from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AgentId, decodeAgentMemoryStores, decodeAgentSkills } from "@checkfu/domain/Agent"
import type { AgentSkills, AgentVersionSnapshot } from "@checkfu/domain/Agent"
import {
	agentNotesInstructions,
	makeAgentDefaultMemoryStore,
} from "../Memory/AgentDefaultMemoryStore.ts"
import type { AutomationId } from "@checkfu/domain/Automation"
import {
	decodeSessionInputs,
	SessionInputs,
	SessionInputsRefused,
	SessionInputsUnavailable,
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	ENVIRONMENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE_MESSAGE,
	RESOURCE_UNAVAILABLE,
} from "@checkfu/domain/Automation"
import { ArtifactId } from "@checkfu/domain/Artifact"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { browserNetworkingProblem } from "@checkfu/pi/session-protocol"
import {
	NO_MCP_SERVER_CREDENTIALS,
	decodeMcpServerCredentials,
	encodeMcpServerCredentials,
	mcpHostAllowed,
	openApiServers,
	resolveMcpServerCredentials,
} from "@checkfu/domain/Mcp"
import type { AgentTool, CredentialRequest, McpServer } from "@checkfu/domain/Mcp"
import { MemoryStoreId } from "@checkfu/domain/Memory"
import { decodeCredentialAuth, decodeStoredCredentialAuth } from "@checkfu/domain/Vault"
import { ConnectionExecutor } from "../Connection/CredentialCustody.ts"
import { vaultCredentialClaims } from "../Connection/VaultCredentialClaims.ts"
import { CallerReadsVaults } from "../Connection/VaultReader.ts"
import { makeWorkspaceCredentialReader } from "../Connection/WorkspaceCredentials.ts"
import { ProducingRun } from "../ResourceEvents.ts"
import { SessionRunner } from "./SessionRunner.ts"
import { TenantClient, keepUsableFile } from "../Tenant/TenantClient.ts"
import type { WorkspaceModelUnset } from "../Workspaces/WorkspaceModels.ts"
import {
	parseTenantEnvironmentConfig,
	tenantAgentHeadToVersionSnapshot,
	tenantAgentVersionToSnapshot,
} from "../Tenant/TenantResourceHelpers.ts"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { CreateSessionResource } from "@checkfu/sdk/Api"
import { makeArtifactInputs } from "../Artifacts/ArtifactInputs.ts"
import { idempotentId } from "../ResourceIds.ts"

/** Whether a run only needs the mounts inherited from its agent. */
export const isDefaultSessionInputs = (inputs: AutomationSessionInputs) =>
	inputs.resources.length === 0 &&
	inputs.vault_ids.length === 0 &&
	inputs.mcp_server_credentials.length === 0 &&
	inputs.machine_credentials.length === 0 &&
	inputs.custom_tools === "refuse" &&
	inputs.approvals === "refuse"

const isFileMountPath = Schema.is(FileMountPath)
const decodeResources = Schema.decodeUnknownEffect(SessionResources)

/** Last path segment of a validated repository URL. */
export const repositoryName = (url: string): string => url.slice(url.lastIndexOf("/") + 1)

const SELF_HOSTED_MACHINE_CREDENTIALS =
	"Machine credentials are not available on self_hosted environments yet: their secret values stay inside Checkfu."

// A repository's token works on self_hosted: git reaches GitHub through Checkfu's runner relay.
const selfHostedProblem = (payload: { readonly machine_credentials?: ReadonlyArray<unknown> }) =>
	(payload.machine_credentials ?? []).length > 0 ? SELF_HOSTED_MACHINE_CREDENTIALS : undefined

type MemoryStoreMountRequest = Extract<CreateSessionResource, { readonly type: "memory_store" }>

/** What every session of an agent mounts: its skills and its memory stores, each unless the session mounts the same one itself. */
export type AgentMounts = {
	readonly skills: AgentSkills
	readonly memory: ReadonlyArray<MemoryStoreMountRequest>
}

const NO_AGENT_MOUNTS: AgentMounts = { skills: [], memory: [] }

/** The agent's mounts the session does not mount itself. */
const unmountedAgentMounts = (
	resources: ReadonlyArray<CreateSessionResource | SessionResource>,
	{ skills, memory }: AgentMounts,
): ReadonlyArray<CreateSessionResource> => {
	const chosenSkills = new Set(
		resources.flatMap((resource) => (resource.type === "skill" ? [resource.artifact_id] : [])),
	)
	const chosenStores = new Set(
		resources.flatMap((resource) =>
			resource.type === "memory_store" ? [resource.memory_store_id] : [],
		),
	)
	return [
		...skills.filter((skill) => !chosenSkills.has(skill.artifact_id)),
		...memory.filter((store) => !chosenStores.has(store.memory_store_id)),
	]
}

/** Explicit session mounts take precedence over matching agent defaults. */
export const withAgentMounts = (
	resources: ReadonlyArray<CreateSessionResource>,
	mounts: AgentMounts,
): ReadonlyArray<CreateSessionResource> => [
	...resources,
	...unmountedAgentMounts(resources, mounts),
]

/** What a mount of a skill or a memory store mounts; null for the other resources, which no agent brings. */
const mountedId = (resource: CreateSessionResource | SessionResource): string | null =>
	resource.type === "skill"
		? resource.artifact_id
		: resource.type === "memory_store"
			? resource.memory_store_id
			: null

/** Whether a session has the mount because its agent version lists it: the same skill version, or the same store with the same access and instructions. */
const isAgentMount = (resource: SessionResource, { skills, memory }: AgentMounts): boolean =>
	resource.type === "skill"
		? skills.some(
				(skill) => skill.artifact_id === resource.artifact_id && skill.version === resource.version,
			)
		: resource.type === "memory_store" &&
			memory.some(
				(store) =>
					store.memory_store_id === resource.memory_store_id &&
					(store.access ?? "read_write") === resource.access &&
					(store.instructions ?? null) === resource.instructions,
			)

/** What the caller reads about a mount that left; the other resources are the session's own and never leave. */
const removedMount = (resource: SessionResource): ReadonlyArray<SessionRemovedResource> => {
	switch (resource.type) {
		case "skill": {
			const { type, id, artifact_id, version, name } = resource
			return [{ type, id, artifact_id, version, name }]
		}
		case "memory_store": {
			const { type, id, memory_store_id, access, name } = resource
			return [{ type, id, memory_store_id, access, name }]
		}
		default:
			return []
	}
}

const MAX_NAMED_MATCHES = 10
const SIGN_IN_STATE_WAIT = "3 seconds"

/** Resolves resources and credentials in the session workspace. */
export const makeSessionInputs = Effect.gen(function* () {
	const { artifactVersion, inspectSkill } = yield* makeArtifactInputs
	const digest = yield* Digest.Digest
	const tenants = yield* TenantClient
	const readWorkspaceCredential = yield* makeWorkspaceCredentialReader
	const connections = Option.getOrUndefined(yield* Effect.serviceOption(ConnectionExecutor))
	const agentDefaultMemoryStore = yield* makeAgentDefaultMemoryStore

	// The agent's memory stores as mounts; its default store is made here the first time, and left out once someone archived or deleted it.
	const agentMemoryMounts = (
		agentId: AgentId,
		agentName: string,
		stores: AgentMemoryStores,
		workspaceId: WorkspaceId,
	) =>
		Effect.map(
			Effect.forEach(stores, (store) =>
				store.type === "memory_store"
					? Effect.succeed<ReadonlyArray<MemoryStoreMountRequest>>([
							{
								type: "memory_store",
								memory_store_id: store.memory_store_id,
								...(store.access === undefined ? {} : { access: store.access }),
								...(store.instructions === undefined ? {} : { instructions: store.instructions }),
							},
						])
					: Effect.map(
							agentDefaultMemoryStore(agentId, agentName, workspaceId),
							(id): ReadonlyArray<MemoryStoreMountRequest> =>
								id === null
									? []
									: [
											{
												type: "memory_store",
												memory_store_id: id,
												access: store.access ?? "read_write",
												instructions: agentNotesInstructions,
											},
										],
						),
			),
			(mounts) => mounts.flat(),
		)

	const placeOf = (credentialId: string, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const credential = yield* readWorkspaceCredential(workspaceId, credentialId)
			if (credential === null) {
				return { vault_id: null, match: "exact" as const, targets: null }
			}
			const auth = Option.getOrNull(decodeCredentialAuth(credential.auth))
			if (auth === null) {
				return yield* refuseInput("unavailable", "The credential authorization could not be read.")
			}
			const binding = credentialBinding(auth)
			return { vault_id: credential.vault_id, match: binding.match, targets: binding.targets }
		})

	const variablesIn = (vaultId: string, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const vault = yield* tenant.getVault(vaultId)
			if (vault === null || vault.status !== "active" || vault.workspace_id !== workspaceId) {
				return []
			}
			const activeCreds = yield* tenant.listActiveCredentialsInVault(vaultId)
			const found: Array<{
				readonly asked: RequestedMachineCredential
				readonly place: MachineCredentialPlace
			}> = []
			for (const credential of activeCreds) {
				if (credential.workspace_id !== workspaceId) {
					continue
				}
				const kind = Option.getOrNull(decodeStoredCredentialAuth(credential.auth_json))
				if (kind?.type === "environment_variable") {
					found.push({
						asked: { credential_id: credential.id, env: kind.name, implied: true },
						place: {
							vault_id: vaultId,
							match: "prefix",
							targets: environmentVariableBinding(kind).scope.targets,
						},
					})
				}
			}
			return found
		})

	const needsSignIn = (vaultId: string, credentialId: string, authJson: string) => {
		const type = Option.getOrUndefined(decodeStoredCredentialAuth(authJson))?.type
		return connections?.oauthStatus === undefined || (type !== "mcp_oauth" && type !== "api_oauth")
			? Effect.succeed(false)
			: connections.oauthStatus(vaultId, credentialId).pipe(
					Effect.timeoutOption(SIGN_IN_STATE_WAIT),
					Effect.map((status) => Option.isSome(status) && status.value.state === "reconnect"),
					Effect.catchTag("ConnectionCallFailed", () => Effect.succeed(false)),
				)
	}

	// Every caller reads the ids; the name and the state of the sign-in need the scope that reads a vault.
	const describeMatches = Effect.fnUntraced(function* (
		matches: ReadonlyArray<{ readonly credential_id: string; readonly vault_id: string }>,
		workspaceId: WorkspaceId,
	) {
		const shown = matches.slice(0, MAX_NAMED_MATCHES)
		const readsVaults = yield* CallerReadsVaults
		const found = yield* Effect.forEach(
			shown,
			({ credential_id, vault_id }) =>
				Effect.gen(function* () {
					const credential = readsVaults
						? yield* readWorkspaceCredential(workspaceId, credential_id, vault_id)
						: null
					if (credential === null) {
						return { text: credential_id, ended: false }
					}
					const ended = yield* needsSignIn(vault_id, credential_id, credential.auth)
					const notes = [
						...(credential.display_name ? [JSON.stringify(credential.display_name)] : []),
						...(ended ? ["needs a new sign-in"] : []),
					]
					return {
						text: notes.length === 0 ? credential_id : `${credential_id} (${notes.join(", ")})`,
						ended,
					}
				}),
			{ concurrency: 5 },
		)
		const more = matches.length - shown.length
		const list = found.map(({ text }) => text).join(", ") + (more > 0 ? ` and ${more} more` : "")
		const archive =
			matches.length === 2 && found.filter(({ ended }) => ended).length === 1
				? "Archive the one that needs a new sign-in"
				: "Archive the ones that are no longer used"
		return `${list}. ${archive}, or name one in mcp_server_credentials.`
	})

	const mcpCredentialsFor = (request: {
		readonly servers: ReadonlyArray<McpServer>
		readonly tools: ReadonlyArray<AgentTool>
		readonly environment_id: EnvironmentId
		readonly vault_ids: ReadonlyArray<string> | undefined
		readonly explicit: ReadonlyArray<{
			readonly mcp_server_name: string
			readonly credential_id: string
		}>
		readonly workspace_id?: WorkspaceId
	}) =>
		Effect.gen(function* () {
			const workspaceId = request.workspace_id ?? DEFAULT_WORKSPACE_ID
			const { servers } = request
			const envRecord = yield* tenants
				.forTenant(workspaceId)
				.getEnvironmentV2(request.environment_id)
			const environmentConfig = parseTenantEnvironmentConfig(envRecord)
			const networking = environmentConfig?.networking
			if (request.tools.some((tool) => tool.type === "browser_toolset")) {
				if (environmentConfig?.browser === undefined) {
					return yield* refuseInput(
						"invalid",
						'The agent has a browser_toolset, but the session\'s environment has no browser. Set config.browser to { "type": "cloud" } or use a self-hosted CDP browser, or remove the browser_toolset.',
					)
				}
				const browserProblem = browserNetworkingProblem(environmentConfig.browser, networking)
				if (browserProblem !== undefined) {
					return yield* refuseInput("invalid", browserProblem)
				}
			}
			const apis = openApiServers(request.tools)
			for (const server of [...servers, ...apis]) {
				const { host } = new URL(server.url)
				if (!mcpHostAllowed(networking, host)) {
					return yield* refuseInput(
						"invalid",
						`${apis.includes(server) ? "openapi_toolset" : "MCP server"} "${server.name}" (${host}) is not allowed by the environment's network rules.`,
						{ code: ERROR_CODES.mcpServerBlocked },
					)
				}
			}
			const tenant = tenants.forTenant(workspaceId)
			const urls = [...new Set(servers.map((server) => server.url))]
			const claimed: Array<CredentialRequest["vaults"][number]> = []
			for (const vaultId of new Set(request.vault_ids)) {
				const held = yield* vaultCredentialClaims(
					tenant,
					workspaceId,
					vaultId,
					urls,
					apis.length > 0,
				)
				if (held === null) {
					return yield* refuseInput("invalid", `Vault ${vaultId} is not an active vault.`)
				}
				claimed.push(held)
			}
			const explicit = yield* Effect.forEach(request.explicit, (pair) =>
				Effect.map(placeOf(pair.credential_id, workspaceId), (place) => ({ ...pair, ...place })),
			)
			const resolved = resolveMcpServerCredentials({ servers, apis, explicit, vaults: claimed })
			if (Result.isFailure(resolved)) {
				const refused = resolved.failure
				const { kind, message } = refused
				if (kind === "invalid_credential") {
					return yield* refuseInput("invalid", message, {
						code: ERROR_CODES.mcpServerCredentialInvalid,
					})
				}
				if (refused.kind === "ambiguous_credentials") {
					return yield* refuseInput(
						"invalid",
						`${message}: ${yield* describeMatches(refused.matches, workspaceId)}`,
						{ code: ERROR_CODES.mcpServerCredentialsAmbiguous },
					)
				}
				return yield* refuseInput("invalid", message)
			}
			const text = encodeMcpServerCredentials(resolved.success)
			if (text === undefined) {
				return yield* refuseInput("invalid", "The session's MCP server credentials are too long.")
			}
			return text
		})

	const credentialsFor = <E = never, R = never>(
		agentId: AgentId,
		agentVersion: number | null,
		environmentId: EnvironmentId,
		payload: {
			readonly traffic?: { readonly id: string; readonly actor: string | undefined }
			readonly vault_ids?: ReadonlyArray<string>
			readonly mcp_server_credentials?: ReadonlyArray<{
				readonly mcp_server_name: string
				readonly credential_id: string
			}>
			readonly machine_credentials?: ReadonlyArray<{
				readonly credential_id: string
				readonly env?: string | undefined
			}>
			readonly resources?: ReadonlyArray<{ readonly type: string }>
		},
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		configure?: (
			version: number,
			agent: AgentVersionSnapshot | undefined,
		) => Effect.Effect<
			{
				readonly mcp_servers?: ReadonlyArray<McpServer>
				readonly tools?: ReadonlyArray<AgentTool>
			},
			E,
			R
		>,
	) =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const head = yield* tenant.getAgentV2(agentId)
			if (head === null || head.workspace_id !== workspaceId) {
				return yield* refuseInput("missing", `Agent ${agentId} not found.`, {
					resource_id: agentId,
				})
			}
			if (head.status === "archived") {
				return yield* refuseInput("archived", `Agent ${agentId} is archived.`, {
					resource_id: agentId,
				})
			}
			const environment = yield* tenant.getEnvironmentV2(environmentId)
			if (
				environment === null ||
				environment.status === "deleted" ||
				environment.workspace_id !== workspaceId
			) {
				return yield* refuseInput("missing", `Environment ${environmentId} not found.`, {
					resource_id: environmentId,
				})
			}
			if (environment.status === "archived") {
				return yield* refuseInput("archived", `Environment ${environmentId} is archived.`, {
					resource_id: environmentId,
				})
			}
			const { version: pinned, experimentId } =
				agentVersion === null
					? yield* unpinnedVersion(digest, head, payload.traffic)
					: { version: agentVersion, experimentId: undefined }
			if (pinned < 1 || pinned > head.version) {
				return yield* refuseInput("missing", `Agent ${agentId} has no version ${pinned}.`)
			}
			const envConfig = parseTenantEnvironmentConfig(environment)
			const selfHosted = envConfig?.type === "self_hosted"
			const problem = selfHosted ? selfHostedProblem(payload) : undefined
			if (problem !== undefined) {
				return yield* refuseInput("invalid", problem)
			}
			const versionRecord =
				pinned === head.version ? null : yield* tenant.getAgentVersionV2(agentId, pinned)
			const version: AgentVersionSnapshot | null =
				pinned === head.version
					? tenantAgentHeadToVersionSnapshot(head)
					: versionRecord === null
						? null
						: tenantAgentVersionToSnapshot(versionRecord)
			if (version === null) {
				return yield* refuseInput("missing", `Agent ${agentId} version ${pinned} not found.`)
			}
			const agent = version
			const overrides = configure === undefined ? undefined : yield* configure(pinned, agent)
			const configured = sessionToolConfiguration(version, overrides)
			const text = yield* mcpCredentialsFor({
				servers: configured.mcp_servers,
				tools: configured.tools,
				environment_id: environmentId,
				vault_ids: payload.vault_ids,
				explicit: payload.mcp_server_credentials ?? [],
				workspace_id: workspaceId,
			})
			const requested = payload.machine_credentials ?? []
			const implied = (yield* Effect.forEach(new Set(payload.vault_ids), (vaultId) =>
				variablesIn(vaultId, workspaceId),
			)).flat()
			const memory = yield* agentMemoryMounts(
				agentId,
				version.name,
				version.memory_stores ?? [],
				workspaceId,
			)
			if (requested.length === 0 && implied.length === 0) {
				return {
					agent_version: pinned,
					experimentId,
					agent,
					text,
					machine: undefined,
					skills: version.skills,
					memory,
					overrides,
				}
			}
			if (selfHosted) {
				return yield* refuseInput("invalid", SELF_HOSTED_MACHINE_CREDENTIALS)
			}
			const places = [
				...(yield* Effect.forEach(requested, (asked) => placeOf(asked.credential_id, workspaceId))),
				...implied.map((entry) => entry.place),
			]
			const machine = resolveMachineCredentials({
				requested: [...requested, ...implied.map((entry) => entry.asked)],
				vaultIds: payload.vault_ids ?? [],
				places,
				allowedHosts: allowedHostsOf(envConfig),
			})
			if (Result.isFailure(machine)) {
				return yield* refuseInput("invalid", machine.failure, {
					code: ERROR_CODES.machineCredentialInvalid,
				})
			}
			const machineText = encodeMachineCredentials(machine.success)
			if (machineText === undefined) {
				return yield* refuseInput("invalid", "The session's machine credentials are too long.")
			}
			return {
				agent_version: pinned,
				experimentId,
				agent,
				text,
				machine: machineText,
				skills: version.skills,
				memory,
				overrides,
			}
		})

	const resolveResource = Effect.fn(function* (
		resource: CreateSessionResource,
		purpose?: "automation-create",
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
	) {
		if (resource.type === "github_repository") {
			return {
				type: resource.type,
				url: resource.url,
				mount_path: resource.mount_path ?? `/workspace/${repositoryName(resource.url)}`,
				checkout: resource.checkout ?? null,
				access: resource.access ?? "read_write",
				...(resource.depth === undefined ? {} : { depth: resource.depth }),
				...(resource.sparse_paths === undefined ? {} : { sparse_paths: resource.sparse_paths }),
				...(resource.authorization_token === undefined ? {} : { requires_token: true as const }),
			}
		}
		if (resource.type === "artifact") {
			if (resource.access === "read_write" && resource.version !== undefined) {
				return yield* refuseInput(
					"invalid",
					`Artifact ${resource.artifact_id} is mounted read_write, which starts from its current version. Leave out version, or mount it read_only.`,
				)
			}
			const pinned = yield* artifactVersion(
				{
					...resource,
					artifact_id: ArtifactId.make(resource.artifact_id),
				},
				workspaceId,
			)
			return {
				...pinned,
				type: resource.type,
				mount_path:
					resource.mount_path === undefined
						? artifactMountPath(pinned.name, pinned.artifact_id)
						: `${ARTIFACT_MOUNT_ROOT}/${resource.mount_path}`,
				...(resource.access === "read_write" ? { access: resource.access } : {}),
			}
		}
		if (resource.type === "file") {
			const file = yield* keepUsableFile(
				tenants.forTenant(workspaceId),
				workspaceId,
				resource.file_id,
			)
			if (file === null) {
				return yield* refuseInput("missing", `File ${resource.file_id} not found.`, {
					resource_id: resource.file_id,
				})
			}
			const path = relativeFileMountPath(resource.file_id, resource.mount_path)
			const mount_path = fileMountPath(path ?? file.filename)
			if (!isFileMountPath(mount_path)) {
				return yield* refuseInput(
					"invalid",
					`File ${resource.file_id} cannot be placed at ${mount_path}.`,
				)
			}
			return {
				type: resource.type,
				file_id: resource.file_id,
				size: file.size,
				sha256: file.sha256,
				mount_path,
			}
		}
		if (resource.type === "skill") {
			const pinned = yield* artifactVersion(
				{
					...resource,
					artifact_id: ArtifactId.make(resource.artifact_id),
				},
				workspaceId,
			)
			const reading = yield* inspectSkill(pinned)
			if (!reading.ok) {
				return yield* refuseInput(
					"invalid",
					`Artifact ${pinned.artifact_id} is not a skill: ${reading.message}.`,
				)
			}
			const { name, description } = reading
			return {
				...pinned,
				type: resource.type,
				name,
				description,
				mount_path: skillMountPath(name),
			}
		}
		const storeId = MemoryStoreId.make(resource.memory_store_id)
		const store = yield* tenants.forTenant(workspaceId).getMemoryStoreV2(storeId)
		if (store === null || store.status === "deleted" || store.workspace_id !== workspaceId) {
			return yield* refuseInput("missing", `Memory store ${storeId} not found.`, {
				resource_id: storeId,
			})
		}
		if (store.status !== "active") {
			return yield* refuseInput(
				"archived",
				`Memory store ${storeId} is archived. Remove it from resources, or from the agent's memory_stores if the agent names it.`,
				{
					code:
						purpose === "automation-create"
							? ERROR_CODES.automationMemoryStoreArchived
							: ERROR_CODES.resourceArchived,
					resource_id: storeId,
				},
			)
		}
		return {
			type: resource.type,
			memory_store_id: storeId,
			access: resource.access ?? "read_write",
			instructions: resource.instructions ?? null,
			name: store.name,
			description: store.description,
			mount_path: memoryMountPath(store.name, storeId),
		}
	})

	const resolve = (
		ownerId: SessionId | AutomationId,
		agentId: AgentId,
		agentVersion: number | null,
		environmentId: EnvironmentId,
		inputs: AutomationSessionInputs,
		purpose?: "automation-create",
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
	) =>
		Effect.gen(function* () {
			const given = yield* credentialsFor(agentId, agentVersion, environmentId, inputs, workspaceId)
			return {
				mcp_server_credentials: given.text,
				...(given.machine === undefined ? {} : { machine_credentials: given.machine }),
				resources: yield* placeResources(
					ownerId,
					withAgentMounts(inputs.resources, given),
					purpose,
					workspaceId,
				),
			}
		})

	const placeResources = (
		ownerId: SessionId | AutomationId,
		requested: ReadonlyArray<CreateSessionResource>,
		purpose: "automation-create" | undefined,
		workspaceId: WorkspaceId,
	) =>
		Effect.gen(function* () {
			const resources = yield* Effect.forEach(requested, (resource) =>
				resolveResource(resource, purpose, workspaceId),
			)
			const placed = yield* Effect.forEach(resources, (resource, index) =>
				Effect.map(idempotentId(digest, "sesrsc", ["automation", ownerId, index]), (id) => ({
					id,
					...resource,
				})),
			)
			return yield* decodeResources(placed).pipe(
				Effect.catchTag("SchemaError", (error) =>
					refuseInput("invalid", requestSchemaMessage(error)),
				),
			)
		})

	// The Agent's pinned Skills and memory stores, mounted in a Session that an Automation opens with no inputs of its own.
	const agentMountResources = (
		ownerId: SessionId | AutomationId,
		agentId: AgentId,
		agentVersion: number | null,
		workspaceId: WorkspaceId,
	) =>
		Effect.flatMap(pinnedMounts(agentId, agentVersion, workspaceId), (mounts) =>
			placeResources(ownerId, withAgentMounts([], mounts), undefined, workspaceId),
		)

	const pinnedMounts = (
		agentId: AgentId,
		agentVersion: number | null,
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
	) =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const head = yield* tenant.getAgentV2(agentId)
			if (head === null) {
				return NO_AGENT_MOUNTS
			}
			const pinned = agentVersion ?? settledVersion(head)
			const version =
				pinned === head.version ? head : yield* tenant.getAgentVersionV2(agentId, pinned)
			if (version === null) {
				return NO_AGENT_MOUNTS
			}
			return {
				skills: decodeAgentSkills(version.skills),
				memory: yield* agentMemoryMounts(
					agentId,
					version.name,
					decodeAgentMemoryStores(version.memory_stores),
					workspaceId,
				),
			}
		})

	/** The session's resources with the mounts of one version of its agent swapped for another's, and the ones that left. */
	const resourcesAfterMove = (
		session: {
			readonly id: SessionId
			readonly agent_id: AgentId
			readonly agent_version: number
			readonly resources: ReadonlyArray<SessionResource>
		},
		version: number,
		workspaceId: WorkspaceId,
	) =>
		Effect.gen(function* () {
			const [before, after] = yield* Effect.all([
				pinnedMounts(session.agent_id, session.agent_version, workspaceId),
				pinnedMounts(session.agent_id, version, workspaceId),
			])
			const own = session.resources.filter((resource) => !isAgentMount(resource, before))
			const ids = new Map(session.resources.map((resource) => [mountedId(resource), resource.id]))
			const mounted = yield* Effect.forEach(unmountedAgentMounts(own, after), (request) =>
				Effect.gen(function* () {
					const mountId = mountedId(request)
					const resource = yield* resolveResource(request, undefined, workspaceId)
					return {
						id:
							ids.get(mountId) ??
							(yield* idempotentId(digest, "sesrsc", ["agent-mount", session.id, mountId])),
						...resource,
					}
				}),
			)
			const resources = yield* decodeResources([...own, ...mounted]).pipe(
				Effect.catchTag("SchemaError", (error) =>
					refuseInput("invalid", requestSchemaMessage(error)),
				),
			)
			const kept = new Set(resources.map(({ id }) => id))
			return {
				resources,
				removed: session.resources.flatMap((resource) =>
					kept.has(resource.id) ? [] : removedMount(resource),
				),
			}
		})

	return {
		credentialsFor,
		mcpCredentialsFor,
		agentMountResources,
		resourcesAfterMove,
		requestedResource: (
			resource: CreateSessionResource,
			workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		) => resolveResource(resource, undefined, workspaceId),
		resolve,
	}
})

const refusal = (error_type: string, message: string, unrecoverable = true) =>
	Effect.fail(SessionInputsRefused.make({ error_type, message, unrecoverable }))

const refusalOf = (
	error: SessionInputsRefused | ResourceInputError | WorkspaceModelUnset,
): Effect.Effect<never, SessionInputsRefused | SessionInputsUnavailable> => {
	if (Predicate.isTagged(error, "SessionInputsRefused")) {
		return Effect.fail(error)
	}
	if (Predicate.isTagged(error, "WorkspaceModelUnset")) {
		return refusal(RESOURCE_UNAVAILABLE, error.message)
	}
	if (error.retryable) {
		return Effect.fail(SessionInputsUnavailable.make({}))
	}
	return refusal(error.details.code ?? RESOURCE_UNAVAILABLE, error.message)
}

/** Opens automation sessions and distinguishes invalid inputs from temporary failures. */
export const SessionInputsLive = SessionInputs.toLayer(
	Effect.gen(function* () {
		const inputs = yield* makeSessionInputs
		const runner = yield* SessionRunner
		const tenants = yield* TenantClient
		return {
			open: (args) =>
				Effect.gen(function* () {
					const asked = Option.getOrUndefined(decodeSessionInputs(args.inputs))
					if (asked === undefined) {
						return yield* refusal(
							RESOURCE_UNAVAILABLE,
							"The automation's stored session inputs cannot be read.",
						)
					}
					const workspaceId = WorkspaceId.make(args.workspace_id ?? DEFAULT_WORKSPACE_ID)
					const existing = yield* runner.getSession(args.session_id, workspaceId)
					if (existing !== null) {
						return
					}
					// Default inputs carry no credentials to check: the Session gets the Agent's Skills and memory stores.
					const given = isDefaultSessionInputs(asked)
						? {
								mcp_server_credentials: "",
								resources: yield* inputs.agentMountResources(
									args.session_id,
									AgentId.make(args.agent_id),
									args.agent_version,
									workspaceId,
								),
							}
						: yield* inputs.resolve(
								args.session_id,
								AgentId.make(args.agent_id),
								args.agent_version,
								EnvironmentId.make(args.environment_id),
								asked,
								undefined,
								workspaceId,
							)
					const tenant = tenants.forTenant(workspaceId)
					const agentHead = yield* tenant.getAgentV2(args.agent_id)
					if (agentHead === null) {
						return yield* refusal(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE)
					}
					const resolvedAgentVersion = args.agent_version ?? settledVersion(agentHead)
					const agentRecord = yield* tenant.getAgentVersionV2(args.agent_id, resolvedAgentVersion)
					const env = yield* tenant.getEnvironmentV2(args.environment_id)
					if (env === null || env.status !== "active") {
						return yield* refusal(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE)
					}
					yield* runner.openSession({
						session_id: args.session_id,
						workspace_id: workspaceId,
						agent_id: args.agent_id,
						agent_version: resolvedAgentVersion,
						environment_id: args.environment_id,
						harness: agentRecord?.harness ?? agentHead.harness,
						model: agentRecord?.model_id ?? agentHead.model_id,
						agent_default_model_spend_limit_micro_usd: (agentRecord ?? agentHead)
							.default_model_spend_limit_micro_usd,
						...(args.model_spend_limit_micro_usd === undefined
							? {}
							: { model_spend_limit_micro_usd: args.model_spend_limit_micro_usd }),
						...(args.budget_run_id === undefined ? {} : { budget_run_id: args.budget_run_id }),
						...(args.ends_run_id === undefined ? {} : { ends_run_id: args.ends_run_id }),
						title: args.title,
						metadata_json: "{}",
						resources: given.resources,
						mcp_server_credentials: decodeMcpServerCredentials(
							given.mcp_server_credentials || NO_MCP_SERVER_CREDENTIALS,
						),
						machine_credentials:
							"machine_credentials" in given && given.machine_credentials !== undefined
								? decodeMachineCredentials(given.machine_credentials)
								: [],
						vault_ids: [...new Set(asked.vault_ids)],
						...(args.automation_run === undefined
							? {}
							: {
									automation_run: {
										automation_id: args.automation_run.automation_id,
										run_id: args.automation_run.run_id,
										...(args.automation_run.branch_id === undefined
											? {}
											: { branch_id: args.automation_run.branch_id }),
										node: args.automation_run.node,
									},
								}),
					})
				}).pipe(
					Effect.catch(refusalOf),
					Effect.provideService(ProducingRun, args.automation_run),
					// A run's stored failure is read by people who may not read vaults, whoever started the run.
					Effect.provideService(CallerReadsVaults, false),
					Effect.annotateLogs("request_id", `automation_run_${args.session_id}`),
				),
		}
	}),
)
