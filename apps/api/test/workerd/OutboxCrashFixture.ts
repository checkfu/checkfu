import { ArtifactObjectsLive } from "../../src/Artifacts/ArtifactObjects.do.ts"
import { artifactPrefix } from "../../src/Artifacts/ArtifactStore.ts"
import { FileExpiredDriver, FileObjectsLive, FileStoreR2 } from "../../src/Files/FileObjects.do.ts"
import { FileStore, FileStoreError, fileContentKey, filePrefix } from "../../src/Files/FileStore.ts"
import { makeStoreFile } from "../../src/Files/StoreFile.ts"
import {
	FileObjects,
	ArtifactObjects,
	bindBytePurge,
	bindFileExpired,
} from "../../src/Files/ByteObjects.ts"
import * as Clock from "effect/Clock"
import { storageScope, placedStub, placement } from "../../src/Placement.ts"
import { rowString, sqlAll, wrapDurableObjectSql } from "../../src/Sqlite/SqlStorage.ts"
import type { DoSql } from "../../src/Sqlite/SqlStorage.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { SessionId } from "@checkfu/domain/Session"
import { FileId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { ArtifactBucket } from "../../src/Artifacts/ArtifactBucket.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedObjectHost } from "../../src/PlacedDurableObjects.ts"
import { RepoClient, RepoClientLocalLive } from "../../src/Repo/RepoClient.ts"
import { RepoLineageDOLive } from "../../src/Repo/RepoLineage.do.ts"
import { RepoLineageDO } from "../../src/Repo/RepoWorkerDef.ts"
import { lineageBlobKey } from "../../src/Repo/RepoStore.ts"
import { ResourceEventsNoop } from "../../src/ResourceEvents.ts"
import {
	SessionDO,
	SessionDOLive,
	makeSessionObjectController,
} from "../../src/Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "../../src/Session/SessionClient.ts"
import { makeSessionRunnerRemote } from "../../src/Session/SessionRunner.ts"
import { decodeSessionExtendedContext } from "../../src/Session/SessionSnapshotCodec.ts"
import { MAX_INLINE_TOOL_RESULT_BYTES } from "../../src/Session/SessionStore.ts"
import { TenantDOLive, TenantBytePurge, TenantFileExpired } from "../../src/Tenant/Tenant.do.ts"
import { TenantDO } from "../../src/Tenant/TenantWorkerDef.ts"
import { TenantClient, TenantClientLocalLive } from "../../src/Tenant/TenantClient.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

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

const ENDED_SEGMENT = {
	turn: 1,
	segment: 1,
	openRequestId: "req_ending",
	usage: { input_tokens: 5, output_tokens: 3 },
}
const REPLIED = {
	type: "replied" as const,
	stopReason: "end_turn" as const,
	input: ["Hello"],
	text: "Hi",
}

export class OutboxCrashWorker extends Cloudflare.Worker<OutboxCrashWorker, WorkerFixture>()(
	"OutboxCrashWorker",
) {}

const announcedPrefix = (fileId: string) => `announced/${fileId}/`

/** Keeps each deletion time announced for a file, so a test can count them after a restart. */
const FileExpiredRecorded = Layer.effect(
	FileExpiredDriver,
	Effect.gen(function* () {
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
		const runtime = yield* Cloudflare.Worker
		return (fileId: string, _workspaceId: string, deletedAt: number) =>
			bucket
				.put(`${announcedPrefix(fileId)}${deletedAt}`, "x")
				.pipe(Effect.orDie, Effect.asVoid, Effect.provideService(RuntimeContext, runtime))
	}),
)
const uploadOnePart = (files: FileStore["Service"], id: string) =>
	Effect.gen(function* () {
		const bytes = new TextEncoder().encode("joined")
		yield* files.beginParts(id, 1, {
			workspace_id: WORKSPACE_ID,
			filename: "parts.txt",
			content_type: "text/plain",
			size: bytes.byteLength,
			part_size: 8 * 1024 * 1024,
			expires_in_seconds: 0,
			started_at: yield* Clock.currentTimeMillis,
		})
		yield* files.putPart(id, 1, Stream.succeed(bytes))
	}).pipe(Effect.orDie)

const SLOW_JOIN_ID = "file_slow_join"
const SLOW_JOIN_BEGUN = `begun/${SLOW_JOIN_ID}`

/** The bucket, except that joining one file's parts takes a second and ending its upload does not stop that. */
const SlowJoinBucket = Layer.effect(
	Cloudflare.R2.ReadWriteBucket,
	Effect.gen(function* () {
		const bind = yield* Effect.service(Cloudflare.R2.ReadWriteBucket)
		const joining = new Set<string>()
		return (resource: Cloudflare.R2.Bucket) =>
			Effect.map(bind(resource), (bucket): Cloudflare.R2.ReadWriteBucketClient => ({
				...bucket,
				resumeMultipartUpload: (key, uploadId) =>
					Effect.gen(function* () {
						const multipart = yield* bucket.resumeMultipartUpload(key, uploadId)
						if (!key.includes(SLOW_JOIN_ID)) {
							return multipart
						}
						const runtime = yield* RuntimeContext
						return {
							...multipart,
							abort: () => (joining.has(uploadId) ? Effect.void : multipart.abort()),
							complete: (parts: Array<Cloudflare.R2.UploadedPart>) =>
								Effect.gen(function* () {
									joining.add(uploadId)
									yield* Effect.orDie(bucket.put(SLOW_JOIN_BEGUN, "x"))
									yield* Effect.sleep("1 second")
									return yield* multipart.complete(parts)
								}).pipe(Effect.provideService(RuntimeContext, runtime)),
						}
					}),
			}))
	}),
)
const FileObjectsLayer = FileObjectsLive.pipe(
	Layer.provide(FileExpiredRecorded),
	Layer.provide(SlowJoinBucket),
)
const ByteOwnersLive = Layer.merge(
	Layer.effect(
		TenantBytePurge,
		Effect.gen(function* () {
			return yield* bindBytePurge(yield* FileObjects, yield* ArtifactObjects)
		}),
	),
	Layer.effect(
		TenantFileExpired,
		Effect.gen(function* () {
			return yield* bindFileExpired(yield* FileObjects)
		}),
	),
).pipe(
	Layer.provide([FileObjectsLayer, ArtifactObjectsLive]),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
)
const FileStoreLayer = FileStoreR2.pipe(
	Layer.provide(FileObjectsLayer),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)
const TenantDoLayer = TenantDOLive.pipe(Layer.provide([PlacedObjectHost, ByteOwnersLive]))
const TenantLocalRuntimeLive = TenantClientLocalLive.pipe(Layer.provideMerge(TenantDoLayer))

const RepoDoLayer = RepoLineageDOLive.pipe(
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
	Layer.provide(PlacedObjectHost),
)
const RepoLocalRuntimeLive = RepoClientLocalLive.pipe(Layer.provideMerge(RepoDoLayer))

const SessionDoLayer = SessionDOLive.pipe(
	Layer.provide(ResourceEventsNoop),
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
	/** Ends a turn in an object that dies as soon as the step which commits the ending is over. */
	readonly cutEnding: (kind: "reply" | "failure") => Effect.Effect<{
		readonly alarmBefore: number | null
		readonly died: boolean
	}>
	/** Ends one segment with a wrong request id, then twice with the right one. */
	readonly repeatEnding: (type: "replied" | "parked" | "aborted") => Effect.Effect<{
		readonly results: ReadonlyArray<string | null>
		readonly events: ReadonlyArray<string>
		readonly queued: ReadonlyArray<number>
		readonly usage: unknown
	}>
	/** Runs a turn whose webhook is delivered as told; `settled` says whether it ended in two seconds. */
	readonly runTurn: (turn: number, delivery: Delivery) => Effect.Effect<boolean>
	readonly deliveries: () => Effect.Effect<Deliveries>
	readonly repairDelivery: () => Effect.Effect<void>
	readonly publishedWebhooks: () => Effect.Effect<ReadonlyArray<string>>
}
type Delivery = "succeeds" | "hangs" | "fails"
export type Deliveries = {
	readonly attempts: number
	readonly webhooks: ReadonlyArray<string>
	readonly traces: ReadonlyArray<string>
	readonly pending: number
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
			const inner = wrapDurableObjectSql(storage)
			let life: "uncut" | "armed" | "dead" = "uncut"
			let delivery: Delivery = "succeeds"
			let attempts = 0
			const traces: Array<string> = []
			const alive = () => {
				if (life === "dead") {
					throw new Error("The object was killed")
				}
				return storage
			}
			const sql: DoSql = {
				exec: (query, ...bindings) => {
					alive()
					return inner.exec(query, ...bindings)
				},
				transaction: (run) => {
					alive()
					const result = inner.transaction(run)
					if (life === "armed") {
						queueMicrotask(() => {
							life = "dead"
						})
					}
					return result
				},
			}
			const open = () =>
				makeSessionObjectController({
					sql,
					tenants,
					alarmPlatform: {
						getAlarm: () => alive().getAlarm(),
						setAlarm: (at) => alive().setAlarm(at),
						deleteAlarm: () => alive().deleteAlarm(),
					},
					waitUntil: (promise) => state.raw.waitUntil(promise),
					harness: {
						runTurn: ({ turn }) =>
							Effect.succeed({
								thinking: null,
								text: `Answer ${turn}`,
								input_tokens: 12,
								output_tokens: 8,
								stop_reason: { type: "end_turn" },
							}),
						interrupt: () => Effect.void,
						storeRepositoryToken: () => Effect.void,
						discardWorkspace: () => Effect.void,
						eraseSession: () => Effect.void,
					},
					traces: {
						sealTraceHeaders: () => Effect.succeed(null),
						rewrapTraceHeaders: () => Effect.succeed({ status: "skipped" }),
						sendTrace: (_workspace, id) =>
							Effect.sync(() => {
								traces.push(id)
								return 200
							}),
					},
					webhookEvents: {
						publish: ({ event_id, event_type }) =>
							Effect.suspend(() => {
								if (
									event_type !== "session.status_idled" &&
									event_type !== "session.status_terminated"
								) {
									return Effect.void
								}
								attempts += 1
								if (delivery === "hangs") {
									return Effect.never
								}
								if (delivery === "fails") {
									return Effect.die(new Error("The delivery queue is down"))
								}
								sql.exec("INSERT INTO published (event_id) VALUES (?)", event_id)
								return Effect.void
							}),
					},
				})
			const arm = () => {
				life = "armed"
			}
			const published = () =>
				sqlAll(inner, "SELECT event_id FROM published").map((row) => rowString(row, "event_id"))
			const deliver = (next: Delivery) => {
				delivery = next
			}
			// The store arms nothing, so only an ending can leave an alarm behind.
			const startEnding = (name: string) => {
				const controller = open()
				controller.store.initSession({
					sessionId: `sess_ending_${name}`,
					tenantId: "ws_ending",
					agentId: "agnt_ending",
					agentVersion: 1,
					environmentId: "env_ending",
					harness: "pi",
					model: "openai/gpt-5.4-mini",
				})
				controller.store.applyAction({ type: "start_turn", runId: "run_ending" })
				controller.store.patchDetails({
					open_model_request_id: "req_ending",
					model_requests_started: 1,
				})
				return controller
			}
			return {
				arm,
				deliver,
				inner,
				open,
				published,
				startEnding,
				storage,
				tenants,
				tried: () => ({ attempts, traces: [...traces] }),
			}
		}),
		({ arm, deliver, inner, open, published, startEnding, storage, tenants, tried }) =>
			Effect.sync(() => {
				inner.exec("CREATE TABLE IF NOT EXISTS published (event_id TEXT NOT NULL)")
			}).pipe(
				Effect.as<ProbeShape & Cloudflare.DurableObjectShape>({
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
					cutEnding: (kind) =>
						Effect.gen(function* () {
							const controller = startEnding(kind)
							const alarmBefore = yield* Effect.promise(() => storage.getAlarm())
							arm()
							const ending = yield* Effect.exit(
								controller.endTurnSegment({
									...ENDED_SEGMENT,
									ending:
										kind === "reply"
											? REPLIED
											: {
													type: "failed",
													error: { type: "api_error", message: "Failed." },
													terminal: true,
												},
								}),
							)
							yield* Effect.promise(() => storage.sync())
							return { alarmBefore, died: Exit.isFailure(ending) }
						}),
					repeatEnding: (type) =>
						Effect.gen(function* () {
							const controller = startEnding(type)
							const { store } = controller
							store.putToolConfirmation({
								id: "confirmation",
								turn: 1,
								tool_use_id: "call_1",
								tool_name: "deploy",
								input_json: "{}",
								kind: "confirmation",
							})
							const input = { ...ENDED_SEGMENT, ending: type === "replied" ? REPLIED : { type } }
							const results: Array<string | null> = []
							const queued: Array<number> = []
							for (const attempt of [{ ...input, openRequestId: "req_other" }, input, input]) {
								results.push((yield* controller.endTurnSegment(attempt))?.type ?? null)
								queued.push(store.countPendingOutbox())
							}
							return {
								results,
								queued,
								events: store.listEvents({ limit: 10 }).data.map((row) => row.type),
								usage: decodeSessionExtendedContext(store.getDetails().system_context_json).usage,
							}
						}),
					runTurn: (turn, next) =>
						Effect.gen(function* () {
							const controller = open()
							const sessionId = SessionId.make(`sess_delivery_${next}`)
							const workspaceId = WorkspaceId.make(`ws_delivery_${next}`)
							deliver(next)
							if (turn === 1) {
								yield* tenants.forTenant(workspaceId).createExporter(
									workspaceId,
									"collector",
									{
										name: "Collector",
										protocol: "otlp_http_json",
										endpoint: "https://collector.example.test",
										enabled: true,
										sample_rate: 1,
									},
									"ciphertext",
									1,
								)
								yield* controller.runnerOpenSession({
									session_id: sessionId,
									workspace_id: workspaceId,
									agent_id: "agnt_delivery",
									agent_version: 1,
									environment_id: "env_delivery",
									harness: "pi",
									agent_default_model_spend_limit_micro_usd: null,
									model: "openai/gpt-5.4-mini",
									title: "Delivery",
									metadata_json: "{}",
									resources: [],
									mcp_server_credentials: [],
									machine_credentials: [],
									vault_ids: [],
								})
							}
							yield* controller.runnerSendUserMessage({
								session_id: sessionId,
								workspace_id: workspaceId,
								text: `Message ${turn}`,
							})
							const { settled } = yield* controller.runnerWaitForTurnSettlement(
								sessionId,
								turn,
								2000,
							)
							return settled
						}),
					deliveries: () =>
						Effect.sync(() => ({
							...tried(),
							webhooks: published(),
							pending: open().store.countPendingOutbox(),
						})),
					repairDelivery: () => Effect.sync(() => deliver("succeeds")),
					publishedWebhooks: () => Effect.sync(published),
				}),
			),
	),
).pipe(Layer.provide(TenantLocalRuntimeLive), Layer.provide(PlacedObjectHost))

