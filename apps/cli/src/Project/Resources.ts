import { environmentRuntimeProblem } from "@checkfu/domain/Environment"
import { setupNetworkingProblem } from "@checkfu/authoring/environment-setup"
import { inputEnvelope } from "@checkfu/authoring/openapi"
import type { ResourceKind } from "@checkfu/authoring/project"
import { AGENT_FIELD_DEFAULTS, normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import {
	memoryStoreProjectDefinition,
	vaultProjectDefinition,
} from "@checkfu/sdk/ResourceConfiguration"
import { createHash } from "node:crypto"
import {
	AgentToolInput,
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateBudgetBody,
	UpdateEnvironmentBody,
	UpdateMemoryStoreBody,
	UpdateVaultBody,
	UpdateWebhookBody,
} from "@checkfu/sdk/Api"
import type {
	Agent,
	ApiError,
	Automation,
	Environment,
	CreateBudgetBody,
	CreateWebhookBody,
	Vault,
	Webhook,
} from "@checkfu/sdk/Api"
import {
	agentProjectDefinition,
	automationProjectDefinition,
	automationSessionDefaults,
	canonicalProjectJson,
	lockedProjectJson,
	savedAutomationDefinition,
} from "@checkfu/authoring/project"
import {
	environmentMetadata,
	materializeEnvironmentConfig,
	updatedEnvironmentConfig,
} from "@checkfu/sdk/EnvironmentDefaults"
import {
	AgentId,
	ArtifactId,
	AutomationId,
	BudgetId,
	DEFAULT_AUTOMATION_GRAPH,
	EnvironmentId,
	MemoryStoreId,
	VaultId,
	WebhookId,
	defaultBudgetSoftLimit,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import type {
	AutomationNodes,
	Budget,
	MemoryStoreSnapshot,
	ResourceMetadata,
} from "@checkfu/sdk/Schemas"
import * as Cache from "effect/Cache"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type * as HttpClientError from "effect/http/HttpClientError"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { listAll } from "../ChannelSetup.ts"
import type { CheckfuClient } from "../Client.ts"
import {
	formatClientError,
	isApiErrorEnvelope,
	isNoAnswer,
	isTransientClientError,
	networkFailure,
	usageError,
} from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"
import type { Definition } from "./Source.ts"
import { isJsonArray, isJsonObject } from "./Json.ts"

/** A webhook is deleted rather than archived, so a live one has no archive time. */
type ProjectWebhook = Webhook & { readonly archived_at: DateTime.Utc | null }

export type Resource =
	| Agent
	| Environment
	| Automation
	| MemoryStoreSnapshot
	| Vault
	| ProjectWebhook
	| Budget

const liveWebhook = (webhook: Webhook): ProjectWebhook => ({ ...webhook, archived_at: null })

const webhookDefinition = ({ url, description, event_types, filters }: CreateWebhookBody) => ({
	kind: "webhook" as const,
	body: {
		url: parsePublicHttpsWebhookUrl(url) ?? url,
		description: description ?? "",
		event_types: [...new Set(event_types)],
		filters: Object.fromEntries(Object.entries(filters ?? {}).filter(([, ids]) => ids.length > 0)),
	},
})

const budgetDefinition = (body: CreateBudgetBody) => ({
	kind: "budget" as const,
	body: {
		name: body.name.trim(),
		scope_kind: body.scope_kind ?? "workspace",
		scope_resource_id: body.scope_resource_id ?? null,
		metric: body.metric ?? "total_spend_micro_usd",
		window_kind: body.window_kind ?? "monthly",
		soft_limit: body.soft_limit ?? defaultBudgetSoftLimit(body.hard_limit),
		hard_limit: body.hard_limit,
		action: body.action ?? "alert",
	},
})

/** What a budget counts. Only a create sets it, and a new budget starts its count again. */
export const budgetCreateFields: ReadonlyArray<string> = [
	"scope_kind",
	"scope_resource_id",
	"metric",
	"window_kind",
]

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const decodeAgentTool = Schema.decodeUnknownOption(AgentToolInput)

const projectToolForm = (entry: Schema.JsonObject): Schema.JsonObject => {
	if (entry["type"] !== "openapi_toolset") {
		return entry
	}
	const { source: _source, operations, base_url, document, ...rest } = entry
	if (document !== undefined) {
		return {
			...rest,
			...(base_url === undefined ? {} : { base_url }),
			document_sha256: hashJson(document),
		}
	}
	if (operations === undefined) {
		return entry
	}
	const compiled = Option.getOrUndefined(decodeAgentTool(entry))
	return compiled?.type === "openapi_toolset" && "operations" in compiled
		? {
				...rest,
				base_url: compiled.base_url,
				operations: compiled.operations.map((operation) => ({
					...operation,
					input_schema: inputEnvelope(operation),
				})),
			}
		: entry
}

export const hashJson = (value: unknown): string => sha256(canonicalProjectJson(value))

export const fingerprint = (definition: Parameters<typeof lockedProjectJson>[0]): string =>
	sha256(lockedProjectJson(definition))

const comparableTools = (tools: Schema.JsonArray): string =>
	canonicalProjectJson(tools.map((tool) => (isJsonObject(tool) ? projectToolForm(tool) : tool)))

const requestedImports = (tools: Schema.JsonArray): ReadonlySet<string> =>
	new Set(
		tools.flatMap((tool) =>
			isJsonObject(tool) &&
			tool["type"] === "openapi_toolset" &&
			typeof tool["name"] === "string" &&
			(tool["document"] !== undefined || tool["document_url"] !== undefined)
				? [tool["name"]]
				: [],
		),
	)

const namedToolsets = (tools: Schema.JsonArray): ReadonlyMap<string, Schema.JsonObject> =>
	new Map(
		tools.flatMap((tool) =>
			isJsonObject(tool) && tool["type"] === "openapi_toolset" && typeof tool["name"] === "string"
				? [[tool["name"], tool] as const]
				: [],
		),
	)

const statedEffects = (toolset: Schema.JsonObject | undefined): ReadonlySet<Schema.Json> =>
	new Set(
		(isJsonArray(toolset?.["operations"]) ? toolset["operations"] : []).flatMap((operation) =>
			isJsonObject(operation) && operation["effect"] !== undefined
				? [operation["name"] ?? null]
				: [],
		),
	)

// The API adds sign_in and each operation's effect; compare only those the definition states.
const matchingToolForm = (tools: Schema.JsonArray, desired: Schema.JsonArray): Schema.JsonArray => {
	const importedNames = requestedImports(desired)
	const wanted = namedToolsets(desired)
	return tools.map((tool) => {
		if (
			!isJsonObject(tool) ||
			tool["type"] !== "openapi_toolset" ||
			typeof tool["name"] !== "string"
		) {
			return tool
		}
		const stated = wanted.get(tool["name"])
		const { sign_in: _signIn, ...described } = tool
		const kept = stated?.["sign_in"] === undefined ? described : tool
		if (!importedNames.has(tool["name"])) {
			const effects = statedEffects(stated)
			const operations = kept["operations"]
			if (!isJsonArray(operations)) {
				return kept
			}
			const declared = operations.map((operation) => {
				if (!isJsonObject(operation) || effects.has(operation["name"] ?? null)) {
					return operation
				}
				const { effect: _effect, ...rest } = operation
				return rest
			})
			return Object.fromEntries([...Object.entries(kept), ["operations", declared]])
		}
		const { source, operations: _operations, base_url: _base, ...rest } = kept
		return isJsonObject(source)
			? Object.fromEntries([...Object.entries(rest), ...Object.entries(source)])
			: tool
	})
}

export const remoteBody = (resource: Resource) => {
	switch (resource.type) {
		case "agent":
			return agentProjectDefinition(resource)
		case "environment":
			return {
				kind: "environment",
				body: {
					name: resource.name,
					description: resource.description,
					config: resource.config,
					...(Object.keys(resource.metadata).length === 0 ? {} : { metadata: resource.metadata }),
				},
			}
		case "memory_store":
			return memoryStoreProjectDefinition(resource)
		case "vault":
			return vaultProjectDefinition(resource)
		case "automation":
			return savedAutomationDefinition(resource)
		case "webhook":
			return {
				kind: "webhook",
				body: {
					url: resource.url,
					description: resource.description,
					event_types: resource.event_types,
					filters: resource.filters,
				},
			}
		case "budget":
			return budgetDefinition(resource)
	}
}

export const desiredBody = (
	definition: Definition,
	current: Resource | null = null,
): Definition => {
	switch (definition.kind) {
		case "agent":
			return agentProjectDefinition(
				current?.type === "agent" ? withSavedPins(current, definition.body) : definition.body,
			)
		case "environment": {
			const { name, description, config } = definition.body
			const metadata = environmentMetadata(definition.body.metadata)
			const currentConfig = current?.type === "environment" ? current.config : undefined
			const effectiveConfig =
				currentConfig === undefined
					? materializeEnvironmentConfig(config)
					: updatedEnvironmentConfig(currentConfig, config ?? {})
			return {
				kind: "environment",
				body: {
					name,
					description: description ?? null,
					config: effectiveConfig,
					...(Object.keys(metadata).length === 0 ? {} : { metadata }),
				},
			}
		}
		case "memory_store":
			return memoryStoreProjectDefinition(definition.body)
		case "vault":
			return vaultProjectDefinition(definition.body)
		case "automation":
			return automationProjectDefinition(definition.body)
		case "webhook":
			return webhookDefinition(definition.body)
		case "budget":
			return budgetDefinition(definition.body)
	}
}

const savedPins = (agent: Agent) => ({
	skills: new Map(agent.skills?.map(({ artifact_id, version }) => [artifact_id, version])),
	subagents: new Map(agent.subagents?.agents?.map(({ agent_id, version }) => [agent_id, version])),
})

const withSavedPins = (agent: Agent, desired: Extract<Definition, { kind: "agent" }>["body"]) => {
	const pins = savedPins(agent)
	const { skills, subagents } = desired
	return {
		...desired,
		...(skills === undefined
			? {}
			: {
					skills: skills.map((skill) => {
						const version = skill.version ?? pins.skills.get(skill.artifact_id)
						return version === undefined ? skill : { ...skill, version }
					}),
				}),
		...(subagents?.agents === undefined
			? {}
			: {
					subagents: {
						...subagents,
						agents: subagents.agents.map((child) => {
							const version = child.version ?? pins.subagents.get(child.agent_id)
							return version === undefined ? child : { ...child, version }
						}),
					},
				}),
	}
}

export const configurationFields = (
	kind: ResourceKind,
	body: Definition["body"] | ReturnType<typeof remoteBody>["body"],
) =>
	kind === "agent"
		? {
				...AGENT_FIELD_DEFAULTS,
				metadata: {},
				...body,
				...("model" in body
					? { model: { effort: null, fallbacks: [], ...normalizeAgentModel(body.model) } }
					: {}),
			}
		: kind === "automation"
			? {
					...automationSessionDefaults,
					...DEFAULT_AUTOMATION_GRAPH,
					connections: {},
					run_budget_micro_usd: null,
					platform_triggers: [],
					polling: null,
					metadata: {},
					...body,
					agent: "agent" in body ? (body.agent ?? null) : null,
					environment_id: "environment_id" in body ? (body.environment_id ?? null) : null,
					initial_events: "initial_events" in body ? (body.initial_events ?? null) : null,
				}
			: { metadata: {}, ...body }

export const omitsCredential = (desired: Definition["body"]): boolean =>
	"model" in desired && normalizeAgentModel(desired.model).provider_credential_id === undefined

/** The saved credential of an Agent whose file names none: the API chose it, or a person did. */
export const unnamedCredential = (
	current: Resource,
	desired: Definition["body"],
): string | undefined =>
	current.type === "agent" && omitsCredential(desired)
		? (current.model.provider_credential_id ?? undefined)
		: undefined

/** The saved fields to compare a file with: a credential the file does not name is left out. */
export const savedFields = (current: Resource, desired: Definition["body"]) => {
	const saved = configurationFields(current.type, remoteBody(current).body)
	if (current.type !== "agent" || !("model" in desired) || !("model" in saved)) {
		return saved
	}
	const { provider_credential_id = null, ...model } = normalizeAgentModel(saved.model)
	return {
		...saved,
		model: omitsCredential(desired) ? model : { ...model, provider_credential_id },
	}
}

/** The saved config settings that a file leaves out and an update therefore keeps. */
export const keptSettings = (definition: Definition, current: Resource): ReadonlyArray<string> => {
	if (definition.kind !== "environment" || current.type !== "environment") {
		return []
	}
	const sent = definition.body.config ?? {}
	return "networking" in sent
		? []
		: Object.keys(current.config).filter(
				(field) =>
					field !== "type" &&
					!Object.hasOwn(sent, field) &&
					(field !== "networking" || current.config.networking.type !== "unrestricted"),
			)
}

/** Why the API would refuse this Environment, or this change of it. */
export const environmentProblem = (
	desired: Definition,
	current: Resource | null,
): string | undefined => {
	if (desired.kind !== "environment") {
		return undefined
	}
	const config = materializeEnvironmentConfig(desired.body.config)
	return current?.type === "environment" && current.config.type !== config.type
		? "config.type can only be set when an environment is created. Put the new environment in another file and remove this one with --prune."
		: (environmentRuntimeProblem(config) ?? setupNetworkingProblem(config))
}

/** Why a resource edited outside the project is not overwritten. */
export const remoteChanged = (
	fields: ReadonlyArray<string>,
	definition?: Definition,
	edited: ReadonlyArray<string> = [],
) =>
	`Remote configuration changed. This file differs from it in ${fields.join(", ")}. ${
		edited.length === 0 ? "" : `Since the last apply, ${edited.join(", ")} changed remotely. `
	}${
		definition?.kind === "environment" && definition.body.config?.networking === undefined
			? "It does not set config.networking, so config settings it leaves out are not listed and keep their remote values, even with --force. "
			: ""
	}If someone else applied it, pull their commit first. Update the file to match the remote configuration (--dry-run prints both values). To keep both, first apply the file with only the remote values, then your change. --force overwrites the remote configuration.`

export const configurationChanges = (
	current: Resource,
	desired: Definition["body"],
): Record<string, Schema.Json> => {
	const before = new Map<string, unknown>(Object.entries(savedFields(current, desired)))
	const next =
		current.type === "agent" && "model" in desired ? withSavedPins(current, desired) : desired
	return Object.fromEntries(
		Object.entries<Schema.Json>(configurationFields(current.type, next)).filter(([key, value]) => {
			const previous = before.get(key)
			if (
				current.type === "agent" &&
				key === "tools" &&
				isJsonArray(previous) &&
				isJsonArray(value)
			) {
				return comparableTools(matchingToolForm(previous, value)) !== comparableTools(value)
			}
			return canonicalProjectJson(previous) !== canonicalProjectJson(value)
		}),
	)
}

export const matchesConfiguration = (current: Resource, desired: Definition): boolean =>
	current.type === desired.kind &&
	Object.keys(configurationChanges(current, desired.body)).length === 0

export const resourceRevision = (resource: Resource): number | undefined =>
	resource.type === "automation"
		? resource.revision
		: resource.type === "webhook"
			? resource.definition_revision
			: "version" in resource
				? resource.version
				: undefined

const mountedMemoryStores = (
	resources:
		| ReadonlyArray<{ readonly type: string; readonly memory_store_id?: string }>
		| undefined,
) =>
	(resources ?? []).flatMap((mount) =>
		mount.type === "memory_store" && mount.memory_store_id !== undefined
			? [mount.memory_store_id]
			: [],
	)

type StepAction =
	| Exclude<AutomationNodes[string], { readonly type: "each" }>
	| Extract<AutomationNodes[string], { readonly type: "each" }>["do"]

/** The resources a step names. The return type makes a step type without a case a type error. */
const stepDependencyIds = (action: StepAction): ReadonlyArray<string> => {
	switch (action.type) {
		case "run":
			return [action.automation_id]
		case "parallel":
			return Object.values(action.branches).flatMap((branch) =>
				"start" in branch ? [] : [branch.automation_id],
			)
		case "memory":
			return [action.memory_store_id]
		case "file":
			return action.action === "read" ? [action.file_id] : []
		case "artifact":
			return [action.artifact_id]
		case "sessions":
			return [action.agent_id]
		case "message":
			return [action.session_id]
		case "batch":
			return [
				...(action.agent === undefined ? [] : [action.agent.id]),
				...(action.environment_id === undefined ? [] : [action.environment_id]),
			]
		case "agent":
			return [
				...(action.agent === undefined ? [] : [action.agent.id]),
				...(action.environment_id === undefined ? [] : [action.environment_id]),
				...(action.vault_ids ?? []),
				...mountedMemoryStores(action.resources),
				...(action.criteria?.source === undefined ? [] : [action.criteria.source.artifact_id]),
			]
		case "consolidate":
			return [action.agent_id, action.memory_store_id]
		case "tool":
			return [action.vault_id]
		case "http":
			return action.credential === undefined ? [] : [action.credential.vault_id]
		case "code":
			return Object.values(action.tools ?? {}).map(({ vault_id }) => vault_id)
		case "approve":
		case "decide":
		case "end":
		case "if":
		case "model":
		case "transform":
		case "wait":
			return []
	}
}

export const automationDependencyIds = (body: {
	readonly agent?: string | { readonly id: string } | null
	readonly environment_id?: string | null
	readonly resources?: ReadonlyArray<{ readonly type: string; readonly memory_store_id?: string }>
	readonly vault_ids?: ReadonlyArray<string>
	readonly nodes?: AutomationNodes
	readonly polling?: { readonly credential?: { readonly vault_id: string } } | null
}) => [
	...(body.agent === undefined || body.agent === null
		? []
		: [typeof body.agent === "string" ? body.agent : body.agent.id]),
	...(body.environment_id === undefined || body.environment_id === null
		? []
		: [body.environment_id]),
	...(body.vault_ids ?? []),
	...mountedMemoryStores(body.resources),
	...(body.polling?.credential === undefined ? [] : [body.polling.credential.vault_id]),
	...Object.values(body.nodes ?? {}).flatMap((node) =>
		stepDependencyIds(node.type === "each" ? node.do : node),
	),
]

export const makeAutomationAgentPinResolver = (api: CheckfuClient["api"], capacity: number) =>
	Effect.gen(function* () {
		const pins = yield* Cache.makeWith(
			(agent: string) =>
				api.agents.get({ params: { agent_id: AgentId.make(agent) }, query: {} }).pipe(
					Effect.mapBoth({
						onSuccess: ({ id, version }) => ({ id, version }),
						onFailure: formatClientError,
					}),
				),
			{
				capacity,
				timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
			},
		)
		return (
			definition: Definition,
			selected?: { readonly id: string; readonly version?: number },
		) => {
			if (definition.kind !== "automation" || typeof definition.body.agent !== "string") {
				return Effect.succeed(definition)
			}
			const resolved =
				selected?.id === definition.body.agent && selected.version !== undefined
					? Effect.succeed({ id: AgentId.make(selected.id), version: selected.version })
					: Cache.get(pins, definition.body.agent)
			return resolved.pipe(
				Effect.map((pin): Definition => ({
					...definition,
					body: { ...definition.body, agent: { type: "agent", ...pin } },
				})),
			)
		}
	})

export const invalidSkill = (
	api: CheckfuClient["api"],
	skills: ReadonlyArray<{ readonly artifact_id: string; readonly version?: number }>,
) =>
	Effect.gen(function* () {
		for (const { artifact_id, version } of skills) {
			const inspection = yield* api.artifacts
				.inspectSkill({
					params: { artifact_id: ArtifactId.make(artifact_id) },
					query: version === undefined ? {} : { version },
				})
				.pipe(
					Effect.catch((error) => {
						if (isApiErrorEnvelope(error) && error.error.type === "not_found_error") {
							return Effect.succeed(error.error.message)
						}
						// A key may write the resource without reading Artifacts. The API checks the Skill then.
						if (isApiErrorEnvelope(error) && error.error.type === "permission_error") {
							return Effect.undefined
						}
						return Effect.fail(formatClientError(error))
					}),
				)
			if (inspection === undefined) {
				continue
			}
			if (typeof inspection === "string") {
				return inspection
			}
			if (!inspection.ok) {
				return `Artifact ${artifact_id} version ${inspection.version} cannot be mounted as a Skill because ${inspection.message}.`
			}
		}
		return undefined
	})

export const listLiveAutomations = (api: CheckfuClient["api"]) =>
	Effect.gen(function* () {
		const live: Array<Automation> = []
		const seen = new Set<string>()
		let token: string | undefined
		for (;;) {
			const query = { limit: 100, ...(token === undefined ? {} : { page: token }) }
			const page = yield* api.automations.list({ query }).pipe(Effect.mapError(formatClientError))
			live.push(...page.data.filter(({ archived_at }) => archived_at === null))
			const next: string | null = page.next_page
			if (next === null) {
				return live
			}
			if (seen.has(next)) {
				return yield* networkFailure("The API returned a repeated automation page token.")
			}
			seen.add(next)
			token = next
		}
	})

export const pageQuery = (page: string | undefined) => ({
	query: { limit: 100, ...(page === undefined ? {} : { page }) },
})

export const listResources = (api: CheckfuClient["api"], kind: ResourceKind) => {
	switch (kind) {
		case "agent":
			return listAll<Resource>((page) =>
				api.agents.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "environment":
			return listAll<Resource>((page) =>
				api.environments.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "automation":
			return listAll<Resource>((page) =>
				api.automations.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "memory_store":
			return listAll<Resource>((page) =>
				api.memory_stores.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "vault":
			return listAll<Resource>((page) =>
				api.vaults.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			)
		case "webhook":
			return listAll<Resource>((page) =>
				api.webhooks.list(pageQuery(page)).pipe(
					Effect.mapBoth({
						onSuccess: ({ data, ...rest }) => ({ ...rest, data: data.map(liveWebhook) }),
						onFailure: formatClientError,
					}),
				),
			)
		case "budget":
			// A session's budget ends with its session, so no project declares it.
			return listAll<Resource>((page) =>
				api.budgets.list(pageQuery(page)).pipe(Effect.mapError(formatClientError)),
			).pipe(
				Effect.map((budgets) =>
					budgets.filter((budget) => budget.type !== "budget" || budget.scope_kind !== "session"),
				),
			)
	}
}

type ClientError = ApiError | HttpClientError.HttpClientError | Schema.SchemaError

const retrieve = (
	api: CheckfuClient["api"],
	kind: ResourceKind,
	id: string,
): Effect.Effect<Resource, ClientError> => {
	switch (kind) {
		case "agent":
			return api.agents.get({ params: { agent_id: AgentId.make(id) }, query: {} })
		case "environment":
			return api.environments.get({ params: { environment_id: EnvironmentId.make(id) } })
		case "memory_store":
			return api.memory_stores.get({ params: { memory_store_id: MemoryStoreId.make(id) } })
		case "vault":
			return api.vaults.get({ params: { vault_id: VaultId.make(id) } })
		case "automation":
			return api.automations.get({ params: { automation_id: AutomationId.make(id) } })
		case "webhook":
			return api.webhooks
				.get({ params: { webhook_id: WebhookId.make(id) } })
				.pipe(Effect.map(liveWebhook))
		case "budget":
			return api.budgets.get({ params: { budget_id: BudgetId.make(id) } })
	}
}

export const readRemote = (api: CheckfuClient["api"], kind: ResourceKind, id: string) =>
	retrieve(api, kind, id).pipe(
		Effect.catch((error) =>
			isApiErrorEnvelope(error) && error.error.type === "not_found_error"
				? Effect.succeed(null)
				: Effect.fail(formatClientError(error)),
		),
	)

const transientRead = (error: ClientError): boolean =>
	(isApiErrorEnvelope(error) && error.error.type === "not_found_error") ||
	isTransientClientError(error)

export const confirmCreateReplay = (
	api: CheckfuClient["api"],
	kind: ResourceKind,
	id: string,
	matches: (resource: Resource) => boolean,
) =>
	retrieve(api, kind, id).pipe(
		Effect.retry({
			while: (error) =>
				transientRead(error) &&
				!isNoAnswer(error) &&
				!(isApiErrorEnvelope(error) && error.error.type === "not_found_error"),
			schedule: Schedule.spaced("250 millis"),
			times: 20,
		}),
		Effect.mapError(formatClientError),
		Effect.filterOrFail(matches, () =>
			usageError(
				`Current resource ${id} differs from the confirmed create. Run apply again to reconcile its state.`,
			),
		),
	)

export const confirmResource = (
	result: Resource,
	matches: (resource: Resource) => boolean,
): Effect.Effect<Resource, CliFailure> =>
	matches(result)
		? Effect.succeed(result)
		: Effect.fail(
				networkFailure(
					`The API returned unexpected configuration for ${result.id}. Run apply again to check its state.`,
				),
			)

export const createResource = (
	api: CheckfuClient["api"],
	definition: Definition,
	key: string,
): Effect.Effect<Resource, ClientError> => {
	const headers = { "idempotency-key": key }
	switch (definition.kind) {
		case "agent":
			return api.agents.create({ headers, payload: definition.body })
		case "environment":
			return api.environments.create({ headers, payload: definition.body })
		case "memory_store":
			return api.memory_stores.create({ headers, payload: definition.body })
		case "vault":
			return api.vaults.create({ headers, payload: definition.body })
		case "automation":
			return api.automations.create({ headers, payload: definition.body })
		case "webhook":
			return api.webhooks
				.create({ headers, payload: definition.body })
				.pipe(Effect.map(({ signing_secret: _secret, ...webhook }) => liveWebhook(webhook)))
		case "budget":
			return api.budgets.create({ headers, payload: definition.body })
	}
}

const projectMetadataPatch = (
	current: ResourceMetadata | undefined,
	desired: ResourceMetadata = {},
) =>
	Object.fromEntries<string | null>([
		...Object.keys(current ?? {})
			.filter((key) => !Object.hasOwn(desired, key))
			.map((key) => [key, null] as const),
		...Object.entries(desired),
	])

export const updateResource = (
	api: CheckfuClient["api"],
	definition: Definition,
	current: Resource,
): Effect.Effect<Resource, CliFailure> => {
	const changes = configurationChanges(current, definition.body)
	switch (current.type) {
		case "agent": {
			return Schema.decodeEffect(UpdateAgentBody)({
				...changes,
				...(changes.metadata === undefined
					? {}
					: {
							metadata: projectMetadataPatch(
								current.metadata,
								definition.kind === "agent" ? definition.body.metadata : undefined,
							),
						}),
				version: current.version,
			}).pipe(
				Effect.flatMap((payload) =>
					api.agents.update({
						params: { agent_id: current.id },
						// A server older than fallbacks refuses the field, so an empty list goes only to clear one.
						payload:
							typeof payload.model === "object" &&
							payload.model.fallbacks?.length === 0 &&
							!current.model.fallbacks?.length
								? { ...payload, model: Struct.omit(payload.model, ["fallbacks"]) }
								: payload,
					}),
				),
				Effect.mapError(formatClientError),
			)
		}
		case "environment":
			return Schema.decodeEffect(UpdateEnvironmentBody)({
				...changes,
				...(changes.metadata === undefined
					? {}
					: {
							metadata: projectMetadataPatch(
								current.metadata,
								definition.kind === "environment" ? definition.body.metadata : undefined,
							),
						}),
				version: current.version,
			}).pipe(
				Effect.flatMap((payload) =>
					api.environments.update({ params: { environment_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
		case "memory_store": {
			const { metadata, ...configuration } = changes
			const patch =
				metadata === undefined || definition.kind !== "memory_store"
					? undefined
					: projectMetadataPatch(current.metadata, definition.body.metadata)
			return Schema.decodeEffect(UpdateMemoryStoreBody)({
				...configuration,
				...(patch === undefined ? {} : { metadata: patch }),
				precondition: {
					type: "configuration_sha256",
					configuration_sha256: fingerprint(remoteBody(current)),
				},
			}).pipe(
				Effect.flatMap((payload) =>
					api.memory_stores.update({ params: { memory_store_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
		}
		case "vault": {
			const { metadata, ...configuration } = changes
			const patch =
				metadata === undefined || definition.kind !== "vault"
					? undefined
					: projectMetadataPatch(current.metadata, definition.body.metadata)
			return Schema.decodeEffect(UpdateVaultBody)({
				...configuration,
				...(patch === undefined ? {} : { metadata: patch }),
				precondition: {
					type: "configuration_sha256",
					configuration_sha256: fingerprint(remoteBody(current)),
				},
			}).pipe(
				Effect.flatMap((payload) =>
					api.vaults.update({ params: { vault_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
		}
		case "webhook":
			return Schema.decodeEffect(UpdateWebhookBody)(changes).pipe(
				Effect.flatMap((payload) =>
					api.webhooks.update({ params: { webhook_id: current.id }, payload }),
				),
				Effect.mapBoth({ onSuccess: liveWebhook, onFailure: formatClientError }),
			)
		case "budget":
			// The API moves the old default warning with the cap unless the update pins it.
			return Schema.decodeEffect(UpdateBudgetBody)({
				...(changes.hard_limit === undefined ? {} : { soft_limit: current.soft_limit }),
				...changes,
			}).pipe(
				Effect.flatMap((payload) =>
					api.budgets.update({ params: { budget_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
		case "automation": {
			const graph =
				definition.kind !== "automation" ||
				(changes.start === undefined && changes.nodes === undefined)
					? {}
					: {
							start: definition.body.start ?? DEFAULT_AUTOMATION_GRAPH.start,
							nodes: definition.body.nodes ?? DEFAULT_AUTOMATION_GRAPH.nodes,
						}
			return Schema.decodeEffect(UpdateAutomationBody)({
				...changes,
				...(changes.metadata === undefined
					? {}
					: {
							metadata: projectMetadataPatch(
								current.metadata,
								definition.kind === "automation" ? definition.body.metadata : undefined,
							),
						}),
				...graph,
				revision: current.revision,
			}).pipe(
				Effect.flatMap((payload) =>
					api.automations.update({ params: { automation_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
		}
	}
}

export const archiveResource = (
	api: CheckfuClient["api"],
	current: Resource,
): Effect.Effect<Resource, CliFailure> => {
	switch (current.type) {
		case "agent":
			return api.agents
				.archive({
					params: { agent_id: current.id },
					query: { version: current.version },
				})
				.pipe(Effect.mapError(formatClientError))
		case "environment":
			return api.environments
				.archive({
					params: { environment_id: current.id },
					query: { version: current.version },
				})
				.pipe(Effect.mapError(formatClientError))
		case "memory_store":
			return api.memory_stores
				.archive({
					params: { memory_store_id: current.id },
					query: { configuration_sha256: fingerprint(remoteBody(current)) },
				})
				.pipe(Effect.mapError(formatClientError))
		case "vault":
			return api.vaults
				.archive({
					params: { vault_id: current.id },
					query: { configuration_sha256: fingerprint(remoteBody(current)) },
				})
				.pipe(Effect.mapError(formatClientError))
		case "automation":
			return api.automations
				.archive({
					params: { automation_id: current.id },
					query: { revision: current.revision },
				})
				.pipe(Effect.mapError(formatClientError))
		case "webhook":
			return api.webhooks.delete({ params: { webhook_id: current.id } }).pipe(
				Effect.andThen(DateTime.now),
				Effect.mapBoth({
					onSuccess: (archived_at) => ({ ...current, archived_at }),
					onFailure: formatClientError,
				}),
			)
		case "budget":
			return api.budgets
				.archive({ params: { budget_id: current.id } })
				.pipe(Effect.mapError(formatClientError))
	}
}
