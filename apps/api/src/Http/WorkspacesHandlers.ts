import { listingSearchKey } from "@checkfu/domain/Listing"
import {
	EMPTY_RESOURCE_METADATA,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import type { UpdateWorkspaceBody } from "@checkfu/sdk/Api"
import {
	ConcreteModelId,
	DEFAULT_WORKSPACE_ID,
	WORKSPACE_DEFAULT_MODEL,
	WORKSPACE_FAST_MODEL,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type {
	Workspace as WorkspaceResource,
	WorkspaceModel,
	WorkspaceModelAlias,
} from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { ObjectUpdating } from "../Placement.ts"
import type { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import {
	WorkspaceDeletionContinuation,
	deleteWorkspaceInline,
	firstWorkspaceDeletionStep,
} from "../Workspaces/WorkspaceDeletion.ts"
import type { WorkspaceDeletionServices } from "../Workspaces/WorkspaceDeletion.ts"
import {
	WorkspaceStopContinuation,
	firstWorkspaceStopStep,
	stopWorkspaceInline,
} from "../Workspaces/WorkspaceStop.ts"
import { sameWorkspaceModel } from "../Tenant/TenantControlPlaneStore.ts"
import { parsePositionCursor } from "../Tenant/TenantPages.ts"
import type { TenantWorkspaceMutationError, TenantWorkspaceRecord } from "../Tenant/TenantStore.ts"
import { ApiCaller, CheckfuApi } from "./Api.ts"
import { AuthenticatedApiKeyWorkspace } from "./ApiKeyAuth.ts"
import { handled, randomId, reject, reusedKey, sha256Json, rejectArchived } from "./HttpHelpers.ts"
import { byResourceName } from "./Listing.ts"
import { makeModelCheck } from "./ModelCheck.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"

const workspaceResource = (ws: TenantWorkspaceRecord): WorkspaceResource => ({
	id: WorkspaceId.make(ws.id),
	type: "workspace",
	name: ws.name,
	description: ws.description === "" ? null : ws.description,
	status: ws.status,
	is_default: ws.is_default,
	admission: {
		new_work: ws.paused ? "paused" : "allowed",
		reason: ws.admission_reason === "" ? null : ws.admission_reason,
		changed_at: ws.admission_changed_at === 0 ? null : DateTime.makeUnsafe(ws.admission_changed_at),
		stop:
			ws.stop_requested_at === 0
				? null
				: {
						status: ws.stop_completed_at === 0 ? "in_progress" : "completed",
						requested_at: DateTime.makeUnsafe(ws.stop_requested_at),
						completed_at:
							ws.stop_completed_at === 0 ? null : DateTime.makeUnsafe(ws.stop_completed_at),
					},
	},
	limits: {
		requests_per_minute: ws.requests_per_minute,
		max_running_sessions: ws.max_running_sessions,
		when_full: ws.queue_when_full === true ? "queue" : "reject",
	},
	event_archive_after_turns: ws.event_archive_after_turns,
	// A directory object still on v0.0.9 answers without them.
	default_model: ws.default_model ?? null,
	default_fast_model: ws.default_fast_model ?? null,
	...resourceMetadataFields(ws.metadata_json),
	created_at: DateTime.makeUnsafe(ws.created_at),
	updated_at: DateTime.makeUnsafe(ws.updated_at),
	archived_at: ws.status === "archived" ? DateTime.makeUnsafe(ws.archived_at) : null,
})

const keyedWorkspaceId = (digest: Digest.Digest["Service"], idempotencyKey: string) =>
	Effect.map(sha256Json(digest, ["workspace-id", idempotencyKey]), (hex) =>
		WorkspaceId.make(`ws_${hex.slice(0, 24)}`),
	)

const rejectWorkspaceMutation = (id: WorkspaceId, error: TenantWorkspaceMutationError) => {
	switch (error) {
		case "not_found":
			return reject(404, `Workspace ${id} not found.`, { resource_id: id })
		case "erasing":
			return reject(409, `Workspace ${id} is being erased.`)
		case "archived":
			return rejectArchived(`Workspace ${id} is archived and cannot be modified.`, id)
		case "default_protected":
			return reject(409, "The default workspace cannot be archived or deleted.")
		case "not_paused":
			return reject(409, `Workspace ${id} is not paused.`)
		case "metadata_changed":
			return reject(
				409,
				`Workspace ${id}: the metadata changed during this request. Read it and try again.`,
			)
	}
}

const requireUnscopedForCreate = Effect.gen(function* () {
	const keyWorkspace = yield* AuthenticatedApiKeyWorkspace
	if (keyWorkspace !== null) {
		return yield* reject(
			403,
			`This API key is scoped to workspace ${keyWorkspace} and cannot create workspaces.`,
		)
	}
})

const requireWorkspaceScope = (target: WorkspaceId) =>
	Effect.gen(function* () {
		const keyWorkspace = yield* AuthenticatedApiKeyWorkspace
		if (keyWorkspace !== null && keyWorkspace !== target) {
			return yield* reject(
				403,
				`This API key is scoped to workspace ${keyWorkspace} and cannot access ${target}.`,
			)
		}
	})

export const WorkspacesLive = HttpApiBuilder.group(CheckfuApi, "workspaces", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const directory = tenants.directory
		const continuation = yield* Effect.serviceOption(WorkspaceStopContinuation)
		const stopServices = yield* Effect.context<
			TenantClient | SessionRunner | AutomationRunExecutor
		>()
		const deletion = yield* Effect.serviceOption(WorkspaceDeletionContinuation)
		const deletionServices = yield* Effect.context<WorkspaceDeletionServices>()

		const { validateExecution } = yield* makeModelCheck

		/** A workspace model is cleared only while no active agent's current version runs on it. */
		const refuseModelInUse = (alias: WorkspaceModelAlias, id: WorkspaceId) =>
			Effect.gen(function* () {
				const { data } = yield* tenants
					.forTenant(id)
					.listAgentsV2({ workspace_id: id, model_id: alias, limit: 1 })
				const agent = data[0]
				if (agent !== undefined) {
					return yield* reject(
						409,
						`Agent "${agent.name}" (${agent.id}) runs on "${alias}". Choose another model for the workspace, or give each such agent a model of its own first.`,
						{ resource_id: agent.id },
					)
				}
			})

		/** What an update stores for a workspace model: undefined when it names none, null when it clears it. */
		const checkedModel = (
			alias: WorkspaceModelAlias,
			asked: UpdateWorkspaceBody["default_model"],
			current: WorkspaceModel | null,
			id: WorkspaceId,
		) =>
			Effect.gen(function* () {
				if (asked === undefined) {
					return undefined
				}
				if (asked === null) {
					if (current !== null) {
						yield* refuseModelInUse(alias, id)
					}
					return null
				}
				const model = yield* validateExecution(asked, id, {
					autoResolveCredential: true,
					named: current === null ? [] : [current.id],
				})
				return {
					id: ConcreteModelId.make(model.id),
					provider_credential_id: model.provider_credential_id ?? null,
				}
			})

		const requireLive = (id: WorkspaceId) =>
			Effect.gen(function* () {
				const state =
					id === DEFAULT_WORKSPACE_ID
						? yield* directory.ensureDefaultWorkspace()
						: yield* directory.getWorkspace(id)
				if (state === null || state.status === "erased") {
					return yield* reject(404, `Workspace ${id} not found.`, { resource_id: id })
				}
				return state
			})

		const retrieve = (id: WorkspaceId) => Effect.map(requireLive(id), workspaceResource)

		/** A deleted workspace's keys stop being listed as active: nothing is left for them to reach. */
		const archiveKeysPinnedTo = (id: WorkspaceId): Effect.Effect<void> =>
			Effect.gen(function* () {
				const page = yield* directory.listNamedApiKeys({ workspace_id: id, limit: 100 })
				yield* Effect.forEach(page.data, (key) => directory.archiveNamedApiKey(key.id), {
					discard: true,
				})
				if (page.next_cursor !== null) {
					yield* archiveKeysPinnedTo(id)
				}
			})

		return handlers
			.handle("create", ({ headers, payload }) =>
				Effect.andThen(
					requireUnscopedForCreate,
					handled(
						Effect.gen(function* () {
							const name = payload.name.trim()
							const description = payload.description ?? ""
							const metadata =
								payload.metadata === undefined
									? EMPTY_RESOURCE_METADATA
									: encodeResourceMetadata(payload.metadata)
							const idempotencyKey = headers["idempotency-key"]
							const workspaceId =
								idempotencyKey === undefined
									? WorkspaceId.make(yield* randomId(random, "ws"))
									: yield* keyedWorkspaceId(digest, idempotencyKey)
							const keyHash =
								idempotencyKey === undefined
									? undefined
									: yield* sha256Json(digest, ["workspace-create-key", idempotencyKey])
							const fingerprint =
								idempotencyKey === undefined
									? undefined
									: yield* sha256Json(digest, {
											operation: "create",
											name,
											description,
											metadata,
										})

							const result = yield* directory.createWorkspace({
								id: workspaceId,
								name,
								description,
								metadata_json: metadata,
								...(keyHash === undefined ? {} : { idempotency_key_hash: keyHash }),
								...(fingerprint === undefined ? {} : { fingerprint }),
							})
							if (!result.ok) {
								return yield* reusedKey
							}
							if (result.workspace.status === "erased") {
								return yield* reject(404, `Workspace ${workspaceId} not found.`, {
									resource_id: workspaceId,
								})
							}
							if (result.created) {
								yield* appendWorkspaceAudit({
									workspace_id: WorkspaceId.make(result.workspace.id),
									action: "workspace.created",
									resource_id: result.workspace.id,
									detail: { name },
								})
							}
							return workspaceResource(result.workspace)
						}),
					),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const filter = byResourceName(query)
						const keyWorkspace = yield* AuthenticatedApiKeyWorkspace
						if (keyWorkspace !== null) {
							const state =
								keyWorkspace === DEFAULT_WORKSPACE_ID
									? yield* directory.ensureDefaultWorkspace()
									: yield* directory.getWorkspace(keyWorkspace)
							if (
								state === null ||
								state.status === "erased" ||
								(!(filter.include_archived ?? false) && state.status === "archived")
							) {
								return { data: [], next_page: null }
							}
							if (
								filter.name_contains !== undefined &&
								!listingSearchKey(state.name).includes(filter.name_contains)
							) {
								return { data: [], next_page: null }
							}
							const cursor = parsePositionCursor(filter.page)
							if (cursor !== null) {
								const order = filter.order ?? "desc"
								const afterCursor =
									order === "asc"
										? state.created_at > cursor.created_at ||
											(state.created_at === cursor.created_at && state.id > cursor.id)
										: state.created_at < cursor.created_at ||
											(state.created_at === cursor.created_at && state.id < cursor.id)
								if (!afterCursor) {
									return { data: [], next_page: null }
								}
							}
							return {
								data: [workspaceResource(state)],
								next_page: null,
							}
						}
						const page = yield* directory.listWorkspaces({
							order: filter.order ?? "desc",
							include_archived: filter.include_archived ?? false,
							limit: filter.limit ?? 50,
							...(filter.name_contains === undefined
								? {}
								: { name_contains: filter.name_contains }),
							...(filter.page === undefined ? {} : { cursor: filter.page }),
						})
						return {
							data: page.data.map(workspaceResource),
							next_page: page.next_cursor,
						}
					}),
				),
			)
			.handle("get", ({ params }) =>
				Effect.andThen(
					requireWorkspaceScope(params.workspace_id),
					handled(retrieve(params.workspace_id)),
				),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					yield* requireWorkspaceScope(params.workspace_id)
					if (payload.admission !== undefined && (yield* ApiCaller) !== "root") {
						return yield* reject(
							403,
							"Only the deployment's root API key can pause or resume a workspace.",
						)
					}
					if (payload.limits !== undefined && (yield* ApiCaller) !== "root") {
						return yield* reject(
							403,
							"Only the deployment's root API key can change a workspace's limits.",
						)
					}
					if (
						(payload.default_model !== undefined || payload.default_fast_model !== undefined) &&
						(yield* ApiCaller) !== "root"
					) {
						return yield* reject(
							403,
							"Only the deployment's root API key can change a workspace's default models.",
						)
					}
					if (
						payload.admission?.stop_running_work === true &&
						payload.admission.new_work !== "paused"
					) {
						return yield* reject(400, "stop_running_work needs new_work paused.")
					}
					if (
						payload.limits?.requests_per_minute !== undefined &&
						params.workspace_id === DEFAULT_WORKSPACE_ID
					) {
						return yield* reject(
							400,
							"The default workspace's request rate is fixed. Create a workspace to choose another rate.",
						)
					}
					return yield* handled(
						Effect.gen(function* () {
							const { state, updated } = yield* Effect.gen(function* () {
								const state = yield* requireLive(params.workspace_id)
								// A tenant object of v0.0.9 has none of these, and would drop them and answer 200.
								if (
									!Object.hasOwn(state, "queue_when_full") &&
									[
										payload.limits?.when_full,
										payload.default_model,
										payload.default_fast_model,
									].some((setting) => setting !== undefined)
								) {
									return yield* Effect.die(new ObjectUpdating({ method: "updateWorkspace" }))
								}
								const nextName =
									payload.name === undefined || payload.name === null ? null : payload.name.trim()
								const nextDescription =
									payload.description === undefined ? null : (payload.description ?? "")
								const nextMetadata =
									payload.metadata === undefined
										? null
										: yield* applyMetadataPatch(state.metadata_json, payload.metadata)

								const defaultModel = yield* checkedModel(
									WORKSPACE_DEFAULT_MODEL,
									payload.default_model,
									state.default_model,
									params.workspace_id,
								)
								const defaultFastModel = yield* checkedModel(
									WORKSPACE_FAST_MODEL,
									payload.default_fast_model,
									state.default_fast_model,
									params.workspace_id,
								)
								const updated = yield* directory.updateWorkspace({
									id: params.workspace_id,
									name: nextName,
									description: nextDescription,
									metadata_json: nextMetadata,
									...(nextMetadata === null ? {} : { expected_metadata_json: state.metadata_json }),
									...(payload.admission === undefined
										? {}
										: {
												admission: {
													paused: payload.admission.new_work === "paused",
													reason: payload.admission.reason ?? "",
												},
											}),
									...(payload.limits === undefined ? {} : { limits: payload.limits }),
									...(payload.event_archive_after_turns === undefined
										? {}
										: { event_archive_after_turns: payload.event_archive_after_turns }),
									...(defaultModel === undefined ? {} : { default_model: defaultModel }),
									...(defaultFastModel === undefined
										? {}
										: { default_fast_model: defaultFastModel }),
								})
								return { state, updated }
							}).pipe(
								Effect.repeat({
									times: 3,
									while: ({ updated }) => !updated.ok && updated.error === "metadata_changed",
								}),
							)
							if (!updated.ok) {
								return yield* rejectWorkspaceMutation(params.workspace_id, updated.error)
							}
							if (updated.workspace.admission_changed_at !== state.admission_changed_at) {
								yield* appendWorkspaceAudit({
									workspace_id: params.workspace_id,
									action: updated.workspace.paused ? "workspace.paused" : "workspace.resumed",
									resource_id: params.workspace_id,
									detail: { reason: updated.workspace.admission_reason },
								})
							}
							if (
								updated.workspace.requests_per_minute !== state.requests_per_minute ||
								updated.workspace.max_running_sessions !== state.max_running_sessions ||
								updated.workspace.queue_when_full !== state.queue_when_full
							) {
								yield* appendWorkspaceAudit({
									workspace_id: params.workspace_id,
									action: "workspace.limits_changed",
									resource_id: params.workspace_id,
									detail: {
										requests_per_minute: updated.workspace.requests_per_minute,
										max_running_sessions: updated.workspace.max_running_sessions,
										when_full: updated.workspace.queue_when_full ? "queue" : "reject",
									},
								})
							}
							if (
								!sameWorkspaceModel(updated.workspace.default_model, state.default_model) ||
								!sameWorkspaceModel(updated.workspace.default_fast_model, state.default_fast_model)
							) {
								yield* appendWorkspaceAudit({
									workspace_id: params.workspace_id,
									action: "workspace.default_models_changed",
									resource_id: params.workspace_id,
									detail: {
										default_model: updated.workspace.default_model,
										default_fast_model: updated.workspace.default_fast_model,
									},
								})
							}
							if (payload.admission?.stop_running_work !== true) {
								return workspaceResource(updated.workspace)
							}
							const begun = yield* directory.beginWorkspaceStop(params.workspace_id)
							if (!begun.ok) {
								return yield* rejectWorkspaceMutation(params.workspace_id, begun.error)
							}
							const first = firstWorkspaceStopStep(begun.workspace)
							yield* appendWorkspaceAudit({
								workspace_id: params.workspace_id,
								action: "workspace.stop_requested",
								resource_id: params.workspace_id,
							})
							if (Option.isSome(continuation)) {
								yield* continuation.value.start(first)
								return workspaceResource(begun.workspace)
							}
							yield* stopWorkspaceInline(first).pipe(Effect.provide(stopServices))
							return yield* retrieve(params.workspace_id)
						}),
					)
				}),
			)
			.handle("archive", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const result = yield* directory.archiveWorkspace(params.workspace_id)
						if (!result.ok) {
							return yield* rejectWorkspaceMutation(params.workspace_id, result.error)
						}
						return workspaceResource(result.workspace)
					}),
				),
			)
			.handle("restore", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const result = yield* directory.restoreWorkspace(params.workspace_id)
						if (!result.ok) {
							return yield* rejectWorkspaceMutation(params.workspace_id, result.error)
						}
						return workspaceResource(result.workspace)
					}),
				),
			)
			.handle("delete", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const existing =
							params.workspace_id === DEFAULT_WORKSPACE_ID
								? yield* directory.ensureDefaultWorkspace()
								: yield* directory.getWorkspace(params.workspace_id)
						if (existing === null) {
							return yield* rejectWorkspaceMutation(params.workspace_id, "not_found")
						}
						if (existing.status === "erased") {
							return {
								id: params.workspace_id,
								type: "workspace_deleted" as const,
							}
						}
						const begun = yield* directory.beginWorkspaceErasure(params.workspace_id, false)
						if (!begun.ok) {
							return yield* rejectWorkspaceMutation(params.workspace_id, begun.error)
						}
						yield* archiveKeysPinnedTo(params.workspace_id)
						if (begun.workspace.revision !== existing.revision) {
							yield* appendWorkspaceAudit({
								workspace_id: DEFAULT_WORKSPACE_ID,
								action: "workspace.deleted",
								resource_id: params.workspace_id,
							})
						}
						const first = firstWorkspaceDeletionStep(params.workspace_id)
						if (Option.isSome(deletion)) {
							yield* deletion.value.start(first)
						} else {
							yield* deleteWorkspaceInline(first).pipe(Effect.provide(deletionServices))
						}
						return {
							id: params.workspace_id,
							type: "workspace_deleted" as const,
						}
					}),
				),
			)
	}),
)
