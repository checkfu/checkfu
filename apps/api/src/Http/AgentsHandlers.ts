import { AgentEffort, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import {
	harnessModelProvider,
	managedModelToolConflict,
	resolveHarnessModel,
	supportsHarnessModel,
	MAX_MODEL_ID_LENGTH,
} from "@checkfu/harnesses/providers"
import { customHarnessEnabled } from "../Harness/CustomHarnessDeployment.ts"
import type { AgentHarness, AgentModelWithCredential } from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	ArchiveAgentIfCurrent,
	ArchiveAgentIfCurrentDecision,
} from "@checkfu/domain/Automation/GuardedArchives"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import {
	isAgentHarness,
	normalizeAgentCreateBody,
	normalizeAgentModel,
} from "@checkfu/sdk/AgentInput"
import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { resourceMetadataFields, encodeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { AgentVersionId } from "@checkfu/domain/Agent/AgentVersion.id"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import type { AgentSnapshot } from "@checkfu/domain/Agent/AgentView.view"
import { AgentView } from "@checkfu/domain/Agent/AgentView.view"
import { ArchiveAgent } from "@checkfu/domain/Agent/ArchiveAgent.command"
import { CreateAgent } from "@checkfu/domain/Agent/CreateAgent.command"
import { CreateAgentDecision } from "@checkfu/domain/Agent/CreateAgent.decision"
import { AgentArchivedError } from "@checkfu/domain/Agent/AgentArchived.rejection"
import { AgentNotFound } from "@checkfu/domain/Agent/AgentNotFound.rejection"
import { AgentVersionConflict, UpdateAgent } from "@checkfu/domain/Agent/UpdateAgent.command"
import { UpdateAgentDecision } from "@checkfu/domain/Agent/UpdateAgent.decision"
import type { AgentModel } from "@checkfu/domain/Agent/AgentTypes"
import {
	MAX_AGENT_TOOLS_TEXT_LENGTH,
	decodeAgentTools,
	decodeMcpServers,
	encodeAgentTools,
	encodeMcpServers,
	harnessTools,
} from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool, McpServer } from "@checkfu/domain/Mcp/McpServers"
import {
	MAX_AGENT_SKILLS_TEXT_LENGTH,
	decodeAgentSkills,
	encodeAgentSkills,
} from "@checkfu/domain/Agent/AgentSkills"
import type { AgentSkills, StoredAgentSkill } from "@checkfu/domain/Agent/AgentSkills"
import {
	MAX_AGENT_SUBAGENTS_TEXT_LENGTH,
	NO_AGENT_SUBAGENTS,
	decodeAgentSubagents,
	encodeAgentSubagents,
} from "@checkfu/domain/Agent/AgentSubagents"
import type { AgentSubagents } from "@checkfu/domain/Agent/AgentSubagents"
import { subagentCredentialConflict } from "@checkfu/harnesses/session-protocol"
import type { SubagentAgent } from "@checkfu/harnesses/session-protocol"
import { MAX_SUBAGENT_NAME_LENGTH, subagentAgentOf } from "../Harness/Subagents.ts"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { makeArtifactInputs } from "./ArtifactInputs.ts"
import { RESERVED_TOOL_NAMES } from "@checkfu/sdk/Api"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { configuredApiCustomProviders, resolveCatalogModel } from "../Pi/PiCatalog.ts"
import { CheckfuApi } from "./Api.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { byResourceName, hydratePage, listPage, makeLister } from "./Listing.ts"
import { CustomToolFaults } from "./ToolSchemas.ts"
import { OpenApiDocumentFetch, importedTools } from "./OpenApiTools.ts"
import {
	reusedKey,
	archiveAndRead,
	commitForStream,
	createIdentity,
	handled,
	idempotentId,
	orCommitted,
	recordedAt,
	retryAfterCommit,
	randomId,
	readExisting,
	reject,
} from "./HttpHelpers.ts"

