import {
	encodeMachineCredentials,
	sessionToolConfiguration,
	ARTIFACT_MOUNT_ROOT,
	FileMountPath,
	artifactMountPath,
	fileMountPath,
	memoryMountPath,
	skillMountPath,
} from "@checkfu/domain/Session"
import { resolveMachineCredentials } from "../Workspace/MachineCredentials.ts"
import type {
	MachineCredentialPlace,
	RequestedMachineCredential,
} from "../Workspace/MachineCredentials.ts"
import { environmentVariableBinding } from "@checkfu/sdk/CredentialRepresentation"
import { allowedHostsOf } from "../Workspace/MachineEgress.ts"
import { credentialBinding } from "@checkfu/sdk/CredentialTarget"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { decodeAgentSkills } from "@checkfu/domain/Agent"
import type { AgentId, AgentSkills, AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { ArtifactId } from "@checkfu/domain/Artifact"
import type { EnvironmentId } from "@checkfu/domain/Environment"
import {
	encodeMcpServerCredentials,
	mcpHostAllowed,
	openApiServers,
	resolveMcpServerCredentials,
} from "@checkfu/domain/Mcp"
import type { AgentTool, CredentialRequest, McpServer } from "@checkfu/domain/Mcp"
import { MemoryStoreId } from "@checkfu/domain/Memory"
import {
	decodeCredentialAuth,
	decodeStoredCredentialAuth,
	credentialUrlClaimId,
} from "@checkfu/domain/Vault"
import { makeWorkspaceCredentialReader } from "../Connection/WorkspaceCredentials.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	parseTenantEnvironmentConfig,
	tenantAgentHeadToVersionSnapshot,
	tenantAgentVersionToSnapshot,
} from "../Tenant/TenantResourceHelpers.ts"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { CreateSessionResource } from "./Api.ts"
import { makeArtifactInputs } from "./ArtifactInputs.ts"
import { reject } from "./HttpHelpers.ts"

const isFileMountPath = Schema.is(FileMountPath)

export const repositoryName = (url: string): string => url.slice(url.lastIndexOf("/") + 1)

const SELF_HOSTED_MACHINE_CREDENTIALS =
	"Machine credentials are not available on self_hosted environments yet: their secret values stay inside Checkfu."

const selfHostedProblem = (payload: {
	readonly machine_credentials?: ReadonlyArray<unknown>
	readonly resources?: ReadonlyArray<{ readonly type: string }>
}) => {
	if ((payload.machine_credentials ?? []).length > 0) {
		return SELF_HOSTED_MACHINE_CREDENTIALS
	}
	if (
		(payload.resources ?? []).some(
			(resource) =>
				resource.type === "github_repository" &&
				"authorization_token" in resource &&
				resource.authorization_token !== undefined,
		)
	) {
		return "Repositories with an authorization_token are not available on self_hosted environments yet: the token stays inside Checkfu."
	}
	return undefined
}

export const withAgentSkills = (
	resources: ReadonlyArray<CreateSessionResource>,
	skills: AgentSkills,
): ReadonlyArray<CreateSessionResource> => {
	const chosen = new Set(
		resources.flatMap((resource) => (resource.type === "skill" ? [resource.artifact_id] : [])),
	)
	return [...resources, ...skills.filter((skill) => !chosen.has(skill.artifact_id))]
}

