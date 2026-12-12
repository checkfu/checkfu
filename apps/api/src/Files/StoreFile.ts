import type { FileId } from "@checkfu/domain/File"
import { LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Stream from "effect/Stream"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantFileRecord, TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { FileStore } from "./FileStore.ts"
import type { FileStoreError, StoredBytes } from "./FileStore.ts"

export interface FileOrigin {
	readonly session_id: string
	readonly turn: number
	readonly path: string
}

export interface NewFile {
	readonly id: FileId
	readonly workspace_id?: WorkspaceId
	readonly filename: string
	readonly content_type: string
	readonly origin: FileOrigin | null
	readonly body: Stream.Stream<Uint8Array, FileStoreError>
	readonly size: number
	readonly expires_in_seconds?: number
	readonly internal?: boolean
}

export type StoreFileOutcome =
	| { readonly _tag: "Stored"; readonly state: TenantFileRecord }
	| { readonly _tag: "Taken" }
	| { readonly _tag: "Busy" }
	| { readonly _tag: "SizeMismatch"; readonly declared: number; readonly received: number }

const busy: StoreFileOutcome = { _tag: "Busy" }
const taken: StoreFileOutcome = { _tag: "Taken" }

const fileCreatedListingRow = (record: TenantFileRecord): TenantListingUpsertRow => ({
	kind: "file",
	id: record.id,
	workspace_id: record.workspace_id,
	created_at: record.created_at,
	agent_id: null,
	status: LISTED,
	resource_created_at: record.created_at,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: listingSearchKey(record.filename),
	file_session_id: record.origin_session_id === "" ? null : record.origin_session_id,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

export const makeStoreFile = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* FileStore
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	const automationExecutor = Option.getOrUndefined(
		yield* Effect.serviceOption(AutomationRunExecutor),
	)

	return Effect.fn("Files.store")(function* <E = never>(
		file: NewFile,
		options?: {
			readonly beforeCommit?: Effect.Effect<void, E>
			readonly contentAddressed?: true
			readonly verify?: (bytes: StoredBytes) => Effect.Effect<void, E>
		},
	) {
		const { id, origin } = file
		const workspaceId = file.workspace_id ?? DEFAULT_WORKSPACE_ID
		const tenant = tenants.forTenant(workspaceId)
		const existing = yield* tenant.getFile(id)
		if (existing !== null && existing.status === "deleted") {
			return taken
		}
		const reserve = Effect.map(tenant.reserveFile({ id, workspace_id: workspaceId }), (result) =>
			result.status === "reserved" ? result.reservation : null,
		)
		const open = options?.contentAddressed === true ? (existing?.open_reservation ?? 0) : 0
		const reservation =
			existing !== null && existing.status === "ready" ? null : open || (yield* reserve)
		const releaseReservation = (reserved: number) =>
			Effect.gen(function* () {
				const expired = yield* tenant
					.expireFileReservation(id, reserved)
					.pipe(Effect.catchDefect(() => Effect.succeed(false)))
				if (expired) {
					yield* store.release(id, reserved).pipe(
						Effect.ignore,
						Effect.catchDefect(() => Effect.void),
					)
				}
			})
		const written = yield* (
			reservation === null
				? store.measure(file.body)
				: store.put(id, reservation, file.body, file.size)
		).pipe(
			Effect.map((bytes) => ({ _tag: "Written" as const, bytes })),
			Effect.catchTags({
				BytesPurged: () => Effect.succeed(busy),
				ReservationStale: () => Effect.succeed(busy),
				FileSizeMismatch: ({ declared, received }) =>
					Effect.succeed<StoreFileOutcome>({ _tag: "SizeMismatch", declared, received }),
			}),
			Effect.onError(() => (reservation === null ? Effect.void : releaseReservation(reservation))),
		)
		if (written._tag !== "Written") {
			if (reservation !== null) {
				yield* releaseReservation(reservation)
			}
			return written
		}
		const { bytes } = written
		if (bytes.size !== file.size) {
			if (reservation !== null) {
				yield* releaseReservation(reservation)
			}
			const mismatch: StoreFileOutcome = {
				_tag: "SizeMismatch",
				declared: file.size,
				received: bytes.size,
			}
			return mismatch
		}
		if (options?.verify !== undefined) {
			yield* options
				.verify(bytes)
				.pipe(
					Effect.onError(() =>
						reservation === null ? Effect.void : releaseReservation(reservation),
					),
				)
		}
		if (reservation !== null) {
			if (options?.beforeCommit !== undefined) {
				yield* options.beforeCommit.pipe(Effect.onError(() => releaseReservation(reservation)))
			}
			const created = yield* tenant
				.createFile({
					id,
					workspace_id: workspaceId,
					reservation,
					filename: file.filename,
					content_type: file.content_type,
					size: bytes.size,
					sha256: bytes.sha256,
					origin_session_id: origin?.session_id ?? "",
					origin_turn: origin?.turn ?? 0,
					origin_path: origin?.path ?? "",
					expires_in_seconds: file.expires_in_seconds ?? 0,
					internal: file.internal ?? false,
				})
				.pipe(Effect.onError(() => releaseReservation(reservation)))
			if (created.status === "reservation_lapsed") {
				return busy
			}
			if (created.status === "origin_incomplete") {
				yield* releaseReservation(reservation)
				return yield* Effect.die(new Error(`File ${id} origin is incomplete.`))
			}
			if (created.status === "created") {
				yield* tenants.directory.registerFileDirectory(id, workspaceId)
				if (!created.file.internal) {
					yield* tenant.recordListingRows([fileCreatedListingRow(created.file)], [])
					const eventId = `evt_file_${id}_${created.file.created_at}`
					if (webhookEvents !== undefined) {
						yield* webhookEvents
							.publish({
								event_id: eventId,
								event_type: "file.created",
								resource_type: "file",
								resource_id: id,
								workspace_id: workspaceId,
								occurred_at: created.file.created_at,
							})
							.pipe(Effect.ignore)
					}
					if (automationExecutor !== undefined) {
						yield* automationExecutor.dispatchPlatformEvent({
							workspaceId,
							eventId,
							eventType: "file.created",
							resourceId: id,
							resourceType: "file",
							occurredAt: created.file.created_at,
							...(origin === null ? {} : { originSessionId: origin.session_id }),
						})
					}
				}
			}
		}
		const state = yield* tenant.getFile(id)
		if (
			state === null ||
			state.status !== "ready" ||
			state.workspace_id !== workspaceId ||
			state.sha256 !== bytes.sha256 ||
			state.filename !== file.filename ||
			state.content_type !== file.content_type ||
			state.expires_in_seconds !== (file.expires_in_seconds ?? 0) ||
			state.internal !== (file.internal ?? false)
		) {
			return taken
		}
		const stored: StoreFileOutcome = { _tag: "Stored", state }
		return stored
	})
})