/** What happens to a session before its process is killed, in order. */
export type WaitingTurnsStep =
	| { readonly send: string; readonly actor: string }
	/** Queued as v0.0.9 does: always for the next turn, whatever already waits. */
	| { readonly sendOnOldRelease: string; readonly actor: string }
	| { readonly takeBack: string }
	/** Ends the running turn and claims the next one from the queue. */
	| { readonly claimNext: true }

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
							if ("claimNext" in step) {
								yield* session.applyAction({ type: "complete_turn", stopReason: "end_turn" })
								yield* session.drainPendingInputs({ runId: "run_next" })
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
		const runner = makeSessionRunnerRemote(sessions, tenants, repos)
		const files = yield* FileStore
		const storeFile = yield* makeStoreFile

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

				if (url.pathname === "/parts/purge") {
					yield* uploadOnePart(files, SLOW_JOIN_ID)
					yield* Effect.all(
						[
							Effect.exit(files.joinParts(SLOW_JOIN_ID)),
							bucket
								.head(SLOW_JOIN_BEGUN)
								.pipe(
									Effect.delay("20 millis"),
									Effect.repeat({ until: (begun) => begun !== null }),
									Effect.andThen(files.purge(SLOW_JOIN_ID)),
									Effect.orDie,
								),
						],
						{ concurrency: "unbounded" },
					)
					const scope = yield* Effect.orDie(storageScope)
					const left = yield* bucket.head(fileContentKey(scope, SLOW_JOIN_ID))
					return HttpServerResponse.jsonUnsafe({ kept: left !== null })
				}

				if (url.pathname === "/parts/join") {
					yield* uploadOnePart(files, "file_parts")
					const join = files.joinParts("file_parts").pipe(
						Effect.map((joined) => (joined._tag === "Joined" ? joined.bytes : joined._tag)),
						Effect.catch((error) => Effect.succeed(String(error.cause))),
					)
					const together = yield* Effect.all([join, join], { concurrency: "unbounded" })
					return HttpServerResponse.jsonUnsafe([...together, yield* join])
				}

				if (url.pathname === "/stream" && request.method === "POST") {
					const id = FileId.make(url.searchParams.get("id") ?? "")
					const sent = request.stream.pipe(
						Stream.mapError((cause) => new FileStoreError({ cause })),
					)
					const outcome = yield* storeFile({
						id,
						workspace_id: FORK_WORKSPACE_ID,
						filename: "large.bin",
						content_type: "application/octet-stream",
						origin: null,
						size: Number(url.searchParams.get("declared")),
						body: url.searchParams.has("cut")
							? Stream.concat(
									sent,
									Stream.fail(new FileStoreError({ cause: "The sender went away." })),
								)
							: sent,
					}).pipe(
						Effect.map((result) =>
							result._tag === "Stored"
								? { _tag: result._tag, size: result.state.size, sha256: result.state.sha256 }
								: result,
						),
						Effect.orElseSucceed(() => ({ _tag: "Failed" })),
					)
					const scope = yield* Effect.orDie(storageScope)
					const { objects } = yield* bucket.list({ prefix: filePrefix(scope, id) })
					return HttpServerResponse.jsonUnsafe({
						outcome,
						stored: objects.map(({ size }) => size),
					})
				}

				if (url.pathname === "/lifetime") {
					const id = url.searchParams.get("id") ?? ""
					const tenant = tenants.forTenant(WORKSPACE_ID)
					if (request.method === "POST") {
						const reserved = yield* tenant.reserveFile({ id, workspace_id: WORKSPACE_ID })
						if (reserved.status !== "reserved") {
							return HttpServerResponse.empty({ status: 409 })
						}
						const bytes = new TextEncoder().encode("kept for a while")
						const stored = yield* Effect.orDie(
							files.put(id, reserved.reservation, Stream.succeed(bytes), bytes.byteLength),
						)
						yield* tenant.createFile({
							id,
							workspace_id: WORKSPACE_ID,
							reservation: reserved.reservation,
							filename: "notes.txt",
							content_type: "text/plain",
							...stored,
							origin_session_id: "",
							origin_turn: 0,
							origin_path: "",
							expires_in_seconds: Number(url.searchParams.get("seconds")),
							internal: false,
						})
					}
					const file = yield* tenant.getFile(id)
					const scope = yield* Effect.orDie(storageScope)
					const object = yield* bucket.get(fileContentKey(scope, id))
					const announced = yield* bucket.list({ prefix: announcedPrefix(id) })
					return HttpServerResponse.jsonUnsafe({
						status: file?.status ?? null,
						stored: object !== null,
						announced: announced.objects.length,
					})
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
				const kind = url.searchParams.get("kind") ?? ""
				if (url.pathname === "/ending/cut" && (kind === "reply" || kind === "failure")) {
					return HttpServerResponse.jsonUnsafe(yield* probes(`ending-${kind}`).cutEnding(kind))
				}
				if (url.pathname === "/ending/delivered") {
					const listed = yield* tenants.forTenant("ws_ending").pageListingRows(
						{
							kind: "session",
							workspace_id: "ws_ending",
							include_archived: true,
							agent_id: null,
							statuses: ["terminated"],
							order: "desc",
						},
						undefined,
						10,
					)
					return HttpServerResponse.jsonUnsafe({
						webhooks: [
							...(yield* probes("ending-reply").publishedWebhooks()),
							...(yield* probes("ending-failure").publishedWebhooks()),
						],
						terminated: listed.map((row) => row.id),
					})
				}
				if (
					url.pathname === "/ending/repeat" &&
					(kind === "replied" || kind === "parked" || kind === "aborted")
				) {
					return HttpServerResponse.jsonUnsafe(yield* probes(`repeat-${kind}`).repeatEnding(kind))
				}
				if (kind === "succeeds" || kind === "hangs" || kind === "fails") {
					const probe = probes(`delivery-${kind}`)
					if (url.pathname === "/delivery/turn") {
						const turn = Number(url.searchParams.get("turn"))
						return HttpServerResponse.jsonUnsafe(yield* probe.runTurn(turn, kind))
					}
					if (url.pathname === "/delivery/repair") {
						yield* probe.repairDelivery()
					}
					return HttpServerResponse.jsonUnsafe(yield* probe.deliveries())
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
					yield* runner
						.openSession({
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
						.pipe(Effect.orDie)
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
					// The event list gives the content back in full. A read that names the type gives the kept reference.
					const [stored] = yield* dstStub.readTurnEvents(1, ["agent.tool_result"])
					const stubKey =
						stored === undefined
							? null
							: ((JSON.parse(stored.payloadJson) as { readonly spillover_r2_key?: string })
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
			}).pipe(Effect.orDie),
		}
	}).pipe(
		Effect.provide([
			probeLive,
			waitingTurnsLive,
			TenantLocalRuntimeLive,
			SessionLocalRuntimeLive,
			RepoLocalRuntimeLive,
			FileStoreLayer,
			ResourceEventsNoop,
			Cloudflare.R2.ReadWriteBucketBinding,
		]),
	),
)
