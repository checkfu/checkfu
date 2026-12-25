import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { decodeMcpServerCredentials, openApiServers } from "@checkfu/domain/Mcp"
import type { AgentTool, McpServer } from "@checkfu/domain/Mcp"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import {
	decodeSessionOverrides,
	encodeSessionOverrides,
	sessionToolConfiguration,
} from "@checkfu/domain/Session"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import {
	MAX_MODEL_ID_LENGTH,
	resolveModelSpecifier,
	retiredModelMessage,
} from "@checkfu/pi/providers"
import { DEFAULT_AGENT_HARNESS, isAgentHarness, normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import type { AgentToolInput } from "@checkfu/sdk/Api"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import type {
	AgentEffort,
	AgentHarness,
	AgentModelWithFallbacks,
	SessionAgentOverrides,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Struct from "effect/Struct"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { providersForModel } from "../Connection/WorkspaceProviders.ts"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	replacementForRetired,
} from "../Pi/PiCatalog.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionEventBus } from "../Session/SessionEventBus.ts"
import { makeSessionInputs } from "../Session/SessionInputs.ts"
import { publishSessionTo } from "../Session/SessionPublication.ts"
import type { SessionContextChange, SessionSettingsPatch } from "../Session/SessionStore.ts"
import { SUBAGENT_PARENT_KEY } from "../Session/SessionSubagents.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	tenantAgentHeadToVersionSnapshot,
	tenantAgentVersionToSnapshot,
} from "../Tenant/TenantResourceHelpers.ts"
import {
	agentInSession,
	workspaceModelOfSession,
	workspaceModelToOpen,
} from "../Workspaces/WorkspaceModels.ts"
import {
	declaredMcpServers,
	declaredTools,
	toolsetsNameServers,
	validateBuiltinToolset,
} from "./AgentToolInputs.ts"
import type { apiError } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"
import { LIST_MODELS } from "./ModelCheck.ts"
import { requireBackupKey } from "./ModelFallbacks.ts"
import { OpenApiDocumentFetch, importedTools } from "./OpenApiTools.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const serverUrls = ({
	mcp_servers,
	tools,
}: {
	readonly mcp_servers: ReadonlyArray<McpServer>
	readonly tools: ReadonlyArray<AgentTool>
}) => new Map([...mcp_servers, ...openApiServers(tools)].map((server) => [server.name, server.url]))

/** The changes one request makes to a session's stored details and to its extended context. */
export interface SessionSettings {
	readonly patch: SessionSettingsPatch
	readonly context: SessionContextChange
}

/** The settings with a session's merged overrides and the credentials chosen for them. */
export const withConfiguration = (
	{ patch, context }: SessionSettings,
	configuration: {
		readonly overrides: string | null
		readonly mcp_server_credentials?: Parameters<typeof decodeMcpServerCredentials>[0]
	},
): SessionSettings => ({
	patch: { ...patch, overrides_json: configuration.overrides ?? "{}" },
	context:
		configuration.mcp_server_credentials === undefined
			? context
			: {
					...context,
					mcp_server_credentials: decodeMcpServerCredentials(configuration.mcp_server_credentials),
				},
})

