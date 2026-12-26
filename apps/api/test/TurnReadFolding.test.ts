import { createHash } from "node:crypto"
import { Harness, SessionId, SessionResourceId } from "@checkfu/domain/Session"
import type { SessionResource } from "@checkfu/domain/Session"
import type { HarnessTurnOutcome, ToolEvent } from "@checkfu/pi/session-protocol"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as HttpEffect from "effect/http/HttpEffect"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import { makeAuditStoreMemory } from "../src/Audit/AuditStore.ts"
import { FileStore } from "../src/Files/FileStore.ts"
import { makeFileStoreMemory } from "../src/Files/FileStoreMemory.ts"
import { SessionHarnessLive, ToolEventsPollInterval } from "../src/Harness/SessionHarness.ts"
import { TurnExecutor } from "../src/Harness/TurnExecutor.ts"
import type { TurnExecutorService } from "../src/Harness/TurnExecutor.ts"
import { HarnessLimits } from "../src/HarnessCall.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeMetrics } from "../src/Metrics.ts"
import type { MetricsService } from "../src/Metrics.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController, SessionObjectShape } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import {
	SessionEventBus,
	makeSessionEventBus,
	makeSessionEventBusRemote,
} from "../src/Session/SessionEventBus.ts"
import { SessionRunner, makeSessionRunnerRemote } from "../src/Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../src/Session/SessionState.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantClientService, TenantStub } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { WebhookDeliveryStore, WebhookDispatchGuard } from "../src/Webhooks/WebhookDeliveryStore.ts"
import { makeWebhookDeliveryStoreMemory } from "../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import {
	InlineWebhookFanoutContinuationLive,
	makeWebhookEventsLive,
} from "../src/Webhooks/WebhookEventsLive.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"
import { SessionWorkspaces } from "../src/Workspace/SessionWorkspaces.ts"
import type { SessionWorkspacesService } from "../src/Workspace/SessionWorkspaces.ts"
import type { PreparedSession } from "../src/Workspace/WorkspaceStorageProxy.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
	TEST_RUNTIME,
	runSessionTurn,
} from "./helpers/ApiHarness.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const NOOP_ALARM = { setAlarm: () => {}, deleteAlarm: () => {} }
type OutputSpec = { readonly path: string; readonly bytes: Uint8Array } | null

interface ControllerBox {
	current?: SessionObjectController
}

type ResourceCreateBody =
	| { readonly name: string; readonly model?: string }
	| { readonly agent: string; readonly environment_id: string }

const countProxy = <T extends object>(
	targetObj: T,
	onCall: (method: string, args: ReadonlyArray<unknown>) => void,
): T => {
	const wrapped = { ...targetObj }
	for (const key of Object.keys(targetObj) as Array<keyof T & string>) {
		const original = targetObj[key]
		if (typeof original === "function") {
			const typed = original as (...callArgs: Array<unknown>) => T[typeof key]
			const callFn = (...args: Array<unknown>): T[typeof key] => {
				onCall(key, args)
				return typed.apply(targetObj, args)
			}
			wrapped[key] = callFn as T[typeof key]
		}
	}
	return wrapped
}

type LosableTenantCall = "settleWorkspaceBudgets" | "recordUsageSettlement" | "listWebhookEndpoints"

