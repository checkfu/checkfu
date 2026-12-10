import { WorkflowResources } from "@checkfu/domain/Automation/WorkflowResources.external"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation/WorkflowResources.external"
import { DeleteMemory } from "@checkfu/domain/Memory/DeleteMemory.command"
import { DeleteMemoryDecision } from "@checkfu/domain/Memory/DeleteMemory.decision"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { messageContent, SendUserMessage } from "@checkfu/domain/Session/SendUserMessage.command"
import { MemoryId } from "@checkfu/domain/Memory/Memory.id"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { MemoryPath } from "@checkfu/sdk/MemoryPath"
import type { AutomationResourceNode } from "@checkfu/sdk/Schemas"
import { ContentSha256, MAX_MEMORY_CONTENT_BYTES } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { MemoryEntries } from "../MemoryAccess.ts"
import { measureContent, memoryIdOf } from "../MemoryIdentity.ts"
import { makeWorkflowArtifacts } from "./WorkflowArtifacts.ts"
import { makeWorkflowSessions } from "./WorkflowSessions.ts"
import { makeWorkflowFiles } from "./WorkflowFiles.ts"
import {
	makeWorkflowResourceAccess,
	refuseWorkflowResource as refuse,
} from "./WorkflowResourceAccess.ts"

const unavailable = refuse(
	"workflow_resource_unavailable",
	"Choose an available resource in this workspace.",
)
const hashInvalid = refuse(
	"workflow_memory_hash_invalid",
	"Use the Memory entry’s SHA-256 checksum.",
)
const memoryFailed = refuse("workflow_memory_unavailable", "The Memory step could not complete.")
const conflict: WorkflowResourceResult = { exit: "conflict", output: null }
const missing: WorkflowResourceResult = { exit: "missing", output: null }

const utf8 = new TextEncoder()

export const checkWorkflowMemory = (
	request: Extract<AutomationResourceNode, { type: "memory" }>,
) => {
	if (!Schema.is(MemoryPath)(request.path)) {
		return Effect.fail(refuse("workflow_memory_path_invalid", "Use an absolute Memory path."))
	}
	const expected =
		request.action === "delete"
			? request.expected_content_sha256
			: request.action === "write" && request.precondition.type === "content_sha256"
				? request.precondition.content_sha256
				: undefined
	if (expected !== undefined && !Schema.is(ContentSha256)(expected)) {
		return Effect.fail(hashInvalid)
	}
	if (
		request.action === "write" &&
		utf8.encode(request.content).byteLength > MAX_MEMORY_CONTENT_BYTES
	) {
		return Effect.fail(
			refuse("workflow_memory_too_large", "The Memory content exceeds 100,000 bytes."),
		)
	}
	return Effect.void
}

export const AutomationResourcesLive = WorkflowResources.toLayer(
	Effect.gen(function* () {
		const canUse = yield* makeWorkflowResourceAccess
		const files = yield* makeWorkflowFiles
		const artifacts = yield* makeWorkflowArtifacts
		const sessions = yield* Session
		const listSessions = yield* makeWorkflowSessions
		const memory = yield* MemoryEntries
		const removeMemory = yield* DeleteMemoryDecision
		const digest = yield* Digest.Digest
		return {
			execute: Effect.fn(function* ({ workspace_id, run_id, step, request, position }) {
				if (!(yield* canUse(workspace_id, request))) {
					return yield* Effect.fail(unavailable)
				}
				if (request.type === "file") {
					return yield* files(workspace_id, run_id, step, request)
				}
				if (request.type === "artifact") {
					return yield* artifacts(workspace_id, run_id, step, request)
				}
				if (request.type === "sessions") {
					return yield* listSessions(workspace_id, request, position)
				}
				if (request.type === "message") {
					const session_id = SessionId.make(request.session_id)
					yield* sessions
						.send(new SendUserMessage({ session_id, content: messageContent(request.text) }), {
							commandId: `workflow-message/${run_id}/${step}`,
						})
						.pipe(
							Effect.catchTag("CommandIdReused", Effect.die),
							Effect.mapError(() =>
								refuse("workflow_message_rejected", "The Session could not accept the message."),
							),
						)
					return { exit: "out", output: { session_id } }
				}
				if (request.type !== "memory") {
					return yield* Effect.fail(unavailable)
				}
				yield* checkWorkflowMemory(request)
				const { path } = request
				const storeId = MemoryStoreId.make(request.memory_store_id)
				const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, path))
				if (request.action === "read") {
					const entry = yield* memory
						.read(storeId, memoryId)
						.pipe(Effect.mapError(() => memoryFailed))
					return entry === null
						? missing
						: {
								exit: "out",
								output: { content: entry.content, sha256: entry.content_sha256 },
							}
				}
				if (request.action === "delete") {
					return yield* removeMemory
						.send(
							new DeleteMemory({
								memory_id: memoryId,
								memory_store_id: storeId,
								expected_content_sha256: request.expected_content_sha256,
								session_id: null,
							}),
						)
						.pipe(
							Effect.as<WorkflowResourceResult>({ exit: "out", output: null }),
							Effect.catchTags({
								MemoryNotFound: () => Effect.succeed(conflict),
								MemoryPreconditionFailed: () => Effect.succeed(conflict),
							}),
							Effect.mapError(() => memoryFailed),
						)
				}
				const { content, precondition } = request
				const measured = yield* measureContent(digest, content)
				return yield* memory
					.write({ storeId, memoryId, path, content, precondition, ...measured, sessionId: null })
					.pipe(
						Effect.as<WorkflowResourceResult>({
							exit: "out",
							output: { path, sha256: measured.content_sha256 },
						}),
						Effect.catchTags({
							MemoryAlreadyExists: () => Effect.succeed(conflict),
							MemoryNotFound: () => Effect.succeed(conflict),
							MemoryPreconditionFailed: () => Effect.succeed(conflict),
						}),
						Effect.mapError(() => memoryFailed),
					)
			}),
		}
	}),
)
