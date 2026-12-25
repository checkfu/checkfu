import { isWorkflowTextType } from "@checkfu/domain/Automation"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation"
import { FileId } from "@checkfu/domain/File"
import { LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import {
	ArtifactContentType,
	FileName,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationId, AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { FileStore } from "../Files/FileStore.ts"
import { ResourceEvents, logUnsentEvent } from "../ResourceEvents.ts"
import { TenantClient, keepFile } from "../Tenant/TenantClient.ts"
import { refuseWorkflowResource } from "./WorkflowResourceAccess.ts"

const unsupported = refuseWorkflowResource(
	"workflow_file_not_text",
	"The File must contain UTF-8 text.",
)
const unavailable = refuseWorkflowResource(
	"workflow_file_unavailable",
	"The File could not be read or saved.",
)
const oversized = refuseWorkflowResource(
	"workflow_file_too_large",
	"The File exceeds the 256 KiB workflow limit.",
)
const invalid = refuseWorkflowResource(
	"workflow_file_invalid",
	"Use a valid File name and content type.",
)
const utf8 = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

export const workflowText = (bytes: Uint8Array) =>
	Effect.try({ try: () => decoder.decode(bytes), catch: () => unsupported })

/** Shared with hosts that reserve durable ownership before writing the File. */
const workflowFileId = (
	digest: Digest.Digest["Service"],
	workspace: WorkspaceId,
	run: string,
	step: string,
) =>
	digest
		.digestHex(Digest.sha256, utf8.encode(JSON.stringify([workspace, run, step])))
		.pipe(Effect.map((hash) => FileId.make(`file_${hash.slice(0, 32)}`)))

type FileStep = Extract<AutomationResourceNode, { readonly type: "file" }>

const fileWriteBytes = (node: Extract<FileStep, { readonly action: "write" }>) => {
	if (!Schema.is(FileName)(node.name) || !Schema.is(ArtifactContentType)(node.mime_type)) {
		return Effect.fail(invalid)
	}
	if (!isWorkflowTextType(node.mime_type)) {
		return Effect.fail(unsupported)
	}
	const bytes = utf8.encode(node.content)
	return bytes.byteLength > MAX_AUTOMATION_STORED_OUTPUT_BYTES
		? Effect.fail(oversized)
		: Effect.succeed(bytes)
}

export const checkWorkflowFileWrite = (node: AutomationResourceNode) =>
	node.type === "file" && node.action === "write"
		? fileWriteBytes(node).pipe(Effect.asVoid)
		: Effect.void

export const makeWorkflowFiles = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const fileStore = yield* FileStore
	const publishEvent = yield* ResourceEvents
	const digest = yield* Digest.Digest
	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		automation: AutomationId,
		run: string,
		step: string,
		node: FileStep,
	): Effect.fn.Return<WorkflowResourceResult, typeof unsupported, never> {
		const tenant = tenants.forTenant(workspace)
		if (node.action === "read") {
			const id = FileId.make(node.file_id)
			const file = yield* keepFile(tenant, id)
			if (
				file === null ||
				file.workspace_id !== workspace ||
				file.status !== "ready" ||
				file.internal
			) {
				return yield* Effect.fail(unavailable)
			}
			if (!isWorkflowTextType(file.content_type)) {
				return yield* Effect.fail(unsupported)
			}
			if (file.size > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
				return yield* Effect.fail(oversized)
			}
			const bytes =
				file.size === 0
					? new Uint8Array()
					: yield* fileStore
							.read(id, { offset: 0, length: file.size })
							.pipe(Effect.mapError(() => unavailable))
			if (bytes === null) {
				return yield* Effect.fail(unavailable)
			}
			const content = yield* workflowText(bytes)
			return { exit: "out", output: { name: file.filename, content, sha256: file.sha256 } }
		}
		const bytes = yield* fileWriteBytes(node)
		const id = yield* workflowFileId(digest, workspace, run, step)
		const existing = yield* tenant.getFile(id)
		if (existing?.status === "deleted") {
			return yield* Effect.fail(unavailable)
		}
		const matchesExisting = (file: NonNullable<typeof existing>, sha256: string): boolean =>
			file.status === "ready" &&
			file.workspace_id === workspace &&
			file.sha256 === sha256 &&
			file.filename === node.name &&
			file.content_type === node.mime_type &&
			file.expires_in_seconds === 0 &&
			!file.internal

		if (existing?.status === "ready") {
			const expectedSha = yield* digest.digestHex(Digest.sha256, bytes)
			if (!matchesExisting(existing, expectedSha)) {
				return yield* Effect.fail(unavailable)
			}
			return { exit: "out", output: { file_id: id } }
		}

		const reserved = yield* tenant.reserveFile({ id, workspace_id: workspace })
		if (reserved.status === "erasing") {
			return yield* Effect.fail(unavailable)
		}
		if (reserved.status === "already_exists") {
			const expectedSha = yield* digest.digestHex(Digest.sha256, bytes)
			if (!matchesExisting(reserved.file, expectedSha)) {
				return yield* Effect.fail(unavailable)
			}
			return { exit: "out", output: { file_id: id } }
		}

		const stored = yield* fileStore
			.put(id, reserved.reservation, Stream.succeed(bytes), bytes.byteLength)
			.pipe(Effect.mapError(() => unavailable))
		if (stored.size !== bytes.byteLength) {
			yield* fileStore.release(id, reserved.reservation).pipe(Effect.ignore)
			return yield* Effect.fail(unavailable)
		}

		// A cut after the create leaves a record that a retry finds complete, so its row comes first.
		yield* tenants.directory.registerFileDirectory(id, workspace)
		const created = yield* tenant.createFile({
			id,
			workspace_id: workspace,
			reservation: reserved.reservation,
			filename: node.name,
			content_type: node.mime_type,
			size: stored.size,
			sha256: stored.sha256,
			origin_session_id: "",
			origin_turn: 0,
			origin_path: "",
			expires_in_seconds: 0,
			internal: false,
		})
		if (created.status !== "created" && created.status !== "already_exists") {
			return yield* Effect.fail(unavailable)
		}
		if (!matchesExisting(created.file, stored.sha256)) {
			return yield* Effect.fail(unavailable)
		}
		yield* tenant
			.recordListingRows(
				[
					{
						kind: "file",
						id,
						workspace_id: workspace,
						created_at: created.file.created_at,
						agent_id: null,
						status: LISTED,
						resource_created_at: created.file.created_at,
						resource_name_search: null,
						resource_name_version: null,
						session_agent_version: null,
						session_title_search: null,
						file_name_search: listingSearchKey(node.name),
						file_session_id: null,
						deployment_id: null,
						run_trigger: null,
						run_has_error: null,
						run_status: null,
						session_status: null,
						session_status_seq: null,
						session_requires_action: null,
					},
				],
				[],
			)
			.pipe(Effect.ignore)
		if (created.status === "created") {
			yield* publishEvent(
				{
					event_id: `evt_file_${id}_${created.file.created_at}`,
					event_type: "file.created",
					resource_type: "file",
					resource_id: id,
					workspace_id: workspace,
					occurred_at: created.file.created_at,
				},
				{ automation_id: automation, run_id: run },
			).pipe(logUnsentEvent)
		}
		return { exit: "out", output: { file_id: id } }
	})
})