const makeCountingTenants = (base: TenantClientService) => {
	const counts = new Map<string, number>()
	const calls = new Map<string, Array<{ method: string; args: ReadonlyArray<unknown> }>>()
	const lost = new Map<LosableTenantCall, number>()
	const lose = <A, E>(
		method: LosableTenantCall,
		effect: Effect.Effect<A, E>,
	): Effect.Effect<A, E> =>
		Effect.suspend(() => {
			const left = lost.get(method) ?? 0
			if (left === 0) {
				return effect
			}
			lost.set(method, left - 1)
			return Effect.die(new Error("workspace object unreachable"))
		})
	const wrap = (tid: string, stub: TenantStub): TenantStub => {
		const counting = countProxy(stub, (method, args) => {
			counts.set(method, (counts.get(method) ?? 0) + 1)
			const list = calls.get(tid) ?? []
			list.push({ method, args })
			calls.set(tid, list)
		})
		return {
			...counting,
			settleWorkspaceBudgets: (input) =>
				lose("settleWorkspaceBudgets", counting.settleWorkspaceBudgets(input)),
			recordUsageSettlement: (entry) =>
				lose("recordUsageSettlement", counting.recordUsageSettlement(entry)),
			listWebhookEndpoints: (options) =>
				lose("listWebhookEndpoints", counting.listWebhookEndpoints(options)),
		}
	}
	const dir = () => wrap(DEFAULT_WORKSPACE_ID, base.directory)
	const orDef = (fx: Effect.Effect<string | null>) =>
		Effect.map(fx, (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const service: TenantClientService = {
		...base,
		forTenant: (id) => wrap(id, base.forTenant(id)),
		directory: dir(),
		workspacePaused: (id) => Effect.map(dir().getWorkspace(id), (ws) => ws?.paused === true),
		workspaceAdmission: (id) =>
			Effect.map(dir().getWorkspace(id), (ws) => ({
				paused: ws?.paused === true,
				max_running_sessions: ws?.max_running_sessions ?? 100,
				queue_when_full: ws?.queue_when_full === true,
				event_archive_after_turns: ws?.event_archive_after_turns ?? null,
			})),
		resolveSessionWorkspace: (id) =>
			Effect.map(dir().lookupSessionDirectory(id), (r) => r?.workspace_id ?? DEFAULT_WORKSPACE_ID),
		resolveAgentWorkspace: (id) => orDef(dir().lookupAgentWorkspace(id)),
		resolveEnvironmentWorkspace: (id) => orDef(dir().lookupEnvironmentWorkspace(id)),
		getEnvironmentById: (id) =>
			Effect.flatMap(orDef(dir().lookupEnvironmentWorkspace(id)), (ws) =>
				wrap(ws, base.forTenant(ws)).getEnvironmentV2(id),
			),
	}
	return {
		service,
		loseNext: (method: LosableTenantCall, times = 1) => {
			lost.set(method, times)
		},
		countOf: (m: string) => counts.get(m) ?? 0,
		callsFor: (ws: string, m: string) => (calls.get(ws) ?? []).filter((e) => e.method === m),
		reset: () => {
			counts.clear()
			calls.clear()
		},
	}
}

interface WorkspaceCounts {
	prepare: number
	checkpoint: number
	listOutputs: number
	/** What each preparation was told of its session. */
	readonly told?: Array<PreparedSession | undefined>
}

const makeFakeWorkspaces = (
	outputFile?: () => OutputSpec,
	counts?: WorkspaceCounts,
): SessionWorkspacesService => ({
	prepareWorkspace: (_s, _t, _r, config, _e, _g, session) =>
		Effect.sync(() => {
			if (counts !== undefined) {
				counts.prepare += 1
				counts.told?.push(session)
			}
			return { ok: true, environment_config: config, machine_credentials: [] }
		}),
	storeRepositoryToken: () => Effect.void,
	verifyWorkspace: () =>
		Effect.succeed({
			status: "error" as const,
			exit_code: null,
			duration_ms: 0,
			output_excerpt: "",
		}),
	editWorkspaceFile: () => Effect.undefined,
	workspaceProcess: () => Effect.succeed({ type: "missing" as const }),
	restoreWorkspace: () => Effect.succeed({ status: "unknown_commit" }),
	interruptWorkspace: () => Effect.void,
	checkpointWorkspace: () =>
		Effect.sync(() => {
			if (counts !== undefined) {
				counts.checkpoint += 1
			}
		}),
	listOutputs: () =>
		Effect.sync(() => {
			if (counts !== undefined) {
				counts.listOutputs += 1
			}
			const f = outputFile?.() ?? null
			if (f === null) {
				return { ok: true as const, files: [], skipped: [] }
			}
			const sha256 = createHash("sha256").update(f.bytes).digest("hex")
			return {
				ok: true as const,
				files: [{ path: f.path, size: f.bytes.byteLength, sha256 }],
				skipped: [],
			}
		}),
	readOutputs: () =>
		Effect.sync(() => {
			const f = outputFile?.() ?? null
			return f === null ? [] : [{ path: f.path, bytes: f.bytes }]
		}),
	discardWorkspace: () => Effect.void,
})

const textOutcome = (text: string): HarnessTurnOutcome => ({
	ok: true,
	reply: {
		thinking: null,
		text,
		input_tokens: 10,
		output_tokens: 5,
		stop_reason: { type: "end_turn" },
	},
})

const makeFakeExecutor = (
	onRun: (turn: number) => Effect.Effect<string | HarnessTurnOutcome>,
	hooks?: {
		readonly onRecover?: (segment: number | undefined) => HarnessTurnOutcome | null
		readonly onRecoverCall?: () => void
		readonly onToolEvents?: () => ReadonlyArray<ToolEvent>
		readonly changeContext?: TurnExecutorService["changeContext"]
	},
): TurnExecutorService => ({
	recoverTurn: (_c, _op, _r, segment) =>
		Effect.sync(() => {
			hooks?.onRecoverCall?.()
			return hooks?.onRecover?.(segment) ?? null
		}),
	runTurn: (_c, req) =>
		Effect.map(onRun(req.turn), (res) => (typeof res === "string" ? textOutcome(res) : res)),
	steerTurn: () => Effect.succeed("idle" as const),
	abortTurn: () => Effect.void,
	pauseUsage: () => Effect.succeed({ input_tokens: 2, output_tokens: 1 }),
	answerCall: () => Effect.succeed("delivered" as const),
	eraseConversation: () => Effect.void,
	forkConversation: () => Effect.succeed(false),
	changeContext: hooks?.changeContext ?? (() => Effect.succeed("no_context" as const)),
	toolEvents: () => Effect.sync(() => hooks?.onToolEvents?.() ?? []),
})

const waitOutputs = (c: SessionObjectController, turn: number) =>
	Effect.gen(function* () {
		for (let i = 0; i < 100 && (yield* c.getSessionOutputs(turn)) === null; i += 1) {
			yield* Effect.sleep("10 millis")
		}
		return yield* c.getSessionOutputs(turn)
	})

const runDoFixture = async <E>(
	now: () => number,
	allowDispatch: () => boolean,
	body: (ctx: {
		tenantMem: ReturnType<typeof makeTenantClientMemory>
		counted: ReturnType<typeof makeCountingTenants>
		deliveryStore: WebhookDeliveryStore["Service"]
		seed: (wsId: WorkspaceId, agentId: string, envId: string, repliesOnly?: boolean) => void
		makeCtrl: (opts: {
			onTurn?: (
				turn: number,
				c: SessionObjectController,
			) => Effect.Effect<string | HarnessTurnOutcome>
			outputFile?: () => OutputSpec
			wsCounts?: WorkspaceCounts
			onRecover?: (segment: number | undefined) => HarnessTurnOutcome | null
			onRecoverCall?: () => void
			changeContext?: TurnExecutorService["changeContext"]
			db?: ReturnType<typeof makeTestDoSql>
			metrics?: MetricsService
			webhooks?: boolean
		}) => SessionObjectController
		lastDb: () => ReturnType<typeof makeTestDoSql>
		fileStore: FileStore["Service"]
		open: (
			c: SessionObjectController,
			sid: SessionId,
			wsId: WorkspaceId,
			agentId: string,
			envId: string,
			resources?: ReadonlyArray<SessionResource>,
		) => Effect.Effect<unknown>
	}) => Effect.Effect<void, E>,
) => {
	const tenantMem = makeTenantClientMemory(now)
	const repoMem = makeRepoClientMemory(now)
	const counted = makeCountingTenants(tenantMem.service)
	const dbs: Array<ReturnType<typeof makeTestDoSql>> = []
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const scope = yield* Scope.make()
				try {
					const fileStore = yield* FileStore.pipe(Effect.provide(makeFileStoreMemory().layer))
					const tLayer = Layer.succeed(TenantClient, counted.service)
					const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))
					const delLayer = makeWebhookDeliveryStoreMemory().layer.pipe(
						Layer.provide([
							tLayer,
							WebhookSigningMasterKeyTest,
							macLayer,
							makeAuditStoreMemory().layer,
							Digest.layerWebCrypto,
							SecureRandom.layerWebCrypto,
						]),
					)
					const contLayer = InlineWebhookFanoutContinuationLive.pipe(
						Layer.provide([tLayer, delLayer, Digest.layerWebCrypto]),
					)
					const guardLayer = Layer.succeed(WebhookDispatchGuard, () => Effect.sync(allowDispatch))
					const evLayer = makeWebhookEventsLive().pipe(
						Layer.provide([tLayer, delLayer, contLayer, guardLayer, Digest.layerWebCrypto]),
					)
					const services = yield* Layer.buildWithScope(Layer.merge(evLayer, delLayer), scope)
					const webhookEvents = yield* WebhookEvents.pipe(Effect.provide(services))
					const deliveryStore = yield* WebhookDeliveryStore.pipe(Effect.provide(services))

					const seed = (wsId: WorkspaceId, agentId: string, envId: string, repliesOnly = false) => {
						const store = tenantMem.storeFor(wsId)
						const dir = tenantMem.storeFor(DEFAULT_WORKSPACE_ID)
						const ts = now()
						store.createAgentV2({
							id: agentId,
							workspace_id: wsId,
							version_id: `agtv_${agentId}_1`,
							name: "Fold Agent",
							harness: "pi",
							replies_only: repliesOnly,
							model_id: "gpt-4o-mini",
							provider_credential_id: "",
							model_effort: "",
							has_system: true,
							system: "Be concise.",
							has_description: false,
							description: "",
							mcp_servers: "[]",
							tools: "[]",
							skills: "[]",
							skill_history: "[]",
							subagents: "",
							metadata_json: "{}",
							now_ms: ts,
						})
						dir.registerAgentDirectory(agentId, wsId)
						store.createEnvironmentV2({
							id: envId,
							workspace_id: wsId,
							name: "Fold Env",
							description: null,
							config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
							metadata_json: "{}",
							now_ms: ts,
						})
						dir.registerEnvironmentDirectory(envId, wsId)
					}

					const makeCtrl = (opts: {
						onTurn?: (
							turn: number,
							c: SessionObjectController,
						) => Effect.Effect<string | HarnessTurnOutcome>
						outputFile?: () => OutputSpec
						wsCounts?: WorkspaceCounts
						onRecover?: (segment: number | undefined) => HarnessTurnOutcome | null
						onRecoverCall?: () => void
						changeContext?: TurnExecutorService["changeContext"]
						db?: ReturnType<typeof makeTestDoSql>
						metrics?: MetricsService
						webhooks?: boolean
					}) => {
						const db = opts.db ?? makeTestDoSql()
						if (opts.db === undefined) {
							dbs.push(db)
						}
						const holder: ControllerBox = {}
						const ctrl = makeSessionObjectController({
							sql: db.sql,
							alarmPlatform: NOOP_ALARM,
							now,
							tenants: counted.service,
							repos: repoMem.service,
							...(opts.metrics === undefined ? {} : { metrics: opts.metrics }),
							...(opts.webhooks === true ? { webhookEvents } : {}),
							...(opts.onTurn === undefined
								? {}
								: {
										fileStore,
										webhookEvents,
										resourceEvents: () => Effect.void,
										workspaces: makeFakeWorkspaces(opts.outputFile, opts.wsCounts),
										turnExecutor: makeFakeExecutor((turn) => opts.onTurn!(turn, holder.current!), {
											...(opts.onRecover === undefined ? {} : { onRecover: opts.onRecover }),
											...(opts.onRecoverCall === undefined
												? {}
												: { onRecoverCall: opts.onRecoverCall }),
											...(opts.changeContext === undefined
												? {}
												: { changeContext: opts.changeContext }),
										}),
									}),
						})
						holder.current = ctrl
						return ctrl
					}

					const open = (
						c: SessionObjectController,
						session_id: SessionId,
						workspace_id: WorkspaceId,
						agent_id: string,
						environment_id: string,
						resources: ReadonlyArray<SessionResource> = [],
					) =>
						c.runnerOpenSession({
							session_id,
							workspace_id,
							agent_id,
							agent_version: 1,
							environment_id,
							harness: "pi",
							agent_default_model_spend_limit_micro_usd: null,
							model: "openai/gpt-4o-mini",
							title: "Fold",
							metadata_json: "{}",
							resources,
							mcp_server_credentials: [],
							machine_credentials: [],
							vault_ids: [],
						})

					yield* body({
						tenantMem,
						counted,
						deliveryStore,
						seed,
						makeCtrl,
						lastDb: () => dbs.at(-1)!,
						fileStore,
						open,
					})
				} finally {
					yield* Scope.close(scope, Exit.void)
				}
			}),
		)
	} finally {
		for (const db of dbs) {
			db.close()
		}
		tenantMem.close()
		repoMem.close()
	}
}

it("finishes a keyed context change once in the session, and keeps its result over a restart", async () => {
	const sid = SessionId.make("sesn_keyed_change")
	const ws = DEFAULT_WORKSPACE_ID
	let changes = 0
	await runDoFixture(
		() => 1_750_000_000_000,
		() => true,
		({ seed, makeCtrl, open, lastDb }) =>
			Effect.gen(function* () {
				seed(ws, "agnt_keyed", "env_keyed")
				const entered = yield* Deferred.make<void>()
				const finish = yield* Deferred.make<void>()
				const changeContext = () =>
					Effect.gen(function* () {
						changes += 1
						yield* Deferred.succeed(entered, undefined)
						yield* Deferred.await(finish)
						return "changed" as const
					})
				const onTurn = () => Effect.succeed("Not used.")
				const c = makeCtrl({ onTurn, changeContext })
				yield* open(c, sid, ws, "agnt_keyed", "env_keyed")
				const input = {
					session_id: sid,
					workspace_id: ws,
					change: { _tag: "Compact" as const },
					idempotency: { key_hash: "key", fingerprint: "body" },
				}
				const first = yield* Effect.forkChild(c.runnerChangeContext(input))
				yield* Deferred.await(entered)
				const repeat = yield* Effect.forkChild(c.runnerChangeContext(input))
				yield* Deferred.succeed(finish, undefined)
				expect([yield* Fiber.join(first), yield* Fiber.join(repeat)]).toEqual([
					{ status: "changed" },
					{ status: "changed" },
				])

				const restarted = makeCtrl({ onTurn, changeContext, db: lastDb() })
				expect(yield* restarted.runnerChangeContext(input)).toEqual({ status: "changed" })
				expect(
					yield* restarted.runnerChangeContext({
						...input,
						idempotency: { key_hash: "key", fingerprint: "another body" },
					}),
				).toEqual({ status: "conflict" })
				expect(
					yield* restarted.runnerChangeContext({
						...input,
						workspace_id: WorkspaceId.make("ws_other"),
					}),
				).toEqual({ status: "not_found" })
				expect(changes).toBe(1)
			}),
	)
})

