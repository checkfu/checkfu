import { ArtifactObjectsLive } from "../../src/Artifacts/ArtifactObjects.do.ts"
import { artifactPrefix } from "../../src/Artifacts/ArtifactStore.ts"
import { FileObjectsLive } from "../../src/Files/FileObjects.do.ts"
import { fileContentKey } from "../../src/Files/FileStore.ts"
import { FileObjects, ArtifactObjects, bindBytePurge } from "../../src/Files/ByteObjects.ts"
import * as Clock from "effect/Clock"
import { storageScope, placedStub, placement } from "../../src/Placement.ts"
import { wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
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
import {
	SessionDO,
	SessionDOLive,
	makeSessionObjectController,
} from "../../src/Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "../../src/Session/SessionClient.ts"
import { makeSessionRunnerRemote } from "../../src/Session/SessionRunner.ts"
import { MAX_INLINE_TOOL_RESULT_BYTES } from "../../src/Session/SessionStore.ts"
import { TenantDO, TenantDOLive, TenantBytePurge } from "../../src/Tenant/Tenant.do.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"

const WORKSPACE_ID = "ws_outbox_crash"
const SESSION_ID = "sess_outbox_crash_1"
const REQUEST_ID = "req_outbox_crash_1"
const LINEAGE_ID = "lin_outbox_crash_1"
const BLOB_TEXT = "outbox-crash-recovery-payload-exact-once"
const PARENT_ID = "sess_workerd_parent"
const CHILD_ID = "sess_workerd_child"
const FORK_SRC_ID = SessionId.make("sess_workerd_fork_src")
const FORK_DST_ID = SessionId.make("sess_workerd_fork_dst")
const FORK_WORKSPACE_ID = WorkspaceId.make(WORKSPACE_ID)

export class OutboxCrashWorker extends Cloudflare.Worker<OutboxCrashWorker, Record<never, never>>()(
	"OutboxCrashWorker",
) {}

const PurgeLive = Layer.effect(
	TenantBytePurge,
	Effect.gen(function* () {
		return yield* bindBytePurge(yield* FileObjects, yield* ArtifactObjects)
	}),
).pipe(
	Layer.provide([FileObjectsLive, ArtifactObjectsLive]),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
)
const TenantDoLayer = TenantDOLive.pipe(Layer.provide([PlacedObjectHost, PurgeLive]))
const TenantLocalRuntimeLive = TenantClientLocalLive.pipe(Layer.provideMerge(TenantDoLayer))

const RepoDoLayer = RepoLineageDOLive.pipe(
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const RepoLocalRuntimeLive = RepoClientLocalLive.pipe(Layer.provideMerge(RepoDoLayer))

const SessionDoLayer = SessionDOLive.pipe(
	Layer.provide(TenantLocalRuntimeLive),
	Layer.provide(RepoLocalRuntimeLive),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const SessionLocalRuntimeLive = SessionClientLive.pipe(Layer.provideMerge(SessionDoLayer))

type ProbeShape = {
	readonly reconstruct: () => Effect.Effect<{
		readonly original: number | null
		readonly restored: number | null
	}>
}
class OutboxWakeProbe extends Cloudflare.DurableObject<OutboxWakeProbe, ProbeShape>()(
	"OutboxWakeProbe",
) {}

const probeLive = OutboxWakeProbe.make(
	Effect.map(
		Effect.gen(function* () {
			const state = yield* Cloudflare.DurableObjectState
			const tenants = yield* TenantClient
			const { storage } = state.raw
			const sql = wrapDurableObjectSql(storage)
			const open = () =>
				makeSessionObjectController({
					sql,
					tenants,
					alarmPlatform: {
						getAlarm: () => storage.getAlarm(),
						setAlarm: (at) => storage.setAlarm(at),
						deleteAlarm: () => storage.deleteAlarm(),
					},
				})
			return { open, storage }
		}),
		({ open, storage }) =>
			Effect.succeed<ProbeShape & Cloudflare.DurableObjectShape>({
				alarm: () => Effect.promise(() => open().fireAlarm()),
				reconstruct: () =>
					Effect.gen(function* () {
						const initial = open()
						yield* initial.init({
							sessionId: "sess_early",
							tenantId: "ws_early",
							agentId: "agnt_early",
							agentVersion: 1,
							environmentId: "env_early",
							harness: "pi",
							model: "openai/gpt-5.4-mini",
						})
						yield* initial.applyAction({ type: "start_turn", runId: "run_early" })

						const now = yield* Clock.currentTimeMillis
						return yield* Effect.promise(async () => {
							const original = await storage.getAlarm()
							await storage.deleteAlarm()
							await open().resume(now)
							return { original, restored: await storage.getAlarm() }
						})
					}),
			}),
	),
).pipe(Layer.provide(TenantLocalRuntimeLive), Layer.provide(PlacedObjectHost))

/** What happens to a session before its process is killed, in order. */
export type WaitingTurnsStep =
	| { readonly send: string; readonly actor: string }
	/** Queued as v0.0.9 does: always for the next turn, whatever already waits. */
	| { readonly sendOnOldRelease: string; readonly actor: string }
	| { readonly takeBack: string }

export interface TurnRun {
	readonly turn: number
	readonly actor: string | null
	readonly input: ReadonlyArray<string>
}

type WaitingTurnsShape = {
	readonly prepare: (steps: ReadonlyArray<WaitingTurnsStep>) => Effect.Effect<void>
	readonly runs: () => Effect.Effect<ReadonlyArray<TurnRun>>
}
/** A session whose turns start in its own object, and whose harness records what each run was given. */
class WaitingTurnsProbe extends Cloudflare.DurableObject<WaitingTurnsProbe, WaitingTurnsShape>()(
	"WaitingTurnsProbe",
) {}

const waitingTurnsLive = WaitingTurnsProbe.make(
	Effect.map(
		Effect.gen(function* () {
			const { storage } = (yield* Cloudflare.DurableObjectState).raw
			const sql = wrapDurableObjectSql(storage)
			const runs = () => storage.kv.get<ReadonlyArray<TurnRun>>("runs") ?? []
			const session = makeSessionObjectController({
				sql,
				tenants: yield* TenantClient,
				repos: yield* RepoClient,
				alarmPlatform: {
					getAlarm: () => storage.getAlarm(),
					setAlarm: (at) => storage.setAlarm(at),
					deleteAlarm: () => storage.deleteAlarm(),
				},
				harness: {
					runTurn: ({ turn, actor, input }) =>
						Effect.sync(() => {
							storage.kv.put("runs", [...runs(), { turn, actor: actor ?? null, input }])
							return {
								thinking: null,
								text: "done",
								input_tokens: 1,
								output_tokens: 1,
								stop_reason: { type: "end_turn" },
							}
						}),
					interrupt: () => Effect.void,
					storeRepositoryToken: () => Effect.void,
					discardWorkspace: () => Effect.void,
					eraseSession: () => Effect.void,
				},
			})
			return { session, sql, runs }
		}),
		({ session, sql, runs }) =>
			Effect.succeed<WaitingTurnsShape & Cloudflare.DurableObjectShape>({
				alarm: () => Effect.promise(() => session.fireAlarm()),
				runs: () => Effect.sync(runs),
				prepare: (steps) =>
					Effect.gen(function* () {
						yield* session.init({
							sessionId: "sess_waiting_turns",
							tenantId: WORKSPACE_ID,
							agentId: "agnt_waiting_turns",
							agentVersion: 1,
							environmentId: "env_waiting_turns",
							harness: "pi",
							model: "openai/gpt-5.4-mini",
						})
						for (const step of steps) {
							if ("takeBack" in step) {
								yield* session.cancelPendingInput(step.takeBack)
								continue
							}
							const text = "send" in step ? step.send : step.sendOnOldRelease
							const payload = {
								type: "user.message",
								content: [{ type: "text", text }],
								actor: step.actor,
							}
							if ("send" in step) {
								yield* session.submitUserInput({
									runId: `run_${text}`,
									inputId: text,
									text,
									images: [],
									maxPending: 32,
									eventPayload: payload,
								})
								continue
							}
							const turn = (yield* session.getState()).turn + 1
							yield* session.appendEvent({ eventId: text, turn, type: "user.message", payload })
							sql.exec(
								"INSERT INTO pending_inputs (input_id, payload_json, created_at) VALUES (?, ?, ?)",
								text,
								JSON.stringify({ event_id: text, text, images: [], turn }),
								yield* Clock.currentTimeMillis,
							)
						}
					}),
			}),
	),
).pipe(
	Layer.provide([TenantLocalRuntimeLive, RepoLocalRuntimeLive]),
	Layer.provide(PlacedObjectHost),
)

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
		const probes = placedStub(yield* OutboxWakeProbe, yield* placement)
		const waitingTurns = placedStub(yield* WaitingTurnsProbe, yield* placement)
		yield* TenantDO
		yield* SessionDO
		yield* RepoLineageDO
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const repos = yield* RepoClient
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
		const runner = makeSessionRunnerRemote(sessions, repos)

		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")

				if (url.pathname === "/health") {
					return HttpServerResponse.text("ok")
				}

				if (url.pathname.startsWith("/turns/")) {
					const probe = waitingTurns(url.pathname.slice("/turns/".length))
					if (request.method === "POST") {
						yield* probe.prepare(
							(yield* Effect.orDie(request.json)) as ReadonlyArray<WaitingTurnsStep>,
						)
					}
					return HttpServerResponse.jsonUnsafe(yield* probe.runs())
				}

				if (url.pathname.startsWith("/bytes/")) {
					const tenant = tenants.forTenant(WORKSPACE_ID)
					const file = { id: "file_crash", workspace_id: WORKSPACE_ID }
					const artifact = { id: "art_crash", workspace_id: WORKSPACE_ID }
					const scope = yield* Effect.orDie(storageScope)
					const keys = [
						fileContentKey(scope, file.id),
						`${artifactPrefix(scope, artifact.id)}blobs/one`,
						`${artifactPrefix(scope, artifact.id)}manifests/one.json`,
					]
					if (url.pathname === "/bytes/commit") {
						const f = yield* tenant.reserveFile(file)
						const a = yield* tenant.reserveArtifactV2(artifact)
						if (f.status !== "reserved" || a.status !== "reserved") {
							return HttpServerResponse.empty({ status: 409 })
						}
						for (const key of keys) {
							yield* bucket.put(key, "x")
						}
						yield* tenant.createFile({
							...file,
							reservation: f.reservation,
							filename: "a",
							content_type: "text/plain",
							size: 1,
							sha256: "0".repeat(64),
							origin_session_id: "",
							origin_turn: 0,
							origin_path: "",
							expires_in_seconds: 0,
							internal: false,
						})
						yield* tenant.createArtifactV2({
							...artifact,
							reservation: a.reservation,
							name: "A",
							manifest: "{}",
							capabilities: "{}",
							made_from: "{}",
							creation_request: "",
							file_count: 1,
							total_bytes: 1,
						})
						yield* tenant.deleteFile(file.id)
						yield* tenant.deleteArtifactV2(artifact.id)
					}
					if (url.pathname === "/bytes/wake") {
						const f = yield* tenant.getFile(file.id)
						const a = yield* tenant.getArtifactV2(artifact.id)
						return HttpServerResponse.jsonUnsafe([f?.status, a?.status])
					}
					const present = yield* Effect.forEach(keys, (key) =>
						Effect.map(bucket.get(key), (obj) => obj !== null),
					)
					return HttpServerResponse.jsonUnsafe(present)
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
					yield* session.appendEvent({
						eventId: "evt_opening",
						turn: 1,
						type: "user.message",
						payload: {
							type: "user.message",
							actor: "alice",
							content: [{ type: "text", text: "Hello" }],
						},
					})
					yield* session.admitModelRequest({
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

				if (url.pathname === "/early/reconstruct" && request.method === "POST") {
					return HttpServerResponse.jsonUnsafe(yield* probes("early").reconstruct())
				}
				if (url.pathname === "/early/status") {
					const rows = yield* tenants.forTenant("ws_early").pageListingRows(
						{
							kind: "session",
							workspace_id: "ws_early",
							include_archived: false,
							agent_id: null,
							statuses: ["running"],
							order: "desc",
						},
						undefined,
						10,
					)
					return HttpServerResponse.jsonUnsafe(rows.map((row) => row.id))
				}
				if (url.pathname === "/session/wake" && request.method === "POST") {
					return HttpServerResponse.jsonUnsafe(
						yield* sessions.forSession(SESSION_ID).pendingOutboxCount(),
					)
				}
				if (url.pathname === "/session/status") {
					const tenant = tenants.forTenant(WORKSPACE_ID)
					const ledger = yield* tenant.listUsageLedgerRows(
						{ workspace_id: WORKSPACE_ID },
						{ group_by: "actor" },
					)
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
						ledgerRows: ledger.entries,
						actors: ledger.groups,
						runningSessionIds: runningRows.map((row) => row.id),
					})
				}

				if (url.pathname === "/subagent/end" && request.method === "POST") {
					const parent = sessions.forSession(PARENT_ID)
					const child = sessions.forSession(CHILD_ID)
					for (const [session, sessionId] of [
						[parent, PARENT_ID],
						[child, CHILD_ID],
					] as const) {
						yield* session.init({
							sessionId,
							tenantId: WORKSPACE_ID,
							agentId: "agnt_subagent",
							agentVersion: 1,
							environmentId: "env_subagent",
							harness: "pi",
							model: "openai/gpt-5.4-mini",
						})
					}
					yield* parent.recordSubagentSession(CHILD_ID, 1)
					yield* child.patchDetails({
						metadata_json: JSON.stringify({ parent_session_id: PARENT_ID }),
					})
					for (const payload of [
						{ type: "session.status_running", turn: 1 },
						{ type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
					]) {
						yield* child.appendEvent({
							eventId: `subagent_${payload.type}`,
							turn: 1,
							type: payload.type,
							payload,
						})
					}
					yield* child.flushTenantOutbox()
					const { data } = yield* parent.listEvents()
					return HttpServerResponse.jsonUnsafe(data.map(({ type }) => type))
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

				if (url.pathname === "/repo/wake" && request.method === "POST") {
					const sha = url.searchParams.get("sha") ?? ""
					return HttpServerResponse.jsonUnsafe(yield* repos.forLineage(LINEAGE_ID).hasBlobs([sha]))
				}
				if (url.pathname === "/repo/status") {
					const key = url.searchParams.get("key") ?? ""
					const obj = yield* bucket.get(key)
					const text = obj === null ? null : new TextDecoder().decode(yield* obj.bytes())
					return HttpServerResponse.jsonUnsafe({
						r2Exists: obj !== null,
						r2Text: text,
					})
				}

				if (url.pathname === "/fork/setup" && request.method === "POST") {
					yield* runner.openSession({
						session_id: FORK_SRC_ID,
						workspace_id: FORK_WORKSPACE_ID,
						agent_id: "agnt_fork_1",
						agent_version: 1,
						environment_id: "env_fork_1",
						harness: "pi",
						agent_default_model_spend_limit_micro_usd: null,
						model: "openai/gpt-5.4-mini",
						title: "Workerd Fork Source",
						metadata_json: "{}",
						resources: [],
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
					})
					const srcStub = sessions.forSession(FORK_SRC_ID)
					const srcMeta = yield* srcStub.getMeta()
					const repoStub = repos.forLineage(srcMeta.lineageId)
					yield* repoStub.init(WORKSPACE_ID, srcMeta.lineageId)
					const commit = yield* repoStub.applyFileChanges({
						refName: srcMeta.refName,
						author: "agent",
						message: "source turn 1",
						writes: [{ path: "hello.txt", bytes: new TextEncoder().encode("workerd-fork") }],
					})
					const largeOutput = "W".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 4096)
					const spilled = yield* srcStub.appendEvent({
						eventId: "evt_workerd_big",
						turn: 1,
						type: "agent.tool_result",
						payload: { tool_use_id: "tu_workerd", output: largeOutput },
						commitId: commit.commit.commitId,
					})
					// Also exercise two same-tick spilled recordStep calls under workerd's frozen clock.
					yield* srcStub.applyAction({ type: "start_turn", runId: "run_step_collision" })
					const step1 = yield* srcStub.recordStep({
						runId: "run_step_collision",
						turn: 1,
						kind: "tool_step",
						payload: { tag: "s1", data: "1".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
					})
					const step2 = yield* srcStub.recordStep({
						runId: "run_step_collision",
						turn: 1,
						kind: "tool_step",
						payload: { tag: "s2", data: "2".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
					})
					yield* srcStub.applyAction({ type: "complete_turn", stopReason: "end_turn" })
					const s1Key = (JSON.parse(step1.payloadJson) as { readonly spillover_r2_key: string })
						.spillover_r2_key
					const s2Key = (JSON.parse(step2.payloadJson) as { readonly spillover_r2_key: string })
						.spillover_r2_key
					return HttpServerResponse.jsonUnsafe({
						sourceSpilloverKey: spilled.spilloverR2Key,
						commitId: commit.commit.commitId,
						step1Key: s1Key,
						step2Key: s2Key,
						step1Exists: (yield* bucket.get(s1Key)) !== null,
						step2Exists: (yield* bucket.get(s2Key)) !== null,
					})
				}

				if (url.pathname === "/fork/run" && request.method === "POST") {
					const body = (yield* Effect.orDie(request.json)) as {
						readonly idempotencyKey: string
						readonly fingerprint: string
						readonly title: string
					}
					const outcome = yield* runner.forkSession({
						source_session_id: FORK_SRC_ID,
						new_session_id: FORK_DST_ID,
						workspace_id: FORK_WORKSPACE_ID,
						title: body.title,
						idempotency: {
							key_hash: `create:${body.idempotencyKey}`,
							fingerprint: body.fingerprint,
						},
					})
					if (outcome.status !== "ok") {
						return HttpServerResponse.jsonUnsafe({ status: outcome.status })
					}
					const dstStub = sessions.forSession(FORK_DST_ID)
					const dstState = yield* dstStub.getState()
					const dstEvents = yield* dstStub.listEvents({ limit: 50 })
					const firstEvt = dstEvents.data[0]
					const stubKey =
						firstEvt === undefined
							? null
							: ((JSON.parse(firstEvt.payloadJson) as { readonly spillover_r2_key?: string })
									.spillover_r2_key ?? null)
					return HttpServerResponse.jsonUnsafe({
						status: "ok",
						turn: outcome.session.turn,
						title: outcome.session.title,
						headCommitId: dstState.headCommitId,
						forkSpilloverKey: firstEvt?.spilloverR2Key ?? null,
						stubSpilloverKey: stubKey,
					})
				}

				if (url.pathname === "/fork/advance" && request.method === "POST") {
					const dstStub = sessions.forSession(FORK_DST_ID)
					yield* dstStub.applyAction({ type: "start_turn", runId: "run_workerd_fork_t2" })
					yield* dstStub.recordStep({
						runId: "run_workerd_fork_t2",
						turn: 2,
						kind: "model_step",
						commitId: "commit_workerd_t2",
						payload: { ok: true },
					})
					yield* dstStub.applyAction({ type: "complete_turn", stopReason: "end_turn" })
					yield* dstStub.patchDetails({ title: "Progressed Fork" })
					const state = yield* dstStub.getState()
					return HttpServerResponse.jsonUnsafe({
						turn: state.turn,
						headCommitId: state.headCommitId,
					})
				}

				if (url.pathname === "/fork/delete-source" && request.method === "POST") {
					const deleted = yield* runner.deleteSession(FORK_SRC_ID, FORK_WORKSPACE_ID)
					return HttpServerResponse.jsonUnsafe({ deleted })
				}

				if (url.pathname === "/fork/r2") {
					const key = url.searchParams.get("key") ?? ""
					const obj = yield* bucket.get(key)
					const bytes = obj === null ? null : yield* obj.bytes()
					return HttpServerResponse.jsonUnsafe({
						exists: bytes !== null,
						bytesLength: bytes?.byteLength ?? 0,
						toolUseId:
							bytes === null
								? null
								: ((
										JSON.parse(new TextDecoder().decode(bytes)) as { readonly tool_use_id?: string }
									).tool_use_id ?? null),
					})
				}

				return HttpServerResponse.empty({ status: 404 })
			}),
		}
	}).pipe(
		Effect.provide([
			probeLive,
			waitingTurnsLive,
			TenantLocalRuntimeLive,
			SessionLocalRuntimeLive,
			RepoLocalRuntimeLive,
			Cloudflare.R2.ReadWriteBucketBinding,
		]),
	),
)