export const AgentVersionWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AgentVersionWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const defaultIsSupportedModel = (modelId: string) => resolveCatalogModel(modelId) !== null

export const IsSupportedAgentModel = Context.Reference<(modelId: string) => boolean>(
	"@checkfu/api/IsSupportedAgentModel",
	{ defaultValue: () => defaultIsSupportedModel },
)

const unsupportedModel = (model: AgentModelWithCredential, emptyCreate = false) =>
	reject(
		400,
		model.id.length > MAX_MODEL_ID_LENGTH
			? `Model id must be at most ${MAX_MODEL_ID_LENGTH} characters.`
			: `Unsupported model "${model.id}".`,
		emptyCreate ? { code: ERROR_CODES.agentModelUnavailable } : undefined,
	)

const versionPage = (id: AgentId, version: number): string =>
	`page_${encodeURIComponent(id)}:${version}`

const declaredMcpServers = (servers: ReadonlyArray<McpServer>) =>
	Effect.gen(function* () {
		const text = encodeMcpServers(servers)
		if (text === undefined) {
			return yield* reject(400, "The MCP servers are too long once their URLs are normalized.")
		}
		return { servers, text }
	})

const toolsetsNameServers = (tools: ReadonlyArray<AgentTool>, servers: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		for (const tool of tools) {
			if (tool.type === "mcp_toolset" && !servers.includes(tool.mcp_server_name)) {
				return yield* reject(
					400,
					`mcp_toolset names "${tool.mcp_server_name}", which is not one of the agent's MCP servers.`,
				)
			}
			if (tool.type === "openapi_toolset" && servers.includes(tool.name)) {
				return yield* reject(
					400,
					`openapi_toolset "${tool.name}" has the name of one of the agent's MCP servers; their tools would share mcp__${tool.name}__.`,
				)
			}
		}
	})

const declaredTools = (tools: ReadonlyArray<AgentTool>, servers: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		yield* toolsetsNameServers(tools, servers)
		const customTools = tools.filter((tool) => tool.type === "custom")
		if (customTools.length > 0) {
			const faults = yield* (yield* CustomToolFaults)(
				customTools.map(({ name, input_schema }) => ({ name, input_schema })),
				RESERVED_TOOL_NAMES,
			).pipe(
				Effect.catchTag("CustomToolsUncheckable", () =>
					reject(503, "The custom tools could not be checked. Try again."),
				),
			)
			for (const [index, tool] of customTools.entries()) {
				const fault = faults[index]
				if (fault !== null && fault !== undefined) {
					return yield* reject(400, `The custom tool "${tool.name}" cannot be declared: ${fault}`)
				}
			}
		}
		const text = encodeAgentTools(tools)
		if (text === undefined) {
			return yield* reject(
				400,
				`The agent's tools are more than ${MAX_AGENT_TOOLS_TEXT_LENGTH} characters of JSON.${tools.some((tool) => tool.type === "openapi_toolset") ? " Keep fewer operations of an openapi_toolset with include." : ""}`,
			)
		}
		return { tools, text }
	})

const validateManagedModelTool = (
	harness: AgentHarness,
	model: AgentModelWithCredential,
	tools: ReadonlyArray<AgentTool>,
) => {
	const conflict = managedModelToolConflict(harness, model.id, harnessTools(tools))
	return conflict === null ? Effect.void : reject(400, conflict)
}

const validateBuiltinToolset = (
	repliesOnly: boolean | undefined,
	tools: ReadonlyArray<AgentTool>,
) =>
	repliesOnly === true && tools.some((tool) => tool.type === "agent_toolset")
		? reject(
				400,
				"A replies_only agent has no built-in tools. Remove the agent_toolset entry or replies_only.",
			)
		: Effect.void

const isAgentEffort = Schema.is(AgentEffort)

