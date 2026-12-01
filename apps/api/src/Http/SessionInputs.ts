import { encodeMachineCredentials } from "@checkfu/domain/Session/MachineCredentials"
import { resolveMachineCredentials } from "../Workspace/MachineCredentials.ts"
import { allowedHostsOf } from "../Workspace/MachineEgress.ts"
import { statusOf } from "@checkfu/sdk/Api"
import { credentialBinding } from "@checkfu/sdk/CredentialTarget"
import type { ApiError } from "@checkfu/sdk/Api"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import type { AutomationSessionInputs } from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { MAX_SKILL_FILE_BYTES } from "@checkfu/sdk/Schemas"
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
import { BoundedAgentId, BoundedEnvironmentId } from "@checkfu/domain/Session/AdmitSession.command"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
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
import type { CredentialRequest } from "@checkfu/domain/Mcp/McpServers"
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
import { decodeCredentialAuth } from "@checkfu/domain/Vault/VaultTypes"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { ArtifactManifestAt } from "../Artifacts/ResolveArtifactVersion.ts"
import { PinnedArtifact } from "../Artifacts/PinnedArtifact.ts"
import { SkillReader } from "../Skills/SkillReader.ts"
import { AgentVersionWaitTimeout } from "./AgentsHandlers.ts"
import type { CreateSessionResource } from "./Api.ts"
import { stored } from "./ArtifactsHandlers.ts"
import { idempotentId, reject } from "./HttpHelpers.ts"

const SKILL_FILE = "SKILL.md"

const strictUtf8 = new TextDecoder("utf-8", { fatal: true })
const utf8Of = (bytes: Uint8Array): Option.Option<string> => {
	try {
		return Option.some(strictUtf8.decode(bytes))
	} catch {
		return Option.none()
	}
}
const isFileMountPath = Schema.is(FileMountPath)
const decodeResources = Schema.decodeUnknownEffect(SessionResources)

export const repositoryName = (url: string): string => url.slice(url.lastIndexOf("/") + 1)

