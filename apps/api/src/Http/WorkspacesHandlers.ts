import {
	EMPTY_RESOURCE_METADATA,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { ArchiveWorkspace } from "@checkfu/domain/Workspaces/ArchiveWorkspace.command"
import { BeginWorkspaceErasure } from "@checkfu/domain/Workspaces/BeginWorkspaceErasure.command"
import { CompleteWorkspaceErasure } from "@checkfu/domain/Workspaces/CompleteWorkspaceErasure.command"
import { CreateWorkspace } from "@checkfu/domain/Workspaces/CreateWorkspace.command"
import { RestoreWorkspace } from "@checkfu/domain/Workspaces/RestoreWorkspace.command"
import { UpdateWorkspace } from "@checkfu/domain/Workspaces/UpdateWorkspace.command"
import { Workspace } from "@checkfu/domain/Workspaces/Workspace.aggregate"
import type { WorkspaceState } from "@checkfu/domain/Workspaces/Workspace.aggregate"
import { DEFAULT_WORKSPACE_NAME } from "@checkfu/domain/Workspaces/WorkspaceTypes"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { Workspace as WorkspaceResource } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, idempotentCommandId, randomId, reject, sha256Json } from "./HttpHelpers.ts"
import { WorkspaceListingQuery, byResourceName, hydrateListingPage } from "./Listing.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"

const workspaceResource = (id: WorkspaceId, state: WorkspaceState): WorkspaceResource => ({
	id,
	type: "workspace",
	name: state.name,
	description: state.description === "" ? null : state.description,
	status:
		state.status === "archived" || state.status === "erasing" || state.status === "erased"
			? state.status
			: "active",
	is_default: state.is_default,
	...resourceMetadataFields(state.metadata),
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
	archived_at: state.status === "archived" ? DateTime.makeUnsafe(state.archived_at) : null,
})

const keyedWorkspaceId = (digest: Digest.Digest["Service"], idempotencyKey: string) =>
	Effect.map(sha256Json(digest, ["workspace-id", idempotencyKey]), (hex) =>
		WorkspaceId.make(`ws_${hex.slice(0, 24)}`),
	)

const reusedKey = reject(409, "Idempotency-Key was already used with a different request.")

