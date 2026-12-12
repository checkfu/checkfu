import { createHash } from "node:crypto"
import { SessionId } from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { DEFAULT_WORKSPACE_ID, WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Latch from "effect/Latch"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import { FileStore } from "../src/Files/FileStore.ts"
import { makeFileStoreMemory } from "../src/Files/FileStoreMemory.ts"
import type { TurnExecutorService } from "../src/Harness/TurnExecutor.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController, SessionObjectShape } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import {
	SessionEventBus,
	makeSessionEventBus,
	makeSessionEventBusRemote,
} from "../src/Session/SessionEventBus.ts"
import { SessionRunner, makeSessionRunnerRemote } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantClientService, TenantStub } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { WebhookDeliveryStore, WebhookDispatchGuard } from "../src/Webhooks/WebhookDeliveryStore.ts"
import { makeWebhookDeliveryStoreMemory } from "../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import {
	makeInlineWebhookFanoutContinuation,
	makeWebhookEventsLive,
} from "../src/Webhooks/WebhookEventsLive.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"
import type { SessionWorkspacesService } from "../src/Workspace/SessionWorkspaces.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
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

const makeCountingTenants = (base: TenantClientService) => {
	const counts = new Map<string, number>()
	const calls = new Map<string, Array<{ method: string; args: ReadonlyArray<unknown> }>>()
	const wrap = (tid: string, stub: TenantStub): TenantStub =>
		countProxy(stub, (method, args) => {
			counts.set(method, (counts.get(method) ?? 0) + 1)
			const list = calls.get(tid) ?? []
			list.push({ method, args })
			calls.set(tid, list)
		})
	const dir = () => wrap(DEFAULT_WORKSPACE_ID, base.directory)
	const orDef = (fx: Effect.Effect<string | null>) =>
		Effect.map(fx, (ws) => ws ?? DEFAULT_WORKSPACE_ID)
	const service: TenantClientService = {
		...base,
		forTenant: (id) => wrap(id, base.forTenant(id)),
		directory: dir(),
		workspacePaused: (id) => Effect.map(dir().getWorkspace(id), (ws) => ws?.paused === true),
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
		countOf: (m: string) => counts.get(m) ?? 0,
		callsFor: (ws: string, m: string) => (calls.get(ws) ?? []).filter((e) => e.method === m),
		reset: () => {
			counts.clear()
			calls.clear()
		},
	}
}

const makeFakeWorkspaces = (outputFile?: () => OutputSpec): SessionWorkspacesService => ({
	prepareWorkspace: (_s, _t, _r, config) =>
		Effect.succeed({ ok: true, environment_config: config, machine_credentials: [] }),
	storeRepositoryToken: () => Effect.void,
	interruptWorkspace: () => Effect.void,
	checkpointWorkspace: () => Effect.void,
	listOutputs: () =>
		Effect.sync(() => {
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

const makeFakeExecutor = (onRun: (turn: number) => Effect.Effect<string>): TurnExecutorService => ({
	recoverTurn: () => Effect.succeed(null),
	runTurn: (_c, req) =>
		Effect.map(onRun(req.turn), (text) => ({
			ok: true as const,
			reply: {
				thinking: null,
				text,
				input_tokens: 10,
				output_tokens: 5,
				stop_reason: { type: "end_turn" as const },
			},
		})),
	abortTurn: () => Effect.void,
	pauseUsage: () => Effect.die("unused"),
	answerCall: () => Effect.succeed("gone" as const),
	eraseConversation: () => Effect.void,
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
		seed: (wsId: WorkspaceId, agentId: string, envId: string) => void
		makeCtrl: (opts: {
			onTurn?: (turn: number, c: SessionObjectController) => Effect.Effect<string>
			outputFile?: () => OutputSpec
		}) => SessionObjectController
		open: (
			c: SessionObjectController,
			sid: SessionId,
			wsId: WorkspaceId,
			agentId: string,
			envId: string,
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
						Layer.provide([tLayer, WebhookSigningMasterKeyTest, macLayer]),
					)
					const contLayer = makeInlineWebhookFanoutContinuation().pipe(
						Layer.provide([tLayer, delLayer, Digest.layerWebCrypto]),
					)
					const guardLayer = Layer.succeed(WebhookDispatchGuard, () => Effect.sync(allowDispatch))
					const evLayer = makeWebhookEventsLive().pipe(
						Layer.provide([tLayer, delLayer, contLayer, guardLayer, Digest.layerWebCrypto]),
					)
					const services = yield* Layer.buildWithScope(Layer.merge(evLayer, delLayer), scope)
					const webhookEvents = yield* WebhookEvents.pipe(Effect.provide(services))
					const deliveryStore = yield* WebhookDeliveryStore.pipe(Effect.provide(services))

					const seed = (wsId: WorkspaceId, agentId: string, envId: string) => {
						const store = tenantMem.storeFor(wsId)
						const dir = tenantMem.storeFor(DEFAULT_WORKSPACE_ID)
						const ts = now()
						store.createAgentV2({
							id: agentId,
							workspace_id: wsId,
							version_id: `agtv_${agentId}_1`,
							name: "Fold Agent",
							harness: "pi",
							replies_only: false,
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
						onTurn?: (turn: number, c: SessionObjectController) => Effect.Effect<string>
						outputFile?: () => OutputSpec
					}) => {
						const db = makeTestDoSql()
						dbs.push(db)
						const holder: ControllerBox = {}
						const ctrl = makeSessionObjectController({
							sql: db.sql,
							alarmPlatform: NOOP_ALARM,
							now,
							tenants: counted.service,
							repos: repoMem.service,
							...(opts.onTurn === undefined
								? {}
								: {
										fileStore,
										webhookEvents,
										workspaces: makeFakeWorkspaces(opts.outputFile),
										turnExecutor: makeFakeExecutor((turn) => opts.onTurn!(turn, holder.current!)),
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
					) =>
						c.runnerOpenSession({
							session_id,
							workspace_id,
							agent_id,
							agent_version: 1,
							environment_id,
							harness: "pi",
							model: "openai/gpt-4o-mini",
							title: "Fold",
							metadata_json: "{}",
							resources: [],
							mcp_server_credentials: [],
							machine_credentials: [],
							vault_ids: [],
						})

					yield* body({ tenantMem, counted, deliveryStore, seed, makeCtrl, open })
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
						"isBlockedByWorkspaceBudget",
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
			({ tenantMem, counted, makeCtrl, open }) =>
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

					const c = makeCtrl({})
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
					expect(replay).toEqual({ recorded_budget_ids: [], runaway: true })
					expect([spent("bdg_ws_block"), spent("bdg_agent_tok")]).toEqual([200, 120])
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
					expect(counted.countOf("listWebhookEndpoints")).toBe(1)
					const delivered = yield* deliveryStore.listDeliveries(webhookId, { limit: 20 })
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
						Effect.provideService(SessionRunner, makeSessionRunnerRemote(remoteClient, repos)),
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
					expect(countOf("getSnapshot")).toBeGreaterThan(1)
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
					const capped = makeSessionEventBus({ maxSubscribers: 1 })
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
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
