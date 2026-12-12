import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { ArtifactBucket } from "../../src/Artifacts/ArtifactBucket.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { RepoClient, RepoClientLocalLive } from "../../src/Repo/RepoClient.ts"
import { RepoLineageDO, RepoLineageDOLive } from "../../src/Repo/RepoLineage.do.ts"
import { lineageBlobKey } from "../../src/Repo/RepoStore.ts"
import { SessionDO, SessionDOLive } from "../../src/Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "../../src/Session/SessionClient.ts"
import { TenantDO, TenantDOLive } from "../../src/Tenant/Tenant.do.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"

const WORKSPACE_ID = "ws_outbox_crash"
const SESSION_ID = "sess_outbox_crash_1"
const REQUEST_ID = "req_outbox_crash_1"
const LINEAGE_ID = "lin_outbox_crash_1"
const BLOB_TEXT = "outbox-crash-recovery-payload-exact-once"

export class OutboxCrashWorker extends Cloudflare.Worker<OutboxCrashWorker, Record<never, never>>()(
	"OutboxCrashWorker",
) {}

const TenantDoLayer = TenantDOLive.pipe(Layer.provide(PlacedObjectHost))
const TenantLocalRuntimeLive = TenantClientLocalLive.pipe(Layer.provideMerge(TenantDoLayer))

const SessionDoLayer = SessionDOLive.pipe(
	Layer.provide(TenantLocalRuntimeLive),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const SessionLocalRuntimeLive = SessionClientLive.pipe(Layer.provideMerge(SessionDoLayer))

const RepoDoLayer = RepoLineageDOLive.pipe(
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const RepoLocalRuntimeLive = RepoClientLocalLive.pipe(Layer.provideMerge(RepoDoLayer))

export default OutboxCrashWorker.make(
	{
		main: import.meta.url,
		workersDev: false,
		compatibility: {
			date: COMPATIBILITY_DATE,
			flags: ["global_fetch_strictly_public"],
		},
	},
	Effect.gen(function* () {
		yield* TenantDO
		yield* SessionDO
		yield* RepoLineageDO
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const repos = yield* RepoClient
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")

				if (url.pathname === "/health") {
					return HttpServerResponse.text("ok")
				}

				if (url.pathname === "/session/commit" && request.method === "POST") {
					const session = sessions.forSession(SESSION_ID)
					const tenant = tenants.forTenant(WORKSPACE_ID)
					yield* session.init({
						sessionId: SESSION_ID,
						tenantId: WORKSPACE_ID,
						agentId: "agnt_crash_1",
						agentVersion: 1,
						environmentId: "env_crash_1",
						harness: "pi",
						model: "openai/gpt-5.4-mini",
					})
					yield* session.applyAction({ type: "start_turn", runId: "run_crash_1" })
					yield* session.beginModelRequest({
						request_id: REQUEST_ID,
						turn: 1,
						provider: "openai",
						model: "openai/gpt-5.4-mini",
					})
					yield* session.settleModelRequest({
						request_id: REQUEST_ID,
						status: "settled",
						input_tokens: 120,
						output_tokens: 45,
						total_tokens: 165,
						cost_micro_usd: 320,
						priced: true,
					})
					const pendingOutbox = yield* session.pendingOutboxCount()
					const ledgerBefore = yield* tenant.listUsageLedgerRows({ workspace_id: WORKSPACE_ID })
					return HttpServerResponse.jsonUnsafe({
						pendingOutbox,
						ledgerCountBefore: ledgerBefore.entries.length,
					})
				}

				if (url.pathname === "/session/status") {
					const session = sessions.forSession(SESSION_ID)
					const tenant = tenants.forTenant(WORKSPACE_ID)
					const pendingOutbox = yield* session.pendingOutboxCount()
					const ledger = yield* tenant.listUsageLedgerRows({ workspace_id: WORKSPACE_ID })
					const runningRows = yield* tenant.pageListingRows(
						{
							kind: "session",
							workspace_id: WORKSPACE_ID,
							include_archived: false,
							agent_id: null,
							statuses: ["running"],
							order: "desc",
						},
						undefined,
						10,
					)
					return HttpServerResponse.jsonUnsafe({
						pendingOutbox,
						ledgerRows: ledger.entries,
						runningSessionIds: runningRows.map((row) => row.id),
					})
				}

				if (url.pathname === "/session/flush" && request.method === "POST") {
					const report = yield* sessions.forSession(SESSION_ID).flushTenantOutbox()
					return HttpServerResponse.jsonUnsafe(report)
				}

				if (url.pathname === "/repo/commit" && request.method === "POST") {
					const repo = repos.forLineage(LINEAGE_ID)
					yield* repo.init(WORKSPACE_ID, LINEAGE_ID)
					const put = yield* repo.putBlob(new TextEncoder().encode(BLOB_TEXT))
					const r2Key = lineageBlobKey(WORKSPACE_ID, LINEAGE_ID, put.sha256)
					const existing = yield* bucket.get(r2Key)
					return HttpServerResponse.jsonUnsafe({
						sha256: put.sha256,
						r2Key,
						r2ExistedBefore: existing !== null,
					})
				}

				if (url.pathname === "/repo/status") {
					const key = url.searchParams.get("key") ?? ""
					const sha = url.searchParams.get("sha") ?? ""
					// Wake the DO instance after local workerd restart so its persisted alarm fires.
					const missing =
						sha.length === 64 ? yield* repos.forLineage(LINEAGE_ID).hasBlobs([sha]) : []
					const obj = yield* bucket.get(key)
					const text = obj === null ? null : new TextDecoder().decode(yield* obj.bytes())
					return HttpServerResponse.jsonUnsafe({
						r2Exists: obj !== null,
						r2Text: text,
						missingFromIndex: missing,
					})
				}

				return HttpServerResponse.empty({ status: 404 })
			}),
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
