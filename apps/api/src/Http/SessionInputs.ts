import { encodeMachineCredentials } from "@checkfu/domain/Session/MachineCredentials"
import { resolveMachineCredentials } from "../Workspace/MachineCredentials.ts"
import type {
	MachineCredentialPlace,
	RequestedMachineCredential,
} from "../Workspace/MachineCredentials.ts"
import { environmentVariableBinding } from "@checkfu/sdk/CredentialRepresentation"
import { allowedHostsOf } from "../Workspace/MachineEgress.ts"
import { statusOf } from "@checkfu/sdk/Api"
import { credentialBinding } from "@checkfu/sdk/CredentialTarget"
import type { ApiError } from "@checkfu/sdk/Api"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { AutomationSessionInputs, WorkspaceId } from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import type { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { decodeSessionInputs } from "@checkfu/domain/Automation/AutomationTypes"
import {
	SessionInputs,
	SessionInputsRefused,
	SessionInputsUnavailable,
} from "@checkfu/domain/Automation/SessionInputs.external"
import {
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	ENVIRONMENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE_MESSAGE,
	RESOURCE_UNAVAILABLE,
	RESOURCE_UNAVAILABLE_MESSAGE,
	SESSION_CONFLICT,
	SESSION_CONFLICT_MESSAGE,
} from "@checkfu/domain/Automation/StartAutomationRun.policy"
import {
	AdmitMountedSession,
	AdmitMountedSessionDecision,
} from "@checkfu/domain/Session/AdmitMountedSession.decision"
import {
	BoundedAgentId,
	BoundedEnvironmentId,
	repositoryTokensOf,
} from "@checkfu/domain/Session/AdmitSession.command"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { decodeAgentSkills } from "@checkfu/domain/Agent/AgentSkills"
import type { AgentSkills } from "@checkfu/domain/Agent/AgentSkills"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { File } from "@checkfu/domain/File/File.aggregate"
import {
	NO_MCP_SERVER_CREDENTIALS,
	decodeAgentTools,
	decodeMcpServers,
	encodeMcpServerCredentials,
	mcpHostAllowed,
	openApiServers,
	resolveMcpServerCredentials,
} from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool, CredentialRequest, McpServer } from "@checkfu/domain/Mcp/McpServers"
import { sessionToolConfiguration } from "@checkfu/domain/Session/SessionRuntime"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { admissionRefusal } from "@checkfu/domain/Session/AdmissionRefusal"
import { messageContent } from "@checkfu/domain/Session/SendUserMessage.command"
import { Session, sessionWasAdmitted } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import {
	ARTIFACT_MOUNT_ROOT,
	FileMountPath,
	SessionResources,
	artifactMountPath,
	fileMountPath,
	memoryMountPath,
	skillMountPath,
} from "@checkfu/domain/Session/SessionResource"
import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import {
	CredentialUrlClaim,
	credentialUrlClaimId,
} from "@checkfu/domain/Vault/CredentialUrlClaim.aggregate"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import { decodeCredentialAuth, decodeStoredCredentialAuth } from "@checkfu/domain/Vault/VaultTypes"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { AgentVersionWaitTimeout } from "./AgentsHandlers.ts"
import type { CreateSessionResource } from "./Api.ts"
import { makeArtifactInputs } from "./ArtifactInputs.ts"
import { idempotentId, reject } from "./HttpHelpers.ts"