const storedModel = (model: AgentModelWithCredential): AgentModel => ({
	id: model.id,
	provider_credential_id: model.provider_credential_id ?? "",
	effort: model.effort ?? "",
})

const publicModel = ({
	id,
	provider_credential_id,
	effort,
}: AgentModel): AgentModelWithCredential => ({
	id,
	...(provider_credential_id === "" ? {} : { provider_credential_id }),
	...(isAgentEffort(effort) ? { effort } : {}),
})

const publicAgent = ({ metadata, current_version_id: _versionId, ...agent }: AgentSnapshot) => ({
	...agent,
	model: publicModel(agent.model),
	...resourceMetadataFields(metadata),
})

export const AgentsLive = HttpApiBuilder.group(CheckfuApi, "agents", (handlers) =>
	Effect.gen(function* () {
		const agents = yield* Agent
		const createAgent = yield* CreateAgentDecision
		const updateAgent = yield* UpdateAgentDecision
		const agentViews = yield* AgentView
		const agentVersionsByNumber = yield* AgentVersionByNumberView
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const customProviders = yield* configuredApiCustomProviders
		const hasCustomHarness = yield* customHarnessEnabled
		const providedIsSupportedModel = yield* IsSupportedAgentModel
		const isSupportedModel =
			providedIsSupportedModel === defaultIsSupportedModel
				? (modelId: string) => resolveCatalogModel(modelId, customProviders) !== null
				: providedIsSupportedModel
		const documentFetch = yield* OpenApiDocumentFetch
		const imported = (
			tools: Parameters<typeof importedTools>[0],
			servers: ReadonlyArray<string>,
			stored?: ReadonlyArray<AgentTool>,
		) =>
			importedTools(tools, servers, stored).pipe(
				Effect.provideService(OpenApiDocumentFetch, documentFetch),
			)
		const list = yield* makeLister
		const { artifactVersion, inspectSkill } = yield* makeArtifactInputs
		const declaredSkills = Effect.fnUntraced(function* (skills: AgentSkills) {
			const names = new Map<string, string>()
			const stored: Array<StoredAgentSkill> = []
			for (const skill of skills) {
				const pinned = yield* artifactVersion({
					...skill,
					artifact_id: ArtifactId.make(skill.artifact_id),
				})
				const reading = yield* inspectSkill(pinned)
				if (!reading.ok) {
					return yield* reject(
						400,
						`Artifact ${pinned.artifact_id} is not a skill: ${reading.message}.`,
					)
				}
				const other = names.get(reading.name)
				if (other !== undefined) {
					return yield* reject(
						400,
						`Artifacts ${other} and ${pinned.artifact_id} both hold the skill "${reading.name}".`,
					)
				}
				names.set(reading.name, pinned.artifact_id)
				stored.push({
					artifact_id: pinned.artifact_id,
					version: pinned.version,
					manifest: pinned.manifest,
					name: reading.name,
					description: reading.description,
				})
			}
			const text = encodeAgentSkills(stored)
			if (text === undefined) {
				return yield* reject(
					400,
					`The agent's skills are more than ${MAX_AGENT_SKILLS_TEXT_LENGTH} characters of JSON.`,
				)
			}
			return text
		})
		const listedVersion = Effect.fnUntraced(function* (
			entry: NonNullable<AgentSubagents["agents"]>[number],
		) {
			const agentId = AgentId.make(entry.agent_id)
			const head = yield* agents.get(agentId)
			if (head.status !== "active") {
				return yield* reject(400, `Subagent ${entry.agent_id} is not an active agent.`)
			}
			const version = entry.version ?? head.version
			if (version > head.version) {
				return yield* reject(400, `Subagent ${entry.agent_id} has no version ${version}.`)
			}
			const key = agentVersionLookupKey(agentId, version)
			const snapshot =
				Option.getOrNull(yield* agentVersionsByNumber.get(key)) ??
				(yield* agentVersionsByNumber.waitFor(
					key,
					{ version },
					{ timeout: yield* AgentVersionWaitTimeout },
				))
			if (snapshot === null) {
				return yield* reject(
					503,
					`Agent ${entry.agent_id} version ${version} projection is not ready.`,
				)
			}
			return snapshot
		})
		const declaredSubagents = Effect.fnUntraced(function* (
			subagents: AgentSubagents | null,
			coordinator: {
				readonly harness: AgentHarness
				readonly repliesOnly: boolean | undefined
				readonly model: AgentModelWithCredential
			},
		) {
			if (subagents === null) {
				return NO_AGENT_SUBAGENTS
			}
			if (coordinator.harness !== "pi") {
				return yield* reject(400, "Subagents run only on the pi harness.")
			}
			if (coordinator.repliesOnly === true) {
				return yield* reject(400, "A replies_only agent cannot run subagents.")
			}
			const pinned: Array<{ agent_id: string; version: number }> = []
			const roster: Array<SubagentAgent> = []
			for (const entry of subagents.agents ?? []) {
				const listed = yield* listedVersion(entry)
				const named = `Subagent ${entry.agent_id} (version ${listed.version})`
				if (listed.harness !== "pi") {
					return yield* reject(400, `${named} must use the pi harness.`)
				}
				if (listed.replies_only === true) {
					return yield* reject(400, `${named} is replies_only and cannot work as a subagent.`)
				}
				if (listed.mcp_servers.length > 0 || harnessTools(listed.tools).length > 0) {
					return yield* reject(
						400,
						`${named} declares MCP, OpenAPI or custom tools. Listed subagents can use only built-in tools for now.`,
					)
				}
				if (listed.name.length > MAX_SUBAGENT_NAME_LENGTH) {
					return yield* reject(
						400,
						`${named} has a name longer than ${MAX_SUBAGENT_NAME_LENGTH} characters, which subagents are called by.`,
					)
				}
				if (roster.some((agent) => agent.name === listed.name)) {
					return yield* reject(
						400,
						`Two listed subagents are named "${listed.name}". The model picks subagents by name.`,
					)
				}
				const agent = subagentAgentOf(listed, customProviders)
				if (agent === null) {
					return yield* reject(400, `${named} uses an unsupported model "${listed.model.id}".`)
				}
				roster.push(agent)
				pinned.push({ agent_id: entry.agent_id, version: listed.version })
			}
			const target = resolveHarnessModel(
				"pi",
				coordinator.model.id,
				resolveCatalogModel(coordinator.model.id, customProviders),
				customProviders,
			)
			const credentialId = coordinator.model.provider_credential_id ?? undefined
			const conflict =
				target === null
					? undefined
					: subagentCredentialConflict(
							{
								provider: target.provider,
								...(credentialId === undefined ? {} : { modelCredentialId: credentialId }),
							},
							{ maxConcurrent: subagents.max_concurrent, agents: roster },
						)
			if (conflict !== undefined) {
				return yield* reject(400, conflict)
			}
			const text = encodeAgentSubagents({
				max_concurrent: subagents.max_concurrent,
				...(pinned.length === 0 ? {} : { agents: pinned }),
			})
			if (text.length > MAX_AGENT_SUBAGENTS_TEXT_LENGTH) {
				return yield* reject(
					400,
					`The agent's subagents are more than ${MAX_AGENT_SUBAGENTS_TEXT_LENGTH} characters of JSON.`,
				)
			}
			return text
		})
		const automationViews = yield* AutomationView
		const guardedArchive = yield* ArchiveAgentIfCurrentDecision

		const retrieve = (id: AgentId) => {
			const ref = Agent.ref(id)
			return readExisting({
				current: agentViews.get(ref),
				missing: Effect.flatMap(agents.get(id), (committed) =>
					committed.status === "" ? reject(404, `Agent ${id} not found.`) : Effect.void,
				),
				projected: Effect.flatMap(AgentVersionWaitTimeout, (timeout) =>
					agentViews.waitFor(ref, { version: { gte: 1 } }, { timeout }),
				),
			})
		}

		const readVersion = (head: AgentSnapshot, version: number) =>
			Effect.gen(function* () {
				const id = head.id
				const key = agentVersionLookupKey(id, version)
				const existing = Option.getOrNull(yield* agentVersionsByNumber.get(key))
				const snapshot =
					existing ??
					(yield* agentVersionsByNumber.waitFor(
						key,
						{ version },
						{
							timeout: yield* AgentVersionWaitTimeout,
						},
					))
				if (snapshot === null) {
					return yield* reject(503, `Agent ${id} version ${version} projection is not ready.`)
				}
				return {
					...Struct.omit(head, ["current_version_id", "metadata", "replies_only"]),
					version,
					name: snapshot.name,
					harness: snapshot.harness,
					...(snapshot.replies_only === undefined ? {} : { replies_only: snapshot.replies_only }),
					model: publicModel(snapshot.model),
					system: snapshot.system,
					description: snapshot.description,
					mcp_servers: snapshot.mcp_servers,
					tools: snapshot.tools,
					skills: snapshot.skills,
					subagents: snapshot.subagents,
					...resourceMetadataFields(snapshot.metadata),
					updated_at: snapshot.created_at,
				}
			})

		const retrieveVersion = (id: AgentId, version: number) =>
			Effect.gen(function* () {
				const head = yield* retrieve(id)
				const committed = yield* agents.get(id)
				if (version > committed.version) {
					return yield* reject(404, `Agent ${id} version ${version} not found.`)
				}
				return yield* readVersion(head, version)
			})

		const validateExecution = (
			harness: AgentHarness,
			model: AgentModelWithCredential,
			emptyCreate = false,
		) =>
			Effect.gen(function* () {
				const target = resolveHarnessModel(
					harness,
					model.id,
					resolveCatalogModel(model.id, customProviders),
					customProviders,
				)
				if (harness === "custom" && !hasCustomHarness) {
					return yield* reject(400, "The custom harness is not configured for this deployment.")
				}
				const supportsModel =
					harness === "deepseek" || harness === "custom"
						? target !== null
						: isSupportedModel(model.id)
				if (model.id.length > MAX_MODEL_ID_LENGTH || !supportsModel) {
					return yield* unsupportedModel(model, emptyCreate)
				}
				if (!supportsHarnessModel(harness, target, customProviders)) {
					return yield* reject(400, `Harness "${harness}" does not support model "${model.id}".`)
				}
				const credentialId = model.provider_credential_id
				if (credentialId !== undefined && credentialId !== null) {
					const provider =
						target === null
							? undefined
							: harnessModelProvider(harness, target.provider, target.modelId, customProviders)
					if (provider === undefined) {
						return yield* reject(
							400,
							"Select a Checkfu-managed model to use a saved model credential.",
						)
					}
					const registry = yield* ProviderCredentialRegistry
					const credential =
						registry === null ? null : yield* registry.getProviderCredential(credentialId)
					if (credential === null || credential.provider !== provider) {
						return yield* reject(400, "Select an active credential for the model's provider.")
					}
				}
			})

		const committed = (id: AgentId) =>
			Effect.gen(function* () {
				const state = yield* agents.get(id)
				if (state.status === "") {
					return yield* reject(404, `Agent ${id} not found.`)
				}
				if (state.created_at === 0) {
					return yield* retryAfterCommit(`Agent ${id} is not readable yet.`)
				}
				return publicAgent({
					id,
					type: "agent",
					version: state.version,
					current_version_id: AgentVersionId.make(state.current_version_id),
					name: state.name,
					harness: state.harness,
					...(state.replies_only === undefined ? {} : { replies_only: state.replies_only }),
					model: {
						id: state.model_id,
						provider_credential_id: state.provider_credential_id,
						effort: state.model_effort,
					},
					system: state.has_system ? state.system : null,
					description: state.has_description ? state.description : null,
					mcp_servers: decodeMcpServers(state.mcp_servers),
					tools: decodeAgentTools(state.tools),
					skills: decodeAgentSkills(state.skills),
					subagents: decodeAgentSubagents(state.subagents),
					metadata: state.metadata,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				})
			})

		const loadCommittedAgentVersion = (
			id: AgentId,
			version: number,
			agentCommit: { readonly stream: string; readonly version: number } | undefined,
			missingMessage: string,
		) =>
			Effect.gen(function* () {
				const waitTimeout = yield* AgentVersionWaitTimeout
				const headResult = yield* agentViews.get(
					Agent.ref(id),
					agentCommit === undefined ? {} : { atLeast: agentCommit },
				)
				let head = Option.getOrNull(headResult)
				if (head === null && agentCommit === undefined) {
					const waitedHead = yield* agentViews.waitFor(
						Agent.ref(id),
						{ version: { gte: version } },
						{ timeout: waitTimeout },
					)
					head = waitedHead
				}
				const lookupKey = agentVersionLookupKey(id, version)
				const versionResult = yield* agentVersionsByNumber.get(
					lookupKey,
					agentCommit === undefined ? {} : { atLeast: agentCommit, timeout: waitTimeout },
				)
				let minted = Option.getOrNull(versionResult)
				if (minted === null && agentCommit === undefined) {
					const waitedVersion = yield* agentVersionsByNumber.waitFor(
						lookupKey,
						{ version },
						{ timeout: waitTimeout },
					)
					minted = waitedVersion
				}
				if (head === null || minted === null) {
					return yield* reject(500, missingMessage)
				}
				return {
					id,
					type: "agent" as const,
					version: minted.version,
					name: minted.name,
					harness: minted.harness,
					...(minted.replies_only === undefined ? {} : { replies_only: minted.replies_only }),
					model: publicModel(minted.model),
					system: minted.system,
					description: minted.description,
					mcp_servers: minted.mcp_servers,
					tools: minted.tools,
					skills: minted.skills,
					subagents: minted.subagents,
					...resourceMetadataFields(minted.metadata),
					created_at: head.created_at,
					updated_at: minted.created_at,
					archived_at: null,
				}
			}).pipe(orCommitted(committed(id)))

		const archiveCommit = Effect.fnUntraced(function* (id: AgentId, version?: number) {
			if (version === undefined) {
				return yield* agents.send(new ArchiveAgent({ agent_id: id }))
			}
			const { withArchiveInventory } = yield* Effect.promise(() => import("./ArchiveInventory.ts"))
			const receipt = yield* withArchiveInventory(
				list,
				automationViews,
				{ field: "agent_id", id },
				(inventory, capacityId) =>
					guardedArchive.send(
						new ArchiveAgentIfCurrent({
							agent_id: id,
							expected_version: version,
							inventory,
							capacity_id: capacityId,
						}),
					),
			)
			return commitForStream(receipt.commits, `Agent/${id}`)
		})

		const archive = (id: AgentId, version?: number) =>
			archiveAndRead(
				id,
				"Agent",
				archiveCommit(id, version),
				(commit) =>
					agentViews
						.get(Agent.ref(id), commit === undefined ? {} : { atLeast: commit })
						.pipe(Effect.map(Option.map((agent) => (agent === null ? null : publicAgent(agent))))),
				committed(id),
			).pipe(handled)

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const idempotencyKey = headers["idempotency-key"]
					const {
						name,
						harness,
						replies_only: repliesOnly,
						model,
						system,
						description,
						metadata,
						mcp_servers,
						tools: toolInput,
						skills,
						subagents,
					} = normalizeAgentCreateBody(payload)
					const mcpServers = yield* declaredMcpServers(mcp_servers ?? [])
					const serverNames = mcpServers.servers.map((server) => server.name)
					const identity = yield* createIdentity(digest, random, {
						resource: "agent",
						prefix: "agent",
						key: idempotencyKey,
						body: {
							name,
							harness,
							...(repliesOnly === true ? { replies_only: repliesOnly } : {}),
							model,
							system,
							description,
							mcp_servers: mcpServers.servers,
							tools: toolInput ?? [],
							...(skills === undefined ? {} : { skills }),
							...(subagents === undefined ? {} : { subagents }),
							...(metadata === undefined ? {} : { metadata }),
						},
					})
					const id = AgentId.make(identity.id)
					const versionId = AgentVersionId.make(
						idempotencyKey === undefined
							? yield* randomId(random, "aver")
							: yield* idempotentId(digest, "aver", ["create", "agent", "version", idempotencyKey]),
					)
					const existing = idempotencyKey === undefined ? undefined : yield* agents.get(id)
					let toolsText: string
					let skillsText: string
					let subagentsText: string
					if (existing !== undefined && existing.status !== "") {
						toolsText = existing.tools
						skillsText = existing.skills
						subagentsText = existing.subagents
					} else {
						yield* validateExecution(harness, model, idempotencyKey !== undefined)
						const declared = yield* declaredTools(
							yield* imported(toolInput ?? [], serverNames),
							serverNames,
						)
						yield* validateManagedModelTool(harness, model, declared.tools)
						yield* validateBuiltinToolset(repliesOnly, declared.tools)
						toolsText = declared.text
						skillsText = yield* declaredSkills(skills ?? [])
						subagentsText = yield* declaredSubagents(subagents ?? null, {
							harness,
							repliesOnly,
							model,
						})
					}
					const sendOptions = identity.options
					const receipt = yield* createAgent
						.send(
							new CreateAgent({
								agent_id: id,
								version_id: versionId,
								name,
								harness,
								...(repliesOnly === true ? { replies_only: true } : {}),
								model: storedModel(model),
								system,
								description,
								mcp_servers: mcpServers.text,
								tools: toolsText,
								skills: skillsText,
								subagents: subagentsText,
								...(metadata === undefined ? {} : { metadata: encodeResourceMetadata(metadata) }),
							}),
							sendOptions,
						)
						.pipe(Effect.catchTag("AgentAlreadyExists", () => reusedKey))
					return yield* loadCommittedAgentVersion(
						id,
						receipt.reply.version,
						commitForStream(receipt.commits, `Agent/${id}`),
						"Failed to load created agent.",
					)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				list("agent", byResourceName(query), (id) =>
					retrieve(AgentId.make(id)).pipe(Effect.map(publicAgent)),
				).pipe(handled),
			)
			.handle("get", ({ params, query }) =>
				(query.version === undefined
					? retrieve(params.agent_id).pipe(Effect.map(publicAgent))
					: retrieveVersion(params.agent_id, query.version)
				).pipe(handled),
			)
			.handle("listVersions", ({ params, query }) =>
				Effect.gen(function* () {
					const id = params.agent_id
					const head = yield* retrieve(id)
					const committed = yield* agents.get(id)
					const start =
						query.page === undefined
							? committed.version
							: Number(query.page.slice(query.page.lastIndexOf(":") + 1))
					if (
						query.page !== undefined &&
						(!Number.isSafeInteger(start) ||
							start < 1 ||
							start > committed.version ||
							versionPage(id, start) !== query.page)
					) {
						return yield* reject(400, "Invalid agent version page.")
					}
					const size = Math.min(start, query.limit ?? 50)
					const { data, firstOmitted } = yield* hydratePage(
						Array.from({ length: size }, (_, index) => start - index),
						(version) => readVersion(head, version),
					)
					const next = firstOmitted ?? start - size
					return listPage(data, next > 0 ? versionPage(id, next) : null)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const id = params.agent_id
					const {
						version,
						model: modelInput,
						mcp_servers: servers,
						tools: toolsInput,
						skills: skillsInput,
						subagents: subagentsInput,
						metadata: metadataPatch,
						...named
					} = payload
					const head = yield* agents.get(id)
					if (head.status === "") {
						return yield* new AgentNotFound({ agent_id: id })
					}
					if (head.status !== "active") {
						return yield* new AgentArchivedError({ agent_id: id })
					}
					if (version !== undefined && head.version !== version) {
						return yield* new AgentVersionConflict({
							agent_id: id,
							expected_version: version,
							current_version: head.version,
						})
					}
					const declared = servers === undefined ? undefined : yield* declaredMcpServers(servers)
					const serverNames = (declared?.servers ?? decodeMcpServers(head.mcp_servers)).map(
						(server) => server.name,
					)
					const savedTools = decodeAgentTools(head.tools)
					const harness = named.harness ?? head.harness
					const repliesOnly = named.replies_only ?? head.replies_only
					if (!isAgentHarness(harness)) {
						return yield* reject(400, "Choose an available harness to update this agent.")
					}
					const submittedModel =
						modelInput === undefined ? { id: head.model_id } : normalizeAgentModel(modelInput)
					const credentialId =
						submittedModel.provider_credential_id === undefined
							? head.provider_credential_id === ""
								? undefined
								: ProviderCredentialId.make(head.provider_credential_id)
							: submittedModel.provider_credential_id
					const effort =
						submittedModel.effort === undefined
							? isAgentEffort(head.model_effort)
								? head.model_effort
								: undefined
							: submittedModel.effort
					const model = {
						id: submittedModel.id,
						...(credentialId === undefined ? {} : { provider_credential_id: credentialId }),
						...(effort === undefined ? {} : { effort }),
					}
					if (
						named.harness !== undefined ||
						modelInput !== undefined ||
						declared !== undefined ||
						toolsInput !== undefined
					) {
						if (toolsInput === undefined) {
							yield* toolsetsNameServers(savedTools, serverNames)
						}
						yield* validateExecution(harness, model)
					}
					const tools =
						toolsInput === undefined
							? undefined
							: yield* declaredTools(
									yield* imported(toolsInput, serverNames, savedTools),
									serverNames,
								)
					yield* validateManagedModelTool(harness, model, tools?.tools ?? savedTools)
					yield* validateBuiltinToolset(repliesOnly, tools?.tools ?? savedTools)
					const configuration = {
						name: named.name ?? head.name,
						harness,
						...(repliesOnly === undefined ? {} : { replies_only: repliesOnly }),
						model: storedModel(model),
						system:
							named.system === undefined ? (head.has_system ? head.system : null) : named.system,
						description:
							named.description === undefined
								? head.has_description
									? head.description
									: null
								: named.description,
						mcp_servers: declared?.text ?? head.mcp_servers,
						tools: tools?.text ?? head.tools,
						skills: skillsInput === undefined ? head.skills : yield* declaredSkills(skillsInput),
						subagents:
							subagentsInput === undefined &&
							named.harness === undefined &&
							named.replies_only === undefined &&
							modelInput === undefined
								? head.subagents
								: yield* declaredSubagents(
										subagentsInput === undefined
											? decodeAgentSubagents(head.subagents)
											: subagentsInput,
										{ harness, repliesOnly, model },
									),
						metadata:
							metadataPatch === undefined
								? head.metadata
								: yield* applyMetadataPatch(head.metadata, metadataPatch),
					}
					const receipt = yield* updateAgent.send(
						new UpdateAgent({
							agent_id: id,
							expected_version: head.version,
							next_version_id: AgentVersionId.make(yield* randomId(random, "aver")),
							configuration,
						}),
					)
					return yield* loadCommittedAgentVersion(
						id,
						receipt.reply.version,
						commitForStream(receipt.commits, `Agent/${id}`),
						"Failed to load updated agent.",
					)
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) => archive(params.agent_id, query.version))
	}),
)
