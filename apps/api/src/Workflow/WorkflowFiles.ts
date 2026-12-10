import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation/WorkflowResources.external"
import {
	ArtifactContentType,
	FileName,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { FileStore } from "../Files/FileStore.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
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
const textApplications = new Set([
	"application/json",
	"application/xml",
	"application/yaml",
	"application/javascript",
])

const allowsWorkflowText = (contentType: string) => {
	const mediaType = contentType.split(";", 1)[0]?.toLowerCase() ?? ""
	return mediaType.startsWith("text/") || textApplications.has(mediaType)
}

export const workflowText = (bytes: Uint8Array) =>
	Effect.try({ try: () => decoder.decode(bytes), catch: () => unsupported })

/** Shared with hosts that reserve durable ownership before writing the File. */
export const workflowFileId = (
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
	if (!allowsWorkflowText(node.mime_type)) {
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
	const files = yield* File
	const fileStore = yield* FileStore
	const save = yield* makeStoreFile
	const digest = yield* Digest.Digest
	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		run: string,
		step: string,
		node: FileStep,
	): Effect.fn.Return<WorkflowResourceResult, typeof unsupported, never> {
		if (node.action === "read") {
			const id = FileId.make(node.file_id)
			const file = yield* files.get(id)
			if (file.workspace_id !== workspace || file.status !== "ready" || file.internal) {
				return yield* Effect.fail(unavailable)
			}
			if (!allowsWorkflowText(file.content_type)) {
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
		const outcome = yield* save({
			id,
			workspace_id: workspace,
			filename: node.name,
			content_type: node.mime_type,
			origin: null,
			body: Stream.succeed(bytes),
			size: bytes.byteLength,
		}).pipe(Effect.mapError(() => unavailable))
		if (outcome._tag !== "Stored") {
			return yield* Effect.fail(unavailable)
		}
		return { exit: "out", output: { file_id: id } }
	})
})
