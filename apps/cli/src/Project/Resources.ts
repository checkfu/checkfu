import type { ResourceKind } from "@checkfu/authoring/project"
import {
	memoryStoreProjectDefinition,
	vaultProjectDefinition,
} from "@checkfu/sdk/ResourceConfiguration"
import { createHash } from "node:crypto"
import {
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateDeploymentBody,
	UpdateEnvironmentBody,
	UpdateMemoryStoreBody,
	UpdateVaultBody,
	isPendingResource,
} from "@checkfu/sdk/Api"
import type {
	Agent,
	ApiError,
	Automation,
	Deployment,
	Environment,
	PendingDeployment,
	PendingDeploymentUpdate,
	PendingResource,
	Vault,
} from "@checkfu/sdk/Api"
import {
	agentProjectDefinition,
	automationProjectDefinition,
	automationSessionDefaults,
	canonicalProjectJson,
	savedAutomationDefinition,
} from "@checkfu/authoring/project"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { AgentId, AutomationId, EnvironmentId, MemoryStoreId, VaultId } from "@checkfu/sdk/Schemas"
import type { MemoryStoreSnapshot, ResourceMetadata } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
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

type ProjectAutomation = Omit<
	Automation,
	"schedule" | "pause_reason" | "run_count" | "last_run_at" | "upcoming_runs_at"
> & {
	readonly schedule: Automation["schedule"] | null
}

export type Resource = Agent | Environment | ProjectAutomation | MemoryStoreSnapshot | Vault

const deploymentForProject = (deployment: Deployment): ProjectAutomation => ({
	...deployment,
	type: "automation",
	status: deployment.archived_at === null ? deployment.status : "archived",
	schedule:
		deployment.schedule === null
			? null
			: {
					type: deployment.schedule.type,
					expression: deployment.schedule.expression,
					timezone: deployment.schedule.timezone,
				},
})
export const fingerprint = (value: unknown): string =>
	createHash("sha256").update(canonicalProjectJson(value)).digest("hex")

export const remoteBody = (resource: Resource): Definition => {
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
					...(resource.metadata === undefined ? {} : { metadata: resource.metadata }),
				},
			}
		case "memory_store":
			return memoryStoreProjectDefinition(resource)
		case "vault":
			return vaultProjectDefinition(resource)
		case "automation":
			return savedAutomationDefinition(resource)
	}
}

export const desiredBody = (definition: Definition): Definition => {
	switch (definition.kind) {
		case "agent":
			return agentProjectDefinition(definition.body)
		case "environment": {
			const { name, description, config } = definition.body
			const metadata = environmentMetadata(definition.body.metadata)
			return {
				kind: "environment",
				body: {
					name,
					description: description ?? null,
					config: materializeEnvironmentConfig(config),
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
	}
}

export const configurationFields = (kind: ResourceKind, body: Definition["body"]) =>
	kind === "agent"
		? { mcp_servers: [], tools: [], metadata: {}, ...body }
		: kind === "automation"
			? { ...automationSessionDefaults, ...body }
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
			([key, value]) => fingerprint(before.get(key)) !== fingerprint(value),
		),
	)
}

export const resourceRevision = (resource: Resource): number | undefined =>
	resource.type === "automation"
		? resource.revision
		: "version" in resource
			? resource.version
			: undefined

export const automationDependencyIds = (body: {
	readonly agent: string | { readonly id: string }
	readonly environment_id: string
	readonly resources?: ReadonlyArray<{ readonly type: string; readonly memory_store_id?: string }>
	readonly vault_ids?: ReadonlyArray<string>
}) => [
	typeof body.agent === "string" ? body.agent : body.agent.id,
	body.environment_id,
	...(body.vault_ids ?? []),
	...(body.resources ?? []).flatMap((mount) =>
		mount.type === "memory_store" && mount.memory_store_id !== undefined
			? [mount.memory_store_id]
			: [],
	),
]

export const pinAutomationAgent = (api: CheckfuClient["api"], definition: Definition) => {
	if (definition.kind !== "automation" || typeof definition.body.agent !== "string") {
		return Effect.succeed(definition)
	}
	const { agent } = definition.body
	return api.agents.get({ params: { agent_id: AgentId.make(agent) }, query: {} }).pipe(
		Effect.mapBoth({
			onSuccess: (resource): Definition => ({
				...definition,
				body: {
					...definition.body,
					agent: { type: "agent", id: resource.id, version: resource.version },
				},
			}),
			onFailure: formatClientError,
		}),
	)
}

interface ProjectAutomationPage {
	readonly data: ReadonlyArray<ProjectAutomation>
	readonly next_page: string | null
}