describe("PR 7 turn-path TenantDO & SessionDO read folding", () => {
	it("folds plain-turn TenantDO reads into readTurnContext + settleWorkspaceBudgets and eliminates directory/queue RPCs", async () => {
		let nextOutput: OutputSpec = null
		const sid = SessionId.make("sesn_fold_plain_1")
		const ws = DEFAULT_WORKSPACE_ID
		await runDoFixture(
			() => 1_750_000_000_000,
			() => true,
			({ counted, seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_fold_1", "env_fold_1")
					const c = makeCtrl({
						outputFile: () => nextOutput,
						onTurn: (turn, ctrl) =>
							Effect.gen(function* () {
								const request_id = `req_fold_${turn}`
								const beg = yield* ctrl.runnerBeginModelUsage({
									session_id: sid,
									workspace_id: ws,
									request_id,
									turn,
									provider: "openai",
									model: "gpt-4o-mini",
								})
								expect(beg).toEqual({ allowed: true })
								const set = yield* ctrl.runnerSettleModelUsage({
									session_id: sid,
									workspace_id: ws,
									agent_id: "agnt_fold_1",
									request_id,
									model: "gpt-4o-mini",
									status: "settled",
									input_tokens: 10,
									output_tokens: 5,
									total_tokens: 15,
									cost_micro_usd: 25,
									priced: true,
									record_workspace_budgets: true,
								})
								expect(set).toEqual({ ok: true, abortRunaway: false })
								return `reply-${turn}`
							}),
					})
					yield* open(c, sid, ws, "agnt_fold_1", "env_fold_1")

					counted.reset()
					const sent = yield* c.runnerSendUserMessage({
						session_id: sid,
						workspace_id: ws,
						text: "hello",
					})
					expect(sent.status).toBe("ok")
					const waited = yield* c.runnerWaitForTurnSettlement(sid, 1, 5000)
					expect(waited.settled).toBe(true)
					expect(waited.snapshot?.state.lastStopReason).toBe("end_turn")
					yield* waitOutputs(c, 1)

					const kept = [
						"readTurnContext",
						"settleWorkspaceBudgets",
						"workspaceBudgetAdmission",
						"listWebhookEndpoints",
					]
					expect(kept.map((m) => counted.countOf(m))).toEqual([1, 1, 1, 1])
					const zeroed = [
						"getWorkspace",
						"getAgentVersionV2",
						"getEnvironmentV2",
						"lookupAgentWorkspace",
						"lookupEnvironmentWorkspace",
						"lookupSessionDirectory",
						"getMatchingActiveBudgetIds",
						"isRunawayOverWorkspaceBudget",
						"recordWorkspaceBudgetSpend",
					]
					expect(zeroed.map((m) => counted.countOf(m))).toEqual(zeroed.map(() => 0))

					nextOutput = { path: "report.txt", bytes: new TextEncoder().encode("output-body") }
					counted.reset()
					yield* c.runnerSendUserMessage({ session_id: sid, workspace_id: ws, text: "emit" })
					expect((yield* c.runnerWaitForTurnSettlement(sid, 2, 5000)).settled).toBe(true)
					expect((yield* waitOutputs(c, 2))?.saved_json).toContain("report.txt")
					expect(counted.countOf("lookupSessionDirectory")).toBe(0)
				}),
		)
	})

	it("checks non-default workspace admission in directory TenantDO while folding default workspace admission into readTurnContext", async () => {
		const clockMs = 1_750_100_000_000
		const wsBeta = WorkspaceId.make("wksp_beta_fold")
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, counted, seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					const dir = tenantMem.storeFor(DEFAULT_WORKSPACE_ID)
					dir.ensureDefaultWorkspace(clockMs)
					dir.createWorkspace({
						id: wsBeta,
						name: "Beta",
						description: "",
						metadata_json: "{}",
						now_ms: clockMs,
					})
					seed(wsBeta, "agnt_beta", "env_beta")
					seed(DEFAULT_WORKSPACE_ID, "agnt_def", "env_def")

					const beta = makeCtrl({ onTurn: () => Effect.succeed("beta-ok") })
					const betaSid = SessionId.make("sesn_fold_beta_1")
					yield* open(beta, betaSid, wsBeta, "agnt_beta", "env_beta")
					const setPaused = (id: WorkspaceId, paused: boolean, d: number) =>
						dir.updateWorkspace({
							id,
							name: null,
							description: null,
							metadata_json: null,
							admission: { paused, reason: paused ? "maint" : "" },
							now_ms: clockMs + d,
						})

					setPaused(wsBeta, true, 1)
					counted.reset()
					const blocked = yield* beta.runnerSendUserMessage({
						session_id: betaSid,
						workspace_id: wsBeta,
						text: "blocked",
					})
					expect(blocked).toEqual({ status: "workspace_paused" })
					expect(counted.countOf("readTurnContext")).toBe(0)

					setPaused(wsBeta, false, 2)
					counted.reset()
					const ok = yield* beta.runnerSendUserMessage({
						session_id: betaSid,
						workspace_id: wsBeta,
						text: "go",
					})
					expect(ok.status).toBe("ok")
					expect((yield* beta.runnerWaitForTurnSettlement(betaSid, 1, 5000)).settled).toBe(true)
					yield* waitOutputs(beta, 1)
					expect(counted.callsFor(DEFAULT_WORKSPACE_ID, "getWorkspace")).toHaveLength(1)
					expect(counted.callsFor(wsBeta, "readTurnContext")[0]?.args[0]).toMatchObject({
						include_workspace_paused: false,
					})
					expect([
						counted.countOf("getAgentVersionV2"),
						counted.countOf("getEnvironmentV2"),
					]).toEqual([0, 0])

					const def = makeCtrl({ onTurn: () => Effect.succeed("def-ok") })
					const defSid = SessionId.make("sesn_fold_def_1")
					yield* open(def, defSid, DEFAULT_WORKSPACE_ID, "agnt_def", "env_def")
					setPaused(DEFAULT_WORKSPACE_ID, true, 3)
					counted.reset()
					const defBlocked = yield* def.runnerSendUserMessage({
						session_id: defSid,
						workspace_id: DEFAULT_WORKSPACE_ID,
						text: "blocked",
					})
					expect(defBlocked).toEqual({ status: "workspace_paused" })
					expect(counted.countOf("getWorkspace")).toBe(0)
					expect(
						counted.callsFor(DEFAULT_WORKSPACE_ID, "readTurnContext")[0]?.args[0],
					).toMatchObject({ include_workspace_paused: true })
				}),
		)
	})

	it("atomically debits matching budgets, flags post-debit 2x runaway, and deduplicates replays in settleWorkspaceBudgets", async () => {
		const clockMs = Date.UTC(2026, 11, 12, 12, 0, 0)
		const wsId = WorkspaceId.make("wksp_budget_fold")
		const sid = SessionId.make("sesn_budget_fold_1")
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, counted, deliveryStore, makeCtrl, open }) =>
				Effect.gen(function* () {
					const store = tenantMem.storeFor(wsId)
					const specs = [
						[
							"bdg_ws_block",
							"workspace",
							"",
							"total_spend_micro_usd",
							"daily",
							100,
							"block",
							"2026-12-12",
						],
						[
							"bdg_agent_tok",
							"agent",
							"agnt_budget",
							"total_tokens",
							"monthly",
							500,
							"alert",
							"2026-12",
						],
						[
							"bdg_other_agent",
							"agent",
							"agnt_other",
							"total_spend_micro_usd",
							"lifetime",
							20,
							"block",
							"lifetime",
						],
						[
							"bdg_paused",
							"session",
							sid,
							"total_spend_micro_usd",
							"lifetime",
							20,
							"block",
							"lifetime",
						],
					] as const
					for (const [
						id,
						scope_kind,
						scope_resource_id,
						metric,
						window_kind,
						hard_limit,
						action,
						period_key,
					] of specs) {
						store.createWorkspaceBudget({
							id,
							workspace_id: wsId,
							name: id,
							scope_kind,
							scope_resource_id,
							metric,
							window_kind,
							soft_limit: Math.floor(hard_limit / 2),
							hard_limit,
							action,
							period_key,
							now_ms: clockMs,
						})
					}
					store.pauseWorkspaceBudget("bdg_paused", wsId, clockMs)
					const webhookId = WebhookId.make("whk_budget_fold")
					store.createWebhookEndpoint({
						id: webhookId,
						workspace_id: wsId,
						url: "https://example.test/budgets",
						description: "Budget alerts",
						event_types: "budget.threshold_reached,budget.exceeded",
						secret_salt: "salt_budget_fold",
						now_ms: clockMs,
					})
					tenantMem.storeFor(DEFAULT_WORKSPACE_ID).registerWebhookDirectory(webhookId, wsId)
					const alerted = () =>
						Effect.map(deliveryStore.listDeliveries(webhookId, { limit: 20 }), ({ data }) =>
							data.map((delivery) => delivery.event_type).toSorted(),
						)

					const c = makeCtrl({ webhooks: true })
					yield* open(c, sid, wsId, "agnt_budget", "env_budget")
					yield* c.applyAction({ type: "start_turn", runId: "run_1" })
					yield* c.runnerBeginModelUsage({
						session_id: sid,
						workspace_id: wsId,
						request_id: "req_atomic_1",
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
					})

					counted.reset()
					const settled = yield* c.runnerSettleModelUsage({
						session_id: sid,
						workspace_id: wsId,
						agent_id: "agnt_budget",
						request_id: "req_atomic_1",
						model: "gpt-4o-mini",
						status: "settled",
						input_tokens: 70,
						output_tokens: 50,
						total_tokens: 120,
						cost_micro_usd: 200,
						priced: true,
						record_workspace_budgets: true,
					})
					expect(settled).toEqual({ ok: true, abortRunaway: true })
					expect(
						[
							"settleWorkspaceBudgets",
							"getMatchingActiveBudgetIds",
							"isRunawayOverWorkspaceBudget",
							"recordWorkspaceBudgetSpend",
						].map((m) => counted.countOf(m)),
					).toEqual([1, 0, 0, 0])
					const spent = (id: string) => store.getWorkspaceBudget(id)?.spent_units
					expect(
						["bdg_ws_block", "bdg_agent_tok", "bdg_other_agent", "bdg_paused"].map(spent),
					).toEqual([200, 120, 0, 0])
					expect(yield* alerted()).toEqual(["budget.exceeded", "budget.threshold_reached"])

					const replay = yield* counted.service.forTenant(wsId).settleWorkspaceBudgets({
						workspace_id: wsId,
						agent_id: "agnt_budget",
						session_id: sid,
						request_id: "req_atomic_1",
						total_tokens: 120,
						cost_micro_usd: 200,
						record_spend: true,
						check_runaway: true,
						max_count: 100,
						now_ms: clockMs,
					})
					expect(replay).toEqual({
						recorded_budget_ids: [],
						runaway: true,
						alerts: [
							{
								budget_id: "bdg_ws_block",
								event_type: "budget.exceeded",
								period_key: expect.any(String),
								limit_units: 100,
								occurred_at: clockMs,
							},
							{
								budget_id: "bdg_ws_block",
								event_type: "budget.threshold_reached",
								period_key: expect.any(String),
								limit_units: 50,
								occurred_at: clockMs,
							},
						],
					})
					expect([spent("bdg_ws_block"), spent("bdg_agent_tok")]).toEqual([200, 120])
					expect(yield* alerted()).toEqual(["budget.exceeded", "budget.threshold_reached"])
				}),
		)
	})

	it("records workspace usage under the provider and model, so one model through two providers stays apart", async () => {
		const clockMs = Date.UTC(2026, 11, 12, 12, 0, 0)
		const wsId = WorkspaceId.make("wksp_usage_provider")
		const sid = SessionId.make("sesn_usage_provider_1")
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, makeCtrl, open }) =>
				Effect.gen(function* () {
					const store = tenantMem.storeFor(wsId)
					const c = makeCtrl({})
					yield* open(c, sid, wsId, "agnt_usage", "env_usage")
					yield* c.applyAction({ type: "start_turn", runId: "run_1" })
					for (const [request_id, provider] of [
						["req_direct", "anthropic"],
						["req_routed", "openrouter"],
					] as const) {
						yield* c.runnerBeginModelUsage({
							session_id: sid,
							workspace_id: wsId,
							request_id,
							turn: 1,
							provider,
							model: "claude-sonnet-5-5",
						})
						yield* c.runnerSettleModelUsage({
							session_id: sid,
							workspace_id: wsId,
							agent_id: "agnt_usage",
							request_id,
							model: "claude-sonnet-5-5",
							status: "settled",
							input_tokens: 10,
							output_tokens: 5,
							total_tokens: 15,
							cost_micro_usd: 100,
							priced: true,
							record_workspace_budgets: true,
						})
					}
					yield* c.flushTenantOutbox()
					const listed = store.listUsageLedgerRows({ workspace_id: wsId }, { group_by: "model" })
					expect(listed.entries.map(({ model }) => model).toSorted()).toEqual([
						"anthropic/claude-sonnet-5-5",
						"openrouter/claude-sonnet-5-5",
					])
					expect(listed.groups?.map(({ key }) => key).toSorted()).toEqual([
						"anthropic/claude-sonnet-5-5",
						"openrouter/claude-sonnet-5-5",
					])
				}),
		)
	})

	it("blocks another Session after a lost unpriced settlement reaches the Tenant", async () => {
		const clockMs = Date.UTC(2026, 11, 12, 12, 0, 0)
		const wsId = WorkspaceId.make("wksp_budget_outbox")
		const sid = SessionId.make("sesn_budget_outbox_1")
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, counted, makeCtrl, open }) =>
				Effect.gen(function* () {
					const store = tenantMem.storeFor(wsId)
					store.createWorkspaceBudget({
						id: "bdg_ws",
						workspace_id: wsId,
						name: "bdg_ws",
						scope_kind: "workspace",
						scope_resource_id: "",
						metric: "total_spend_micro_usd",
						window_kind: "daily",
						soft_limit: 500,
						hard_limit: 1000,
						action: "block",
						period_key: "2026-12-12",
						now_ms: clockMs,
					})
					const c = makeCtrl({})
					yield* open(c, sid, wsId, "agnt_budget", "env_budget")
					yield* c.applyAction({ type: "start_turn", runId: "run_1" })
					const request = (request_id: string) =>
						Effect.gen(function* () {
							yield* c.runnerBeginModelUsage({
								session_id: sid,
								workspace_id: wsId,
								request_id,
								turn: 1,
								provider: "openai",
								model: "gpt-4o-mini",
							})
							return yield* c.runnerSettleModelUsage({
								session_id: sid,
								workspace_id: wsId,
								agent_id: "agnt_budget",
								request_id,
								model: "gpt-4o-mini",
								status: "settled",
								input_tokens: 70,
								output_tokens: 50,
								total_tokens: 120,
								cost_micro_usd: 0,
								priced: false,
								record_workspace_budgets: false,
							})
						})

					counted.loseNext("settleWorkspaceBudgets")
					expect(yield* request("req_lost_1")).toEqual({ ok: true, abortRunaway: false })

					yield* c.flushTenantOutbox()
					expect(store.listUsageLedgerRows({ workspace_id: wsId }).totals).toMatchObject({
						requests: 1,
						unpriced_requests: 1,
					})
					expect(
						store.workspaceBudgetAdmission({
							workspace_id: wsId,
							agent_id: "agnt_budget",
							session_id: "other",
							now_ms: clockMs,
						}),
					).toBe("unpriced")
				}),
		)
	})
	it("debits a budget from the session's outbox when the direct debit was lost, and counts a delivery that stays stuck", async () => {
		let clockMs = Date.UTC(2026, 11, 12, 12, 0, 0)
		const wsId = WorkspaceId.make("wksp_budget_outbox")
		const sid = SessionId.make("sesn_budget_outbox_1")
		const points: Array<ReadonlyArray<string>> = []
		const alerts = () => points.filter(([signal]) => signal !== "delivery_observed")
		const settlementOutcomes = () =>
			points.flatMap(([signal, kind, state, failure]) =>
				signal === "delivery_observed" && kind === "usage_settlement" && state !== "due"
					? [[state, failure]]
					: [],
			)
		const metrics = makeMetrics((point) =>
			Effect.sync(() => {
				points.push(point.blobs ?? [])
			}),
		)
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, counted, makeCtrl, open }) =>
				Effect.gen(function* () {
					const store = tenantMem.storeFor(wsId)
					store.createWorkspaceBudget({
						id: "bdg_ws",
						workspace_id: wsId,
						name: "bdg_ws",
						scope_kind: "workspace",
						scope_resource_id: "",
						metric: "total_spend_micro_usd",
						window_kind: "daily",
						soft_limit: 500,
						hard_limit: 1000,
						action: "block",
						period_key: "2026-12-12",
						now_ms: clockMs,
					})
					const spent = () => store.getWorkspaceBudget("bdg_ws")?.spent_units
					const c = makeCtrl({ metrics })
					yield* open(c, sid, wsId, "agnt_budget", "env_budget")
					yield* c.applyAction({ type: "start_turn", runId: "run_1" })
					const request = (request_id: string) =>
						Effect.gen(function* () {
							yield* c.runnerBeginModelUsage({
								session_id: sid,
								workspace_id: wsId,
								request_id,
								turn: 1,
								provider: "openai",
								model: "gpt-4o-mini",
							})
							return yield* c.runnerSettleModelUsage({
								session_id: sid,
								workspace_id: wsId,
								agent_id: "agnt_budget",
								request_id,
								model: "gpt-4o-mini",
								status: "settled",
								input_tokens: 70,
								output_tokens: 50,
								total_tokens: 120,
								cost_micro_usd: 200,
								priced: true,
								record_workspace_budgets: true,
							})
						})

					counted.loseNext("settleWorkspaceBudgets")
					expect(yield* request("req_lost_1")).toEqual({ ok: true, abortRunaway: false })
					expect(spent()).toBe(0)
					yield* c.flushTenantOutbox()
					expect(spent()).toBe(200)
					expect(store.listUsageLedgerRows({ workspace_id: wsId }).totals.cost_micro_usd).toBe(200)

					expect(yield* request("req_direct_2")).toEqual({ ok: true, abortRunaway: false })
					expect(spent()).toBe(400)
					yield* c.flushTenantOutbox()
					expect(spent()).toBe(400)
					expect(store.listUsageLedgerRows({ workspace_id: wsId }).totals.requests).toBe(2)

					counted.loseNext("settleWorkspaceBudgets")
					counted.loseNext("recordUsageSettlement", 12)
					expect(yield* request("req_stuck_3")).toEqual({ ok: true, abortRunaway: false })
					for (let attempt = 1; attempt <= 12; attempt += 1) {
						expect(alerts()).toEqual([])
						yield* c.flushTenantOutbox()
						clockMs += 3_600_000
					}
					expect(alerts()).toEqual([["outbox_delivery_stuck", "SessionDO", "usage_settlement"]])
					expect(settlementOutcomes()).toEqual([
						["delivered", "none"],
						["delivered", "none"],
						...Array.from({ length: 12 }, () => ["delayed", "recipient"]),
					])
					expect(spent()).toBe(400)
					yield* c.flushTenantOutbox()
					expect(spent()).toBe(600)
					expect(settlementOutcomes().at(-1)).toEqual(["delivered", "none"])
				}),
		)
	})

	it("publishes a budget alert again from the session's outbox when publishing it failed", async () => {
		let clockMs = Date.UTC(2026, 11, 12, 12, 0, 0)
		const wsId = WorkspaceId.make("wksp_budget_alert_retry")
		const sid = SessionId.make("sesn_budget_alert_retry_1")
		await runDoFixture(
			() => clockMs,
			() => true,
			({ tenantMem, counted, deliveryStore, makeCtrl, open }) =>
				Effect.gen(function* () {
					const store = tenantMem.storeFor(wsId)
					store.createWorkspaceBudget({
						id: "bdg_alert_retry",
						workspace_id: wsId,
						name: "bdg_alert_retry",
						scope_kind: "workspace",
						scope_resource_id: "",
						metric: "total_spend_micro_usd",
						window_kind: "lifetime",
						soft_limit: 50,
						hard_limit: 100,
						action: "alert",
						period_key: "lifetime",
						now_ms: clockMs,
					})
					const webhookId = WebhookId.make("whk_budget_alert_retry")
					store.createWebhookEndpoint({
						id: webhookId,
						workspace_id: wsId,
						url: "https://example.test/budgets",
						description: "Budget alerts",
						event_types: "budget.threshold_reached,budget.exceeded",
						secret_salt: "salt_budget_alert_retry",
						now_ms: clockMs,
					})
					tenantMem.storeFor(DEFAULT_WORKSPACE_ID).registerWebhookDirectory(webhookId, wsId)
					const alerted = () =>
						Effect.map(deliveryStore.listDeliveries(webhookId, { limit: 20 }), ({ data }) =>
							data.map((delivery) => delivery.event_type).toSorted(),
						)

					const c = makeCtrl({ webhooks: true })
					yield* open(c, sid, wsId, "agnt_budget", "env_budget")
					yield* c.applyAction({ type: "start_turn", runId: "run_1" })
					yield* c.runnerBeginModelUsage({
						session_id: sid,
						workspace_id: wsId,
						request_id: "req_alert_retry_1",
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
					})
					counted.loseNext("settleWorkspaceBudgets")
					expect(
						yield* c.runnerSettleModelUsage({
							session_id: sid,
							workspace_id: wsId,
							agent_id: "agnt_budget",
							request_id: "req_alert_retry_1",
							model: "gpt-4o-mini",
							status: "settled",
							input_tokens: 70,
							output_tokens: 50,
							total_tokens: 120,
							cost_micro_usd: 200,
							priced: true,
							record_workspace_budgets: true,
						}),
					).toEqual({ ok: true, abortRunaway: false })
					expect(yield* alerted()).toEqual([])

					counted.loseNext("listWebhookEndpoints")
					yield* c.flushTenantOutbox()
					expect(store.getWorkspaceBudget("bdg_alert_retry")?.spent_units).toBe(200)
					expect(yield* alerted()).toEqual([])
					expect(yield* c.pendingOutboxCount()).toBeGreaterThan(0)

					clockMs += 60_000
					yield* c.flushTenantOutbox()
					expect(yield* alerted()).toEqual(["budget.exceeded", "budget.threshold_reached"])
					clockMs += 60_000
					yield* c.flushTenantOutbox()
					expect(store.getWorkspaceBudget("bdg_alert_retry")?.spent_units).toBe(200)
					expect(yield* alerted()).toEqual(["budget.exceeded", "budget.threshold_reached"])
				}),
		)
	})

	it("delivers session.status_idled to webhooks created mid-turn and still enforces WebhookDispatchGuard on preloaded pages", async () => {
		let clockMs = 1_750_200_000_000
		let dispatchAllowed = true
		const sid = SessionId.make("sesn_mid_wh_1")
		const webhookId = WebhookId.make("wh_midturn_1")
		const turnEntered = Latch.makeUnsafe(false)
		const releaseTurn = Latch.makeUnsafe(false)
		await runDoFixture(
			() => clockMs,
			() => dispatchAllowed,
			({ tenantMem, counted, deliveryStore, seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(DEFAULT_WORKSPACE_ID, "agnt_wh", "env_wh")
					const c = makeCtrl({
						onTurn: (turn) =>
							Effect.gen(function* () {
								if (turn === 1) {
									yield* turnEntered.open
									yield* releaseTurn.await
								}
								return `wh-reply-${turn}`
							}),
					})
					yield* open(c, sid, DEFAULT_WORKSPACE_ID, "agnt_wh", "env_wh")

					counted.reset()
					yield* c.runnerSendUserMessage({
						session_id: sid,
						workspace_id: DEFAULT_WORKSPACE_ID,
						text: "start",
					})
					yield* turnEntered.await
					expect(counted.countOf("listWebhookEndpoints")).toBe(0)

					clockMs += 10
					tenantMem.storeFor(DEFAULT_WORKSPACE_ID).createWebhookEndpoint({
						id: webhookId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						url: "https://example.test/hooks",
						description: "Mid-turn hook",
						event_types: "session.status_run_started,session.status_idled",
						secret_salt: "salt_mid_1",
						now_ms: clockMs,
					})
					clockMs += 10
					yield* releaseTurn.open
					expect((yield* c.runnerWaitForTurnSettlement(sid, 1, 5000)).settled).toBe(true)
					yield* waitOutputs(c, 1)
					const delivered = yield* deliveryStore.listDeliveries(webhookId, { limit: 20 }).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: ({ data }) => data.length > 0,
						}),
					)
					expect(counted.countOf("listWebhookEndpoints")).toBe(1)
					expect(delivered.data.map((d) => d.event_type)).toEqual(["session.status_idled"])

					dispatchAllowed = false
					clockMs += 10
					yield* c.runnerSendUserMessage({
						session_id: sid,
						workspace_id: DEFAULT_WORKSPACE_ID,
						text: "guarded",
					})
					expect((yield* c.runnerWaitForTurnSettlement(sid, 2, 5000)).settled).toBe(true)
					yield* waitOutputs(c, 2)
					const after = yield* deliveryStore.listDeliveries(webhookId, { limit: 20 })
					expect(after.data).toHaveLength(1)
				}).pipe(Effect.ensuring(releaseTurn.open)),
		)
	})

	it("dedupes ApiWorker->SessionDO getSnapshot, getLatestSeq, getDetails, and listEvents across sendEvents and streamEvents", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const dbs = new Map<string, ReturnType<typeof makeTestDoSql>>()
		const controllers = new Map<string, SessionObjectController>()
		const rpcCounts = new Map<string, number>()
		const countOf = (m: string) => rpcCounts.get(m) ?? 0

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const repos = yield* RepoClient
					const fileStore = yield* FileStore
					const webhookEvents = yield* WebhookEvents
					const remoteClient: SessionClientService = {
						forSession: (sessionId) => {
							let c = controllers.get(sessionId)
							if (c === undefined) {
								const db = makeTestDoSql()
								dbs.set(sessionId, db)
								c = makeSessionObjectController({
									sql: db.sql,
									alarmPlatform: NOOP_ALARM,
									tenants,
									repos,
									fileStore,
									webhookEvents,
									resourceEvents: () => Effect.void,
									workspaces: makeFakeWorkspaces(),
									turnExecutor: makeFakeExecutor((t) => Effect.succeed(`stream-reply-${t}`)),
								})
								controllers.set(sessionId, c)
							}
							return countProxy(c as SessionObjectShape, (p) =>
								rpcCounts.set(p, (rpcCounts.get(p) ?? 0) + 1),
							)
						},
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionClient, remoteClient),
						Effect.provideService(
							SessionRunner,
							makeSessionRunnerRemote(remoteClient, tenants, repos),
						),
						Effect.provideService(SessionEventBus, makeSessionEventBusRemote(remoteClient)),
					)
					const post = <T>(path: string, body: ResourceCreateBody) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(res) => Effect.promise(() => res.json() as Promise<T>),
						)
					const agent = yield* post<{ readonly id: string }>("/v1/agents", {
						name: "Stream Agent",
						model: "gpt-4o-mini",
					})
					const env = yield* post<{ readonly id: string }>("/v1/environments", {
						name: "Stream Env",
					})
					const session = yield* post<{ readonly id: string }>("/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
					})
					const stream = (qs = "") =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream${qs}`,
							headers: AUTH_HEADERS,
						})

					rpcCounts.clear()
					const liveRes = yield* stream()
					expect(liveRes.status).toBe(200)
					const readFiber = yield* Effect.forkChild(
						Effect.promise(() => readSseUntil(liveRes, (ev) => ev.type === "session.status_idle")),
					)
					const sendRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "hi sse" }] }],
						},
					})
					expect(sendRes.status).toBe(200)
					const liveFrames = yield* Fiber.join(readFiber)
					const c = controllers.get(session.id)
					if (c !== undefined) {
						yield* waitOutputs(c, 1)
					}

					const startFrame = liveFrames.find((f) => f.event === "span.model_request_start")
					expect(liveFrames.find((f) => f.event === "user.message")?.data.processed_at).toBeNull()
					expect(
						liveFrames.find((f) => f.event === "span.model_request_end")?.data.start_event_id,
					).toBe(startFrame?.data.id)
					expect(["getSnapshot", "getLatestSeq", "getDetails", "listEvents"].map(countOf)).toEqual([
						2, 0, 0, 0,
					])

					rpcCounts.clear()
					const catchUpFrames = yield* Effect.flatMap(stream(), (res) =>
						Effect.promise(() => readSseUntil(res, (ev) => ev.type === "session.status_idle")),
					)
					expect(catchUpFrames.find((f) => f.event === "user.message")?.data.processed_at).toEqual(
						expect.any(String),
					)
					expect(
						catchUpFrames.find((f) => f.event === "span.model_request_end")?.data.start_event_id,
					).toBe(startFrame?.data.id)
					expect(["getLatestSeq", "getDetails", "listEvents"].map(countOf)).toEqual([0, 0, 1])

					rpcCounts.clear()
					const resumedFrames = yield* Effect.flatMap(stream(`?after=${startFrame?.id}`), (res) =>
						Effect.promise(() => readSseUntil(res, (ev) => ev.type === "session.status_idle")),
					)
					expect(
						resumedFrames.find((f) => f.event === "span.model_request_end")?.data.start_event_id,
					).toBe(startFrame?.data.id)
					expect(countOf("listEvents")).toBe(2)

					// Historical catch-up with event_deltas[]=agent.message skips runner.getSession per historical event,
					// while post-catch-up live events still invoke runner.getSession for preview ordering.
					rpcCounts.clear()
					const deltaCatchUp = yield* stream("?event_deltas%5B%5D=agent.message")
					expect(deltaCatchUp.status).toBe(200)
					const deltaReader = deltaCatchUp.body!.getReader()
					const decoder = new TextDecoder()
					const waitIdle = async () => {
						let buf = ""
						for (;;) {
							const sep = buf.indexOf("\n\n")
							if (sep >= 0) {
								const block = buf.slice(0, sep)
								buf = buf.slice(sep + 2)
								if (block.includes("event: session.status_idle")) {
									return
								}
								continue
							}
							const part = await deltaReader.read()
							if (part.done) {
								throw new Error("EOF before session.status_idle")
							}
							buf += decoder.decode(part.value, { stream: true })
						}
					}
					yield* Effect.promise(waitIdle)
					expect(countOf("getSnapshot")).toBe(1)
					rpcCounts.clear()
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [{ type: "user.message", content: [{ type: "text", text: "live" }] }],
							},
						})).status,
					).toBe(200)
					yield* Effect.promise(waitIdle)
					// One for the message that was sent, and one for each of the turn's events but its two messages.
					expect(countOf("getSnapshot")).toBe(5)
					const turns = [1, 2, 3].flatMap((turn) =>
						["start", "end"].map((edge) => ({
							eventId: `evt_${edge}_${turn}`,
							turn: 2,
							type: `span.model_request_${edge}`,
							payload: {
								type: `span.model_request_${edge}`,
								model_request_start_id: `req_${turn}`,
							},
						})),
					)
					for (const event of turns) {
						yield* controllers.get(session.id)!.appendEvent(event)
					}
					rpcCounts.clear()
					const ends = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?types=span.model_request_end&limit=3&order=desc`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => ends.json())).toMatchObject({
						data: [3, 2, 1].map((turn) => ({ start_event_id: `evt_start_${turn}` })),
					})
					// The page, and one search for the starts it leaves out.
					expect(countOf("listEvents")).toBe(2)
					yield* Effect.promise(() => deltaReader.cancel())

					// Invalid cursor must reject before opening any SessionDO.subscribeEvents subscription.
					rpcCounts.clear()
					expect((yield* stream("?after=not-a-number")).status).toBe(400)
					expect(countOf("subscribeEvents")).toBe(0)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			for (const db of dbs.values()) {
				db.close()
			}
			await base.closeAll()
		}
	})

	it("closes SSE liveSub on setup error and returns 429 when subscriber cap is reached", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		let opens = 0
		let closes = 0
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const sessions = yield* SessionClient
					const capped = makeSessionEventBus({ maxSubscribers: 1, maxQueueBytes: 512 })
					let failLatestSeq = false
					const wrappedSessions: SessionClientService = {
						forSession: (sessionId) => {
							const stub = sessions.forSession(sessionId)
							return {
								...stub,
								getLatestSeq: () =>
									failLatestSeq ? Effect.die(new Error("boom")) : stub.getLatestSeq(),
							}
						},
					}
					const wrappedBus: typeof capped = {
						...capped,
						open: (sessionId) =>
							Effect.map(capped.open(sessionId), (sub) => {
								opens += 1
								return {
									...sub,
									close: Effect.sync(() => (closes += 1)).pipe(Effect.andThen(sub.close)),
								}
							}),
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(SessionClient, wrappedSessions),
						Effect.provideService(SessionEventBus, wrappedBus),
					)
					const post = <T>(path: string, body: ResourceCreateBody) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(res) => Effect.promise(() => res.json() as Promise<T>),
						)
					const agent = yield* post<{ readonly id: string }>("/v1/agents", {
						name: "Leak Agent",
						model: "gpt-4o-mini",
					})
					const env = yield* post<{ readonly id: string }>("/v1/environments", {
						name: "Leak Env",
					})
					const session = yield* post<{ readonly id: string }>("/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
					})
					const getSse = () =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events/stream`,
							headers: AUTH_HEADERS,
						})
					const web = HttpEffect.toWebHandler(
						apiFetch.pipe(Effect.provideService(RuntimeContext, TEST_RUNTIME)),
					)
					const head = (query = "", id = session.id) =>
						Effect.promise(() =>
							web(
								new Request(`http://localhost/v1/sessions/${id}/events/stream${query}`, {
									method: "HEAD",
									headers: AUTH_HEADERS,
								}),
							),
						)
					expect((yield* head("?after=invalid")).status).toBe(400)
					expect((yield* head("", session.id + "missing")).status).toBe(404)
					const response = yield* head()
					expect(response.status).toBe(200)
					expect(response.body).toBeNull()
					expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
					expect([opens, closes]).toEqual([0, 0])
					failLatestSeq = true
					expect((yield* getSse()).status).toBe(500)
					expect([opens, closes]).toEqual([1, 1])

					failLatestSeq = false
					const first = yield* getSse()
					expect(first.status).toBe(200)
					expect((yield* getSse()).status).toBe(429)
					yield* Effect.promise(() => first.body?.cancel() ?? Promise.resolve())
					const reopened = yield* getSse()
					expect(reopened.status).toBe(200)
					yield* Effect.promise(() => reopened.body?.cancel() ?? Promise.resolve())
					expect([opens, closes]).toEqual([3, 3])
					const stalled = yield* getSse()
					const large = yield* sessions.forSession(session.id).appendEvent({
						type: "agent.message",
						eventId: "sevt_large",
						turn: 1,
						payload: { type: "agent.message", content: [{ type: "text", text: "雪".repeat(300) }] },
					})
					yield* capped.publish(session.id, large)
					const resumed = yield* getSse()
					expect(resumed.status).toBe(200)
					const frames = yield* Effect.promise(() =>
						readSseUntil(resumed, (event) => event.type === "agent.message"),
					)
					expect(frames.map((frame) => frame.id)).toEqual([String(large.seq)])
					yield* Effect.promise(() => stalled.body?.cancel() ?? Promise.resolve())
					expect([opens, closes]).toEqual([5, 5])
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/archive`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					expect((yield* head("?after=9999")).status).toBe(204)
					expect([opens, closes]).toEqual([5, 5])
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})

const FAST_PATH_REPO: SessionResource = {
	id: SessionResourceId.make("sesrsc_fp_repo"),
	type: "github_repository",
	url: "https://github.com/acme/api",
	mount_path: "/workspace/api",
	checkout: null,
	access: "read_write",
}

describe("PR 12C replies_only, Turn 1 checkpoint, and fresh_dispatch fast paths", () => {
	const sendTurn = (c: SessionObjectController, sid: SessionId, turn: number, text: string) =>
		Effect.gen(function* () {
			yield* c.runnerSendUserMessage({ session_id: sid, workspace_id: DEFAULT_WORKSPACE_ID, text })
			expect((yield* c.runnerWaitForTurnSettlement(sid, turn, 5000)).settled).toBe(true)
			return yield* waitOutputs(c, turn)
		})

	const directHarness = <A, E>(
		tenants: TenantClientService,
		fileStore: FileStore["Service"],
		executor: TurnExecutorService,
		wsCounts: WorkspaceCounts | undefined,
		fn: (harness: Harness["Service"]) => Effect.Effect<A, E>,
		sessions: SessionClientService = makeSessionClientMemory().service,
	) =>
		Effect.scoped(
			Effect.gen(function* () {
				const scope = yield* Scope.Scope
				const layer = SessionHarnessLive.pipe(
					Layer.provide([
						Layer.succeed(TenantClient, tenants),
						Layer.succeed(SessionClient, sessions),
						Layer.succeed(FileStore, fileStore),
						Layer.succeed(TurnExecutor, executor),
						Layer.succeed(SessionWorkspaces, makeFakeWorkspaces(undefined, wsCounts)),
					]),
				)
				const services = yield* Layer.buildWithScope(layer, scope)
				const harness = yield* Harness.pipe(Effect.provide(services))
				return yield* fn({
					...harness,
					runTurn: (args) =>
						runSessionTurn(harness, args).pipe(Effect.provideService(SessionClient, sessions)),
				})
			}),
		)

	it("skips env lookup, prepare, checkpoint, and listOutputs on replies_only with no repos while recording empty outputs", async () => {
		const ws = DEFAULT_WORKSPACE_ID
		const wsCounts: WorkspaceCounts = { prepare: 0, checkpoint: 0, listOutputs: 0 }
		await runDoFixture(
			() => 1_760_000_000_000,
			() => true,
			({ counted, fileStore, seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_ro", "env_ro", true)
					const c1 = makeCtrl({ onTurn: (t) => Effect.succeed(`ro-${t}`), wsCounts })
					const s1 = SessionId.make("sesn_ro_1")
					yield* open(c1, s1, ws, "agnt_ro", "env_ro")
					counted.reset()
					wsCounts.prepare = wsCounts.checkpoint = wsCounts.listOutputs = 0

					for (const t of [1, 2]) {
						expect(yield* sendTurn(c1, s1, t, `t${t}`)).toMatchObject({
							saved_json: "[]",
							skipped_json: "[]",
						})
					}
					expect(wsCounts).toEqual({ prepare: 0, checkpoint: 0, listOutputs: 0 })
					expect([
						counted.countOf("getEnvironmentV2"),
						counted.countOf("lookupEnvironmentWorkspace"),
					]).toEqual([0, 0])

					const reply = yield* directHarness(
						counted.service,
						fileStore,
						makeFakeExecutor(() => Effect.succeed("dir")),
						wsCounts,
						(harness) =>
							harness.runTurn({
								session_id: SessionId.make("sesn_ro_dir"),
								agent_id: "agnt_ro",
								agent_version: 1,
								environment_id: "env_ro",
								resources: [],
								turn: 1,
								input: ["dir"],
								last_reply_turn: 0,
								segment: 1,
							}),
					)
					expect(reply.replies_only).toBe(true)
					expect([
						counted.countOf("getEnvironmentV2"),
						wsCounts.prepare,
						wsCounts.checkpoint,
					]).toEqual([0, 0, 0])

					const c2 = makeCtrl({ onTurn: () => Effect.succeed("repo"), wsCounts })
					const s2 = SessionId.make("sesn_ro_repo")
					yield* open(c2, s2, ws, "agnt_ro", "env_ro", [FAST_PATH_REPO])
					wsCounts.prepare = wsCounts.checkpoint = 0
					yield* sendTurn(c2, s2, 1, "repo")
					expect([wsCounts.prepare, wsCounts.checkpoint]).toEqual([1, 1])
				}),
		)
	})

	it("tells the workspace where it saves and that no credential is bound, so it asks for neither", async () => {
		const told: Array<PreparedSession | undefined> = []
		const wsCounts: WorkspaceCounts = { prepare: 0, checkpoint: 0, listOutputs: 0, told }
		await runDoFixture(
			() => 1_760_100_000_000,
			() => true,
			({ seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(DEFAULT_WORKSPACE_ID, "agnt_told", "env_told")
					const c = makeCtrl({ onTurn: () => Effect.succeed("ok"), wsCounts })
					const id = SessionId.make("sesn_told")
					yield* open(c, id, DEFAULT_WORKSPACE_ID, "agnt_told", "env_told")
					yield* sendTurn(c, id, 1, "t1")
					const { tenantId, lineageId, refName } = yield* c.getMeta()
					expect(told).toEqual([
						{
							storage: { tenantId, lineageId, refName, headCommitId: null },
							machine_credentials: false,
						},
					])
				}),
		)
	})

	it("skips checkpointWorkspace only on Turn 1 zero-tool with no repos, preserving Turn 2, tools, repos, and paused turns", async () => {
		const ws = DEFAULT_WORKSPACE_ID
		const wsCounts: WorkspaceCounts = { prepare: 0, checkpoint: 0, listOutputs: 0 }
		let nextOutcome: HarnessTurnOutcome = textOutcome("ok")
		let resumed = false
		let recoverCalls = 0
		await runDoFixture(
			() => 1_760_100_000_000,
			() => true,
			({ seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_cp", "env_cp")
					const mk = () =>
						makeCtrl({
							onTurn: () => Effect.sync(() => nextOutcome),
							wsCounts,
							onRecoverCall: () => void (recoverCalls += 1),
							onRecover: (seg) =>
								seg === 2 && !resumed ? ((resumed = true), textOutcome("resumed")) : null,
						})
					const c1 = mk()
					const s1 = SessionId.make("sesn_cp_plain")
					yield* open(c1, s1, ws, "agnt_cp", "env_cp")
					wsCounts.checkpoint = 0
					yield* sendTurn(c1, s1, 1, "t1")
					expect(wsCounts.checkpoint).toBe(0)
					yield* sendTurn(c1, s1, 2, "t2")
					expect(wsCounts.checkpoint).toBe(1)

					nextOutcome = {
						ok: true,
						reply: (textOutcome("tool") as Extract<HarnessTurnOutcome, { ok: true }>).reply,
						tool_events: [{ type: "tool_use", tool_use_id: "tu_1", name: "read", input: {} }],
					}
					const c2 = mk()
					const s2 = SessionId.make("sesn_cp_tool")
					yield* open(c2, s2, ws, "agnt_cp", "env_cp")
					wsCounts.checkpoint = 0
					yield* sendTurn(c2, s2, 1, "tool")
					expect(wsCounts.checkpoint).toBe(1)

					nextOutcome = textOutcome("repo")
					const c3 = mk()
					const s3 = SessionId.make("sesn_cp_repo")
					yield* open(c3, s3, ws, "agnt_cp", "env_cp", [FAST_PATH_REPO])
					wsCounts.checkpoint = 0
					yield* sendTurn(c3, s3, 1, "repo")
					expect(wsCounts.checkpoint).toBe(1)

					nextOutcome = {
						ok: "paused",
						calls: [
							{
								tool_use_id: "tu_p",
								awaits: "confirmation",
								name: "t",
								mcp_server_name: "s",
								input: {},
							},
						],
					}
					const c4 = mk()
					const s4 = SessionId.make("sesn_cp_pause")
					yield* open(c4, s4, ws, "agnt_cp", "env_cp")
					wsCounts.checkpoint = 0
					yield* c4.runnerSendUserMessage({ session_id: s4, workspace_id: ws, text: "pause" })
					expect((yield* c4.runnerWaitForTurnSettlement(s4, 1, 5000)).settled).toBe(true)
					expect(wsCounts.checkpoint).toBe(1)

					wsCounts.checkpoint = recoverCalls = 0
					yield* c4.runnerAnswerToolConfirmation({
						session_id: s4,
						workspace_id: ws,
						tool_use_id: "tu_p",
						allow: true,
					})
					expect((yield* c4.runnerWaitForTurnSettlement(s4, 1, 5000)).settled).toBe(true)
					yield* waitOutputs(c4, 1)
					expect([recoverCalls, wsCounts.checkpoint]).toEqual([1, 1])
				}),
		)
	})

	it("checkpoints a turn that ended in failure or at its limit after tools ran, by the same rule as one that finished", async () => {
		const ws = DEFAULT_WORKSPACE_ID
		const wsCounts: WorkspaceCounts = { prepare: 0, checkpoint: 0, listOutputs: 0 }
		const stopped = (tools: boolean): HarnessTurnOutcome => ({
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "budget_reached",
				message: "The spending limit was reached.",
				terminal: true,
			},
			...(tools
				? { tool_events: [{ type: "tool_use", tool_use_id: "tu_s", name: "write", input: {} }] }
				: {}),
		})
		let nextOutcome: HarnessTurnOutcome = stopped(true)
		await runDoFixture(
			() => 1_760_300_000_000,
			() => true,
			({ seed, makeCtrl, open }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_stop", "env_stop")
					const settle = (name: string, outcome: HarnessTurnOutcome) =>
						Effect.gen(function* () {
							nextOutcome = outcome
							const c = makeCtrl({ onTurn: () => Effect.sync(() => nextOutcome), wsCounts })
							const sid = SessionId.make(`sesn_stop_${name}`)
							yield* open(c, sid, ws, "agnt_stop", "env_stop")
							wsCounts.checkpoint = 0
							yield* c.runnerSendUserMessage({ session_id: sid, workspace_id: ws, text: name })
							expect((yield* c.runnerWaitForTurnSettlement(sid, 1, 5000)).settled).toBe(true)
							return wsCounts.checkpoint
						})
					// tools ran before the turn stopped: what they wrote is saved, as at the end of a turn that finished
					expect(yield* settle("tools", stopped(true))).toBe(1)
					// nothing ran and it is the first turn: nothing to save, the same skip as a turn that finished
					expect(yield* settle("bare", stopped(false))).toBe(0)
				}),
		)
	})

	it("skips initial recoverTurn on fresh dispatches while preserving it on crash recovery, resumes, segment>1, and attempts=0", async () => {
		let clockMs = 1_760_200_000_000
		const ws = DEFAULT_WORKSPACE_ID
		const entered = Latch.makeUnsafe(false)
		const release = Latch.makeUnsafe(false)
		let blockT1 = true
		let recoverCalls = 0
		let recoverReply: HarnessTurnOutcome | null = null
		await runDoFixture(
			() => clockMs,
			() => true,
			({ counted, fileStore, seed, makeCtrl, lastDb, open }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_fd", "env_fd")
					const mk = (db?: ReturnType<typeof makeTestDoSql>) =>
						makeCtrl({
							...(db === undefined ? {} : { db }),
							onRecoverCall: () => void (recoverCalls += 1),
							onRecover: () => recoverReply,
							onTurn: (turn) =>
								Effect.gen(function* () {
									if (blockT1 && turn === 1) {
										yield* entered.open
										yield* release.await
									}
									return `ok-${turn}`
								}),
						})

					const c1 = mk()
					const s1 = SessionId.make("sesn_fd_1")
					yield* open(c1, s1, ws, "agnt_fd", "env_fd")
					recoverCalls = 0
					yield* c1.runnerSendInitialMessages({
						session_id: s1,
						workspace_id: ws,
						messages: [{ text: "m1" }],
					})
					yield* entered.await
					yield* c1.runnerSendUserMessage({ session_id: s1, workspace_id: ws, text: "m2" })
					yield* release.open
					expect((yield* c1.runnerWaitForTurnSettlement(s1, 2, 5000)).settled).toBe(true)
					yield* waitOutputs(c1, 2)
					expect(recoverCalls).toBe(0)
					blockT1 = false

					for (const [id, openReq] of [
						["sesn_fd_c1", "req_open"],
						["sesn_fd_c2", null],
					] as const) {
						const ca = mk()
						const db = lastDb()
						const sid = SessionId.make(id)
						yield* open(ca, sid, ws, "agnt_fd", "env_fd")
						yield* ca.applyAction({ type: "start_turn", runId: `run_${id}` })
						yield* ca.patchDetails({
							open_model_request_id: openReq,
							model_requests_started: openReq ? 1 : 0,
						})
						clockMs += RECOVERY_TICK_INTERVAL_MS * 2
						const cb = mk(db)
						recoverCalls = 0
						recoverReply = textOutcome("recovered")
						yield* Effect.promise(() => cb.fireAlarm(clockMs))
						expect((yield* cb.runnerWaitForTurnSettlement(sid, 1, 5000)).settled).toBe(true)
						yield* waitOutputs(cb, 1)
						expect(recoverCalls).toBe(1)
						recoverReply = null
					}

					const c3a = mk()
					const db3 = lastDb()
					const s3 = SessionId.make("sesn_fd_drain")
					yield* open(c3a, s3, ws, "agnt_fd", "env_fd")
					for (const [runId, inputId, text] of [
						["r1", "e1", "t1"],
						["r2", "e2", "t2"],
					] as const) {
						yield* c3a.submitUserInput({
							runId,
							expectedTenantId: ws,
							inputId,
							text,
							images: [],
							maxPending: 8,
							eventPayload: { type: "user.message", content: [{ type: "text", text }] },
						})
					}
					yield* c3a.applyAction({ type: "complete_turn", stopReason: "end_turn" })
					clockMs += RECOVERY_TICK_INTERVAL_MS * 2
					const c3b = mk(db3)
					recoverCalls = 0
					yield* Effect.promise(() => c3b.fireAlarm(clockMs))
					expect((yield* c3b.runnerWaitForTurnSettlement(s3, 2, 5000)).settled).toBe(true)
					yield* waitOutputs(c3b, 2)
					expect(recoverCalls).toBe(0)

					yield* directHarness(
						counted.service,
						fileStore,
						makeFakeExecutor(() => Effect.succeed("ok"), {
							onRecoverCall: () => void (recoverCalls += 1),
							onRecover: () => recoverReply,
						}),
						undefined,
						(harness) =>
							Effect.gen(function* () {
								const base = {
									agent_id: "agnt_fd",
									agent_version: 1,
									environment_id: "env_fd",
									resources: [],
									turn: 1,
									last_reply_turn: 0,
									fresh_dispatch: true as const,
								}
								recoverCalls = 0
								yield* harness.runTurn({
									...base,
									session_id: SessionId.make("sesn_fd_s2"),
									input: ["s2"],
									segment: 2,
								})
								expect(recoverCalls).toBe(1)

								recoverCalls = 0
								recoverReply = textOutcome("a0")
								const r0 = yield* harness
									.runTurn({
										...base,
										session_id: SessionId.make("sesn_fd_a0"),
										input: ["a0"],
										segment: 1,
									})
									.pipe(
										Effect.provideService(HarnessLimits, {
											attempts: 0,
											baseDelay: "1 millis",
											interruptTimeout: "1 second",
											settleMargin: "1 second",
										}),
									)
								expect(r0.text).toBe("a0")
								expect(recoverCalls).toBe(1)
							}),
					)
				}),
		)
	})
	it("writes each finished tool call to the event log while the turn runs, and the settled turn adds none twice", async () => {
		const ws = DEFAULT_WORKSPACE_ID
		const sid = SessionId.make("sesn_live_tools")
		const call = (task: number): ReadonlyArray<ToolEvent> => [
			{ type: "tool_use", tool_use_id: `tu_1_${task}`, name: "shell", input: {} },
			{
				type: "tool_result",
				tool_use_id: `tu_1_${task}`,
				content: [{ type: "text", text: "ok" }],
				is_error: false,
			},
		]
		const finished: Array<ToolEvent> = []
		const release = Latch.makeUnsafe(false)
		const sessions = makeSessionClientMemory()
		const toolRows = () =>
			sessions.service
				.forSession(sid)
				.listEvents({})
				.pipe(
					Effect.map((page) =>
						page.data
							.filter((row) => row.type.startsWith("agent.tool_"))
							.map((row) => `${row.type}:${row.eventId}`),
					),
				)
		const until = (expected: number) =>
			Effect.gen(function* () {
				for (let i = 0; i < 300 && (yield* toolRows()).length < expected; i += 1) {
					yield* Effect.sleep("10 millis")
				}
				return yield* toolRows()
			})
		await runDoFixture(
			() => 1_760_400_000_000,
			() => true,
			({ counted, fileStore, seed }) =>
				Effect.gen(function* () {
					seed(ws, "agnt_live", "env_live")
					const executor = makeFakeExecutor(
						() =>
							Effect.gen(function* () {
								yield* release.await
								return {
									ok: true,
									reply: (textOutcome("done") as Extract<HarnessTurnOutcome, { ok: true }>).reply,
									tool_events: [...call(1), ...call(2)],
								} satisfies HarnessTurnOutcome
							}),
						{ onToolEvents: () => finished },
					)
					yield* directHarness(
						counted.service,
						fileStore,
						executor,
						undefined,
						(harness) =>
							Effect.gen(function* () {
								const turn = yield* Effect.forkChild(
									harness
										.runTurn({
											session_id: sid,
											agent_id: "agnt_live",
											agent_version: 1,
											environment_id: "env_live",
											resources: [],
											turn: 1,
											input: ["go"],
											last_reply_turn: 0,
											segment: 1,
										})
										.pipe(Effect.provideService(ToolEventsPollInterval, "5 millis")),
								)
								finished.push(...call(1))
								const first = yield* until(2)
								expect(first).toHaveLength(2)
								finished.push(...call(2))
								expect(yield* until(4)).toHaveLength(4)
								const live = yield* toolRows()
								yield* release.open
								yield* Fiber.join(turn)
								expect(yield* toolRows()).toEqual(live)
							}),
						sessions.service,
					)
				}),
		)
	})
})
