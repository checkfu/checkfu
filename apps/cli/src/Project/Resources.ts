import { inputEnvelope } from "@checkfu/authoring/openapi"
import type { ResourceKind } from "@checkfu/authoring/project"
import {
	memoryStoreProjectDefinition,
	vaultProjectDefinition,
} from "@checkfu/sdk/ResourceConfiguration"
import { createHash } from "node:crypto"
import {
	AgentToolInput,
	UpdateAgentBody,
	UpdateEnvironmentBody,
	UpdateMemoryStoreBody,
	UpdateVaultBody,
} from "@checkfu/sdk/Api"
import type { Agent, ApiError, Environment, Vault } from "@checkfu/sdk/Api"
import { agentProjectDefinition, canonicalProjectJson } from "@checkfu/authoring/project"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { AgentId, EnvironmentId, MemoryStoreId, VaultId } from "@checkfu/sdk/Schemas"
import type { MemoryStoreSnapshot, ResourceMetadata } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as HttpClientError from "effect/http/HttpClientError"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type { CheckfuClient } from "../Client.ts"
import {
	apiErrorStatus,
	formatClientError,
	isApiErrorEnvelope,
	isTransientHttpError,
	isTransientHttpStatus,
	networkFailure,
	usageError,
} from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"
import type { Definition } from "./Source.ts"

export type Resource = Agent | Environment | MemoryStoreSnapshot | Vault

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const isJsonArray = (value: unknown): value is Schema.JsonArray => Array.isArray(value)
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
			document_sha256: sha256(canonicalProjectJson(document)),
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

export const fingerprint = (value: unknown): string => sha256(canonicalProjectJson(value))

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

const matchingToolForm = (tools: Schema.JsonArray, desired: Schema.JsonArray): Schema.JsonArray => {
	const importedNames = requestedImports(desired)
	return tools.map((tool) => {
		if (
			!isJsonObject(tool) ||
			tool["type"] !== "openapi_toolset" ||
			typeof tool["name"] !== "string" ||
			!importedNames.has(tool["name"])
		) {
			return tool
		}
		const { source, operations: _operations, base_url: _base, ...rest } = tool
		return isJsonObject(source)
			? Object.fromEntries([...Object.entries(rest), ...Object.entries(source)])
			: tool
	})
}

export const remoteBody = (resource: Resource) => {
	switch (resource.type) {
		case "agent": {
			const { harness, ...agent } = resource
			const normalized = agentProjectDefinition(agent)
			return { ...normalized, body: { ...normalized.body, harness } }
		}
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
	}
}

export const desiredBody = (
	definition: Definition,
	current: Resource | null = null,
): Definition => {
	switch (definition.kind) {
		case "agent":
			return agentProjectDefinition(definition.body)
		case "environment": {
			const { name, description, config } = definition.body
			const metadata = environmentMetadata(definition.body.metadata)
			const currentConfig = current?.type === "environment" ? current.config : undefined
			const effectiveConfig =
				currentConfig === undefined || config?.networking !== undefined
					? materializeEnvironmentConfig(config)
					: {
							...currentConfig,
							...(config?.packages === undefined ? {} : { packages: config.packages }),
							...(config?.setup === undefined ? {} : { setup: config.setup }),
						}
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
	}
}

const matchingSkillPins = (saved: Schema.JsonArray, desired: Schema.JsonArray): Schema.JsonArray =>
	saved.map((skill, index) => {
		const wanted = desired[index]
		return isJsonObject(skill) && isJsonObject(wanted) && wanted["version"] === undefined
			? Object.fromEntries(Object.entries(skill).filter(([key]) => key !== "version"))
			: skill
	})

const comparableSubagents = (saved: unknown, desired: Schema.Json): string =>
	canonicalProjectJson(
		typeof saved === "object" &&
			saved !== null &&
			"agents" in saved &&
			isJsonArray(saved.agents) &&
			isJsonObject(desired) &&
			isJsonArray(desired["agents"])
			? { ...saved, agents: matchingSkillPins(saved.agents, desired["agents"]) }
			: saved,
	)

export const configurationFields = (
	kind: ResourceKind,
	body: Definition["body"] | ReturnType<typeof remoteBody>["body"],
) =>
	kind === "agent"
		? {
				mcp_servers: [],
				tools: [],
				skills: [],
				subagents: null,
				replies_only: false,
				metadata: {},
				...body,
			}
		: { metadata: {}, ...body }

export const configurationChanges = (
	current: Resource,
	desired: Definition["body"],
): Record<string, Schema.Json> => {
	const before = new Map<string, unknown>(
		Object.entries(configurationFields(current.type, remoteBody(current).body)),
	)
	return Object.fromEntries(
		Object.entries<Schema.Json>(configurationFields(current.type, desired)).filter(
			([key, value]) => {
				const previous = before.get(key)
				if (
					current.type === "agent" &&
					key === "tools" &&
					isJsonArray(previous) &&
					isJsonArray(value)
				) {
					return comparableTools(matchingToolForm(previous, value)) !== comparableTools(value)
				}
				if (
					current.type === "agent" &&
					key === "skills" &&
					isJsonArray(previous) &&
					isJsonArray(value)
				) {
					return (
						canonicalProjectJson(matchingSkillPins(previous, value)) !== canonicalProjectJson(value)
					)
				}
				if (current.type === "agent" && key === "subagents") {
					return comparableSubagents(previous, value) !== canonicalProjectJson(value)
				}
				return canonicalProjectJson(previous) !== canonicalProjectJson(value)
			},
		),
	)
}

export const matchesConfiguration = (current: Resource, desired: Definition): boolean =>
	current.type === desired.kind &&
	Object.keys(configurationChanges(current, desired.body)).length === 0

export const resourceRevision = (resource: Resource): number | undefined =>
	"version" in resource ? resource.version : undefined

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
	isApiErrorEnvelope(error)
		? error.error.type === "not_found_error" || isTransientHttpStatus(apiErrorStatus(error))
		: HttpClientError.isHttpClientError(error) && isTransientHttpError(error)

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
					api.agents.update({ params: { agent_id: current.id }, payload }),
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
	}
}
