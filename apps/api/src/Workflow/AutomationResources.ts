import { WorkflowResources } from "@checkfu/domain/Automation"
import type { WorkflowResourceResult } from "@checkfu/domain/Automation"
import { MemoryId, MemoryStoreId } from "@checkfu/domain/Memory"
import { SessionId } from "@checkfu/domain/Session"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { MemoryPath } from "@checkfu/sdk/MemoryPath"
import type { AutomationResourceNode } from "@checkfu/sdk/Schemas"
import { ContentSha256, MAX_MEMORY_CONTENT_BYTES } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { MemoryAccess, automationRunAuthor } from "../MemoryAccess.ts"
import { measureContent, memoryIdOf } from "../MemoryIdentity.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { makeWorkflowArtifacts } from "./WorkflowArtifacts.ts"
import { makeWorkflowFiles } from "./WorkflowFiles.ts"
import {
	makeWorkflowResourceAccess,
	refuseWorkflowResource as refuse,
	workflowResourceUnavailable,
} from "./WorkflowResourceAccess.ts"
import { makeWorkflowSessions } from "./WorkflowSessions.ts"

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
		const tenants = yield* TenantClient
		const sessionRunner = yield* SessionRunner
		const canUse = yield* makeWorkflowResourceAccess
		const files = yield* makeWorkflowFiles
		const artifacts = yield* makeWorkflowArtifacts
		const listSessions = yield* makeWorkflowSessions
		const digest = yield* Digest.Digest
		const memories = yield* MemoryAccess
		return {
			execute: Effect.fn(function* ({
				workspace_id,
				automation_id,
				run_id,
				step,
				request,
				position,
			}) {
				if (!(yield* canUse(workspace_id, request))) {
					return yield* Effect.fail(workflowResourceUnavailable(request))
				}
				if (request.type === "file") {
					return yield* files(workspace_id, automation_id, run_id, step, request)
				}
				if (request.type === "artifact") {
					return yield* artifacts(workspace_id, automation_id, run_id, step, request)
				}
				if (request.type === "sessions") {
					return yield* listSessions(workspace_id, request, position)
				}
				if (request.type === "message") {
					const session_id = SessionId.make(request.session_id)
					const sent = yield* sessionRunner.sendUserMessage({
						session_id,
						workspace_id,
						text: request.text,
						event_id: `workflow-message/${run_id}/${step}`,
					})
					if (sent.status === "concurrency_limited") {
						return yield* Effect.fail(
							refuse(
								ERROR_CODES.workspaceConcurrencyLimited,
								`The workspace runs its limit of ${sent.limit} sessions at once.`,
							),
						)
					}
					if (sent.status !== "ok") {
						return yield* Effect.fail(
							refuse("workflow_message_rejected", "The Session could not accept the message."),
						)
					}
					return { exit: "out", output: { session_id } }
				}
				if (request.type !== "memory") {
					return yield* Effect.fail(workflowResourceUnavailable(request))
				}
				yield* checkWorkflowMemory(request)
				const tenant = tenants.forTenant(workspace_id)
				const { path } = request
				const storeId = MemoryStoreId.make(request.memory_store_id)
				if (request.action === "read") {
					const entry = yield* tenant.getMemoryByPathV2(storeId, path)
					return entry === null
						? missing
						: {
								exit: "out",
								output: { content: entry.content, sha256: entry.content_sha256 },
							}
				}
				const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, path))
				const author = automationRunAuthor(run_id)
				if (request.action === "delete") {
					return yield* memories
						.remove({
							storeId,
							memoryId,
							path,
							expected_content_sha256: request.expected_content_sha256,
							author,
							workspaceId: workspace_id,
						})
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
				return yield* memories
					.write({
						storeId,
						memoryId,
						path,
						content,
						content_sha256: measured.content_sha256,
						content_size_bytes: measured.content_size_bytes,
						precondition:
							precondition.type === "absent"
								? { type: "exclusive" }
								: { type: "replaces", content_sha256: precondition.content_sha256 },
						sessionId: null,
						author,
						workspaceId: workspace_id,
					})
					.pipe(
						Effect.as<WorkflowResourceResult>({
							exit: "out",
							output: { path, sha256: measured.content_sha256 },
						}),
						Effect.catchTags({
							MemoryAlreadyExists: () => Effect.succeed(conflict),
							MemoryNotFound: () => Effect.succeed(conflict),
							MemoryPreconditionFailed: () => Effect.succeed(conflict),
							MemoryPathConflict: () => Effect.succeed(conflict),
						}),
						Effect.mapError(() => memoryFailed),
					)
			}),
		}
	}),
)