const isFileMountPath = Schema.is(FileMountPath)
const decodeResources = Schema.decodeUnknownEffect(SessionResources)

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
	const agentVersionsByNumber = yield* AgentVersionByNumberView
	const memoryStores = yield* MemoryStore
	const files = yield* File
	const { artifactVersion, inspectSkill } = yield* makeArtifactInputs
	const digest = yield* Digest.Digest
	const agents = yield* Agent
	const environments = yield* Environment
	const vaults = yield* Vault
	const credentials = yield* Credential
	const urlClaims = yield* CredentialUrlClaim

	const placeOf = (credentialId: string, workspaceId: WorkspaceId) =>
		Effect.gen(function* () {
			const credential = yield* credentials.get(CredentialId.make(credentialId))
			if (
				credential.status !== "active" ||
				credential.workspace_id !== workspaceId ||
				credential.auth === ""
			) {
				return { vault_id: null, match: "exact" as const, targets: null }
			}
			const vault = yield* vaults.get(VaultId.make(credential.vault_id))
			if (vault.status !== "active" || vault.workspace_id !== workspaceId) {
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
			const vault = yield* vaults.get(VaultId.make(vaultId))
			const found: Array<{
				readonly asked: RequestedMachineCredential
				readonly place: MachineCredentialPlace
			}> = []
			let remaining =
				vault.status === "active" && vault.workspace_id === workspaceId
					? vault.held + vault.storing
					: 0
			let next = vault.last_attached
			while (remaining > 0 && next !== "") {
				const credential = yield* credentials.get(CredentialId.make(next))
				if (credential.status === "active" && credential.workspace_id === workspaceId) {
					remaining -= 1
					const kind = Option.getOrNull(decodeStoredCredentialAuth(credential.auth))
					if (kind?.type === "environment_variable") {
						found.push({
							asked: { credential_id: next, env: kind.name, implied: true },
							place: {
								vault_id: vaultId,
								match: "prefix",
								targets: environmentVariableBinding(kind).scope.targets,
							},
						})
					}
				}
				next = credential.previous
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
			const networking = (yield* environments.get(request.environment_id)).config?.networking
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
			const urls = [...new Set(servers.map((server) => server.url))]
			const claimed: Array<CredentialRequest["vaults"][number]> = []
			for (const vaultId of new Set(request.vault_ids)) {
				const vault = yield* vaults.get(VaultId.make(vaultId))
				if (vault.status !== "active" || vault.workspace_id !== workspaceId) {
					return yield* reject(400, `Vault ${vaultId} is not an active vault.`)
				}
				const holders = yield* Effect.forEach(
					urls,
					(mcp_server_url) =>
						credentialUrlClaimId(vaultId, mcp_server_url).pipe(
							Effect.flatMap((claim) => urlClaims.get(claim)),
							Effect.map((claim) => ({ credential_id: claim.holder, mcp_server_url })),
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
		configure?: (version: number) => Effect.Effect<
			{
				readonly mcp_servers?: ReadonlyArray<McpServer>
				readonly tools?: ReadonlyArray<AgentTool>
			},
			E,
			R
		>,
	) =>
		Effect.gen(function* () {
			const head = yield* agents.get(agentId)
			const environment = yield* environments.get(environmentId)
			const pinned = agentVersion ?? head.version
			const refusal = admissionRefusal(
				{ id: agentId, state: head },
				{ id: environmentId, state: environment },
				pinned,
				{},
				workspaceId,
			)
			if (refusal !== undefined) {
				return yield* refusal
			}
			const selfHosted = environment.config?.type === "self_hosted"
			const problem = selfHosted ? selfHostedProblem(payload) : undefined
			if (problem !== undefined) {
				return yield* reject(400, problem)
			}
			const version =
				pinned === head.version
					? {
							mcp_servers: decodeMcpServers(head.mcp_servers),
							tools: decodeAgentTools(head.tools),
							skills: decodeAgentSkills(head.skills),
						}
					: yield* agentVersionsByNumber
							.waitFor(
								agentVersionLookupKey(agentId, pinned),
								{ version: pinned },
								{ timeout: yield* AgentVersionWaitTimeout },
							)
							.pipe(Effect.orElseSucceed(() => null))
			if (version === null) {
				return yield* reject(503, `Agent ${agentId} version ${pinned} is not ready yet.`)
			}
			const overrides = configure === undefined ? undefined : yield* configure(pinned)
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
				allowedHosts: allowedHostsOf(environment.config ?? null),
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
			const file = yield* files.get(resource.file_id)
			if (file.status !== "ready" || file.internal || file.workspace_id !== workspaceId) {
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
		const store = yield* memoryStores.get(storeId)
		if (store.status === "" || store.status === "deleted" || store.workspace_id !== workspaceId) {
			return yield* reject(404, `Memory store ${storeId} not found.`)
		}
		if (store.status !== "active") {
			return yield* reject(
				409,
				`Memory store ${storeId} is archived.`,
				purpose === "automation-create"
					? { code: ERROR_CODES.automationMemoryStoreArchived }
					: undefined,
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
			const resources = yield* Effect.forEach(
				withAgentSkills(inputs.resources, given.skills),
				(resource) => resolveResource(resource, purpose, workspaceId),
			)
			const placed = yield* Effect.forEach(resources, (resource, index) =>
				Effect.map(idempotentId(digest, "sesrsc", ["automation", ownerId, index]), (id) => ({
					id,
					...resource,
				})),
			)
			return {
				mcp_server_credentials: given.text,
				...(given.machine === undefined ? {} : { machine_credentials: given.machine }),
				resources: yield* decodeResources(placed).pipe(
					Effect.catchTag("SchemaError", (error) => reject(400, error.message)),
				),
			}
		})

	const pinnedSkills = (agentId: AgentId, agentVersion: number | null) =>
		Effect.gen(function* () {
			const head = yield* agents.get(agentId)
			const pinned = agentVersion ?? head.version
			if (pinned === head.version) {
				return decodeAgentSkills(head.skills)
			}
			const version = Option.getOrNull(
				yield* agentVersionsByNumber.get(agentVersionLookupKey(agentId, pinned)),
			)
			return version?.skills ?? []
		})

	return {
		credentialsFor,
		mcpCredentialsFor,
		pinnedSkills,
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
	error: SessionInputsRefused | ApiError,
): Effect.Effect<never, SessionInputsRefused | typeof SessionInputsUnavailable.Type> => {
	if (Predicate.isTagged(error, "SessionInputsRefused")) {
		return Effect.fail(error)
	}
	if (statusOf(error) >= 500) {
		return Effect.fail(SessionInputsUnavailable.make({}))
	}
	return refusal(error.error.code ?? RESOURCE_UNAVAILABLE, error.error.message)
}

export const SessionInputsLive = SessionInputs.toLayer(
	Effect.gen(function* () {
		const inputs = yield* makeSessionInputs
		const admit = yield* AdmitMountedSessionDecision
		const sessions = yield* Session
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
					const workspaceId = args.workspace_id ?? DEFAULT_WORKSPACE_ID
					const wasAdmitted = Effect.map(sessions.get(args.session_id), sessionWasAdmitted)
					const replay = { mcp_server_credentials: NO_MCP_SERVER_CREDENTIALS, resources: [] }
					const given = (yield* wasAdmitted)
						? replay
						: yield* inputs
								.resolve(
									args.session_id,
									AgentId.make(args.agent_id),
									args.agent_version,
									EnvironmentId.make(args.environment_id),
									asked,
									undefined,
									workspaceId,
								)
								.pipe(
									Effect.catch((error) =>
										Effect.flatMap(wasAdmitted, (admitted) =>
											admitted ? Effect.succeed(replay) : Effect.fail(error),
										),
									),
								)
					const receipt = yield* admit.send(
						new AdmitMountedSession({
							session_id: args.session_id,
							workspace_id: workspaceId,
							automation_id: args.automation_id,
							...(args.automation_run === undefined ? {} : { automation_run: args.automation_run }),
							...(asked.custom_tools === "wait" ? { custom_tools: "wait" as const } : {}),
							...(asked.approvals === "wait" ? { approvals: "wait" as const } : {}),
							agent_id: BoundedAgentId.make(args.agent_id),
							agent_version: args.agent_version,
							environment_id: BoundedEnvironmentId.make(args.environment_id),
							title: args.title,
							mcp_server_credentials: given.mcp_server_credentials,
							...("machine_credentials" in given
								? { machine_credentials: given.machine_credentials }
								: {}),
							resources: given.resources,
							...repositoryTokensOf(given.resources),
							vault_ids: [...new Set(asked.vault_ids)],
							initial: {
								type: "start",
								content: messageContent(args.text),
								...(args.incoming_event === undefined
									? {}
									: { incoming_event: args.incoming_event }),
							},
						}),
						{ commandId: args.session_id },
					)
					if (
						!receipt.events.some(
							(event) =>
								event._tag === "session.created" && event.automation_id === args.automation_id,
						)
					) {
						return yield* refusal(SESSION_CONFLICT, SESSION_CONFLICT_MESSAGE, false)
					}
				}).pipe(
					Effect.catchTag(["AgentNotFound", "AgentArchivedError", "AgentVersionNotFound"], () =>
						refusal(AGENT_UNAVAILABLE, AGENT_UNAVAILABLE_MESSAGE),
					),
					Effect.catchTag(
						["EnvironmentNotFound", "EnvironmentArchivedError", "SelfHostedSecretsUnavailable"],
						() => refusal(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE),
					),
					Effect.catchTag(
						[
							"FileNotFound",
							"ArtifactNotFound",
							"ArtifactVersionNotFound",
							"MemoryStoreNotFound",
							"MemoryStoreArchived",
						],
						() => refusal(RESOURCE_UNAVAILABLE, RESOURCE_UNAVAILABLE_MESSAGE),
					),
					Effect.catchTag("SessionAlreadyExists", () =>
						refusal(SESSION_CONFLICT, SESSION_CONFLICT_MESSAGE, false),
					),
					Effect.catch(refusalOf),
					Effect.annotateLogs("request_id", `automation_run_${args.session_id}`),
				),
		}
	}),
)
