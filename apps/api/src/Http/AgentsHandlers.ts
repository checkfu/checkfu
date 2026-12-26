import type { ExperimentChange } from "../Tenant/TenantExperiments.ts"
import type { TenantAgentMutationResult } from "../Tenant/TenantResourceStore.ts"
import {
	AgentId,
	AgentVersionId,
	MAX_AGENT_SKILLS_TEXT_LENGTH,
	MAX_AGENT_SUBAGENTS_TEXT_LENGTH,
	NO_AGENT_SUBAGENTS,
	decodeAgentMemoryStores,
	decodeAgentSkills,
	encodeAgentMemoryStores,
	decodeAgentSubagents,
	encodeAgentGitIdentity,
	encodeAgentSkills,
	encodeAgentSubagents,
} from "@checkfu/domain/Agent"
import type {
	AgentModel,
	AgentSkills,
	AgentSubagents,
	StoredAgentSkill,
} from "@checkfu/domain/Agent"
import { ArtifactId } from "@checkfu/domain/Artifact"
import { ARCHIVED, LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { decodeAgentTools, decodeMcpServers } from "@checkfu/domain/Mcp"
import type { AgentTool } from "@checkfu/domain/Mcp"
import {
	EMPTY_RESOURCE_METADATA,
	StoredResourceMetadata,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { resolveModelSpecifier } from "@checkfu/pi/providers"
import {
	AGENT_FIELD_DEFAULTS,
	DEFAULT_AGENT_HARNESS,
	normalizeAgentCreateBody,
	normalizeAgentModel,
} from "@checkfu/sdk/AgentInput"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AgentDraft as AgentDraftSchema, RESERVED_TOOL_NAMES } from "@checkfu/sdk/Api"
import { profileMissing } from "./AgentProfiles.ts"
import { keyedAgent } from "./KeyedAgent.ts"
import type { AgentDraft, CreateAgentBody, UpdateAgentBody } from "@checkfu/sdk/Api"
import {
	AgentEffort,
	BROWSER_TOOL_NAMES,
	ProviderCredentialId,
	isWorkspaceModelAlias,
} from "@checkfu/sdk/Schemas"
import type { AgentMemoryStores, AgentModelWithCredential, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { providersForModel } from "../Connection/WorkspaceProviders.ts"
import { MAX_SUBAGENT_NAME_LENGTH } from "../Harness/Subagents.ts"
import { browserEnabled, browserWarnings } from "../Pi/PiBrowserBindings.ts"
import { ObjectUpdating } from "../Placement.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	agentMemoryStoresField,
	decodeHandoffTools,
	encodeHandoffTools,
	gitIdentityField,
	handoffToolsField,
	maxToolCallsField,
	modelFallbacksField,
} from "../Tenant/TenantResourceHelpers.ts"
import type {
	TenantAgentRecord,
	TenantAgentVersionRecord,
	TenantListingUpsertRow,
} from "../Tenant/TenantStore.ts"
import { settledVersion } from "../Session/UnpinnedVersion.ts"
import {
	declaredMcpServers,
	declaredTools,
	toolsetsNameServers,
	validateBuiltinToolset,
} from "./AgentToolInputs.ts"
import { CheckfuApi, statusOf } from "./Api.ts"
import { callerMay } from "./ApiKeyAuth.ts"
import { LIST_MODELS, makeModelCheck } from "./ModelCheck.ts"
import { requireBackupKey } from "./ModelFallbacks.ts"
import { checkAutomationArchiveConflict, refuseWhileClaimed } from "./ArchiveInventory.ts"
import { makeArtifactInputs } from "../Artifacts/ArtifactInputs.ts"
import {
	handled,
	sha256Json,
	idempotentId,
	orCommitted,
	randomId,
	recordedAt,
	reject,
	requireEmptyBody,
	reusedKey,
	rejectArchived,
	rejectStaleVersion,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { LIST_PAGE_BYTES, hydratePage, listPage, pageBytesWith } from "./Listing.ts"
import { OpenApiDocumentFetch, importedTools } from "./OpenApiTools.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import { workspaceModelToOpen } from "../Workspaces/WorkspaceModels.ts"

export { IsSupportedAgentModel } from "./ModelCheck.ts"

// A toolset from an MCP server or an OpenAPI document names its tools only when it is reached.
const refuseUnknownHandoffTools = (
	handoffTools: ReadonlyArray<string>,
	tools: ReadonlyArray<AgentTool>,
	mcpServerCount: number,
) => {
	if (
		mcpServerCount > 0 ||
		tools.some((tool) => tool.type === "mcp_toolset" || tool.type === "openapi_toolset")
	) {
		return Effect.void
	}
	const known = new Set([
		...RESERVED_TOOL_NAMES,
		...BROWSER_TOOL_NAMES,
		...tools.flatMap((tool) => (tool.type === "custom" ? [tool.name] : [])),
	])
	const unknown = handoffTools.filter((name) => !known.has(name))
	return unknown.length === 0
		? Effect.void
		: reject(
				400,
				`handoff_tools names ${unknown.map((name) => `"${name}"`).join(", ")}, which is none of this agent's tools.`,
			)
}

const NO_AGENT_SKILLS = "[]"
const NO_SKILL_HISTORY = "[]"
const utf8 = new TextEncoder()

const versionPage = (id: AgentId, version: number): string =>
	`page_${encodeURIComponent(id)}:${version}`

const isAgentEffort = Schema.is(AgentEffort)

const storedModel = (model: AgentModelWithCredential): AgentModel => ({
	id: model.id,
	provider_credential_id: model.provider_credential_id ?? "",
	effort: model.effort ?? "",
	...(model.fallbacks === undefined ? {} : { fallbacks: model.fallbacks }),
})

const publicModel = ({
	id,
	provider_credential_id,
	effort,
	fallbacks,
}: AgentModel): AgentModelWithCredential => ({
	id,
	...(provider_credential_id === "" ? {} : { provider_credential_id }),
	...(isAgentEffort(effort) ? { effort } : {}),
	...(fallbacks === undefined ? {} : { fallbacks }),
})

// Wilson score interval for a binomial proportion at 95% confidence.
const interval = (count: number, n: number) => {
	if (n === 0) {
		return null
	}
	const z = 1.959963984540054
	const p = count / n
	const center = p + (z * z) / (2 * n)
	const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)
	return {
		// Exact at the ends, where rounding leaves a trace.
		low: count === 0 ? 0 : (center - margin) / (1 + (z * z) / n),
		high: count === n ? 1 : (center + margin) / (1 + (z * z) / n),
	}
}

const appendSkillHistory = (
	history: string,
	previous: string,
	version: number,
	next: string,
): string => {
	if (next === previous) {
		return history
	}
	let entries: Array<unknown> = []
	try {
		const parsed: unknown = JSON.parse(history)
		if (Array.isArray(parsed)) {
			entries = parsed
		}
	} catch {
		entries = []
	}
	let nextSkills: ReadonlyArray<unknown> = []
	try {
		const parsed: unknown = JSON.parse(next)
		if (Array.isArray(parsed)) {
			nextSkills = parsed
		}
	} catch {
		nextSkills = []
	}
	return JSON.stringify([...entries, { version, skills: nextSkills }])
}

const agentListingRow = (
	record: TenantAgentRecord,
	status: typeof LISTED | typeof ARCHIVED,
	created: boolean,
): TenantListingUpsertRow => ({
	kind: "agent",
	id: record.id,
	workspace_id: record.workspace_id,
	created_at:
		status === ARCHIVED
			? (record.archived_at ?? record.updated_at)
			: created
				? record.created_at
				: record.updated_at,
	agent_id: null,
	status,
	resource_created_at: created ? record.created_at : null,
	resource_name_search: status === LISTED ? listingSearchKey(record.name) : null,
	resource_name_version: status === LISTED ? record.version : null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

/** An update less where it goes: the fields to change, and the version it expects. */
type AgentUpdate = Omit<UpdateAgentBody, "target">

/** What an update sends to leave a field as a new agent has it. */
const NEW_AGENT = {
	...AGENT_FIELD_DEFAULTS,
	system: null,
	description: null,
} satisfies Required<Omit<AgentUpdate, "version" | "name" | "model" | "metadata">>

/** The update that makes an agent what the payload says, clearing what it leaves out. */
const replacingAgent = (head: TenantAgentRecord, payload: CreateAgentBody): AgentUpdate => {
	const model = normalizeAgentModel(payload.model)
	const { metadata = {} } = resourceMetadataFields(StoredResourceMetadata.make(head.metadata_json))
	return {
		...NEW_AGENT,
		...payload,
		model: { ...model, effort: model.effort ?? null, fallbacks: model.fallbacks ?? [] },
		metadata: {
			...Object.fromEntries(Object.keys(metadata).map((name) => [name, null])),
			...payload.metadata,
		},
	}
}

const agentDraftJson = Schema.fromJsonString(Schema.toCodecJson(AgentDraftSchema))
const decodeAgentDraftOption = Schema.decodeUnknownOption(agentDraftJson)
const encodeAgentDraft = Schema.encodeSync(agentDraftJson)

/** The agent's saved, unpublished change; null when it has none, or when what is stored no longer decodes. */
const decodeAgentDraft = (text: string): AgentDraft | null =>
	text === "" ? null : Option.getOrNull(decodeAgentDraftOption(text))

const asksForBrowser = (tools: ReadonlyArray<AgentTool>) =>
	tools.some((tool) => tool.type === "browser_toolset")

const agentResource = (browser: boolean) => (record: TenantAgentRecord) => ({
	id: AgentId.make(record.id),
	type: "agent" as const,
	version: record.version,
	name: record.name,
	replies_only: record.replies_only,
	model: publicModel({
		id: record.model_id,
		provider_credential_id: record.provider_credential_id,
		effort: record.model_effort,
		...modelFallbacksField(record.model_fallbacks),
	}),
	system: record.has_system ? record.system : null,
	description: record.has_description ? record.description : null,
	mcp_servers: decodeMcpServers(record.mcp_servers),
	tools: decodeAgentTools(record.tools),
	...browserWarnings(browser, asksForBrowser(decodeAgentTools(record.tools))),
	skills: decodeAgentSkills(record.skills),
	subagents: decodeAgentSubagents(record.subagents),
	...(record.requires_action_timeout_seconds === 0
		? {}
		: { requires_action_timeout_seconds: record.requires_action_timeout_seconds }),
	...gitIdentityField(record.git_identity),
	...(record.default_model_spend_limit_micro_usd === null
		? {}
		: { default_model_spend_limit_micro_usd: record.default_model_spend_limit_micro_usd }),
	...agentMemoryStoresField(record.memory_stores),
	...(record.turn_timeout_seconds === null
		? {}
		: { turn_timeout_seconds: record.turn_timeout_seconds }),
	...(record.stream_idle_timeout_seconds === null
		? {}
		: { stream_idle_timeout_seconds: record.stream_idle_timeout_seconds }),
	...(record.max_identical_tool_calls === null
		? {}
		: { max_identical_tool_calls: record.max_identical_tool_calls }),
	...maxToolCallsField(record.max_tool_calls_per_turn),
	...handoffToolsField(record.handoff_tools),
	...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
	draft: decodeAgentDraft(record.draft_json),
	created_at: recordedAt(record.created_at),
	updated_at: recordedAt(record.updated_at),
	archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
})

const agentVersionResource =
	(browser: boolean) => (head: TenantAgentRecord, snapshot: TenantAgentVersionRecord) => ({
		id: AgentId.make(head.id),
		type: "agent" as const,
		version: snapshot.version,
		name: snapshot.name,
		replies_only: snapshot.replies_only,
		model: publicModel({
			id: snapshot.model_id,
			provider_credential_id: snapshot.provider_credential_id,
			effort: snapshot.model_effort,
			...modelFallbacksField(snapshot.model_fallbacks),
		}),
		system: snapshot.has_system ? snapshot.system : null,
		description: snapshot.has_description ? snapshot.description : null,
		mcp_servers: decodeMcpServers(snapshot.mcp_servers),
		tools: decodeAgentTools(snapshot.tools),
		...browserWarnings(browser, asksForBrowser(decodeAgentTools(snapshot.tools))),
		skills: decodeAgentSkills(snapshot.skills),
		subagents: decodeAgentSubagents(snapshot.subagents),
		...(snapshot.requires_action_timeout_seconds === 0
			? {}
			: { requires_action_timeout_seconds: snapshot.requires_action_timeout_seconds }),
		...gitIdentityField(snapshot.git_identity),
		...(snapshot.default_model_spend_limit_micro_usd === null
			? {}
			: { default_model_spend_limit_micro_usd: snapshot.default_model_spend_limit_micro_usd }),
		...agentMemoryStoresField(snapshot.memory_stores),
		...(snapshot.turn_timeout_seconds === null
			? {}
			: { turn_timeout_seconds: snapshot.turn_timeout_seconds }),
		...(snapshot.stream_idle_timeout_seconds === null
			? {}
			: { stream_idle_timeout_seconds: snapshot.stream_idle_timeout_seconds }),
		...(snapshot.max_identical_tool_calls === null
			? {}
			: { max_identical_tool_calls: snapshot.max_identical_tool_calls }),
		...maxToolCallsField(snapshot.max_tool_calls_per_turn),
		...handoffToolsField(snapshot.handoff_tools),
		...resourceMetadataFields(StoredResourceMetadata.make(snapshot.metadata_json)),
		draft: null,
		created_at: recordedAt(head.created_at),
		updated_at: recordedAt(snapshot.created_at),
		archived_at: head.archived_at === null ? null : recordedAt(head.archived_at),
	})

const memoryStoreIdOf = (store: AgentMemoryStores[number]) =>
	store.type === "default" ? null : store.memory_store_id

export const AgentsLive = HttpApiBuilder.group(CheckfuApi, "agents", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const browser = yield* browserEnabled
		const render = agentResource(browser)
		const renderVersion = agentVersionResource(browser)
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const { customProviders, configuredProviders, providerForModel, validateExecution } =
			yield* makeModelCheck
		const documentFetch = yield* OpenApiDocumentFetch
		const imported = (
			tools: Parameters<typeof importedTools>[0],
			servers: ReadonlyArray<string>,
			stored?: ReadonlyArray<AgentTool>,
		) =>
			importedTools(tools, servers, stored).pipe(
				Effect.provideService(OpenApiDocumentFetch, documentFetch),
			)
		const { artifactVersion, inspectSkill } = yield* makeArtifactInputs

		const publishEvent = (input: {
			readonly event_type: WebhookPublicationEventType
			readonly resource_id: string
			readonly change: number | "archived"
			readonly workspace_id: WorkspaceId
			readonly occurred_at: number
		}) =>
			Effect.gen(function* () {
				if (webhookEvents === undefined) {
					return
				}
				yield* webhookEvents
					.publish({
						event_id: `evt_agent_${input.resource_id}_${input.change}`,
						event_type: input.event_type,
						resource_type: "agent",
						resource_id: input.resource_id,
						workspace_id: input.workspace_id,
						occurred_at: input.occurred_at,
					})
					.pipe(Effect.ignore)
			})

		const declaredMemoryStores = Effect.fnUntraced(function* (
			stores: AgentMemoryStores,
			workspaceId: WorkspaceId,
		) {
			for (const store of stores) {
				if (store.type === "default") {
					continue
				}
				const found = yield* tenants.forTenant(workspaceId).getMemoryStoreV2(store.memory_store_id)
				if (found === null || found.status === "deleted" || found.workspace_id !== workspaceId) {
					return yield* reject(404, `Memory store ${store.memory_store_id} not found.`, {
						code: ERROR_CODES.resourceNotFound,
						resource_id: store.memory_store_id,
					})
				}
				if (found.status !== "active") {
					return yield* reject(
						409,
						`Memory store ${store.memory_store_id} is archived. Remove it from memory_stores.`,
						{
							code: ERROR_CODES.resourceArchived,
							resource_id: store.memory_store_id,
						},
					)
				}
			}
			return encodeAgentMemoryStores(stores)
		})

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

		const activeSubagent = Effect.fnUntraced(function* (id: string, workspaceId: WorkspaceId) {
			const head = yield* tenants.forTenant(workspaceId).getAgentV2(AgentId.make(id))
			if (head === null || head.status !== "active" || head.workspace_id !== workspaceId) {
				return yield* reject(400, `Subagent ${id} is not an active agent.`)
			}
			return head
		})

		const listedVersion = Effect.fnUntraced(function* (
			entry: NonNullable<AgentSubagents["agents"]>[number],
			workspaceId: WorkspaceId,
		) {
			const tenant = tenants.forTenant(workspaceId)
			const agentId = AgentId.make(entry.agent_id)
			const head = yield* activeSubagent(entry.agent_id, workspaceId)
			const version = entry.version ?? settledVersion(head)
			if (version > head.version) {
				return yield* reject(400, `Subagent ${entry.agent_id} has no version ${version}.`)
			}
			const snapshot = yield* tenant.getAgentVersionV2(agentId, version)
			if (snapshot === null) {
				return yield* reject(400, `Subagent ${entry.agent_id} has no version ${version}.`)
			}
			return {
				version: snapshot.version,
				name: snapshot.name,
				harness: snapshot.harness,
				replies_only: snapshot.replies_only,
				model: {
					id: snapshot.model_id,
					provider_credential_id: snapshot.provider_credential_id,
					effort: snapshot.model_effort,
					...modelFallbacksField(snapshot.model_fallbacks),
				},
				system: snapshot.has_system ? snapshot.system : null,
				description: snapshot.has_description ? snapshot.description : null,
				mcp_servers: decodeMcpServers(snapshot.mcp_servers),
				tools: decodeAgentTools(snapshot.tools),
			}
		})

		const declaredSubagents = Effect.fnUntraced(function* (
			subagents: AgentSubagents | null,
			coordinator: {
				readonly repliesOnly: boolean | undefined
				readonly model: AgentModelWithCredential
			},
			workspaceId: WorkspaceId,
		) {
			if (subagents === null) {
				return NO_AGENT_SUBAGENTS
			}
			if (coordinator.repliesOnly === true) {
				return yield* reject(400, "A replies_only agent cannot run subagents.")
			}
			const pinned: Array<{ agent_id: string; version: number }> = []
			const names = new Set<string>()
			for (const entry of subagents.agents ?? []) {
				const listed = yield* listedVersion(entry, workspaceId)
				const named = `Subagent ${entry.agent_id} (version ${listed.version})`
				if (listed.harness !== "pi") {
					return yield* reject(400, `${named} must use the pi harness.`)
				}
				if (listed.replies_only === true) {
					return yield* reject(400, `${named} is replies_only and cannot work as a subagent.`)
				}
				const answered = listed.tools.find(
					(tool) => tool.type === "custom" && tool.url === undefined,
				)
				if (answered !== undefined) {
					return yield* reject(
						400,
						`${named} declares a custom tool with no url. Nobody reads a subagent's session to answer it: give the tool a url.`,
					)
				}
				if (listed.name.length > MAX_SUBAGENT_NAME_LENGTH) {
					return yield* reject(
						400,
						`${named} has a name longer than ${MAX_SUBAGENT_NAME_LENGTH} characters, which subagents are called by.`,
					)
				}
				if (names.has(listed.name)) {
					return yield* reject(
						400,
						`Two listed subagents are named "${listed.name}". The model picks subagents by name.`,
					)
				}
				const target = resolveModelSpecifier(listed.model.id, {
					customProviders: yield* providersForModel(listed.model.id, customProviders, workspaceId),
				})
				if (target === null && !isWorkspaceModelAlias(listed.model.id)) {
					return yield* reject(
						400,
						`${named} uses an unsupported model "${listed.model.id}". ${LIST_MODELS}`,
					)
				}
				names.add(listed.name)
				pinned.push({ agent_id: entry.agent_id, version: listed.version })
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

		/** Refuses a version that uses a skill, subagent or memory store that is gone or archived. */
		const requireParts = (
			source: TenantAgentVersionRecord,
			workspaceId: WorkspaceId,
			refusal: string,
			/** Stores the agent names already, which an update keeps unchecked too. */
			keptStores: AgentMemoryStores = [],
		) =>
			Effect.gen(function* () {
				yield* declaredSkills(decodeAgentSkills(source.skills), workspaceId)
				for (const { agent_id } of decodeAgentSubagents(source.subagents)?.agents ?? []) {
					yield* activeSubagent(agent_id, workspaceId)
				}
				const kept = new Set(keptStores.map(memoryStoreIdOf))
				yield* declaredMemoryStores(
					decodeAgentMemoryStores(source.memory_stores).filter(
						(store) => !kept.has(memoryStoreIdOf(store)),
					),
					workspaceId,
				)
			}).pipe(
				handled,
				Effect.catchIf(
					(error) => [400, 404, 409].includes(statusOf(error)),
					(error) => reject(400, `Version ${source.version} ${refusal}. ${error.error.message}`),
				),
			)

		/** An agent's own model, checked; or the workspace's, which must be set and brings its own credential. */
		const validateAgentModel = (
			model: AgentModelWithCredential,
			workspaceId: WorkspaceId,
			options: Parameters<typeof validateExecution>[2],
		) =>
			Effect.gen(function* () {
				const { id } = model
				if (!isWorkspaceModelAlias(id)) {
					return yield* validateExecution(model, workspaceId, options)
				}
				if (
					typeof model.provider_credential_id === "string" ||
					(model.fallbacks ?? []).length > 0
				) {
					return yield* reject(
						400,
						`"${id}" is the workspace's model and runs on its credential, so it takes no provider_credential_id and no fallbacks. Send fallbacks: [] to drop the ones the agent has.`,
					)
				}
				yield* workspaceModelToOpen(tenants, workspaceId, id).pipe(
					Effect.catchTag("WorkspaceModelUnset", ({ message }) => reject(400, message)),
				)
				return model
			})

		/** Every fallback must be a model the agent could run on: known, not retired, and on its credential's provider. */
		const validateFallbacks = (
			model: AgentModelWithCredential,
			workspaceId: WorkspaceId,
			named: ReadonlyArray<string> = [],
		) =>
			Effect.forEach(
				model.fallbacks ?? [],
				({ id }) =>
					Effect.gen(function* () {
						yield* validateExecution({ id }, workspaceId, { named })
						const provider = yield* providerForModel(id, workspaceId)
						const hasCredential = typeof model.provider_credential_id === "string"
						yield* requireBackupKey({ id, provider }, hasCredential, configuredProviders)
						if (hasCredential && provider !== (yield* providerForModel(model.id, workspaceId))) {
							return yield* reject(
								400,
								`Fallback model "${id}" must use the provider of the agent's credential.`,
							)
						}
					}),
				{ discard: true },
			)

		/**
		 * Checks an update against the agent as it is. In publish mode it also saves the result as the
		 * next version (and drops the draft when the update is that draft); in draft mode it saves nothing.
		 */
		const recorded = Effect.fnUntraced(function* (
			workspaceId: WorkspaceId,
			id: AgentId,
			updated: TenantAgentMutationResult,
		) {
			const tenant = tenants.forTenant(workspaceId)
			if (updated.status === "not_found") {
				return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
			}
			if (updated.status === "archived") {
				return yield* rejectArchived("Agent is archived and cannot be modified.", id)
			}
			if (updated.status === "version_conflict") {
				const experiment = yield* tenant.getExperiment(workspaceId, id)
				return yield* reject(
					409,
					experiment?.state === "running"
						? "The agent has a running experiment. Promote or discard it first."
						: "The agent changed. Read it, then send this change again.",
				)
			}
			if (updated.status !== "ok") {
				return yield* reject(500, "Failed to update agent.")
			}
			yield* tenant.recordListingRows([agentListingRow(updated.agent, LISTED, false)], [])
			yield* publishEvent({
				event_type: "agent.updated",
				resource_id: id,
				change: updated.agent.version,
				workspace_id: workspaceId,
				occurred_at: updated.agent.updated_at,
			})
			return updated.agent
		})
		type Publication = Omit<
			Parameters<ReturnType<typeof tenants.forTenant>["updateAgentV2"]>[0],
			"id" | "expected_version" | "version_id" | "skill_history"
		>
		const publish = Effect.fnUntraced(function* (
			workspace: WorkspaceId,
			id: AgentId,
			head: TenantAgentRecord,
			fields: Publication,
		) {
			// A tenant object of v0.0.9 has neither setting, and would drop it and answer that it saved.
			const storedFallbacks: string | undefined = head.model_fallbacks
			if (
				storedFallbacks === undefined &&
				((fields.model_fallbacks ?? "[]") !== "[]" ||
					typeof fields.max_tool_calls_per_turn === "number")
			) {
				return yield* Effect.die(new ObjectUpdating({ method: "updateAgentV2" }))
			}
			const updated = yield* tenants.forTenant(workspace).updateAgentV2({
				...fields,
				id,
				expected_version: head.version,
				version_id: AgentVersionId.make(yield* randomId(random, "aver")),
				skill_history: appendSkillHistory(
					head.skill_history,
					head.skills,
					head.version + 1,
					fields.skills,
				),
			})
			return yield* recorded(workspace, id, updated)
		})
		const updateAgent = Effect.fnUntraced(function* (
			workspaceId: WorkspaceId,
			id: AgentId,
			payload: AgentUpdate,
			mode:
				| {
						readonly type: "publish"
						readonly clearDraft: boolean
						readonly experiment?: ExperimentChange
				  }
				| { readonly type: "draft" },
		) {
			const tenant = tenants.forTenant(workspaceId)
			const {
				version,
				model: modelInput,
				mcp_servers: servers,
				tools: toolsInput,
				skills: skillsInput,
				subagents: subagentsInput,
				memory_stores: memoryStoresInput,
				metadata: metadataPatch,
				...named
			} = payload
			const head = yield* tenant.getAgentV2(id)
			if (head === null || head.workspace_id !== workspaceId) {
				return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
			}
			if (head.status !== "active") {
				return yield* rejectArchived("Agent is archived and cannot be modified.", id)
			}
			if (version !== undefined && head.version !== version) {
				return yield* rejectStaleVersion("Agent", head.version)
			}
			const declared = servers === undefined ? undefined : yield* declaredMcpServers(servers)
			const serverNames = (declared?.servers ?? decodeMcpServers(head.mcp_servers)).map(
				(server) => server.name,
			)
			const savedTools = decodeAgentTools(head.tools)
			const repliesOnly = named.replies_only ?? head.replies_only
			const submittedModel =
				modelInput === undefined ? { id: head.model_id } : normalizeAgentModel(modelInput)
			const providerChanged =
				modelInput !== undefined &&
				(yield* providerForModel(head.model_id, workspaceId)) !==
					(yield* providerForModel(submittedModel.id, workspaceId))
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
				...(submittedModel.fallbacks === undefined
					? modelFallbacksField(head.model_fallbacks)
					: { fallbacks: submittedModel.fallbacks }),
			}
			let resolvedModel: AgentModelWithCredential = model
			if (modelInput !== undefined || declared !== undefined || toolsInput !== undefined) {
				if (toolsInput === undefined) {
					yield* toolsetsNameServers(savedTools, serverNames)
				}
				const named = [
					head.model_id,
					...(modelFallbacksField(head.model_fallbacks).fallbacks ?? []).map(({ id }) => id),
				]
				resolvedModel = yield* validateAgentModel(model, workspaceId, {
					named,
					autoResolveCredential:
						modelInput !== undefined &&
						submittedModel.provider_credential_id === undefined &&
						(providerChanged || head.provider_credential_id === ""),
				})
				yield* validateFallbacks(resolvedModel, workspaceId, named)
			}
			const tools =
				toolsInput === undefined
					? undefined
					: yield* declaredTools(yield* imported(toolsInput, serverNames, savedTools), serverNames)
			yield* validateBuiltinToolset(repliesOnly, tools?.tools ?? savedTools)
			const nextName = named.name ?? head.name
			const nextModel = storedModel(resolvedModel)
			const nextModelFallbacks = JSON.stringify(nextModel.fallbacks ?? [])
			const nextSystem =
				named.system === undefined ? (head.has_system ? head.system : null) : named.system
			const nextDescription =
				named.description === undefined
					? head.has_description
						? head.description
						: null
					: named.description
			const nextMcpServers = declared?.text ?? head.mcp_servers
			const nextTools = tools?.text ?? head.tools
			const nextSkills =
				skillsInput === undefined ? head.skills : yield* declaredSkills(skillsInput, workspaceId)
			const keptSubagents = decodeAgentSubagents(head.subagents)
			const nextSubagents =
				subagentsInput === undefined &&
				named.replies_only === undefined &&
				modelInput === undefined &&
				(keptSubagents?.agents ?? []).length === 0
					? head.subagents
					: yield* declaredSubagents(
							subagentsInput === undefined ? keptSubagents : subagentsInput,
							{ repliesOnly, model: resolvedModel },
							workspaceId,
						)
			const nextActionTimeout =
				named.requires_action_timeout_seconds === undefined
					? head.requires_action_timeout_seconds
					: (named.requires_action_timeout_seconds ?? 0)
			const nextGitIdentity =
				named.git_identity === undefined
					? head.git_identity
					: encodeAgentGitIdentity(named.git_identity)
			const nextDefaultSpendLimit =
				named.default_model_spend_limit_micro_usd === undefined
					? head.default_model_spend_limit_micro_usd
					: named.default_model_spend_limit_micro_usd
			const nextMemoryStores =
				memoryStoresInput === undefined
					? head.memory_stores
					: yield* declaredMemoryStores(memoryStoresInput, workspaceId)
			const nextTurnTimeout =
				named.turn_timeout_seconds === undefined
					? head.turn_timeout_seconds
					: named.turn_timeout_seconds
			const nextStreamIdleTimeout =
				named.stream_idle_timeout_seconds === undefined
					? head.stream_idle_timeout_seconds
					: named.stream_idle_timeout_seconds
			const nextMaxIdenticalToolCalls =
				named.max_identical_tool_calls === undefined
					? head.max_identical_tool_calls
					: named.max_identical_tool_calls
			const nextMaxToolCallsPerTurn =
				named.max_tool_calls_per_turn === undefined
					? head.max_tool_calls_per_turn
					: named.max_tool_calls_per_turn
			const nextHandoffTools =
				named.handoff_tools === undefined
					? head.handoff_tools
					: encodeHandoffTools(named.handoff_tools)
			yield* refuseUnknownHandoffTools(
				decodeHandoffTools(nextHandoffTools),
				tools?.tools ?? savedTools,
				decodeMcpServers(nextMcpServers).length,
			)
			const nextMetadataJson =
				metadataPatch === undefined
					? head.metadata_json
					: yield* applyMetadataPatch(
							StoredResourceMetadata.make(head.metadata_json),
							metadataPatch,
						)
			// A tenant object still on the release before this one has no fallbacks column.
			const storedFallbacks: string | undefined = head.model_fallbacks
			const unchanged =
				nextName === head.name &&
				head.harness === DEFAULT_AGENT_HARNESS &&
				repliesOnly === head.replies_only &&
				nextModel.id === head.model_id &&
				nextModel.provider_credential_id === head.provider_credential_id &&
				nextModel.effort === head.model_effort &&
				nextModelFallbacks === (storedFallbacks ?? "[]") &&
				nextSystem === (head.has_system ? head.system : null) &&
				nextDescription === (head.has_description ? head.description : null) &&
				nextMcpServers === head.mcp_servers &&
				nextTools === head.tools &&
				nextSkills === head.skills &&
				nextSubagents === head.subagents &&
				nextActionTimeout === head.requires_action_timeout_seconds &&
				nextGitIdentity === head.git_identity &&
				nextDefaultSpendLimit === head.default_model_spend_limit_micro_usd &&
				nextMemoryStores === head.memory_stores &&
				nextTurnTimeout === head.turn_timeout_seconds &&
				nextStreamIdleTimeout === head.stream_idle_timeout_seconds &&
				nextMaxIdenticalToolCalls === head.max_identical_tool_calls &&
				nextMaxToolCallsPerTurn === head.max_tool_calls_per_turn &&
				nextHandoffTools === head.handoff_tools &&
				nextMetadataJson === head.metadata_json
			if (mode.type === "draft") {
				return head
			}
			if (unchanged) {
				if (mode.experiment) {
					return yield* reject(409, "An experiment needs a draft that changes the agent.")
				}
				if (mode.clearDraft && head.draft_json !== "") {
					const cleared = yield* tenant.setAgentDraftV2({
						id,
						expected_version: head.version,
						draft_json: "",
					})
					return cleared.status === "ok" ? cleared.agent : head
				}
				return head
			}
			return yield* publish(workspaceId, id, head, {
				name: nextName,
				harness: DEFAULT_AGENT_HARNESS,
				replies_only: repliesOnly,
				model_id: nextModel.id,
				provider_credential_id: nextModel.provider_credential_id,
				model_effort: nextModel.effort,
				model_fallbacks: nextModelFallbacks,
				has_system: nextSystem !== null,
				system: nextSystem ?? "",
				has_description: nextDescription !== null,
				description: nextDescription ?? "",
				mcp_servers: nextMcpServers,
				tools: nextTools,
				skills: nextSkills,
				subagents: nextSubagents,
				requires_action_timeout_seconds: nextActionTimeout,
				git_identity: nextGitIdentity,
				default_model_spend_limit_micro_usd: nextDefaultSpendLimit,
				memory_stores: nextMemoryStores,
				turn_timeout_seconds: nextTurnTimeout,
				stream_idle_timeout_seconds: nextStreamIdleTimeout,
				max_identical_tool_calls: nextMaxIdenticalToolCalls,
				max_tool_calls_per_turn: nextMaxToolCallsPerTurn,
				handoff_tools: nextHandoffTools,
				clear_draft: mode.clearDraft,
				...(mode.experiment ? { experiment: mode.experiment } : {}),
				metadata_json: nextMetadataJson,
			})
		})

		const profiles = Effect.fnUntraced(function* (id: AgentId, name: string | null) {
			const workspace = yield* CurrentWorkspace
			const tenant = tenants.forTenant(workspace)
			const head = yield* tenant.getAgentV2(id)
			if (!head || head.workspace_id !== workspace) {
				return yield* reject(404, "Agent not found.")
			}
			return yield* tenant.agentProfiles(workspace, id, name)
		})
		const saveProfile = Effect.fnUntraced(function* (
			id: AgentId,
			name: string,
			target: { readonly version?: number; readonly follow?: "latest" },
			generation: number | null,
		) {
			const workspace = yield* CurrentWorkspace
			if ((target.version === undefined) === (target.follow === undefined)) {
				return yield* reject(400, "Choose either a version or follow latest.")
			}
			const tenant = tenants.forTenant(workspace)
			if (target.version !== undefined) {
				const source = yield* tenant.getAgentVersionV2(id, target.version)
				if (source?.workspace_id === workspace) {
					yield* requireParts(source, workspace, `cannot be used by profile ${name}`)
				}
			}
			const result = yield* tenant.saveAgentProfile(
				workspace,
				id,
				name,
				target.version ?? null,
				generation,
			)
			if (result.status === "missing") {
				const head = yield* tenant.getAgentV2(id)
				return yield* reject(
					404,
					head === null || head.workspace_id !== workspace
						? "Agent not found."
						: head.status === "active"
							? `The agent has no version ${target.version}.`
							: "The agent is archived.",
				)
			}
			if (result.status === "conflict") {
				const [held] = yield* tenant.agentProfiles(workspace, id, name)
				if (generation === null) {
					return yield* reject(
						409,
						held === undefined
							? "The agent has 50 profiles, the most it can have."
							: `The agent already has a profile ${name}, at generation ${held.generation}. Move it to change it.`,
					)
				}
				return yield* reject(
					409,
					held === undefined
						? `The agent has no profile ${name}. Create it first.`
						: `Profile ${name} is at generation ${held.generation}, not ${generation}. Read it, then send its current generation.`,
				)
			}
			return result.profile
		})
		const createAgent = Effect.fnUntraced(function* (
			payload: CreateAgentBody,
			idempotencyKey: string | undefined,
			keyedId?: AgentId,
		) {
			const workspaceId = yield* CurrentWorkspace
			const tenant = tenants.forTenant(workspaceId)
			const {
				name,
				replies_only: repliesOnly,
				model,
				system,
				description,
				metadata,
				mcp_servers,
				tools: toolInput,
				skills,
				subagents,
				requires_action_timeout_seconds: actionTimeout,
				git_identity: gitIdentity,
				default_model_spend_limit_micro_usd: defaultSpendLimit,
				memory_stores: memoryStores,
				turn_timeout_seconds: turnTimeout,
				stream_idle_timeout_seconds: streamIdleTimeout,
				max_identical_tool_calls: maxIdenticalToolCalls,
				max_tool_calls_per_turn: maxToolCallsPerTurn,
				handoff_tools: handoffTools,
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
					// Keys already claimed hash the body with this value.
					harness: DEFAULT_AGENT_HARNESS,
					...(repliesOnly === true ? { replies_only: repliesOnly } : {}),
					model,
					system,
					description,
					mcp_servers: mcpServers.servers,
					tools: toolInput ?? [],
					...(skills === undefined ? {} : { skills }),
					...(subagents === undefined ? {} : { subagents }),
					...(actionTimeout === undefined
						? {}
						: { requires_action_timeout_seconds: actionTimeout }),
					...(gitIdentity === undefined ? {} : { git_identity: gitIdentity }),
					...(defaultSpendLimit === undefined
						? {}
						: { default_model_spend_limit_micro_usd: defaultSpendLimit }),
					...(memoryStores === undefined ? {} : { memory_stores: memoryStores }),
					...(turnTimeout === undefined ? {} : { turn_timeout_seconds: turnTimeout }),
					...(streamIdleTimeout === undefined
						? {}
						: { stream_idle_timeout_seconds: streamIdleTimeout }),
					...(maxIdenticalToolCalls === undefined
						? {}
						: { max_identical_tool_calls: maxIdenticalToolCalls }),
					...(maxToolCallsPerTurn === undefined
						? {}
						: { max_tool_calls_per_turn: maxToolCallsPerTurn }),
					...(handoffTools === undefined ? {} : { handoff_tools: handoffTools }),
					...(metadata === undefined ? {} : { metadata }),
				},
			})
			const id = keyedId ?? AgentId.make(identity.id)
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
			const existing = idempotencyKey === undefined ? null : yield* tenant.getAgentV2(id)
			let resolvedModel = model
			let toolsText: string
			let skillsText: string
			let subagentsText: string
			let memoryStoresText: string
			if (existing !== null) {
				toolsText = existing.tools
				skillsText = existing.skills
				subagentsText = existing.subagents
				memoryStoresText = existing.memory_stores
			} else {
				resolvedModel = yield* validateAgentModel(model, workspaceId, {
					emptyCreate: idempotencyKey !== undefined,
					autoResolveCredential: model.provider_credential_id === undefined,
				})
				yield* validateFallbacks(resolvedModel, workspaceId)
				const declared = yield* declaredTools(
					yield* imported(toolInput ?? [], serverNames),
					serverNames,
				)
				yield* validateBuiltinToolset(repliesOnly, declared.tools)
				yield* refuseUnknownHandoffTools(handoffTools ?? [], declared.tools, serverNames.length)
				toolsText = declared.text
				skillsText = yield* declaredSkills(skills ?? [], workspaceId)
				memoryStoresText = yield* declaredMemoryStores(memoryStores ?? [], workspaceId)
				subagentsText = yield* declaredSubagents(
					subagents ?? null,
					{
						repliesOnly,
						model: resolvedModel,
					},
					workspaceId,
				)
			}
			const nextModel = storedModel(resolvedModel)
			const metadataJson =
				metadata === undefined ? EMPTY_RESOURCE_METADATA : encodeResourceMetadata(metadata)
			if (
				existing === null &&
				((nextModel.fallbacks ?? []).length > 0 || typeof maxToolCallsPerTurn === "number")
			) {
				// A tenant object of v0.0.9 would drop these too, and a new agent has no row to tell by. It lacks
				// this method, so asking it for no files ends the request with a retry before the agent is saved.
				yield* tenant.getFiles([])
			}
			const created = yield* tenant.createAgentV2({
				id,
				workspace_id: workspaceId,
				version_id: versionId,
				name,
				harness: DEFAULT_AGENT_HARNESS,
				replies_only: repliesOnly === true,
				model_id: nextModel.id,
				provider_credential_id: nextModel.provider_credential_id,
				model_effort: nextModel.effort,
				model_fallbacks: JSON.stringify(nextModel.fallbacks ?? []),
				has_system: system !== null,
				system: system ?? "",
				has_description: description !== null,
				description: description ?? "",
				mcp_servers: mcpServers.text,
				tools: toolsText,
				skills: skillsText,
				skill_history: appendSkillHistory(NO_SKILL_HISTORY, NO_AGENT_SKILLS, 1, skillsText),
				subagents: subagentsText,
				requires_action_timeout_seconds: actionTimeout ?? 0,
				git_identity: encodeAgentGitIdentity(gitIdentity),
				default_model_spend_limit_micro_usd: defaultSpendLimit ?? null,
				memory_stores: memoryStoresText,
				turn_timeout_seconds: turnTimeout ?? null,
				stream_idle_timeout_seconds: streamIdleTimeout ?? null,
				max_identical_tool_calls: maxIdenticalToolCalls ?? null,
				max_tool_calls_per_turn: maxToolCallsPerTurn ?? null,
				handoff_tools: encodeHandoffTools(handoffTools ?? []),
				metadata_json: metadataJson,
				...(identity.options === undefined
					? {}
					: {
							idempotency_key_hash: identity.id,
							idempotency_fingerprint: identity.options.commandId,
						}),
			})
			if (created.status === "erasing") {
				return yield* rejectWorkspaceErasing(workspaceId)
			}
			if (created.status === "conflict" || created.status === "already_exists") {
				return yield* reusedKey
			}
			yield* tenants.directory.registerAgentDirectory(created.agent.id, workspaceId)
			if (created.status === "created") {
				yield* tenant.recordListingRows([agentListingRow(created.agent, LISTED, true)], [])
				yield* publishEvent({
					event_type: "agent.created",
					resource_id: created.agent.id,
					change: created.agent.version,
					workspace_id: workspaceId,
					occurred_at: created.agent.created_at,
				})
				return render(created.agent)
			}
			const v1 = yield* tenant.getAgentVersionV2(created.agent.id, 1)
			return v1 === null
				? render(created.agent)
				: { ...renderVersion(created.agent, v1), archived_at: null }
		})
		const agentOfKey = (key: string) =>
			Effect.flatMap(CurrentWorkspace, (workspaceId) =>
				keyedAgent(digest, tenants.forTenant(workspaceId), key, workspaceId),
			)

		/** An experiment with its results. State and token come from one row, so a token stands for the state shown with it. */
		const readExperiment = (workspace: WorkspaceId, agent: AgentId, experimentId?: string) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspace)
				const experiment = yield* tenant.getExperiment(workspace, agent, experimentId)
				if (experiment === null) {
					return null
				}
				const groups = yield* tenant.groupRunIndex(
					{ workspace_id: workspace, agent_id: agent, experiment_id: experiment.id },
					"version",
				)
				const goals = yield* tenant.experimentGoals(workspace, experiment.id)
				const arm = (version: number) => {
					const row = groups.find((g) => g.key === `${agent}:${version}`)
					const runs = row?.runs ?? 0
					const completed = row?.completed ?? 0
					const failed = row?.failed ?? 0
					return {
						version,
						runs,
						completed,
						failed,
						completion_95: interval(completed, runs),
						failure_95: interval(failed, runs),
						p50_duration_ms: row?.p50_duration_ms ?? null,
						p90_duration_ms: row?.p90_duration_ms ?? null,
						cost_micro_usd: row?.cost_micro_usd ?? 0,
						unpriced_requests: row?.unpriced_requests ?? 0,
						goals: goals
							.filter((goal) => goal.version === version)
							.map(({ goal_id, hits, runs: measured }) => ({
								goal_id,
								hits,
								runs: measured,
								rate: hits / measured,
								rate_95: interval(hits, measured),
							})),
					}
				}
				return {
					id: experiment.id,
					state: experiment.state,
					share: experiment.share,
					confirmation: experiment.confirmation,
					baseline: arm(experiment.baseline),
					candidate: arm(experiment.candidate),
				}
			})

		return handlers
			.handle("createProfile", ({ params, payload }) =>
				saveProfile(params.agent_id, payload.name, payload, null).pipe(handled),
			)
			.handle("moveProfile", ({ params, payload }) =>
				saveProfile(params.agent_id, params.name, payload, payload.generation).pipe(handled),
			)
			.handle("listProfiles", ({ params }) =>
				Effect.gen(function* () {
					return { data: yield* profiles(params.agent_id, null) }
				}).pipe(handled),
			)
			.handle("getProfile", ({ params }) =>
				Effect.gen(function* () {
					const [profile] = yield* profiles(params.agent_id, params.name)
					if (!profile) {
						return yield* profileMissing(params.agent_id, params.name)
					}
					return profile
				}).pipe(handled),
			)
			.handle("experiment", ({ params, query }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const experiment = yield* readExperiment(workspace, params.agent_id, query.experiment_id)
					if (experiment === null) {
						return yield* reject(404, "No matching experiment.")
					}
					return experiment
				}).pipe(handled),
			)
			.handle("changeExperiment", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspace)
					const id = params.agent_id
					const head = yield* tenant.getAgentV2(id)
					if (!head || head.workspace_id !== workspace || head.status !== "active") {
						return yield* reject(404, "Active agent not found.")
					}
					const next = yield* randomId(random, "confirm")
					// The change is committed here, so nothing below may answer with an error or with another caller's token.
					const changedExperiment = (experimentId: string) =>
						Effect.gen(function* () {
							const experiment = (yield* callerMay("agents:read"))
								? yield* readExperiment(workspace, id, experimentId).pipe(
										orCommitted(Effect.succeed(null)),
									)
								: null
							return experiment?.confirmation === next
								? { id: experimentId, experiment }
								: { id: experimentId }
						})
					if (payload.type === "plan") {
						const key = yield* randomId(random, "exp")
						if (decodeAgentDraft(head.draft_json)?.base_version !== head.version) {
							return yield* reject(
								409,
								'Save the change to try as a draft first: update the agent with target "draft".',
							)
						}
						const hash = yield* sha256Json(digest, head.draft_json)
						if (
							!(yield* tenant.planExperiment(
								workspace,
								id,
								head.version,
								head.draft_json,
								hash,
								payload.share,
								key,
								next,
							))
						) {
							const active = yield* tenant.getExperiment(workspace, id)
							return yield* reject(
								409,
								active?.state === "draft"
									? "The agent already has a planned experiment. Apply or discard it first."
									: active?.state === "running"
										? "The agent already has a running experiment. Promote or discard it first."
										: "The agent changed. Read it and plan the experiment again.",
							)
						}
						return yield* changedExperiment(key)
					}
					const current = yield* tenant.getExperiment(workspace, id)
					if (!current || current.confirmation !== payload.confirmation) {
						return yield* reject(409, "Read the current experiment before confirming a change.")
					}
					const confirmation = payload.confirmation
					if (payload.type === "promote" && current.state === "draft") {
						return yield* reject(409, "Apply the planned experiment before you promote it.")
					}
					if (payload.type === "undo" && current.state !== "promoted") {
						return yield* reject(409, "Only a promoted experiment can be undone.")
					}
					if (
						(payload.type === "apply" && current.state === "running") ||
						(payload.type !== "undo" &&
							(current.state === "promoted" || current.state === "discarded"))
					) {
						return yield* reject(409, `This experiment is already ${current.state}.`)
					}
					if (payload.type === "apply") {
						const draft = decodeAgentDraft(head.draft_json)
						if (
							!draft ||
							current.state !== "draft" ||
							head.version !== current.baseline ||
							current.draft_hash !== (yield* sha256Json(digest, head.draft_json))
						) {
							return yield* reject(
								409,
								"The planned draft changed. Discard the plan and create another.",
							)
						}
						yield* updateAgent(
							workspace,
							id,
							{ ...draft.changes, version: current.baseline },
							{
								type: "publish",
								clearDraft: true,
								experiment: { type: "apply", confirmation, next, draft: head.draft_json },
							},
						)
					} else if (
						payload.type === "promote" ||
						(payload.type === "discard" && current.state === "draft")
					) {
						if (
							!(yield* tenant.finishExperiment(workspace, id, payload.type, confirmation, next))
						) {
							return yield* reject(409, "The experiment cannot make this change.")
						}
					} else {
						if (head.version !== current.candidate) {
							return yield* reject(
								409,
								`Version ${head.version} was published after the candidate. Roll back to version ${current.baseline} instead.`,
							)
						}
						const baseline = yield* tenant.getAgentVersionV2(id, current.baseline)
						if (!baseline || baseline.workspace_id !== workspace) {
							return yield* reject(409, "The baseline is unavailable.")
						}
						yield* publish(workspace, id, head, {
							...baseline,
							experiment: { type: payload.type, confirmation, next },
						})
					}
					return yield* changedExperiment(current.id)
				}).pipe(handled),
			)
			.handle("create", ({ payload, headers }) =>
				createAgent(payload, headers["idempotency-key"]).pipe(handled),
			)
			.handle("putByKey", ({ params, payload }) =>
				Effect.gen(function* () {
					const { id, head } = yield* agentOfKey(params.key)
					if (head === null) {
						return yield* createAgent(payload, undefined, id)
					}
					return render(
						yield* updateAgent(yield* CurrentWorkspace, id, replacingAgent(head, payload), {
							type: "publish",
							clearDraft: false,
						}),
					)
				}).pipe(
					Effect.retry({
						times: 3,
						while: (error) => "type" in error && error.error.type === "conflict_error",
					}),
					handled,
				),
			)
			.handle("getByKey", ({ params }) =>
				Effect.gen(function* () {
					const { head } = yield* agentOfKey(params.key)
					return head === null
						? yield* reject(404, `No active agent has the key ${params.key}.`)
						: render(head)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const name = query.name?.trim() ?? ""
					const listOptions = {
						workspace_id: workspaceId,
						include_archived: query.include_archived ?? false,
						...(name === "" ? {} : { name_contains: name }),
						order: query.order ?? ("desc" as const),
						...(query.page === undefined ? {} : { cursor: query.page }),
						limit: query.limit ?? 50,
					}
					const page = yield* tenant.listAgentsV2(listOptions)
					const rendered = page.data.map(render)
					let bytes = 0
					let fitCount = rendered.length
					for (const [index, resource] of rendered.entries()) {
						const size = utf8.encode(JSON.stringify(resource)).length
						const next = pageBytesWith(bytes, index, size)
						if (index > 0 && next > LIST_PAGE_BYTES) {
							fitCount = index
							break
						}
						bytes = next
					}
					if (fitCount < rendered.length) {
						const capped = yield* tenant.listAgentsV2({ ...listOptions, limit: fitCount })
						return listPage(capped.data.map(render), capped.next_cursor)
					}
					return listPage(rendered, page.next_cursor)
				}).pipe(handled),
			)
			.handle("get", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getAgentV2(id)
					if (head === null || head.workspace_id !== workspaceId) {
						return yield* reject(404, `Agent ${id} not found.`, { resource_id: id })
					}
					if (query.version === undefined) {
						return render(head)
					}
					if (query.version > head.version) {
						return yield* reject(404, `Agent ${id} version ${query.version} not found.`)
					}
					const snapshot = yield* tenant.getAgentVersionV2(id, query.version)
					if (snapshot === null) {
						return yield* reject(404, `Agent ${id} version ${query.version} not found.`)
					}
					return renderVersion(head, snapshot)
				}).pipe(handled),
			)
			.handle("listVersions", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getAgentV2(id)
					if (head === null || head.workspace_id !== workspaceId) {
						return yield* reject(404, `Agent ${id} not found.`, { resource_id: id })
					}
					const start =
						query.page === undefined
							? head.version
							: Number(query.page.slice(query.page.lastIndexOf(":") + 1))
					if (
						query.page !== undefined &&
						(!Number.isSafeInteger(start) ||
							start < 1 ||
							start > head.version ||
							versionPage(id, start) !== query.page)
					) {
						return yield* reject(400, "Invalid agent version page.")
					}
					const page = yield* tenant.listAgentVersionsV2({
						agent_id: id,
						order: "desc",
						after_version: start + 1,
						limit: query.limit ?? 50,
					})
					const { data, lastHandled, firstOmitted } = yield* hydratePage(page.data, (snapshot) =>
						Effect.succeed(renderVersion(head, snapshot)),
					)
					const next =
						firstOmitted !== undefined
							? firstOmitted.version
							: page.next_cursor !== null && lastHandled !== undefined
								? lastHandled.version - 1
								: 0
					return listPage(data, next > 0 ? versionPage(id, next) : null)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const { target, ...update } = payload
					if (target !== "draft") {
						return render(
							yield* updateAgent(workspaceId, id, update, { type: "publish", clearDraft: false }),
						)
					}
					const tenant = tenants.forTenant(workspaceId)
					const { version, ...fields } = update
					const before = yield* tenant.getAgentV2(id)
					const stored = before?.workspace_id === workspaceId ? before.draft_json : ""
					const kept = decodeAgentDraft(stored)
					if (stored !== "" && kept === null) {
						return yield* reject(
							409,
							"The agent's saved draft cannot be read, so this save did not replace it. Update the agent without a target to change it directly.",
							{ resource_id: id },
						)
					}
					const changes = { ...kept?.changes, ...fields }
					const head = yield* updateAgent(
						workspaceId,
						id,
						version === undefined ? changes : { ...changes, version },
						{ type: "draft" },
					)
					const draftedAt = yield* Clock.currentTimeMillis
					const saved = yield* tenant.setAgentDraftV2({
						id,
						expected_version: head.version,
						draft_json: encodeAgentDraft({
							base_version: head.version,
							updated_at: recordedAt(draftedAt),
							changes,
						}),
					})
					if (saved.status === "not_found") {
						return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
					}
					if (saved.status === "archived") {
						return yield* rejectArchived("Agent is archived and cannot be modified.", id)
					}
					if (saved.status === "version_conflict") {
						return yield* rejectStaleVersion("Agent")
					}
					if (saved.status !== "ok") {
						return yield* reject(500, "Failed to save the agent's draft.")
					}
					return render(saved.agent)
				}).pipe(handled),
			)
			.handle("rollback", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const id = params.agent_id
					const tenant = tenants.forTenant(workspace)
					const head = yield* tenant.getAgentV2(id)
					if (head === null || head.workspace_id !== workspace) {
						return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
					}
					if (head.status !== "active") {
						return yield* rejectArchived("Agent is archived and cannot be modified.", id)
					}
					if (head.version !== payload.version) {
						return yield* rejectStaleVersion("Agent", head.version)
					}
					if (payload.to_version === head.version) {
						return yield* reject(400, "Choose an earlier agent version.")
					}
					const source = yield* tenant.getAgentVersionV2(id, payload.to_version)
					if (source === null || source.workspace_id !== workspace) {
						return yield* reject(404, "Agent version not found.")
					}
					yield* requireParts(
						source,
						workspace,
						"cannot be restored",
						decodeAgentMemoryStores(head.memory_stores),
					)
					return render(yield* publish(workspace, id, head, source))
				}).pipe(handled),
			)
			.handle("publish", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const head = yield* tenants.forTenant(workspaceId).getAgentV2(id)
					if (head === null || head.workspace_id !== workspaceId) {
						return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
					}
					const draft = decodeAgentDraft(head.draft_json)
					if (draft === null) {
						return yield* reject(409, "Agent has no draft to publish.", { resource_id: id })
					}
					const update =
						payload.version === undefined
							? draft.changes
							: { ...draft.changes, version: payload.version }
					return render(
						yield* updateAgent(workspaceId, id, update, { type: "publish", clearDraft: true }),
					)
				}).pipe(handled),
			)
			.handle("archive", ({ params, query, request }) =>
				Effect.gen(function* () {
					yield* requireEmptyBody(
						request,
						"Agent archive takes no body. Pass version in the query string.",
					)
					const workspaceId = yield* CurrentWorkspace
					const id = params.agent_id
					const version = query.version
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getAgentV2(id)
					if (head === null || head.workspace_id !== workspaceId) {
						return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
					}
					if (head.status === "archived") {
						return render(head)
					}
					if (version !== undefined && head.version !== version) {
						return yield* rejectStaleVersion("Agent", head.version)
					}
					yield* checkAutomationArchiveConflict(tenants, { field: "agent_id", id }, workspaceId)
					const archived = yield* refuseWhileClaimed(
						workspaceId,
						tenant.archiveAgentV2({ id, expected_version: version ?? null }),
					)
					if (archived.status === "not_found") {
						return yield* reject(404, `Agent ${id} does not exist.`, { resource_id: id })
					}
					if (archived.status === "version_conflict") {
						return yield* rejectStaleVersion("Agent")
					}
					if (archived.status !== "ok") {
						return yield* reject(500, "Failed to archive agent.")
					}
					yield* tenant.recordListingRows([agentListingRow(archived.agent, ARCHIVED, false)], [])
					yield* publishEvent({
						event_type: "agent.archived",
						resource_id: id,
						change: "archived",
						workspace_id: workspaceId,
						occurred_at: archived.agent.archived_at ?? archived.agent.updated_at,
					})
					return render(archived.agent)
				}).pipe(handled),
			)
	}),
)
