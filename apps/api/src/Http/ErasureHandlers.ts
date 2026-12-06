import {
	ErasureJob,
	OpenErasureJob,
	RetryErasureJob,
} from "@checkfu/domain/Erasure/ErasureJob.aggregate"
import type { ErasureJobState } from "@checkfu/domain/Erasure/ErasureJob.aggregate"
import { ErasureJobId as DomainErasureJobId } from "@checkfu/domain/Erasure/ErasureJob.id"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId as DomainSessionId } from "@checkfu/domain/Session/Session.id"
import { DEFAULT_WORKSPACE_ID, ErasureJobId, SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { ErasureJob as ErasureJobResource } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { makeErasureExecutor } from "../Erasure/ErasureExecutor.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { ErasureJobListingQuery, hydrateListingPage } from "./Listing.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const erasureJobResource = (id: ErasureJobId, state: ErasureJobState): ErasureJobResource => ({
	id,
	type: "erasure_job",
	workspace_id: WorkspaceId.make(state.workspace_id),
	scope_kind: state.scope_kind,
	target_session_id:
		state.target_session_id === "" ? null : SessionId.make(state.target_session_id),
	status: state.status === "" ? "pending" : state.status,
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
		const jobs = yield* ErasureJob
		const sessions = yield* Session
		const listing = yield* ErasureJobListingQuery
		const random = yield* SecureRandom.SecureRandom
		const runErasure = yield* makeErasureExecutor

		const waitForListing = (receipt: Parameters<typeof listing.waitFor>[0], id: ErasureJobId) =>
			listing.waitFor(receipt).pipe(
				Effect.catchTag("ErasureJobListingTimeout", () => Effect.void),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logError("Erasure job listing wait failed after mutation committed", {
								erasure_job_id: id,
								cause: Cause.pretty(cause),
							}),
				),
			)

		const retrieve = (id: ErasureJobId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const state = yield* jobs.get(DomainErasureJobId.make(id))
				if (state.status === "" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Erasure job ${id} not found.`)
				}
				return erasureJobResource(id, state)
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
						const domainId = DomainErasureJobId.make(id)
						const receipt = yield* jobs.send(
							new OpenErasureJob({
								erasure_job_id: domainId,
								workspace_id: workspaceId,
								scope_kind: payload.scope_kind,
								target_session_id: payload.session_id ?? "",
							}),
						)
						yield* waitForListing(receipt, id)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "erasure_job.opened",
							resource_id: id,
							detail: {
								scope_kind: payload.scope_kind,
								...(payload.session_id === undefined ? {} : { session_id: payload.session_id }),
							},
						})
						const finalState = yield* runErasure(domainId)
						return erasureJobResource(id, finalState)
					}),
				),
			)
			.handle("list", ({ query }) =>
				handled(
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const page = yield* listing
							.page(
								{
									workspace_id: workspaceId,
									order: query.order ?? "desc",
								},
								{
									take: query.limit ?? 50,
									...(query.page === undefined ? {} : { after: query.page }),
								},
							)
							.pipe(
								Effect.catchTag("ErasureJobListingTimeout", () =>
									reject(503, "Erasure job listing is catching up; retry shortly."),
								),
							)
						return yield* hydrateListingPage(page, { include_archived: false }, (id) =>
							retrieve(ErasureJobId.make(id), workspaceId),
						)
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
						const domainId = DomainErasureJobId.make(params.erasure_job_id)
						yield* jobs.send(
							new RetryErasureJob({
								erasure_job_id: domainId,
								workspace_id: workspaceId,
							}),
						)
						const finalState = yield* runErasure(domainId)
						return erasureJobResource(params.erasure_job_id, finalState)
					}),
				),
			)
	}),
)