export const makeSessionInputs = Effect.gen(function* () {
	const agentVersionsByNumber = yield* AgentVersionByNumberView
	const memoryStores = yield* MemoryStore
	const artifacts = yield* Artifact
	const files = yield* File
	const manifestAt = yield* ArtifactManifestAt
	const pinnedArtifact = yield* PinnedArtifact
	const skills = yield* SkillReader
	const digest = yield* Digest.Digest
	const agents = yield* Agent
	const environments = yield* Environment
	const vaults = yield* Vault
	const credentials = yield* Credential
	const urlClaims = yield* CredentialUrlClaim

	const placeOf = (credentialId: string) =>
		Effect.gen(function* () {
			const credential = yield* credentials.get(CredentialId.make(credentialId))
			if (credential.status !== "active" || credential.auth === "") {
				return { vault_id: null, match: "exact" as const, targets: null }
			}
			const vault = yield* vaults.get(VaultId.make(credential.vault_id))
			if (vault.status !== "active") {
				return { vault_id: null, match: "exact" as const, targets: null }
			}
			const auth = Option.getOrNull(decodeCredentialAuth(credential.auth))
			if (auth === null) {
				return yield* reject(503, "The credential authorization could not be read.")
			}
			const binding = credentialBinding(auth)
			return { vault_id: credential.vault_id, match: binding.match, targets: binding.targets }
		})

	const credentialsFor = (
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
		},
	) =>
		Effect.gen(function* () {
			const head = yield* agents.get(agentId)
			const environment = yield* environments.get(environmentId)
			const pinned = agentVersion ?? head.version
			const refusal = admissionRefusal(
				{ id: agentId, state: head },
				{ id: environmentId, state: environment },
				pinned,
			)
			if (refusal !== undefined) {
				return yield* refusal
			}
			const version =
				pinned === head.version
					? { mcp_servers: decodeMcpServers(head.mcp_servers), tools: decodeAgentTools(head.tools) }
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
			const servers = version.mcp_servers
			const apis = openApiServers(version.tools)
			const networking = environment.config?.networking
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
			for (const vaultId of new Set(payload.vault_ids)) {
				const vault = yield* vaults.get(VaultId.make(vaultId))
				if (vault.status !== "active") {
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
			const explicit = yield* Effect.forEach(payload.mcp_server_credentials ?? [], (pair) =>
				Effect.map(placeOf(pair.credential_id), (place) => ({ ...pair, ...place })),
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
			const requested = payload.machine_credentials ?? []
			if (requested.length === 0) {
				return { agent_version: pinned, text, machine: undefined }
			}
			const places = yield* Effect.forEach(requested, (asked) => placeOf(asked.credential_id))
			const machine = resolveMachineCredentials({
				requested,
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
			return { agent_version: pinned, text, machine: machineText }
		})

	const artifactVersion = Effect.fn(function* (wanted: {
		readonly artifact_id: ArtifactId
		readonly version?: number
	}) {
		const artifact = yield* artifacts.get(wanted.artifact_id)
		if (artifact.status !== "active") {
			return yield* reject(404, `Artifact ${wanted.artifact_id} not found.`)
		}
		const version = wanted.version ?? artifact.version
		if (version > artifact.version) {
			return yield* reject(404, `Artifact ${wanted.artifact_id} has no version ${version}.`)
		}
		const manifest = yield* manifestAt(wanted.artifact_id, artifact, version).pipe(
			Effect.catchTag("ArtifactVersionNotReady", () =>
				reject(503, "Timed out waiting for view consistency."),
			),
		)
		if (manifest === null) {
			return yield* reject(404, `Artifact ${wanted.artifact_id} not found.`)
		}
		return {
			artifact_id: wanted.artifact_id,
			version,
			manifest,
			name: artifact.name,
		}
	})

	const skillOf = Effect.fn(
		function* (pinned: { readonly artifact_id: ArtifactId; readonly manifest: string }) {
			const invalid = (reason: string) =>
				reject(400, `Artifact ${pinned.artifact_id} is not a skill: ${reason}.`)
			const gone = reject(404, `Artifact ${pinned.artifact_id} not found.`)
			const manifest = yield* stored(pinnedArtifact.manifest(pinned.artifact_id, pinned.manifest))
			if (manifest === null) {
				return yield* gone
			}
			const file = manifest.files.find(({ path }) => path === SKILL_FILE)
			if (file === undefined) {
				return yield* invalid(`it has no ${SKILL_FILE} at its root`)
			}
			if (file.size > MAX_SKILL_FILE_BYTES) {
				return yield* invalid(
					`its ${SKILL_FILE} is ${file.size} bytes; the limit is ${MAX_SKILL_FILE_BYTES}`,
				)
			}
			const bytes = yield* stored(pinnedArtifact.blob(pinned.artifact_id, file.sha256))
			if (bytes === null) {
				return yield* gone
			}
			const markdown = Option.getOrUndefined(utf8Of(bytes))
			if (markdown === undefined) {
				return yield* invalid(`its ${SKILL_FILE} is not UTF-8 text`)
			}
			const read = yield* skills.read(markdown)
			if (!read.ok) {
				return yield* invalid(read.message)
			}
			return { name: read.name, description: read.description }
		},
		Effect.catchTag("ArtifactBytesMissing", () => reject(500, "Failed to load artifact files.")),
	)

	const resolveResource = Effect.fn(function* (
		resource: CreateSessionResource,
		purpose?: "automation-create",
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
			const pinned = yield* artifactVersion({
				...resource,
				artifact_id: ArtifactId.make(resource.artifact_id),
			})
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
			if (file.status !== "ready") {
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
			const pinned = yield* artifactVersion({
				...resource,
				artifact_id: ArtifactId.make(resource.artifact_id),
			})
			const { name, description } = yield* skillOf(pinned)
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
		if (store.status === "" || store.status === "deleted") {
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
	) =>
		Effect.gen(function* () {
			const given = yield* credentialsFor(agentId, agentVersion, environmentId, inputs)
			const resources = yield* Effect.forEach(inputs.resources, (resource) =>
				resolveResource(resource, purpose),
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

	return {
		credentialsFor,
		requestedResource: (resource: CreateSessionResource) => resolveResource(resource),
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
							automation_id: args.automation_id,
							...(args.automation_run === undefined ? {} : { automation_run: args.automation_run }),
							...(asked.custom_tools === "wait" ? { custom_tools: "wait" as const } : {}),
							agent_id: BoundedAgentId.make(args.agent_id),
							agent_version: args.agent_version,
							environment_id: BoundedEnvironmentId.make(args.environment_id),
							title: args.title,
							mcp_server_credentials: given.mcp_server_credentials,
							...("machine_credentials" in given
								? { machine_credentials: given.machine_credentials }
								: {}),
							resources: given.resources,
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
					Effect.catchTag(["EnvironmentNotFound", "EnvironmentArchivedError"], () =>
						refusal(ENVIRONMENT_UNAVAILABLE, ENVIRONMENT_UNAVAILABLE_MESSAGE),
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
