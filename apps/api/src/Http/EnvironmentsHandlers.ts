import { EnvironmentId } from "@checkfu/domain/Environment"
import { canonicalJson } from "@checkfu/sdk/Security"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { browserNetworkingProblem } from "@checkfu/pi/session-protocol"
import { ARCHIVED, DELETED, LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import {
	StoredResourceMetadata,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { AutomationId, EnvironmentConfig, EnvironmentConfigInput } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { newRunnerKey, runnerKeyDigest } from "../RunnerKey.ts"
import { RunnerWork } from "../SelfHosted/RunnerWork.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantEnvironmentRecord, TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { importDockerfile } from "../Workspace/DockerfileImport.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import { hasSetup, machineSetupOf, setupNetworkingProblem } from "../Workspace/MachineSetup.ts"
import { browserEnabled, browserWarnings } from "../Pi/PiBrowserBindings.ts"
import { CheckfuApi } from "./Api.ts"
import { checkAutomationArchiveConflict } from "./ArchiveInventory.ts"
import {
	handled,
	recordedAt,
	reject,
	reusedKey,
	rejectArchived,
	requireEmptyBody,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { LIST_PAGE_BYTES, listPage, pageBytesWith } from "./Listing.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const decodeEnvironmentConfig = Schema.decodeUnknownOption(Schema.fromJsonString(EnvironmentConfig))
const decodeImportedConfig = Schema.decodeUnknownEffect(EnvironmentConfigInput)
const utf8 = new TextEncoder()

const SELF_HOSTED_MACHINE =
	"A self_hosted environment's runner chooses its machines: machine applies only to a cloud environment."

const refuseUnsupportedConfig = (config: EnvironmentConfig) => {
	if (
		config.browser?.type === "cdp" &&
		(config.type !== "self_hosted" || config.networking.type !== "unrestricted")
	) {
		return reject(
			400,
			"A CDP browser requires a self_hosted environment with unrestricted networking. The remote browser controls its own network.",
		)
	}
	const problem =
		config.type === "self_hosted" && config.machine !== undefined
			? SELF_HOSTED_MACHINE
			: (browserNetworkingProblem(config.browser, config.networking) ??
				setupNetworkingProblem(config))
	return problem === undefined ? Effect.void : reject(400, problem)
}

const environmentListingRow = (
	record: TenantEnvironmentRecord,
	status: typeof LISTED | typeof ARCHIVED | typeof DELETED,
	created: boolean,
): TenantListingUpsertRow => ({
	kind: "environment",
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

const environmentResource = (browser: boolean) => (record: TenantEnvironmentRecord) => {
	const config = Option.getOrNull(decodeEnvironmentConfig(record.config_json))
	if (config === null) {
		return reject(500, "Failed to decode environment configuration.")
	}
	return Effect.succeed({
		id: EnvironmentId.make(record.id),
		type: "environment" as const,
		version: record.version,
		name: record.name,
		description: record.description,
		config,
		...browserWarnings(browser, config.browser?.type === "cloud"),
		runner_key:
			record.runner_key_digest === "" || record.runner_key_created_at === null
				? null
				: { created_at: recordedAt(record.runner_key_created_at) },
		...resourceMetadataFields(StoredResourceMetadata.make(record.metadata_json)),
		created_at: recordedAt(record.created_at),
		updated_at: recordedAt(record.updated_at),
		archived_at: record.archived_at === null ? null : recordedAt(record.archived_at),
	})
}

const buildable = (config: EnvironmentConfig) =>
	config.type === "cloud" && hasSetup(machineSetupOf(config))

export const EnvironmentsLive = HttpApiBuilder.group(CheckfuApi, "environments", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const runners = yield* RunnerWork
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const browser = yield* browserEnabled
		const render = environmentResource(browser)
		const build = Option.getOrUndefined(
			yield* Effect.serviceOption(SessionWorkspaces),
		)?.environmentBuild
		const environment = (id: EnvironmentId, action: "read" | "rebuild") =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const record = yield* tenants.forTenant(workspaceId).getEnvironmentV2(id)
				if (record === null || record.status === "deleted" || record.workspace_id !== workspaceId) {
					return yield* reject(404, `Environment ${id} not found.`, { resource_id: id })
				}
				if (action === "rebuild" && record.status !== "active") {
					return yield* rejectArchived("Environment is archived and cannot be rebuilt.", id)
				}
				return yield* render(record)
			})
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

		const publishEvent = (input: {
			readonly event_type: WebhookPublicationEventType
			readonly resource_id: string
			readonly workspace_id: WorkspaceId
			readonly occurred_at: number
		}) =>
			Effect.gen(function* () {
				if (webhookEvents === undefined) {
					return
				}
				const suffix = yield* random.uuidV4()
				yield* webhookEvents
					.publish({
						event_id: `evt_environment_${input.resource_id}_${suffix.slice(0, 8)}`,
						event_type: input.event_type,
						resource_type: "environment",
						resource_id: input.resource_id,
						workspace_id: input.workspace_id,
						occurred_at: input.occurred_at,
					})
					.pipe(Effect.ignore)
			})

		return handlers
			.handle("importDockerfile", ({ payload }) =>
				Effect.gen(function* () {
					const imported = importDockerfile(payload.dockerfile, payload.context_files)
					if (payload.strict === true && imported.unmapped.length > 0) {
						return yield* reject(
							400,
							`These Dockerfile lines do not map to an environment: ${imported.unmapped
								.map(({ line, instruction, reason }) => `line ${line} (${instruction}): ${reason}`)
								.join(" ")}`,
						)
					}
					const config = yield* decodeImportedConfig(imported.config).pipe(
						Effect.catch((error) =>
							reject(400, `The Dockerfile makes a config that is not valid: ${error.message}`),
						),
					)
					return { type: "dockerfile_import" as const, ...imported, config }
				}).pipe(handled),
			)
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const idempotencyKey = headers["idempotency-key"]
					const description = payload.description ?? null
					const config = materializeEnvironmentConfig(payload.config)
					yield* refuseUnsupportedConfig(config)
					const metadata = encodeResourceMetadata(environmentMetadata(payload.metadata))
					const metadataFields = resourceMetadataFields(metadata)
					const identity = yield* createIdentity(digest, random, {
						resource: "environment",
						key: idempotencyKey,
						scope: workspaceCreationScope(workspaceId),
						body: { name: payload.name, description, config, ...metadataFields },
					})
					const id = EnvironmentId.make(identity.id)
					const tenant = tenants.forTenant(workspaceId)
					const created = yield* tenant.createEnvironmentV2({
						id,
						workspace_id: workspaceId,
						name: payload.name,
						description,
						config_json: JSON.stringify(config),
						metadata_json: metadata,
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
					yield* tenants.directory.registerEnvironmentDirectory(created.environment.id, workspaceId)
					if (created.status === "created") {
						yield* tenant.recordListingRows(
							[environmentListingRow(created.environment, LISTED, true)],
							[],
						)
						yield* publishEvent({
							event_type: "environment.created",
							resource_id: created.environment.id,
							workspace_id: workspaceId,
							occurred_at: created.environment.created_at,
						})
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "environment.created",
							resource_id: created.environment.id,
							detail: { name: payload.name, type: config.type, networking: config.networking },
						})
						return yield* render(created.environment)
					}
					const reused = created.environment
					if (reused.status === "deleted") {
						if (idempotencyKey !== undefined) {
							const createdAt = recordedAt(reused.created_at)
							return {
								id,
								type: "environment" as const,
								version: 1,
								name: payload.name,
								description,
								config,
								...browserWarnings(browser, config.browser?.type === "cloud"),
								runner_key: null,
								...metadataFields,
								created_at: createdAt,
								updated_at: createdAt,
								archived_at: null,
							}
						}
						return yield* reject(404, `Environment ${id} was deleted after creation committed.`)
					}
					if (reused.version === 1 && reused.archived_at === null) {
						return yield* render(reused)
					}
					const createdAt = recordedAt(reused.created_at)
					return {
						id,
						type: "environment" as const,
						version: 1,
						name: payload.name,
						description,
						config,
						...browserWarnings(browser, config.browser?.type === "cloud"),
						runner_key: null,
						...metadataFields,
						created_at: createdAt,
						updated_at: createdAt,
						archived_at: null,
					}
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
					const page = yield* tenant.listEnvironmentsV2(listOptions)
					const rendered = yield* Effect.forEach(page.data, render)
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
						const capped = yield* tenant.listEnvironmentsV2({ ...listOptions, limit: fitCount })
						const cappedRendered = yield* Effect.forEach(capped.data, render)
						return listPage(cappedRendered, capped.next_cursor)
					}
					return listPage(rendered, page.next_cursor)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const resource = yield* environment(params.environment_id, "read")
					if (resource.config.type === "self_hosted") {
						return yield* runners.runner(resource.id).pipe(
							Effect.map((runner) => ({
								...resource,
								runner:
									runner === null
										? null
										: { mounts: runner.mounts, seen_at: recordedAt(runner.seenAt) },
							})),
							// The environment itself was read; a runner that cannot be asked about is left out.
							Effect.catchTag("HarnessCallFailed", () => Effect.succeed(resource)),
						)
					}
					if (build === undefined || !buildable(resource.config)) {
						return resource
					}
					const status = yield* build(resource.id, resource.config, "read").pipe(
						Effect.catch(() => reject(503, "Build status unavailable.")),
					)
					return { ...resource, build: status }
				}).pipe(handled),
			)
			.handle("rebuild", ({ params }) =>
				Effect.gen(function* () {
					const resource = yield* environment(params.environment_id, "rebuild")
					if (!buildable(resource.config)) {
						return yield* reject(400, "Only cloud environments with setup can be rebuilt.")
					}
					if (build === undefined) {
						return yield* reject(503, "Build service unavailable.")
					}
					return yield* build(resource.id, resource.config, "rebuild").pipe(
						Effect.catch(() =>
							reject(503, "Could not rebuild the environment. Check build status before retrying."),
						),
					)
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const tenant = tenants.forTenant(workspaceId)
					const { version, config: sent, metadata: patch, ...changes } = payload
					const head = yield* tenant.getEnvironmentV2(id)
					if (head === null || head.status === "deleted" || head.workspace_id !== workspaceId) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (head.status !== "active") {
						return yield* rejectArchived("Environment is archived and cannot be modified.", id)
					}
					if (version !== undefined && head.version !== version) {
						return yield* reject(409, "Environment version does not match.")
					}
					const headConfig = Option.getOrNull(decodeEnvironmentConfig(head.config_json))
					const type = sent?.type ?? headConfig?.type
					if (sent !== undefined && type === undefined) {
						return yield* reject(
							400,
							"config.type is required: the environment's saved configuration could not be read.",
						)
					}
					const input = sent === undefined || type === undefined ? undefined : { ...sent, type }
					let config =
						input?.networking === undefined ? undefined : materializeEnvironmentConfig(input)
					let metadata: string | undefined
					let expected = version ?? null
					if (patch !== undefined || (input !== undefined && config === undefined)) {
						expected = head.version
						if (input !== undefined && config === undefined && headConfig !== null) {
							config = {
								...headConfig,
								type: input.type,
								...(input.packages === undefined ? {} : { packages: input.packages }),
								...(input.env === undefined ? {} : { env: input.env }),
								...(input.files === undefined ? {} : { files: input.files }),
								...(input.setup === undefined ? {} : { setup: input.setup }),
								...(input.services === undefined ? {} : { services: input.services }),
								...(input.browser === undefined ? {} : { browser: input.browser }),
								...(input.machine === undefined ? {} : { machine: input.machine }),
							}
						}
						if (patch !== undefined) {
							metadata = yield* applyMetadataPatch(
								StoredResourceMetadata.make(head.metadata_json),
								patch,
								{ deleteEmpty: true },
							)
						}
					}
					if (config !== undefined) {
						yield* refuseUnsupportedConfig(config)
					}
					const updated = yield* tenant.updateEnvironmentV2({
						id,
						expected_version: expected,
						...(changes.name === undefined ? {} : { name: changes.name }),
						...(changes.description === undefined ? {} : { description: changes.description }),
						...(config === undefined
							? {}
							: {
									config_json: JSON.stringify(config),
									config_type: config.type,
									...(headConfig === null ? {} : { current_config_type: headConfig.type }),
								}),
						...(metadata === undefined ? {} : { metadata_json: metadata }),
					})
					if (updated.status === "not_found") {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (updated.status === "archived") {
						return yield* rejectArchived("Environment is archived and cannot be modified.", id)
					}
					if (updated.status === "version_conflict") {
						return yield* reject(409, "Environment version does not match.")
					}
					if (updated.status === "type_change") {
						return yield* reject(
							400,
							"An environment's type cannot change after it is created; create a new environment instead.",
						)
					}
					if (updated.status === "runner_key_needs_self_hosted") {
						return yield* reject(400, "Only a self_hosted environment has a runner key.")
					}
					if (updated.status !== "ok") {
						return yield* reject(500, "Failed to update environment.")
					}
					yield* tenant.recordListingRows(
						[environmentListingRow(updated.environment, LISTED, false)],
						[],
					)
					if (
						config !== undefined &&
						headConfig !== null &&
						canonicalJson(headConfig.networking) !== canonicalJson(config.networking)
					) {
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "environment.networking_changed",
							resource_id: id,
							detail: { from: headConfig.networking, to: config.networking },
						})
					}
					yield* publishEvent({
						event_type: "environment.updated",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: updated.environment.updated_at,
					})
					return yield* render(updated.environment)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getEnvironmentV2(id)
					if (head === null || head.status === "deleted" || head.workspace_id !== workspaceId) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					const deleted = yield* tenant.deleteEnvironmentV2(id)
					if (deleted === null) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					yield* tenant.recordListingRows([environmentListingRow(deleted, DELETED, false)], [])
					yield* publishEvent({
						event_type: "environment.deleted",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: deleted.updated_at,
					})
					return { id, type: "environment_deleted" as const }
				}).pipe(handled),
			)
			.handle("archive", ({ params, query, request }) =>
				Effect.gen(function* () {
					yield* requireEmptyBody(
						request,
						"Environment archive takes no body. Pass version in the query string.",
					)
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const version = query.version
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getEnvironmentV2(id)
					if (head === null || head.status === "deleted" || head.workspace_id !== workspaceId) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (head.status === "archived") {
						return yield* render(head)
					}
					if (version !== undefined && head.version !== version) {
						return yield* reject(409, "Environment version does not match.")
					}
					if (version !== undefined) {
						yield* checkAutomationArchiveConflict(
							tenants,
							{ field: "environment_id", id },
							workspaceId,
						)
					}
					const archived = yield* tenant.archiveEnvironmentV2({
						id,
						expected_version: version ?? null,
					})
					if (archived.status === "not_found") {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (archived.status === "version_conflict") {
						return yield* reject(409, "Environment version does not match.")
					}
					if (archived.status === "in_use") {
						return yield* reject(
							409,
							`Automation ${archived.automation_id} still references this resource.`,
							{
								code: ERROR_CODES.automationDependencyInUse,
								automation_id: AutomationId.make(archived.automation_id),
							},
						)
					}
					if (archived.status !== "ok") {
						return yield* reject(500, "Failed to archive environment.")
					}
					yield* tenant.recordListingRows(
						[environmentListingRow(archived.environment, ARCHIVED, false)],
						[],
					)
					yield* publishEvent({
						event_type: "environment.archived",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: archived.environment.archived_at ?? archived.environment.updated_at,
					})
					return yield* render(archived.environment)
				}).pipe(handled),
			)
			.handle("createRunnerKey", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const tenant = tenants.forTenant(workspaceId)
					const head = yield* tenant.getEnvironmentV2(id)
					if (head === null || head.status === "deleted" || head.workspace_id !== workspaceId) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					const config = Option.getOrNull(decodeEnvironmentConfig(head.config_json))
					if (config === null || config.type !== "self_hosted") {
						return yield* reject(400, "Only a self_hosted environment has a runner key.")
					}
					if (head.status !== "active") {
						return yield* rejectArchived("Environment is archived and cannot be modified.", id)
					}
					const key = yield* newRunnerKey(random)
					const keyDigest = yield* runnerKeyDigest(digest, key)
					const updated = yield* tenant.setEnvironmentRunnerKey({
						id,
						digest: keyDigest,
						is_self_hosted: true,
					})
					if (updated.status === "not_found") {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (updated.status === "archived") {
						return yield* rejectArchived("Environment is archived and cannot be modified.", id)
					}
					if (updated.status === "runner_key_needs_self_hosted") {
						return yield* reject(400, "Only a self_hosted environment has a runner key.")
					}
					if (updated.status !== "ok" || updated.environment.runner_key_created_at === null) {
						return yield* reject(500, "Failed to record the runner key.")
					}
					yield* appendWorkspaceAudit({
						workspace_id: workspaceId,
						action: "environment.runner_key_created",
						resource_id: id,
						detail: { replaced: head.runner_key_digest !== "" },
					})
					return {
						type: "runner_key" as const,
						environment_id: id,
						key,
						created_at: recordedAt(updated.environment.runner_key_created_at),
					}
				}).pipe(handled),
			)
			.handle("deleteRunnerKey", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.environment_id
					const tenant = tenants.forTenant(workspaceId)
					const current = yield* tenant.getEnvironmentV2(id)
					if (
						current === null ||
						current.status === "deleted" ||
						current.workspace_id !== workspaceId
					) {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					const config = Option.getOrNull(decodeEnvironmentConfig(current.config_json))
					if (config === null || config.type !== "self_hosted") {
						return yield* reject(400, "Only a self_hosted environment has a runner key.")
					}
					if (current.runner_key_digest === "") {
						return yield* render(current)
					}
					const updated = yield* tenant.setEnvironmentRunnerKey({
						id,
						digest: "",
						is_self_hosted: true,
					})
					if (updated.status === "not_found") {
						return yield* reject(404, "Environment does not exist.", { resource_id: id })
					}
					if (updated.status === "archived") {
						return yield* rejectArchived("Environment is archived and cannot be modified.", id)
					}
					if (updated.status === "runner_key_needs_self_hosted") {
						return yield* reject(400, "Only a self_hosted environment has a runner key.")
					}
					if (updated.status !== "ok") {
						return yield* reject(500, "Failed to revoke the runner key.")
					}
					yield* appendWorkspaceAudit({
						workspace_id: workspaceId,
						action: "environment.runner_key_deleted",
						resource_id: id,
					})
					return yield* render(updated.environment)
				}).pipe(handled),
			)
	}),
)