export const makeSessionInputs = Effect.gen(function* () {
	const { artifactVersion, inspectSkill } = yield* makeArtifactInputs
	const tenants = yield* TenantClient
	const readWorkspaceCredential = yield* makeWorkspaceCredentialReader

	const placeOf = (credentialId: string, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const credential = yield* readWorkspaceCredential(workspaceId, credentialId)
			if (credential === null) {
				return { vault_id: null, match: "exact" as const, targets: null }
			}
			const auth = Option.getOrNull(decodeCredentialAuth(credential.auth))
			if (auth === null) {
				return yield* reject(503, "The credential authorization could not be read.")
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
			const networking = parseTenantEnvironmentConfig(envRecord)?.networking
			const apis = openApiServers(request.tools)
			for (const server of [...servers, ...apis]) {
				const { host } = new URL(server.url)
				if (!mcpHostAllowed(networking, host)) {
					return yield* reject(
						400,
						`${apis.includes(server) ? "openapi_toolset" : "MCP server"} "${server.name}" (${host}) is not allowed by the environment's network rules.`,
						{ code: ERROR_CODES.mcpServerBlocked },
					)
				}
			}
			const tenant = tenants.forTenant(workspaceId)
			const urls = [...new Set(servers.map((server) => server.url))]
			const claimed: Array<CredentialRequest["vaults"][number]> = []
			for (const vaultId of new Set(request.vault_ids)) {
				const vault = yield* tenant.getVault(vaultId)
				if (vault === null || vault.status !== "active" || vault.workspace_id !== workspaceId) {
					return yield* reject(400, `Vault ${vaultId} is not an active vault.`)
				}
				const holders = yield* Effect.forEach(
					urls,
					(mcp_server_url) =>
						credentialUrlClaimId(vaultId, mcp_server_url).pipe(
							Effect.flatMap((claim) => tenant.getActiveCredentialByUrlClaim(claim)),
							Effect.map((cred) => ({ credential_id: cred?.id ?? "", mcp_server_url })),
						),
					{ concurrency: 8 },
				)
				claimed.push({
					id: vaultId,
					credentials: holders.filter((entry) => entry.credential_id !== ""),
				})
			}
			const explicit = yield* Effect.forEach(request.explicit, (pair) =>
				Effect.map(placeOf(pair.credential_id, workspaceId), (place) => ({ ...pair, ...place })),
			)
			const resolved = resolveMcpServerCredentials({ servers, apis, explicit, vaults: claimed })
			if (Result.isFailure(resolved)) {
				const { kind, message } = resolved.failure
				if (kind === "invalid_credential") {
					return yield* reject(400, message, { code: ERROR_CODES.mcpServerCredentialInvalid })
				}
				if (kind === "ambiguous_credentials") {
					return yield* reject(400, message, { code: ERROR_CODES.mcpServerCredentialsAmbiguous })
				}
				return yield* reject(400, message)
			}
			const text = encodeMcpServerCredentials(resolved.success)
			if (text === undefined) {
				return yield* reject(400, "The session's MCP server credentials are too long.")
			}
			return text
		})

	const credentialsFor = <E = never, R = never>(
		agentId: AgentId,
		agentVersion: number | null,
		environmentId: EnvironmentId,
		payload: {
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
				return yield* reject(404, `Agent ${agentId} not found.`)
			}
			if (head.status === "archived") {
				return yield* reject(409, `Agent ${agentId} is archived.`)
			}
			const environment = yield* tenant.getEnvironmentV2(environmentId)
			if (
				environment === null ||
				environment.status === "deleted" ||
				environment.workspace_id !== workspaceId
			) {
				return yield* reject(404, `Environment ${environmentId} not found.`)
			}
			if (environment.status === "archived") {
				return yield* reject(409, `Environment ${environmentId} is archived.`)
			}
			const pinned = agentVersion ?? head.version
			if (pinned < 1 || pinned > head.version) {
				return yield* reject(404, `Agent ${agentId} has no version ${pinned}.`)
			}
			const envConfig = parseTenantEnvironmentConfig(environment)
			const selfHosted = envConfig?.type === "self_hosted"
			const problem = selfHosted ? selfHostedProblem(payload) : undefined
			if (problem !== undefined) {
				return yield* reject(400, problem)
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
				return yield* reject(404, `Agent ${agentId} version ${pinned} not found.`)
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
			if (requested.length === 0 && implied.length === 0) {
				return {
					agent_version: pinned,
					agent,
					text,
					machine: undefined,
					skills: version.skills,
					overrides,
				}
			}
			if (selfHosted) {
				return yield* reject(400, SELF_HOSTED_MACHINE_CREDENTIALS)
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
				return yield* reject(400, machine.failure, { code: ERROR_CODES.machineCredentialInvalid })
			}
			const machineText = encodeMachineCredentials(machine.success)
			if (machineText === undefined) {
				return yield* reject(400, "The session's machine credentials are too long.")
			}
			return {
				agent_version: pinned,
				agent,
				text,
				machine: machineText,
				skills: version.skills,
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
				...(resource.authorization_token === undefined ? {} : { requires_token: true as const }),
			}
		}
		if (resource.type === "artifact") {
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
			}
		}
		if (resource.type === "file") {
			const file = yield* tenants.forTenant(workspaceId).getFile(resource.file_id)
			if (
				file === null ||
				file.status !== "ready" ||
				file.internal ||
				file.workspace_id !== workspaceId
			) {
				return yield* reject(404, `File ${resource.file_id} not found.`)
			}
			const path = relativeFileMountPath(resource.file_id, resource.mount_path)
			const mount_path = fileMountPath(path ?? file.filename)
			if (!isFileMountPath(mount_path)) {
				return yield* reject(400, `File ${resource.file_id} cannot be placed at ${mount_path}.`)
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
				return yield* reject(
					400,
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
			return yield* reject(404, `Memory store ${storeId} not found.`)
		}
		if (store.status !== "active") {
			return yield* reject(409, `Memory store ${storeId} is archived.`)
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

	const pinnedSkills = (
		agentId: AgentId,
		agentVersion: number | null,
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
	) =>
		Effect.gen(function* () {
			const tenant = tenants.forTenant(workspaceId)
			const head = yield* tenant.getAgentV2(agentId)
			if (head === null) {
				return []
			}
			const pinned = agentVersion ?? head.version
			if (pinned === head.version) {
				return decodeAgentSkills(head.skills)
			}
			const version = yield* tenant.getAgentVersionV2(agentId, pinned)
			return version === null ? [] : decodeAgentSkills(version.skills)
		})

	return {
		credentialsFor,
		mcpCredentialsFor,
		pinnedSkills,
		requestedResource: (
			resource: CreateSessionResource,
			workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		) => resolveResource(resource, undefined, workspaceId),
	}
})
