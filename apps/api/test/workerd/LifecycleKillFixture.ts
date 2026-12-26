import * as Cloudflare from "@alchemy.run/cloudflare"
import { SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { ArtifactBucket } from "../../src/Artifacts/ArtifactBucket.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { LIFECYCLE_KILL_URL_ENV, lifecycleKillWorkerEnv } from "../../src/LifecycleBoundary.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { RepoClient, RepoClientLocalLive } from "../../src/Repo/RepoClient.ts"
import { RepoLineageDOLive } from "../../src/Repo/RepoLineage.do.ts"
import { RepoLineageDO } from "../../src/Repo/RepoWorkerDef.ts"
import { ResourceEventsNoop } from "../../src/ResourceEvents.ts"
import { SessionDO, SessionDOLive } from "../../src/Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "../../src/Session/SessionClient.ts"
import { makeSessionRunnerRemote } from "../../src/Session/SessionRunner.ts"
import { SessionRecoveryTickMs } from "../../src/Session/SessionState.ts"
import {
	sessionDepCacheArchiveKey,
	sessionDepCachePrefix,
} from "../../src/Session/SessionDepCache.ts"
import {
	MAX_INLINE_TOOL_RESULT_BYTES,
	sessionSpilloverPrefix,
} from "../../src/Session/SessionStore.ts"
import { TenantDOLive } from "../../src/Tenant/Tenant.do.ts"
import { TenantDO } from "../../src/Tenant/TenantWorkerDef.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"
import { SessionWorkspaces } from "../../src/Workspace/SessionWorkspaces.ts"
import { TEST_MODEL } from "./TestModel.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

/** Workspace every session of the lifecycle kill fixture belongs to. */
export const KILL_WORKSPACE_ID = WorkspaceId.make("ws_lifecycle_kills")
/** A ref on each session's lineage that no lifecycle operation may touch. */
export const KEPT_REF = "refs/heads/kept"
const RUNTIME_JSON = JSON.stringify({
	harness: "pi",
	model: { id: `openai/${TEST_MODEL}` },
	generation: 1,
})

/** Worker driving session lifecycle operations over real SessionDO, TenantDO, RepoLineageDO and R2. */
export class LifecycleKillWorker extends Cloudflare.Worker<LifecycleKillWorker, WorkerFixture>()(
	"LifecycleKillWorker",
) {}

// The test process keeps the remote state a teardown changes, so it outlives every kill.
const reportTeardown = async (
	url: string,
	report: {
		readonly kind: string
		readonly session_id: string
		readonly turn?: number
		readonly event_type?: string
	},
) => {
	await fetch(new URL("/teardown", url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(report),
	})
}

const unused = (name: string) => Effect.die(new Error(`The kill fixture has no ${name}.`))

const ReportingWorkspaces = Layer.effect(
	SessionWorkspaces,
	Effect.gen(function* () {
		const url = Option.getOrUndefined(
			yield* Config.option(Config.String(LIFECYCLE_KILL_URL_ENV)).pipe(Effect.orDie),
		)
		const report = (body: Parameters<typeof reportTeardown>[1]) =>
			url === undefined ? Effect.void : Effect.promise(() => reportTeardown(url, body))
		return {
			prepareWorkspace: () => unused("prepareWorkspace"),
			storeRepositoryToken: () => unused("storeRepositoryToken"),
			interruptWorkspace: (sessionId, token) =>
				report({ kind: "interrupt", session_id: sessionId, turn: token.turn }),
			checkpointWorkspace: () => unused("checkpointWorkspace"),
			verifyWorkspace: () => unused("verifyWorkspace"),
			editWorkspaceFile: () => unused("editWorkspaceFile"),
			workspaceProcess: () => unused("workspaceProcess"),
			restoreWorkspace: () => unused("restoreWorkspace"),
			listOutputs: () => unused("listOutputs"),
			readOutputs: () => unused("readOutputs"),
			discardWorkspace: (sessionId) => report({ kind: "discard", session_id: sessionId }),
		}
	}),
)

const ReportingWebhooks = Layer.effect(
	WebhookEvents,
	Effect.gen(function* () {
		const url = Option.getOrUndefined(
			yield* Config.option(Config.String(LIFECYCLE_KILL_URL_ENV)).pipe(Effect.orDie),
		)
		return {
			publish: (event) =>
				url === undefined
					? Effect.void
					: Effect.promise(() =>
							reportTeardown(url, {
								kind: "webhook",
								session_id: event.resource_id,
								event_type: event.event_type,
							}),
						),
		}
	}),
)

const TenantDoLayer = TenantDOLive.pipe(Layer.provide(PlacedObjectHost))
const TenantLocalRuntimeLive = TenantClientLocalLive.pipe(Layer.provideMerge(TenantDoLayer))

const RepoDoLayer = RepoLineageDOLive.pipe(
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const RepoLocalRuntimeLive = RepoClientLocalLive.pipe(Layer.provideMerge(RepoDoLayer))

// No recovery tick touches a seeded turn while the test runs, so each one is still running when acted on.
const QuietRecovery = Layer.succeed(SessionRecoveryTickMs, 3_600_000)

const SessionDoLayer = SessionDOLive.pipe(
	Layer.provide(QuietRecovery),
	Layer.provide(TenantLocalRuntimeLive),
	Layer.provide(RepoLocalRuntimeLive),
	Layer.provide(ReportingWorkspaces),
	Layer.provide([ReportingWebhooks, ResourceEventsNoop]),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const SessionLocalRuntimeLive = SessionClientLive.pipe(Layer.provideMerge(SessionDoLayer))

const listingFilter = (includeArchived: boolean) => ({
	kind: "session",
	workspace_id: KILL_WORKSPACE_ID,
	include_archived: includeArchived,
	agent_id: null,
	order: "desc" as const,
})

export default LifecycleKillWorker.make(
	Effect.map(lifecycleKillWorkerEnv, (env) => ({
		main: import.meta.url,
		workersDev: false,
		compatibility: { date: COMPATIBILITY_DATE },
		...(Object.keys(env).length === 0 ? {} : { env }),
	})),
	Effect.gen(function* () {
		yield* TenantDO
		yield* SessionDO
		yield* RepoLineageDO
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const repos = yield* RepoClient
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
		const runner = makeSessionRunnerRemote(sessions, tenants, repos)

		const keysUnder = (prefix: string) =>
			Effect.map(bucket.list({ prefix, limit: 100 }), (page) =>
				page.objects.map((object) => object.key),
			)

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")
				if (url.pathname === "/health") {
					return HttpServerResponse.text("ok")
				}
				const sessionId = SessionId.make(url.searchParams.get("session_id") ?? "")

				const openInput = {
					session_id: sessionId,
					workspace_id: KILL_WORKSPACE_ID,
					agent_id: "agnt_kills",
					agent_version: 1,
					environment_id: "env_kills",
					harness: "pi",
					agent_default_model_spend_limit_micro_usd: null,
					model: `openai/${TEST_MODEL}`,
					title: "Kill me",
					metadata_json: "{}",
					resources: [],
					mcp_server_credentials: [],
					machine_credentials: [],
					vault_ids: [],
				}

				// A session mid-turn on its second runtime generation, with work on its branch and
				// harness home, a spilled event and a dependency archive. `idle=1` ends the turn.
				if (url.pathname === "/seed" && request.method === "POST") {
					yield* Effect.orDie(runner.openSession(openInput))
					const stub = sessions.forSession(sessionId)
					const meta = yield* stub.getMeta()
					const repo = repos.forLineage(meta.lineageId)
					yield* repo.init(KILL_WORKSPACE_ID, meta.lineageId)
					let headCommitId: string | null = null
					for (const ref of [meta.refName, meta.harnessHomeRef, KEPT_REF]) {
						const applied = yield* repo.applyFileChanges({
							refName: ref,
							author: "agent",
							message: ref,
							writes: [
								{ path: `${ref.replaceAll("/", "_")}.txt`, bytes: new TextEncoder().encode(ref) },
							],
						})
						if (ref === meta.refName) {
							headCommitId = applied.commit.commitId
						}
					}
					yield* stub.patchDetails({ runtime_json: RUNTIME_JSON })
					yield* stub.applyAction({ type: "start_turn", runId: `run_${sessionId}` })
					yield* stub.appendEvent({
						eventId: `evt_${sessionId}_big`,
						turn: 1,
						type: "agent.tool_result",
						payload: { output: "z".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
						commitId: headCommitId,
					})
					if (url.searchParams.get("idle") === "1") {
						yield* stub.applyAction({ type: "complete_turn", stopReason: "end_turn" })
					}
					yield* bucket.put(sessionDepCacheArchiveKey(KILL_WORKSPACE_ID, sessionId), "archive")
					yield* bucket.put(`${sessionDepCachePrefix(KILL_WORKSPACE_ID, sessionId)}layer`, "layer")
					return HttpServerResponse.jsonUnsafe({ lineage_id: meta.lineageId })
				}

				if (url.pathname === "/act" && request.method === "POST") {
					const op = url.searchParams.get("op")
					if (op === "create") {
						yield* Effect.orDie(runner.openSession(openInput))
					} else if (op === "fork") {
						yield* runner.forkSession({
							source_session_id: SessionId.make(url.searchParams.get("source_id") ?? ""),
							new_session_id: sessionId,
							workspace_id: KILL_WORKSPACE_ID,
							title: "Kill me",
						})
					} else if (op === "archive") {
						yield* runner.archiveSession(sessionId, KILL_WORKSPACE_ID)
					} else if (op === "delete") {
						yield* runner.deleteSession(sessionId, KILL_WORKSPACE_ID)
					} else {
						return HttpServerResponse.empty({ status: 400 })
					}
					return HttpServerResponse.jsonUnsafe({ done: true })
				}

				// Reading each object also wakes it, so an alarm it held across a restart fires.
				if (url.pathname === "/state") {
					const lineageId = url.searchParams.get("lineage_id") ?? ""
					const snapshot = yield* sessions.forSession(sessionId).getSnapshot()
					const events =
						snapshot === null
							? []
							: (yield* sessions.forSession(sessionId).listEvents({ limit: 100 })).data.map(
									(event) => event.type,
								)
					const listed = (rows: ReadonlyArray<{ readonly id: string }>) =>
						rows.some((row) => row.id === sessionId)
					const tenant = tenants.forTenant(KILL_WORKSPACE_ID)
					const active = listed(yield* tenant.pageListingRows(listingFilter(false), undefined, 100))
					const any = listed(yield* tenant.pageListingRows(listingFilter(true), undefined, 100))
					const directory = yield* tenants.directory.lookupSessionDirectory(sessionId)
					const refs =
						lineageId === ""
							? []
							: (yield* repos.forLineage(lineageId).listRefs()).map((ref) => ref.refName).toSorted()
					const r2 = [
						...(yield* keysUnder(sessionSpilloverPrefix(KILL_WORKSPACE_ID, sessionId))),
						...(yield* keysUnder(sessionDepCachePrefix(KILL_WORKSPACE_ID, sessionId))),
						...(yield* keysUnder(sessionDepCacheArchiveKey(KILL_WORKSPACE_ID, sessionId))),
					]
					return HttpServerResponse.jsonUnsafe({
						snapshot:
							snapshot === null
								? null
								: { archived: snapshot.details.archived, status: snapshot.state.status },
						events,
						listed: { active, any },
						directory: directory !== null,
						refs,
						r2,
					})
				}

				return HttpServerResponse.empty({ status: 404 })
			}).pipe(Effect.orDie),
		}
	}).pipe(
		Effect.provide([
			TenantLocalRuntimeLive,
			SessionLocalRuntimeLive,
			RepoLocalRuntimeLive,
			Cloudflare.R2.ReadWriteBucketBinding,
		]),
	),
)
