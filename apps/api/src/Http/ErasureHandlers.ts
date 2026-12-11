import { Session, SessionId as DomainSessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID, ErasureJobId, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { ErasureJob as ErasureJobResource } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { makeErasureExecutor } from "../Erasure/ErasureExecutor.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantErasureJobRecord } from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const erasureJobResource = (state: TenantErasureJobRecord): ErasureJobResource => ({
	id: ErasureJobId.make(state.id),
	type: "erasure_job",
	workspace_id: WorkspaceId.make(state.workspace_id),
	scope_kind: state.scope_kind,
	target_session_id:
		state.target_session_id === "" ? null : SessionId.make(state.target_session_id),
	status: state.status,
	objects_purged: state.objects_purged,
	storage_purged: state.storage_purged,
	index_purged: state.index_purged,
	blocked_reason: state.blocked_reason === "" ? null : state.blocked_reason,
	attempts: Math.max(1, state.attempts),
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
	completed_at:
		state.status === "completed" && state.completed_at > 0
			? DateTime.makeUnsafe(state.completed_at)
			: null,
})

export const ErasureJobsLive = HttpApiBuilder.group(CheckfuApi, "erasure_jobs", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const sessions = yield* Session
		const random = yield* SecureRandom.SecureRandom
		const runErasure = yield* makeErasureExecutor

		const retrieve = (id: ErasureJobId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* tenants.forTenant(workspaceId).getErasureJob(id)
				if (state === null || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Erasure job ${id} not found.`)
				}
				return erasureJobResource(state)
			})

		return handlers
			.handle("create", ({ payload }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						if (payload.scope_kind === "workspace") {
							if (payload.session_id !== undefined) {
								return yield* reject(
									400,
									"session_id must be omitted when scope_kind is workspace.",
								)
							}
							if (workspaceId === DEFAULT_WORKSPACE_ID) {
								return yield* reject(409, "The default workspace cannot be erased.")
							}
						} else {
							if (payload.session_id === undefined) {
								return yield* reject(400, "session_id is required when scope_kind is session.")
							}
							const session = yield* sessions.get(DomainSessionId.make(payload.session_id))
							if (
								session._tag === "Uninitialized" ||
								session._tag === "AdmissionFenced" ||
								session._tag === "Deleted" ||
								session.workspace_id !== workspaceId
							) {
								return yield* reject(404, `Session ${payload.session_id} not found.`)
							}
						}

						const id = ErasureJobId.make(yield* randomId(random, "era"))
						const opened = yield* tenants.forTenant(workspaceId).openErasureJob({
							id,
							workspace_id: workspaceId,
							scope_kind: payload.scope_kind,
							target_session_id: payload.session_id ?? "",
						})
						if (!opened.ok) {
							return yield* reject(
								opened.error === "invalid" ? 400 : 409,
								`Could not open erasure job ${id}.`,
							)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "erasure_job.opened",
							resource_id: id,
							detail: {
								scope_kind: payload.scope_kind,
								...(payload.session_id === undefined ? {} : { session_id: payload.session_id }),
							},
						})
						const finalState = yield* runErasure(workspaceId, id)
						if (finalState === null) {
							return yield* reject(404, `Erasure job ${id} not found.`)
						}
						return erasureJobResource(finalState)
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const page = yield* tenants.forTenant(workspaceId).listErasureJobs({
							workspace_id: workspaceId,
							order: query.order ?? "desc",
							limit: query.limit ?? 50,
							...(query.page === undefined ? {} : { cursor: query.page }),
						})
						return {
							data: page.data.map(erasureJobResource),
							next_page: page.next_cursor,
						}
					}),
				),
			)
			.handle("get", ({ params }) =>
				handled(
					Effect.flatMap(CurrentWorkspace, (workspaceId) =>
						retrieve(params.erasure_job_id, workspaceId),
					),
				),
			)
			.handle("retry", ({ params }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const retried = yield* tenants
							.forTenant(workspaceId)
							.retryErasureJob(params.erasure_job_id, workspaceId)
						if (!retried.ok) {
							return yield* reject(
								retried.error === "not_found" ? 404 : 409,
								retried.error === "not_found"
									? `Erasure job ${params.erasure_job_id} not found.`
									: "Only blocked erasure jobs can be retried.",
							)
						}
						const finalState = yield* runErasure(workspaceId, params.erasure_job_id)
						if (finalState === null) {
							return yield* reject(404, `Erasure job ${params.erasure_job_id} not found.`)
						}
						return erasureJobResource(finalState)
					}),
				),
			)
	}),
)