/** What a session runs: a version of its agent with the session's own choices over it. */
export const makeSessionConfiguration = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const eventBus = yield* SessionEventBus
	const customProviders = yield* configuredApiCustomProviders
	const configuredProviders = new Set(yield* configuredProviderIds)
	const { mcpCredentialsFor, resourcesAfterMove } = yield* makeSessionInputs
	const documentFetch = yield* OpenApiDocumentFetch

	const declareSessionTools = (
		asked: {
			readonly mcp_servers?: ReadonlyArray<McpServer> | null
			readonly tools?: ReadonlyArray<AgentToolInput> | null
		},
		current: SessionAgentOverrides | undefined,
		agent: AgentVersionSnapshot,
		selectedHarness: AgentHarness,
		modelId: string,
	) =>
		Effect.gen(function* () {
			const servers =
				asked.mcp_servers === undefined
					? current?.mcp_servers
					: asked.mcp_servers === null
						? undefined
						: (yield* declaredMcpServers(asked.mcp_servers)).servers
			const names = (servers ?? agent.mcp_servers).map((server) => server.name)
			const tools =
				asked.tools === undefined
					? current?.tools
					: asked.tools === null
						? undefined
						: (yield* declaredTools(
								yield* importedTools(asked.tools, names, current?.tools ?? agent.tools).pipe(
									Effect.provideService(OpenApiDocumentFetch, documentFetch),
								),
								names,
							)).tools
			const effective = tools ?? agent.tools
			if (tools === undefined || asked.tools === undefined) {
				yield* toolsetsNameServers(effective, names)
			}
			yield* validateBuiltinToolset(agent.replies_only, effective)
			return {
				...(servers === undefined ? {} : { mcp_servers: servers }),
				...(tools === undefined ? {} : { tools }),
			}
		})

	const resolvePinnedAgent = (
		agentId: string,
		version: number,
		workspaceId?: WorkspaceId,
	): Effect.Effect<AgentVersionSnapshot, ReturnType<typeof apiError>> =>
		Effect.gen(function* () {
			const resolvedWorkspace = workspaceId ?? (yield* CurrentWorkspace)
			const tenant = tenants.forTenant(resolvedWorkspace)
			const versionRow = yield* tenant.getAgentVersionV2(agentId, version)
			if (versionRow !== null) {
				return tenantAgentVersionToSnapshot(versionRow)
			}
			const head = yield* tenant.getAgentV2(agentId)
			if (head !== null && head.version === version) {
				return tenantAgentHeadToVersionSnapshot(head)
			}
			return yield* reject(404, `Agent ${agentId} version ${version} not found.`)
		})

	const agentOfSession = (session: SessionViewSnapshot) =>
		Effect.flatMap(
			resolvePinnedAgent(session.agent_id, session.agent_version, session.workspace_id),
			(agent) =>
				Effect.map(workspaceModelOfSession(tenants, session, agent.model.id), (model) =>
					agentInSession(agent, model),
				),
		)

	/** The workspace model a session of this agent takes; undefined when the agent names its own. */
	const workspaceModelOf = ({ model }: AgentVersionSnapshot, workspaceId: WorkspaceId) =>
		workspaceModelToOpen(tenants, workspaceId, model.id).pipe(
			Effect.catchTag("WorkspaceModelUnset", ({ message }) => reject(400, message)),
		)

	const checkRuntime = (
		selectedHarness: AgentHarness,
		modelId: string,
		agent: AgentVersionSnapshot,
		workspaceId: WorkspaceId,
	) =>
		Effect.gen(function* () {
			const providers =
				modelId.length > MAX_MODEL_ID_LENGTH
					? customProviders
					: yield* providersForModel(modelId, customProviders, workspaceId)
			const replacement = yield* replacementForRetired(modelId)
			if (replacement !== undefined) {
				return yield* reject(400, retiredModelMessage(modelId, replacement), {
					code: ERROR_CODES.modelRetired,
				})
			}
			const resolved = resolveModelSpecifier(modelId, { customProviders: providers })
			if (modelId.length > MAX_MODEL_ID_LENGTH || resolved === null) {
				return yield* reject(
					400,
					`Harness "${selectedHarness}" does not support model "${modelId}". ${LIST_MODELS}`,
				)
			}
			const credentialId = agent.model.provider_credential_id
			if (credentialId !== "") {
				const registry = yield* ProviderCredentialRegistry
				const credential =
					registry === null
						? null
						: yield* registry.getProviderCredential(
								ProviderCredentialId.make(credentialId),
								workspaceId,
							)
				if (credential === null || credential.provider !== resolved.provider) {
					return yield* reject(
						400,
						"Choose a model that uses the Agent's active provider credential.",
					)
				}
			}
			return resolved.provider
		})

	const checkOverrideModel = (
		selectedHarness: AgentHarness,
		model: typeof AgentModelWithFallbacks.Type,
		agent: AgentVersionSnapshot,
		workspaceId: WorkspaceId,
	) =>
		Effect.gen(function* () {
			yield* checkRuntime(selectedHarness, model.id, agent, workspaceId)
			for (const { id } of model.fallbacks ?? []) {
				const provider = yield* checkRuntime(selectedHarness, id, agent, workspaceId)
				yield* requireBackupKey(
					{ id, provider },
					agent.model.provider_credential_id !== "",
					configuredProviders,
				)
			}
		})

	/** A session's overrides with what is asked put over them, key by key, and checked. */
	const mergeOverrides = (
		session: SessionViewSnapshot,
		asked: {
			readonly model?: Parameters<typeof normalizeAgentModel>[0]
			readonly system?: string | null
			readonly mcp_servers?: ReadonlyArray<McpServer> | null
			readonly tools?: ReadonlyArray<AgentToolInput> | null
			readonly mcp_server_credentials?: ReadonlyArray<{
				readonly mcp_server_name: string
				readonly credential_id: string
			}>
			readonly effort?: AgentEffort | null
		},
		/** The agent version the session's credentials were chosen for, when the session moves to another. */
		movedFrom?: AgentVersionSnapshot,
	) =>
		Effect.gen(function* () {
			const toolsAsked =
				asked.mcp_servers !== undefined ||
				asked.tools !== undefined ||
				asked.mcp_server_credentials !== undefined
			const model = asked.model === undefined ? undefined : normalizeAgentModel(asked.model)
			const before = decodeSessionOverrides(session.overrides)
			const { effort: _effort, ...rest } = before ?? {}
			const effort = asked.effort === undefined ? before?.effort : asked.effort
			const withChoices = {
				...rest,
				...(effort === undefined || effort === null ? {} : { effort }),
				...(model === undefined ? {} : { model }),
				...(asked.system === undefined ? {} : { system: asked.system }),
			}
			if (!toolsAsked && model === undefined) {
				return { overrides: encodeSessionOverrides(withChoices) ?? null }
			}
			const agent = yield* agentOfSession(session)
			const selectedHarness = session.runtime?.harness ?? agent.harness
			if (!isAgentHarness(selectedHarness)) {
				return yield* reject(400, `Agent ${session.agent_id} has no available harness.`)
			}
			if (model !== undefined) {
				yield* checkOverrideModel(selectedHarness, model, agent, session.workspace_id)
			}
			if (!toolsAsked) {
				return { overrides: encodeSessionOverrides(withChoices) ?? null, model }
			}
			const configured = yield* declareSessionTools(
				asked,
				before,
				agent,
				selectedHarness,
				model?.id ?? session.runtime?.model.id ?? before?.model?.id ?? agent.model.id,
			)
			const { mcp_servers: _servers, tools: _tools, ...kept } = withChoices
			const effective = sessionToolConfiguration(agent, configured)
			const was = serverUrls(sessionToolConfiguration(movedFrom ?? agent, before))
			const now = serverUrls(effective)
			const named = new Set(
				(asked.mcp_server_credentials ?? []).map((pair) => pair.mcp_server_name),
			)
			const carried = session.mcp_server_credentials.flatMap(({ mcp_server_name, credential_id }) =>
				named.has(mcp_server_name) ||
				was.get(mcp_server_name) === undefined ||
				was.get(mcp_server_name) !== now.get(mcp_server_name)
					? []
					: [{ mcp_server_name, credential_id }],
			)
			const mcp_server_credentials = yield* mcpCredentialsFor({
				servers: effective.mcp_servers,
				tools: effective.tools,
				environment_id: EnvironmentId.make(session.environment_id),
				vault_ids: session.vault_ids,
				explicit: [...(asked.mcp_server_credentials ?? []), ...carried],
				workspace_id: session.workspace_id,
			})
			const next = { ...kept, ...configured }
			const overrides = encodeSessionOverrides(next)
			if (overrides === undefined && Object.keys(next).length > 0) {
				return yield* reject(400, "The session's overrides could not be stored.")
			}
			return { overrides: overrides ?? null, mcp_server_credentials, model }
		})

	/** Who started a session and reads its work as its agent version's; undefined for a session of its own. */
	const versionOwner = (session: SessionViewSnapshot) =>
		Effect.gen(function* () {
			if (session.automation_run !== undefined) {
				return `Automation run ${session.automation_run.run_id}`
			}
			const { [SUBAGENT_PARENT_KEY]: parent, eval_run_id: evalRunId } = resourceMetadataFields(
				session.metadata,
			).metadata
			if (parent !== undefined) {
				return `parent session ${parent}`
			}
			if (evalRunId === undefined) {
				return undefined
			}
			// A caller can write this key and a fork copies it, so the run itself says whether the session is its own.
			const run = yield* tenants
				.forTenant(session.workspace_id)
				.getEvalRun(session.workspace_id, evalRunId)
			return run?.cases_json.includes(JSON.stringify(session.id)) === true
				? `eval run ${evalRunId}`
				: undefined
		})

	/** What the session becomes on another version of its agent: its own choices stay, and what the agent brings changes. */
	const onAgentVersion = (
		session: SessionViewSnapshot,
		version: number,
		asked: Parameters<typeof mergeOverrides>[1],
	) =>
		Effect.gen(function* () {
			const [from, declared] = yield* Effect.all([
				resolvePinnedAgent(session.agent_id, session.agent_version, session.workspace_id),
				resolvePinnedAgent(session.agent_id, version, session.workspace_id),
			])
			const workspaceModel = yield* workspaceModelOf(declared, session.workspace_id)
			const recorded: Pick<SessionViewSnapshot, "workspace_model"> =
				workspaceModel === undefined ? {} : { workspace_model: workspaceModel }
			const to = agentInSession(declared, workspaceModel)
			const configuration = yield* mergeOverrides(
				{ ...Struct.omit(session, ["workspace_model"]), ...recorded, agent_version: version },
				{ ...asked, mcp_server_credentials: asked.mcp_server_credentials ?? [] },
				from,
			)
			const model =
				session.runtime?.model.id ??
				decodeSessionOverrides(configuration.overrides ?? undefined)?.model?.id ??
				to.model.id
			yield* checkRuntime(DEFAULT_AGENT_HARNESS, model, to, session.workspace_id)
			const { resources, removed } = yield* resourcesAfterMove(
				{ ...session, agent_id: AgentId.make(session.agent_id) },
				version,
				session.workspace_id,
			).pipe(
				Effect.catchTag("ResourceInputError", (error) =>
					Effect.gen(function* () {
						if (error.retryable) {
							return yield* error
						}
						return yield* reject(
							409,
							`Session ${session.id} cannot run on version ${version} of its Agent: ${error.message}`,
							error.details,
						)
					}),
				),
			)
			return {
				agent: { version, harness: to.harness, model: to.model.id, ...recorded, resources },
				removed,
				configuration,
			}
		})

	/** Lists a session under the version it has, again when a move stopped before it was listed. */
	const listVersion = (sessionId: SessionViewSnapshot["id"]) =>
		Effect.flatMap(sessions.forSession(sessionId).getSnapshot(), (snapshot) =>
			snapshot === null ? Effect.void : Effect.ignore(publishSessionTo(tenants, snapshot)),
		)

	/**
	 * Moves a session to another version of its agent, with the settings the same request changes. It fails when the
	 * session cannot run on the version, and answers what came first when the session was not free to move.
	 */
	const moveToVersion = (
		session: SessionViewSnapshot,
		version: number,
		asked: Parameters<typeof mergeOverrides>[1],
		settings: SessionSettings,
	) =>
		Effect.gen(function* () {
			const owner = yield* versionOwner(session)
			if (owner !== undefined) {
				return yield* reject(
					409,
					`Session ${session.id} belongs to ${owner} and keeps its Agent version. Fork the session and move the fork.`,
				)
			}
			const { agent, removed, configuration } = yield* onAgentVersion(session, version, asked)
			const { patch, context } = withConfiguration(settings, configuration)
			const result = yield* sessions.forSession(session.id).moveAgentVersion({
				from: session.agent_version,
				to: version,
				harness: agent.harness,
				model: agent.model,
				from_resources: JSON.stringify(session.resources),
				removed_resources: removed,
				patch: { ...patch, resources_json: JSON.stringify(agent.resources) },
				context: { ...context, workspace_model: agent.workspace_model ?? null },
			})
			if (result.type !== "moved") {
				return result
			}
			yield* eventBus.publish(session.id, result.event)
			yield* appendWorkspaceAudit({
				workspace_id: session.workspace_id,
				action: "session.agent_updated",
				resource_id: session.id,
				detail: { from_version: session.agent_version, to_version: version },
			})
			yield* listVersion(session.id)
			return { type: "moved" as const, version, removed }
		})

	return {
		agentOfSession,
		checkOverrideModel,
		checkRuntime,
		declareSessionTools,
		listVersion,
		mergeOverrides,
		moveToVersion,
		onAgentVersion,
		resolvePinnedAgent,
		workspaceModelOf,
	}
})
