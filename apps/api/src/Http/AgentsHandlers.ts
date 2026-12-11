import { AgentEffort, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import type { AgentHarness, AgentModelWithCredential, WorkspaceId } from "@checkfu/sdk/Schemas"
import {
	ProviderCredentialRegistry,
	formatSavedProviderCredentials,
	listWorkspaceProviderCredentials,
} from "../Connection/ProviderCredentialRegistry.ts"
import {
	harnessModelProvider,
	resolveHarnessModel,
	supportsHarnessModel,
	MAX_MODEL_ID_LENGTH,
} from "@checkfu/harnesses/providers"
import { customHarnessEnabled } from "../Harness/CustomHarnessDeployment.ts"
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
import {
	Agent,
	AgentId,
	ArchiveAgent,
	AgentVersionByNumberView,
	agentVersionLookupKey,
	AgentVersionId,
	AgentView,
	CreateAgent,
	CreateAgentDecision,
	AgentArchivedError,
	AgentNotFound,
	AgentVersionConflict,
	UpdateAgent,
	UpdateAgentDecision,
	MAX_AGENT_SKILLS_TEXT_LENGTH,
	decodeAgentSkills,
	encodeAgentSkills,
	MAX_AGENT_SUBAGENTS_TEXT_LENGTH,
	NO_AGENT_SUBAGENTS,
	decodeAgentSubagents,
	encodeAgentSubagents,
} from "@checkfu/domain/Agent"
import { resourceMetadataFields, encodeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import type {
	AgentSnapshot,
	AgentModel,
	AgentSkills,
	StoredAgentSkill,
	AgentSubagents,
} from "@checkfu/domain/Agent"
import { decodeAgentTools, decodeMcpServers, harnessTools } from "@checkfu/domain/Mcp"
import type { AgentTool } from "@checkfu/domain/Mcp"
import { subagentCredentialConflict } from "@checkfu/harnesses/session-protocol"
import type { SubagentAgent } from "@checkfu/harnesses/session-protocol"
import { MAX_SUBAGENT_NAME_LENGTH, subagentAgentOf } from "../Harness/Subagents.ts"
import { ArtifactId } from "@checkfu/domain/Artifact"
import { makeArtifactInputs } from "./ArtifactInputs.ts"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import {
	configuredApiCustomProviders,
	configuredProviderIds,
	resolveCatalogModel,
} from "../Pi/PiCatalog.ts"
import { CheckfuApi } from "./Api.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { byResourceName, hydratePage, listPage, makeLister } from "./Listing.ts"
import {
	declaredMcpServers,
	declaredTools,
	toolsetsNameServers,
	validateBuiltinToolset,
	validateManagedModelTool,
} from "./AgentToolInputs.ts"
import { OpenApiDocumentFetch, importedTools } from "./OpenApiTools.ts"
import {
	reusedKey,
	archiveAndRead,
	commitForStream,
	handled,
	idempotentId,
	orCommitted,
	recordedAt,
	retryAfterCommit,
	randomId,
	readExisting,
	reject,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"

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
		const configuredProviders = new Set(yield* configuredProviderIds)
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
		const declaredSkills = Effect.fnUntraced(function* (
			skills: AgentSkills,
			workspaceId: WorkspaceId,
		) {
			const names = new Map<string, string>()
			const stored: Array<StoredAgentSkill> = []
			for (const skill of skills) {
				const pinned = yield* artifactVersion(
					{
						...skill,
						artifact_id: ArtifactId.make(skill.artifact_id),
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
			workspaceId: WorkspaceId,
		) {
			const agentId = AgentId.make(entry.agent_id)
			const head = yield* agents.get(agentId)
			if (head.status !== "active" || head.workspace_id !== workspaceId) {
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
			workspaceId: WorkspaceId,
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
				const listed = yield* listedVersion(entry, workspaceId)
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

		const retrieve = (id: AgentId, workspaceId: WorkspaceId) => {
			const ref = Agent.ref(id)
			return readExisting({
				missingFirst: true,
				current: agentViews.get(ref),
				missing: Effect.flatMap(agents.get(id), (committed) =>
					committed.status === "" || committed.workspace_id !== workspaceId
						? reject(404, `Agent ${id} not found.`)
						: Effect.void,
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

		const retrieveVersion = (id: AgentId, version: number, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const head = yield* retrieve(id, workspaceId)
				const committed = yield* agents.get(id)
				if (version > committed.version) {
					return yield* reject(404, `Agent ${id} version ${version} not found.`)
				}
				return yield* readVersion(head, version)
			})

		const providerForModel = (candidateHarness: AgentHarness, modelId: string) => {
			const target = resolveHarnessModel(
				candidateHarness,
				modelId,
				resolveCatalogModel(modelId, customProviders),
				customProviders,
			)
			return target === null
				? undefined
				: harnessModelProvider(candidateHarness, target.provider, target.modelId, customProviders)
		}

		const validateExecution = (
			harness: AgentHarness,
			model: AgentModelWithCredential,
			workspaceId: WorkspaceId,
			options?: {
				readonly emptyCreate?: boolean
				readonly autoResolveCredential?: boolean
			},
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
					return yield* unsupportedModel(model, options?.emptyCreate === true)
				}
				if (!supportsHarnessModel(harness, target, customProviders)) {
					return yield* reject(400, `Harness "${harness}" does not support model "${model.id}".`)
				}
				const provider =
					target === null
						? undefined
						: harnessModelProvider(harness, target.provider, target.modelId, customProviders)
				const credentialId = model.provider_credential_id
				if (credentialId !== undefined && credentialId !== null) {
					if (provider === undefined) {
						return yield* reject(
							400,
							"Select a Checkfu-managed model to use a saved model credential.",
						)
					}
					const registry = yield* ProviderCredentialRegistry
					const credential =
						registry === null
							? null
							: yield* registry.getProviderCredential(credentialId, workspaceId)
					if (credential === null || credential.provider !== provider) {
						return yield* reject(400, "Select an active credential for the model's provider.")
					}
					return model
				}
				if (
					options?.autoResolveCredential === true &&
					credentialId === undefined &&
					provider !== undefined &&
					!configuredProviders.has(provider)
				) {
					const registry = yield* ProviderCredentialRegistry
					if (registry !== null) {
						const matches = yield* listWorkspaceProviderCredentials(registry, workspaceId, provider)
						if (matches.length === 1 && matches[0] !== undefined) {
							return { ...model, provider_credential_id: matches[0].id }
						}
						if (matches.length > 1) {
							return yield* reject(
								400,
								`Multiple saved credentials exist for "${provider}" (${formatSavedProviderCredentials(matches)}). Pass model.provider_credential_id to select one, or set it to null to use deployment credentials.`,
							)
						}
					}
				}
				return model
			})

		const committed = (id: AgentId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* agents.get(id)
				if (state.status === "" || state.workspace_id !== workspaceId) {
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
			workspaceId: WorkspaceId,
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
			}).pipe(orCommitted(committed(id, workspaceId)))

		const archiveCommit = Effect.fnUntraced(function* (
			id: AgentId,
			workspaceId: WorkspaceId,
			version?: number,
		) {
			const head = yield* agents.get(id)
			if (head.status === "" || head.workspace_id !== workspaceId) {
				return yield* new AgentNotFound({ agent_id: id })
			}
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
				workspaceId,
			)
			return commitForStream(receipt.commits, `Agent/${id}`)
		})

		const archive = (id: AgentId, workspaceId: WorkspaceId, version?: number) =>
			archiveAndRead(
				id,
				"Agent",
				archiveCommit(id, workspaceId, version),
				(commit) =>
					agentViews
						.get(Agent.ref(id), commit === undefined ? {} : { atLeast: commit })
						.pipe(Effect.map(Option.map((agent) => (agent === null ? null : publicAgent(agent))))),
				committed(id, workspaceId),
			).pipe(handled)

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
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
					const workspaceScope = workspaceCreationScope(workspaceId)
					const identity = yield* createIdentity(digest, random, {
						resource: "agent",

						key: idempotencyKey,
						scope: workspaceScope,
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
							: yield* idempotentId(digest, "aver", [
									"create",
									"agent",
									"version",
									...workspaceScope,
									idempotencyKey,
								]),
					)
					const existing = idempotencyKey === undefined ? undefined : yield* agents.get(id)
					let resolvedModel = model
					let toolsText: string
					let skillsText: string
					let subagentsText: string
					if (existing !== undefined && existing.status !== "") {
						toolsText = existing.tools
						skillsText = existing.skills
						subagentsText = existing.subagents
					} else {
						resolvedModel = yield* validateExecution(harness, model, workspaceId, {
							emptyCreate: idempotencyKey !== undefined,
							autoResolveCredential: model.provider_credential_id === undefined,
						})
						const declared = yield* declaredTools(
							yield* imported(toolInput ?? [], serverNames),
							serverNames,
						)
						yield* validateManagedModelTool(harness, resolvedModel, declared.tools)
						yield* validateBuiltinToolset(repliesOnly, declared.tools)
						toolsText = declared.text
						skillsText = yield* declaredSkills(skills ?? [], workspaceId)
						subagentsText = yield* declaredSubagents(
							subagents ?? null,
							{
								harness,
								repliesOnly,
								model: resolvedModel,
							},
							workspaceId,
						)
					}
					const sendOptions = identity.options
					const receipt = yield* createAgent
						.send(
							new CreateAgent({
								agent_id: id,
								workspace_id: workspaceId,
								version_id: versionId,
								name,
								harness,
								...(repliesOnly === true ? { replies_only: true } : {}),
								model: storedModel(resolvedModel),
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
						workspaceId,
					)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* list(
						"agent",
						{ ...byResourceName(query), workspace_id: workspaceId },
						(id) => retrieve(AgentId.make(id), workspaceId).pipe(Effect.map(publicAgent)),
					)
				}).pipe(handled),
			)
			.handle("get", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* query.version === undefined
						? retrieve(params.agent_id, workspaceId).pipe(Effect.map(publicAgent))
						: retrieveVersion(params.agent_id, query.version, workspaceId)
				}).pipe(handled),
			)
			.handle("listVersions", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const head = yield* retrieve(id, workspaceId)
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
					const workspaceId = yield* CurrentWorkspace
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
					if (head.status === "" || head.workspace_id !== workspaceId) {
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
					const providerChanged =
						modelInput !== undefined &&
						isAgentHarness(head.harness) &&
						providerForModel(head.harness, head.model_id) !==
							providerForModel(harness, submittedModel.id)
					const credentialId =
						submittedModel.provider_credential_id === undefined
							? providerChanged || head.provider_credential_id === ""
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
					let resolvedModel: AgentModelWithCredential = model
					if (
						named.harness !== undefined ||
						modelInput !== undefined ||
						declared !== undefined ||
						toolsInput !== undefined
					) {
						if (toolsInput === undefined) {
							yield* toolsetsNameServers(savedTools, serverNames)
						}
						resolvedModel = yield* validateExecution(harness, model, workspaceId, {
							autoResolveCredential:
								modelInput !== undefined &&
								submittedModel.provider_credential_id === undefined &&
								(providerChanged || head.provider_credential_id === ""),
						})
					}
					const tools =
						toolsInput === undefined
							? undefined
							: yield* declaredTools(
									yield* imported(toolsInput, serverNames, savedTools),
									serverNames,
								)
					yield* validateManagedModelTool(harness, resolvedModel, tools?.tools ?? savedTools)
					yield* validateBuiltinToolset(repliesOnly, tools?.tools ?? savedTools)
					const configuration = {
						name: named.name ?? head.name,
						harness,
						...(repliesOnly === undefined ? {} : { replies_only: repliesOnly }),
						model: storedModel(resolvedModel),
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
						skills:
							skillsInput === undefined
								? head.skills
								: yield* declaredSkills(skillsInput, workspaceId),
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
										{ harness, repliesOnly, model: resolvedModel },
										workspaceId,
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
						workspaceId,
					)
				}).pipe(handled),
			)
			.handle("archive", ({ params, query }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					archive(params.agent_id, workspaceId, query.version),
				),
			)
	}),
)