export const WorkspacesLive = HttpApiBuilder.group(CheckfuApi, "workspaces", (handlers) =>
	Effect.gen(function* () {
		const workspaces = yield* Workspace
		const workspaceListing = yield* WorkspaceListingQuery
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom

		const waitForListing = (
			receipt: Parameters<typeof workspaceListing.waitFor>[0],
			id: WorkspaceId,
		) =>
			workspaceListing.waitFor(receipt).pipe(
				Effect.catchTag("WorkspaceListingTimeout", () => Effect.void),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("Workspace listing wait failed after mutation committed", {
								workspace_id: id,
								cause: Cause.pretty(cause),
							}),
				),
			)

		const ensureDefaultWorkspace = Effect.gen(function* () {
			const existing = yield* workspaces.get(DEFAULT_WORKSPACE_ID)
			if (existing.status !== "") {
				return existing
			}
			const receipt = yield* workspaces
				.send(
					new CreateWorkspace({
						workspace_id: DEFAULT_WORKSPACE_ID,
						name: DEFAULT_WORKSPACE_NAME,
						description: "",
						metadata: EMPTY_RESOURCE_METADATA,
					}),
					{ commandId: `bootstrap-default-workspace:${DEFAULT_WORKSPACE_ID}` },
				)
				.pipe(Effect.catchTag("WorkspaceAlreadyExists", () => Effect.undefined))
			if (receipt !== undefined) {
				yield* waitForListing(receipt, DEFAULT_WORKSPACE_ID)
			}
			return yield* workspaces.get(DEFAULT_WORKSPACE_ID)
		})

		const requireLive = (id: WorkspaceId) =>
			Effect.gen(function* () {
				const state =
					id === DEFAULT_WORKSPACE_ID ? yield* ensureDefaultWorkspace : yield* workspaces.get(id)
				if (state.status === "" || state.status === "erased") {
					return yield* reject(404, `Workspace ${id} not found.`)
				}
				return state
			})

		const retrieve = (id: WorkspaceId) =>
			Effect.map(requireLive(id), (state) => workspaceResource(id, state))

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
						const commandId =
							idempotencyKey === undefined
								? `create-workspace:${workspaceId}`
								: yield* idempotentCommandId(digest, "create-workspace", [
										"create",
										"workspace",
										workspaceId,
										idempotencyKey,
										yield* sha256Json(digest, {
											operation: "create",
											name,
											description,
											metadata,
										}),
									])

						const receipt = yield* workspaces
							.send(
								new CreateWorkspace({
									workspace_id: workspaceId,
									name,
									description,
									metadata,
								}),
								{ commandId },
							)
							.pipe(Effect.catchTag("WorkspaceAlreadyExists", () => reusedKey))

						const state = yield* requireLive(workspaceId)
						yield* waitForListing(receipt, workspaceId)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "workspace.created",
							resource_id: workspaceId,
							detail: { name },
						})
						return workspaceResource(workspaceId, state)
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						yield* ensureDefaultWorkspace
						const filter = byResourceName(query)
						const order = filter.order ?? "desc"
						const includeArchived = filter.include_archived ?? false
						const page = yield* workspaceListing
							.page(
								{
									order,
									include_archived: includeArchived,
									...(filter.name_contains === undefined
										? {}
										: { name_contains: filter.name_contains }),
								},
								{
									take: filter.limit ?? 50,
									...(filter.page === undefined ? {} : { after: filter.page }),
								},
							)
							.pipe(
								Effect.catchTag("WorkspaceListingTimeout", () =>
									reject(503, "Workspace listing is catching up; retry shortly."),
								),
							)
						return yield* hydrateListingPage(page, { include_archived: includeArchived }, (id) =>
							retrieve(WorkspaceId.make(id)),
						)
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
								: yield* applyMetadataPatch(state.metadata, payload.metadata)

						const receipt = yield* workspaces.send(
							new UpdateWorkspace({
								workspace_id: params.workspace_id,
								name: nextName,
								description: nextDescription,
								metadata: nextMetadata,
							}),
						)
						yield* waitForListing(receipt, params.workspace_id)
						return yield* retrieve(params.workspace_id)
					}),
				),
			)
			.handle("archive", ({ params }) =>
				handled(
					Effect.gen(function* () {
						yield* requireLive(params.workspace_id)
						const receipt = yield* workspaces.send(
							new ArchiveWorkspace({ workspace_id: params.workspace_id }),
						)
						yield* waitForListing(receipt, params.workspace_id)
						return yield* retrieve(params.workspace_id)
					}),
				),
			)
			.handle("restore", ({ params }) =>
				handled(
					Effect.gen(function* () {
						yield* requireLive(params.workspace_id)
						const receipt = yield* workspaces.send(
							new RestoreWorkspace({ workspace_id: params.workspace_id }),
						)
						yield* waitForListing(receipt, params.workspace_id)
						return yield* retrieve(params.workspace_id)
					}),
				),
			)
			.handle("delete", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const existing =
							params.workspace_id === DEFAULT_WORKSPACE_ID
								? yield* ensureDefaultWorkspace
								: yield* workspaces.get(params.workspace_id)
						if (existing.status === "" || existing.status === "erased") {
							return {
								id: params.workspace_id,
								type: "workspace_deleted" as const,
							}
						}
						yield* workspaces.send(
							new BeginWorkspaceErasure({
								workspace_id: params.workspace_id,
								allow_default: false,
							}),
						)
						const receipt = yield* workspaces.send(
							new CompleteWorkspaceErasure({ workspace_id: params.workspace_id }),
						)
						yield* waitForListing(receipt, params.workspace_id)
						return {
							id: params.workspace_id,
							type: "workspace_deleted" as const,
						}
					}),
				),
			)
	}),
)