export const listLiveAutomations = (api: CheckfuClient["api"]) =>
	Effect.gen(function* () {
		const live: Array<ProjectAutomation> = []
		const seen = new Set<string>()
		let legacy = false
		let token: string | undefined
		for (;;) {
			const query = { limit: 100, ...(token === undefined ? {} : { page: token }) }
			const canonical = api.automations.listDeployments({ query }).pipe(
				Effect.map(({ next_page, data }): ProjectAutomationPage => ({
					next_page,
					data: data.map(deploymentForProject),
				})),
			)
			const page: ProjectAutomationPage = yield* (
				legacy
					? api.automations.list({ query })
					: canonical.pipe(
							Effect.catchIf(
								(error) => token === undefined && isNotFound(error),
								() => {
									legacy = true
									return api.automations.list({ query })
								},
							),
						)
			).pipe(Effect.mapError(formatClientError))
			live.push(...page.data.filter(({ archived_at }) => archived_at === null))
			const next: string | null = page.next_page
			if (next === null) {
				return live
			}
			if (seen.has(next)) {
				return yield* networkFailure("The API returned a repeated deployment page token.")
			}
			seen.add(next)
			token = next
		}
	})

type ClientError = ApiError | HttpClientError.HttpClientError | Schema.SchemaError

const isNotFound = (error: ClientError): boolean =>
	isApiErrorEnvelope(error) && apiErrorStatus(error) === 404

const retrieveDeployment = (api: CheckfuClient["api"], id: string) =>
	api.automations
		.getDeployment({ params: { deployment_id: AutomationId.make(id) } })
		.pipe(Effect.map(deploymentForProject))

const deploymentWrite = (value: Deployment | PendingDeployment | PendingDeploymentUpdate) =>
	"pending" in value ? { ...value, type: "automation" as const } : deploymentForProject(value)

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
			return api.automations
				.get({ params: { automation_id: AutomationId.make(id) } })
				.pipe(Effect.catchIf(isNotFound, () => retrieveDeployment(api, id)))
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

export const awaitResource = (
	api: CheckfuClient["api"],
	result: Resource | PendingResource,
	matches: (resource: Resource) => boolean,
): Effect.Effect<Resource, CliFailure> => {
	if (!isPendingResource(result)) {
		return matches(result)
			? Effect.succeed(result)
			: Effect.fail(
					networkFailure(
						`The API returned unexpected configuration for ${result.id}. Run apply again to check its state.`,
					),
				)
	}
	if (result.type !== "agent" && result.type !== "environment" && result.type !== "automation") {
		return Effect.fail(networkFailure(`Unexpected pending resource ${result.type}.`))
	}
	return retrieve(api, result.type, result.id).pipe(
		Effect.map((resource) => (matches(resource) ? resource : null)),
		Effect.catch((error) =>
			transientRead(error) ? Effect.succeed(null) : Effect.fail(formatClientError(error)),
		),
		Effect.repeat({
			schedule: Schedule.spaced("250 millis"),
			until: (resource) => resource !== null,
		}),
		Effect.filterOrFail(
			(resource): resource is Resource => resource !== null,
			() => networkFailure(`Could not confirm ${result.id}.`),
		),
		Effect.timeoutOrElse({
			duration: "20 seconds",
			orElse: () =>
				Effect.fail(
					networkFailure(`Timed out waiting for ${result.id}. Run apply again to check its state.`),
				),
		}),
	)
}

export const createResource = (
	api: CheckfuClient["api"],
	definition: Definition,
	key: string,
): Effect.Effect<Resource | PendingResource, ClientError> => {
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
			return definition.body.schedule === undefined || definition.body.schedule === null
				? api.automations
						.createDeployment({ headers, payload: definition.body })
						.pipe(Effect.map(deploymentWrite))
				: api.automations.create({
						headers,
						payload: { ...definition.body, schedule: definition.body.schedule },
					})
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
): Effect.Effect<Resource | PendingResource, CliFailure> => {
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
		case "automation":
			if (current.schedule === null || changes.schedule === null) {
				return Schema.decodeEffect(UpdateDeploymentBody)({
					...changes,
					revision: current.revision,
				}).pipe(
					Effect.flatMap((payload) =>
						api.automations.updateDeployment({ params: { deployment_id: current.id }, payload }),
					),
					Effect.mapBoth({ onSuccess: deploymentWrite, onFailure: formatClientError }),
				)
			}
			return Schema.decodeEffect(UpdateAutomationBody)({
				...changes,
				revision: current.revision,
			}).pipe(
				Effect.flatMap((payload) =>
					api.automations.update({ params: { automation_id: current.id }, payload }),
				),
				Effect.mapError(formatClientError),
			)
	}
}

export const archiveResource = (
	api: CheckfuClient["api"],
	current: Resource,
): Effect.Effect<Resource | PendingResource, CliFailure> => {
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
			if (current.schedule === null) {
				return api.automations
					.archiveDeployment({
						params: { deployment_id: current.id },
						query: { revision: current.revision },
					})
					.pipe(Effect.mapBoth({ onSuccess: deploymentWrite, onFailure: formatClientError }))
			}
			return api.automations
				.archive({
					params: { automation_id: current.id },
					query: { revision: current.revision },
				})
				.pipe(Effect.mapError(formatClientError))
	}
}
