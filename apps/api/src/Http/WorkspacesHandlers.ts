import {
	EMPTY_RESOURCE_METADATA,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { Workspace as WorkspaceResource } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantWorkspaceMutationError, TenantWorkspaceRecord } from "../Tenant/TenantStore.ts"
import { ApiCaller, CheckfuApi } from "./Api.ts"
import { handled, randomId, reject, reusedKey, sha256Json } from "./HttpHelpers.ts"
import { byResourceName } from "./Listing.ts"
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
	},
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
			return reject(404, `Workspace ${id} not found.`)
		case "erasing":
			return reject(409, `Workspace ${id} is being erased.`)
		case "archived":
			return reject(409, `Workspace ${id} is archived and cannot be modified.`)
		case "default_protected":
			return reject(409, "The default workspace cannot be archived or deleted.")
	}
}

export const WorkspacesLive = HttpApiBuilder.group(CheckfuApi, "workspaces", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const directory = tenants.directory

		const requireLive = (id: WorkspaceId) =>
			Effect.gen(function* () {
				const state =
					id === DEFAULT_WORKSPACE_ID
						? yield* directory.ensureDefaultWorkspace()
						: yield* directory.getWorkspace(id)
				if (state === null || state.status === "erased") {
					return yield* reject(404, `Workspace ${id} not found.`)
				}
				return state
			})

		const retrieve = (id: WorkspaceId) => Effect.map(requireLive(id), workspaceResource)

		return handlers
			.handle("create", ({ headers, payload }) =>
				handled(
					Effect.gen(function* () {
						const name = payload.name.trim()
						if (name.length === 0) {
							return yield* reject(400, "Workspace name must not be blank.")
						}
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
							return yield* reject(404, `Workspace ${workspaceId} not found.`)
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
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const filter = byResourceName(query)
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
			.handle("get", ({ params }) => handled(retrieve(params.workspace_id)))
			.handle("update", ({ params, payload }) =>
				handled(
					Effect.gen(function* () {
						const state = yield* requireLive(params.workspace_id)
						let nextName: string | null = null
						if (payload.name !== undefined && payload.name !== null) {
							const trimmed = payload.name.trim()
							if (trimmed.length === 0) {
								return yield* reject(400, "Workspace name must not be blank.")
							}
							nextName = trimmed
						}
						const nextDescription =
							payload.description === undefined ? null : (payload.description ?? "")
						const nextMetadata =
							payload.metadata === undefined
								? null
								: yield* applyMetadataPatch(state.metadata_json, payload.metadata)

						const updated = yield* directory.updateWorkspace({
							id: params.workspace_id,
							name: nextName,
							description: nextDescription,
							metadata_json: nextMetadata,
							...(payload.admission === undefined
								? {}
								: {
										admission: {
											paused: payload.admission.new_work === "paused",
											reason: payload.admission.reason ?? "",
										},
									}),
						})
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
						return workspaceResource(updated.workspace)
					}),
				).pipe((update) =>
					Effect.gen(function* () {
						if (payload.admission !== undefined && (yield* ApiCaller) !== "root") {
							return yield* reject(
								403,
								"Only the deployment's root API key can pause or resume a workspace.",
							)
						}
						return yield* update
					}),
				),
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
						if (existing === null || existing.status === "erased") {
							return {
								id: params.workspace_id,
								type: "workspace_deleted" as const,
							}
						}
						const begun = yield* directory.beginWorkspaceErasure(params.workspace_id, false)
						if (!begun.ok) {
							return yield* rejectWorkspaceMutation(params.workspace_id, begun.error)
						}
						const completed = yield* directory.completeWorkspaceErasure(params.workspace_id)
						if (!completed.ok) {
							return yield* rejectWorkspaceMutation(params.workspace_id, completed.error)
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
