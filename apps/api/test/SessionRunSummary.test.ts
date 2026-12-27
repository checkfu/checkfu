import * as Effect from "effect/Effect"
import * as Digest from "effect/crypto/Digest"
import { makeTenantClientFromStores } from "../src/Tenant/TenantClient.ts"
import { deliverTrace, queueTraces } from "../src/Session/TraceOutbox.ts"
import { AgentId } from "@checkfu/sdk/SchemaPrimitives"
import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import { describe, expect, it } from "vitest"
import {
	decodeSessionRunSummaryOutboxPayload,
	makeSessionStore,
} from "../src/Session/SessionStore.ts"
import type { SessionRunSummaryOutboxPayload } from "../src/Session/SessionStore.ts"
import { RUN_INDEX_RETENTION_MS } from "../src/Tenant/TenantRunIndex.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import type { SessionObjectController } from "../src/Session/Session.do.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const settledRuns = async (
	store: ReturnType<typeof makeSessionStore>,
	nowMs: number,
): Promise<ReadonlyArray<SessionRunSummaryOutboxPayload>> => {
	const runs: Array<SessionRunSummaryOutboxPayload> = []
	await store.flushTenantOutbox(async (item) => {
		if (item.kind === "run_summary") {
			runs.push(decodeSessionRunSummaryOutboxPayload(item.payloadJson))
		}
	}, nowMs)
	return runs
}

describe("run summaries", () => {
	it("notes a subagent's ended turn once in its parent's log, and in no ended or foreign one", async () => {
		const sessions = new Map<string, SessionObjectController>()
		const databases: Array<ReturnType<typeof makeTestDoSql>> = []
		const tenants = makeTenantClientMemory(() => 1000)
		const open = (sessionId: string, tenantId = "ws_1", parent?: string) => {
			const db = makeTestDoSql()
			databases.push(db)
			const controller = makeSessionObjectController({
				sql: db.sql,
				now: () => 1000,
				alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
				tenants: tenants.service,
				sessionClient: {
					forSession: (id) => {
						const found = sessions.get(id)
						if (found === undefined) {
							throw new Error(`No session ${id}`)
						}
						return found
					},
				},
			})
			sessions.set(sessionId, controller)
			controller.store.initSession({
				sessionId,
				tenantId,
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "model",
			})
			if (parent !== undefined) {
				controller.store.patchDetails({
					metadata_json: JSON.stringify({ parent_session_id: parent }),
				})
			}
			return controller
		}
		const endTurn = async (child: SessionObjectController) => {
			for (const event of [
				{ eventId: "start", payload: { type: "session.status_running", turn: 1 } },
				{
					eventId: "end",
					payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
				},
			]) {
				await child.store.appendEvent({ turn: 1, type: event.payload.type, ...event })
			}
			await Effect.runPromise(child.flushTenantOutbox())
		}
		const noted = async (session: SessionObjectController) =>
			(await Effect.runPromise(session.listEvents())).data.filter(
				({ type }) => type === "session.subagent_idle",
			)
		try {
			const parent = open("sess_parent")
			const foreign = open("sess_foreign", "ws_2")
			parent.store.recordSubagentSession("sess_child", 1)
			foreign.store.recordSubagentSession("sess_stray", 1)
			await endTurn(open("sess_child", "ws_1", "sess_parent"))
			await endTurn(open("sess_stray", "ws_1", "sess_foreign"))
			// It names this session as its parent, which did not start it.
			await endTurn(open("sess_claims", "ws_1", "sess_parent"))
			const [event, ...more] = await noted(parent)
			expect(more).toEqual([])
			expect(JSON.parse(event?.payloadJson ?? "{}")).toEqual({
				type: "session.subagent_idle",
				subagent_session_id: "sess_child",
				subagent_turn: 1,
				subagent_stop_reason: { type: "end_turn" },
				subagent_usage: { input_tokens: 0, output_tokens: 0 },
			})
			expect((await Effect.runPromise(parent.getState())).status).toBe("idle")
			expect(await noted(foreign)).toEqual([])
		} finally {
			tenants.close()
			for (const db of databases) {
				db.close()
			}
		}
	})

	it("samples only active exporters and cancels a retry after replacing the destination", async () => {
		const session = makeTestDoSql()
		const db = makeTestDoSql()
		try {
			const store = makeSessionStore(session.sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_1",
				tenantId: "ws_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "model",
			})
			await store.appendEvent({
				turn: 1,
				eventId: "start",
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			await store.appendEvent({
				turn: 1,
				eventId: "end",
				type: "session.status_idle",
				payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
			})
			const [run] = await settledRuns(store, 1010)
			if (run === undefined) {
				throw new Error("Run missing")
			}
			const tenant = makeTenantStore(db.sql, () => 1000)
			const tenants = makeTenantClientFromStores(() => tenant)
			const add = (id: string, enabled = true, sample_rate = 1, at = 1) =>
				tenant.createExporter(
					"ws_1",
					id,
					{
						name: "Collector",
						protocol: "otlp_http_json",
						endpoint: "https://collector.example.test",
						enabled,
						sample_rate,
					},
					"ciphertext",
					at,
				)
			add("first")
			add("disabled", false)
			add("never", true, 0)
			add("later", true, 1, 2000)
			expect(tenant.listExporters("ws_2")).toHaveLength(0)
			await Effect.runPromise(queueTraces(tenants, store, run))
			let sent = 0
			const flush = (now: number) =>
				store.flushTenantOutbox(async (item) => {
					expect(item.kind).toBe("trace_export")
					expect(item.payloadJson).not.toContain("ciphertext")
					const done = await Effect.runPromise(
						deliverTrace(tenants, store, item, () => {
							sent += 1
							return Effect.succeed(503)
						}).pipe(Effect.provide(Digest.layerWebCrypto)),
					)
					if (!done) {
						throw new Error("retry")
					}
				}, now)
			expect((await flush(1010)).remaining).toBe(1)
			expect(tenant.listExporters("ws_1", "first")[0]?.last_delivery).toMatchObject({
				status: "retrying",
				http_status: 503,
				attempt: 1,
			})
			tenant.deleteExporter("ws_1", "first")
			add("replacement")
			expect((await flush(10_000)).remaining).toBe(0)
			expect(sent).toBe(1)
		} finally {
			session.close()
			db.close()
		}
	})

	it("sends a trace a collector does not take eight times, over about two minutes", async () => {
		const session = makeTestDoSql()
		const db = makeTestDoSql()
		try {
			const store = makeSessionStore(session.sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_1",
				tenantId: "ws_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "model",
			})
			for (const payload of [
				{ type: "session.status_running", turn: 1 },
				{ type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
			]) {
				await store.appendEvent({ turn: 1, eventId: payload.type, type: payload.type, payload })
			}
			const [run] = await settledRuns(store, 1000)
			if (run === undefined) {
				throw new Error("Run missing")
			}
			const tenant = makeTenantStore(db.sql, () => 1000)
			const tenants = makeTenantClientFromStores(() => tenant)
			tenant.createExporter(
				"ws_1",
				"otel_1",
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
			await Effect.runPromise(queueTraces(tenants, store, run))
			const sentAt: Array<number> = []
			for (let second = 0; second <= 600; second += 1) {
				await store.flushTenantOutbox(
					async (item) => {
						const done = await Effect.runPromise(
							deliverTrace(tenants, store, item, () => {
								sentAt.push(second)
								return Effect.succeed(503)
							}).pipe(Effect.provide(Digest.layerWebCrypto)),
						)
						if (!done) {
							throw new Error("retry")
						}
					},
					1000 + second * 1000,
				)
			}
			expect(sentAt).toEqual([0, 1, 3, 7, 15, 31, 63, 127])
			expect(tenant.listExporters("ws_1", "otel_1")[0]?.last_delivery).toMatchObject({
				status: "failed",
				attempt: 8,
			})
			expect(store.blocksErasure()).toBe(false)
		} finally {
			session.close()
			db.close()
		}
	})

	it("sends each settled run once with its cost, tokens, outcome and timing, and none for a paused one", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_runs",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 3,
				environmentId: "env_runs",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const append = (
				turn: number,
				eventId: string,
				type: string,
				payload: {
					readonly stop_reason?: { readonly type: string }
					readonly tool_use_id?: string
					readonly name?: string
					readonly error?: { readonly type: string; readonly message: string }
				},
			) => store.appendEvent({ eventId, turn, type, payload: { type, turn, ...payload } })
			const spend = (requestId: string, turn: number, cost: number) => {
				store.beginModelRequest({
					request_id: requestId,
					turn,
					provider: "openai",
					model: "openai/gpt-4o-mini",
				})
				store.settleModelRequest({
					request_id: requestId,
					status: "settled",
					input_tokens: 10,
					output_tokens: 5,
					total_tokens: 15,
					cost_micro_usd: cost,
					priced: true,
				})
			}

			await append(1, "run_1", "session.status_running", {})
			spend("req_1a", 1, 300)
			await append(1, "use_1", "agent.tool_use", { tool_use_id: "call_1", name: "bash" })
			spend("req_1b", 1, 200)
			await append(1, "paused_1", "session.status_idle", {
				stop_reason: { type: "requires_action" },
			})
			expect(await settledRuns(store, clock + 1)).toEqual([])

			await append(1, "resumed_1", "session.status_running", {})
			const idle = await store.appendEvent({
				eventId: "idle_1",
				turn: 1,
				type: "session.status_idle",
				payload: {
					type: "session.status_idle",
					turn: 1,
					stop_reason: { type: "end_turn" },
					usage: { input_tokens: 20, output_tokens: 10 },
				},
				runTiming: { first_token_ms: 120, first_tool_ms: 450 },
			})

			await append(2, "run_2", "session.status_running", {})
			spend("req_2", 2, 50)
			await append(2, "error_2", "session.error", {
				error: { type: "model_overloaded_error", message: "Busy." },
			})
			await append(2, "idle_2", "session.status_idle", {
				stop_reason: { type: "retries_exhausted" },
			})

			const runs = await settledRuns(store, clock + 1)
			expect(runs).toEqual([
				expect.objectContaining({
					runId: "srun_sess_runs_1",
					workspaceId: "ws_runs",
					agentId: "agnt_runs",
					agentVersion: 3,
					status: "completed",
					stopReason: "end_turn",
					errorType: null,
					costMicroUsd: 500,
					inputTokens: 20,
					outputTokens: 10,
					toolCalls: 1,
					finishedAt: idle.createdAt,
					firstTokenMs: 120,
					firstToolMs: 450,
				}),
				expect.objectContaining({
					runId: "srun_sess_runs_2",
					status: "failed",
					stopReason: "retries_exhausted",
					errorType: "model_overloaded_error",
					costMicroUsd: 50,
					inputTokens: 10,
					firstTokenMs: null,
				}),
			])
			expect(await settledRuns(store, clock + 1)).toEqual([])
		} finally {
			close()
		}
	})

	it("sends no run when a fork that ran nothing is ended, and one for a turn the end closes", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const open = (sessionId: string) => {
				const store = makeSessionStore(sql, { now: () => (clock += 10) })
				store.initSession({
					sessionId,
					tenantId: "ws_runs",
					agentId: "agnt_runs",
					agentVersion: 1,
					environmentId: "env_runs",
					harness: "pi",
					model: "openai/gpt-4o-mini",
				})
				return store
			}
			const status = (turn: number, eventId: string, type: string, stop?: string) => ({
				eventId,
				turn,
				type,
				payload: { type, turn, ...(stop === undefined ? {} : { stop_reason: { type: stop } }) },
			})
			const fork = open("sess_fork")
			const copied = (seq: number, event: ReturnType<typeof status>) => ({
				seq,
				eventId: event.eventId,
				turn: event.turn,
				type: event.type,
				payloadJson: JSON.stringify(event.payload),
				spilloverR2Key: null,
				bytes: 0,
				commitId: null,
				createdAt: 500,
			})
			await fork.importForkEvents(
				[
					copied(1, status(1, "parent_run_1", "session.status_running")),
					copied(2, status(1, "parent_idle_1", "session.status_idle", "end_turn")),
				],
				null,
			)
			await fork.appendEvent(status(1, "fork_ended", "session.status_terminated"))
			expect(await settledRuns(fork, clock + 1)).toEqual([])
		} finally {
			close()
		}
		const ran = makeTestDoSql()
		try {
			const store = makeSessionStore(ran.sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_ran",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const append = (turn: number, eventId: string, type: string, stop?: string) =>
				store.appendEvent({
					eventId,
					turn,
					type,
					payload: { type, turn, ...(stop === undefined ? {} : { stop_reason: { type: stop } }) },
				})
			await append(1, "run_1", "session.status_running")
			await append(1, "idle_1", "session.status_idle", "end_turn")
			expect((await settledRuns(store, clock + 1)).map(({ runId }) => runId)).toEqual([
				"srun_sess_ran_1",
			])
			await append(2, "run_2", "session.status_running")
			await append(2, "ended_2", "session.status_terminated")
			expect((await settledRuns(store, clock + 1)).map(({ runId }) => runId)).toEqual([
				"srun_sess_ran_2",
			])
		} finally {
			ran.close()
		}
	})

	it("sends a person's interrupt as a stopped run with end_turn, as the wire gives it", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_stopped",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			await store.appendEvent({
				eventId: "run_1",
				turn: 1,
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			await store.appendEvent({
				eventId: "idle_1",
				turn: 1,
				type: "session.status_idle",
				payload: {
					type: "session.status_idle",
					turn: 1,
					stop_reason: { type: "interrupted" },
					interrupted_by_user: true,
				},
			})
			expect(await settledRuns(store, clock + 1)).toEqual([
				expect.objectContaining({ status: "stopped", stopReason: "end_turn" }),
			])
		} finally {
			close()
		}
	})

	it("counts the run's model requests that have no price beside the cost of the priced ones", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_unpriced",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "fake/fake-1",
			})
			const settle = (requestId: string, priced: boolean) => {
				store.beginModelRequest({
					request_id: requestId,
					turn: 1,
					provider: "fake",
					model: "fake/fake-1",
				})
				store.settleModelRequest({
					request_id: requestId,
					status: "settled",
					input_tokens: 10,
					output_tokens: 5,
					total_tokens: 15,
					cost_micro_usd: priced ? 70 : 0,
					priced,
				})
			}
			await store.appendEvent({
				eventId: "run_1",
				turn: 1,
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			settle("req_priced", true)
			settle("req_unpriced_a", false)
			settle("req_unpriced_b", false)
			await store.appendEvent({
				eventId: "idle_1",
				turn: 1,
				type: "session.status_idle",
				payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
			})
			expect(await settledRuns(store, clock + 1)).toEqual([
				expect.objectContaining({ costMicroUsd: 70, unpricedRequests: 2 }),
			])
		} finally {
			close()
		}
	})

	it("replaces an ended run's cost when its open model request settles, and repeats nothing else", async () => {
		const child = makeTestDoSql()
		const parentDb = makeTestDoSql()
		const tenants = makeTenantClientMemory(() => 1000)
		let clock = 1000
		try {
			const sessions = new Map<string, SessionObjectController>()
			const sent: Array<string> = []
			const open = (sessionId: string, sql: typeof child.sql) => {
				const controller = makeSessionObjectController({
					sql,
					now: () => (clock += 10),
					alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
					tenants: tenants.service,
					traces: {
						sealTraceHeaders: () => Effect.succeed(null),
						rewrapTraceHeaders: () => Effect.succeed({ status: "skipped" }),
						sendTrace: (_workspace, id) => {
							sent.push(id)
							return Effect.succeed(200)
						},
					},
					sessionClient: {
						forSession: (id) => {
							const found = sessions.get(id)
							if (found === undefined) {
								throw new Error(`No session ${id}`)
							}
							return found
						},
					},
				})
				sessions.set(sessionId, controller)
				controller.store.initSession({
					sessionId,
					tenantId: "ws_1",
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: "env_1",
					harness: "pi",
					model: "fake/fake-1",
					...(sessionId === "sess_child" ? { parentSessionId: "sess_parent" } : {}),
				})
				return controller
			}
			const parent = open("sess_parent", parentDb.sql)
			parent.store.recordSubagentSession("sess_child", 1)
			parent.store.applyAction({ type: "set_spend_limit", limitMicroUsd: 570 })
			const { store, flushTenantOutbox, settleModelRequest } = open("sess_child", child.sql)
			store.patchDetails({ metadata_json: JSON.stringify({ parent_session_id: "sess_parent" }) })
			const tenant = tenants.service.forTenant("ws_1")
			await Effect.runPromise(
				tenant.createExporter(
					"ws_1",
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
				),
			)
			const request = (request_id: string) => ({
				request_id,
				provider: "fake",
				model: "fake/fake-1",
			})
			const settled = (request_id: string, cost_micro_usd: number) => ({
				request_id,
				status: "settled" as const,
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				cost_micro_usd,
				priced: true,
			})
			store.applyAction({ type: "start_turn", runId: "run_1" })
			await store.appendEvent({
				eventId: "run_1",
				turn: 1,
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			store.beginModelRequest({ ...request("req_1"), turn: 1 })
			store.beginModelRequest({ ...request("req_late"), turn: 1 })
			await Effect.runPromise(settleModelRequest(settled("req_1", 70)))
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			await store.appendEvent({
				eventId: "idle_1",
				turn: 1,
				type: "session.status_idle",
				payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
				runTiming: { first_token_ms: 7, first_tool_ms: 9 },
			})
			const runs = async () => {
				for (let pass = 0; pass < 3; pass += 1) {
					await Effect.runPromise(flushTenantOutbox())
				}
				return (await Effect.runPromise(tenant.listRunIndex({ workspace_id: "ws_1" }, null, 10)))
					.data
			}
			const before = await runs()
			expect(before).toEqual([expect.objectContaining({ cost_micro_usd: 70, first_token_ms: 7 })])
			expect(parent.store.spentLimit(1)).toBeNull()

			await Effect.runPromise(settleModelRequest(settled("req_late", 500)))
			expect(await runs()).toEqual([
				{ ...before[0], cost_micro_usd: 570, input_tokens: 20, output_tokens: 10 },
			])
			// Nobody but the outbox told the parent what its subagent spent.
			expect(parent.store.spentLimit(1)).toEqual({ limit: "session", reason: "budget_reached" })
			expect(sent).toEqual(["collector"])
			expect(
				(await Effect.runPromise(parent.listEvents())).data.filter(
					({ type }) => type === "session.subagent_idle",
				),
			).toHaveLength(1)
		} finally {
			tenants.close()
			child.close()
			parentDb.close()
		}
	})

	it.each([
		{
			ending: "archiving its session",
			end: (store: ReturnType<typeof makeSessionStore>, at: number) => store.archive(at),
		},
		{
			ending: "a failure that ends its session",
			end: (store: ReturnType<typeof makeSessionStore>, at: number) =>
				store.endTurnSegment(
					{
						turn: 1,
						segment: 1,
						openRequestId: null,
						usage: { input_tokens: 10, output_tokens: 5 },
						ending: {
							type: "failed",
							error: { type: "billing_error", message: "No credit." },
							terminal: true,
						},
					},
					at,
				),
		},
	])("counts the tokens of a turn cut by $ending, without the cached ones", async ({ end }) => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_archived",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "fake/fake-1",
			})
			store.applyAction({ type: "start_turn", runId: "run_1" })
			await store.appendEvent({
				eventId: "run_1",
				turn: 1,
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			store.beginModelRequest({
				request_id: "req_1",
				turn: 1,
				provider: "fake",
				model: "fake/fake-1",
			})
			store.settleModelRequest({
				request_id: "req_1",
				status: "settled",
				input_tokens: 100,
				output_tokens: 5,
				total_tokens: 105,
				cost_micro_usd: 70,
				priced: true,
				cached: { cache_read_tokens: 60, cache_write_5m_tokens: 20, cache_write_1h_tokens: 10 },
			})
			end(store, clock)
			expect(store.getState().status).toBe("terminated")
			expect(await settledRuns(store, clock + 1)).toEqual([
				expect.objectContaining({ costMicroUsd: 70, inputTokens: 10, outputTokens: 5 }),
			])
		} finally {
			close()
		}
	})

	it.each([0, 2])("keeps late costs on the original version after %i moves", async (moves) => {
		const { sql, close } = makeTestDoSql()
		const tenants = makeTenantClientMemory(() => 1000)
		let clock = 1000
		try {
			const held = Promise.withResolvers<void>()
			const reading = Promise.withResolvers<void>()
			let first = true
			const { store, flushTenantOutbox, settleModelRequest } = makeSessionObjectController({
				sql,
				now: () => (clock += 10),
				alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
				tenants: {
					...tenants.service,
					forTenant: (id) => {
						const tenant = tenants.service.forTenant(id)
						return {
							...tenant,
							listGoals: (...input) => {
								const goals = tenant.listGoals(...input)
								if (!first) {
									return goals
								}
								first = false
								reading.resolve()
								return Effect.andThen(
									Effect.promise(() => held.promise),
									goals,
								)
							},
						}
					},
				},
			})
			store.initSession({
				sessionId: "sess_late",
				tenantId: "ws_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "fake/fake-1",
			})
			store.applyAction({ type: "start_turn", runId: "run_1" })
			await store.appendEvent({
				eventId: "run_1",
				turn: 1,
				type: "session.status_running",
				payload: { type: "session.status_running", turn: 1 },
			})
			store.beginModelRequest({
				request_id: "req_late",
				turn: 1,
				provider: "fake",
				model: "fake/fake-1",
			})
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			await store.appendEvent({
				eventId: "idle_1",
				turn: 1,
				type: "session.status_idle",
				payload: { type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
			})
			const sending = Effect.runPromise(flushTenantOutbox())
			await reading.promise
			for (let from = 1; from <= moves; from++) {
				expect(
					store.moveAgentVersion({
						from,
						to: from + 1,
						harness: "pi",
						model: "fake/fake-1",
						from_resources: "[]",
						removed_resources: [],
						patch: {},
						context: {},
					}).type,
				).toBe("moved")
			}
			await Effect.runPromise(
				settleModelRequest({
					request_id: "req_late",
					status: "settled",
					input_tokens: 10,
					output_tokens: 5,
					total_tokens: 15,
					cost_micro_usd: 500,
					priced: true,
				}),
			)
			const sums = async () =>
				(
					await Effect.runPromise(
						tenants.service.forTenant("ws_1").listRunIndex({ workspace_id: "ws_1" }, null, 10),
					)
				).data.map((run) => [
					run.agent_version,
					run.cost_micro_usd,
					run.input_tokens,
					run.output_tokens,
				])
			await Effect.runPromise(flushTenantOutbox())
			const corrected = await sums()
			held.resolve()
			await sending
			expect(corrected).toEqual([[1, 500, 10, 5]])
			expect(await sums()).toEqual(corrected)
		} finally {
			tenants.close()
			close()
		}
	})

	it("sends no run when a fork is compacted, whose last turn ran in its parent", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 10) })
			store.initSession({
				sessionId: "sess_fork",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "fake/fake-1",
			})
			const copied = (seq: number, type: string, stop?: string) => ({
				seq,
				eventId: `parent_${seq}`,
				turn: 1,
				type,
				payloadJson: JSON.stringify({
					type,
					turn: 1,
					...(stop === undefined ? {} : { stop_reason: { type: stop } }),
				}),
				spilloverR2Key: null,
				bytes: 0,
				commitId: null,
				createdAt: 500,
			})
			await store.importForkEvents(
				[copied(1, "session.status_running"), copied(2, "session.status_idle", "end_turn")],
				null,
			)
			const request_id = `${CONTEXT_CHANGE_REQUEST_PREFIX}1`
			expect(
				store.admitModelRequest({
					request_id,
					turn: 1,
					provider: "fake",
					model: "fake/fake-1",
				}),
			).toEqual({ allowed: true })
			store.settleModelRequest({
				request_id,
				status: "settled",
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				cost_micro_usd: 500,
				priced: true,
			})
			expect(await settledRuns(store, clock + 1)).toEqual([])
		} finally {
			close()
		}
	})

	it("sends no run for a session ended before its first turn, and lists none an older build recorded", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_unused",
				tenantId: "ws_runs",
				agentId: "agnt_runs",
				agentVersion: 1,
				environmentId: "env_runs",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			await store.appendEvent({
				eventId: "ended_0",
				turn: 0,
				type: "session.status_terminated",
				payload: { type: "session.status_terminated", turn: 0 },
			})
			expect(await settledRuns(store, 2000)).toEqual([])
		} finally {
			close()
		}
		const tenantDb = makeTestDoSql()
		try {
			const tenant = makeTenantStore(tenantDb.sql, () => 0)
			tenant.recordRunIndex(
				{
					id: "srun_sess_unused_0",
					workspace_id: "ws_runs",
					session_id: "sess_unused",
					agent_id: "agnt_runs",
					agent_version: 1,
					turn: 0,
					status: "stopped",
					stop_reason: null,
					error_type: null,
					actor: null,
					cost_micro_usd: 0,
					input_tokens: 0,
					output_tokens: 0,
					tool_calls: 0,
					started_at: null,
					finished_at: 1000,
					first_token_ms: null,
					first_tool_ms: null,
					handoff_candidate: null,
				},
				1000,
			)
			expect(tenant.listRunIndex({ workspace_id: "ws_runs" }, null, 50).data).toEqual([])
		} finally {
			tenantDb.close()
		}
	})

	it("ranks non-null samples in a fixed number of statements for up to 101 groups", () => {
		const { sql, close } = makeTestDoSql()
		try {
			let calls = 0
			const tenant = makeTenantStore(
				{
					...sql,
					exec: (query, ...bindings) => {
						calls += 1
						return sql.exec(query, ...bindings)
					},
				},
				() => 0,
			)
			const filter = { workspace_id: "ws_rank" }
			const counts: Array<number> = []
			const durations = [600, 200, 100, 200]
			const tokens = [null, 300, 500, null]
			const rank = (values: ReadonlyArray<number | null>, fraction: number) => {
				const samples = values.filter((value) => value !== null).toSorted((a, b) => a - b)
				return samples[Math.floor(fraction * samples.length)] ?? null
			}
			expect(tenant.groupRunIndex(filter, "agent")).toEqual([])
			for (let n = 1; n <= 101; n++) {
				const agent_id = "agnt_" + String(n).padStart(3, "0")
				for (const [i, duration] of durations.entries()) {
					tenant.recordRunIndex(
						{
							...filter,
							id: agent_id + "_" + i,
							agent_id,
							session_id: "s_" + agent_id,
							agent_version: 1,
							turn: i + 1,
							status: "completed",
							stop_reason: "end_turn",
							error_type: null,
							actor: null,
							cost_micro_usd: 10,
							input_tokens: 1,
							output_tokens: 1,
							tool_calls: 0,
							started_at: 1000 - duration,
							finished_at: 1000,
							first_token_ms: tokens[i] ?? null,
							first_tool_ms: null,
							handoff_candidate: null,
						},
						1000,
					)
				}
				if ([1, 10, 100, 101].includes(n)) {
					calls = 0
					const groups = tenant.groupRunIndex(filter, "agent")
					counts.push(calls)
					expect(groups).toEqual(
						Array.from({ length: n }, (_, i) => ({
							key: "agnt_" + String(i + 1).padStart(3, "0"),
							runs: 4,
							completed: 4,
							failed: 0,
							cost_micro_usd: 40,
							unpriced_requests: 0,
							p50_duration_ms: rank(durations, 0.5),
							p90_duration_ms: rank(durations, 0.9),
							p90_first_token_ms: rank(tokens, 0.9),
						})),
					)
				}
			}
			expect(tenant.groupRunIndex(filter, "actor")).toMatchObject([
				{ key: null, runs: 404, p90_first_token_ms: 500 },
			])
			sql.exec(
				"INSERT INTO experiment_sessions(session_id,experiment_id,version) VALUES ('s_agnt_001','exp',1),('s_agnt_002','exp',1)",
			)
			sql.exec(
				"INSERT INTO eval_runs(id,workspace_id,eval_set_id,eval_set_version,agent_id,agent_version,cases_json,created_at) VALUES ('eval','ws_rank','set',1,'agnt_002',1,?,0)",
				JSON.stringify([{ session_id: "s_agnt_002" }]),
			)
			const scoped = {
				...filter,
				experiment_id: "exp",
				without_eval_cases: true,
				finished_after_ms: 1000,
				finished_before_ms: 1001,
			}
			for (const [mode, key] of [
				["agent", "agnt_001"],
				["version", "agnt_001:1"],
				["actor", null],
				["error_type", null],
				["status", "completed"],
				["day", "0"],
			] as const) {
				expect(tenant.groupRunIndex(scoped, mode)).toEqual([
					{
						key,
						runs: 4,
						completed: 4,
						failed: 0,
						cost_micro_usd: 40,
						unpriced_requests: 0,
						p50_duration_ms: 200,
						p90_duration_ms: 600,
						p90_first_token_ms: 500,
					},
				])
			}
			expect(tenant.groupRunIndex({ ...scoped, finished_before_ms: 1000 }, "agent")).toEqual([])
			expect(counts).toEqual([1, 1, 1, 1])
		} finally {
			close()
		}
	})

	it("keeps the newest copy of a run, lists by filter a page at a time, groups with latency, and forgets old runs", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const tenant = makeTenantStore(sql, () => 0)
			const day = 24 * 60 * 60 * 1000
			const run = (
				id: string,
				fields: Partial<Parameters<typeof tenant.recordRunIndex>[0]> & { finished_at: number },
			) =>
				tenant.recordRunIndex(
					{
						id,
						workspace_id: "ws_1",
						session_id: "sess_1",
						agent_id: "agnt_a",
						agent_version: 1,
						turn: 1,
						status: "completed",
						stop_reason: "end_turn",
						error_type: null,
						actor: null,
						cost_micro_usd: 10,
						input_tokens: 1,
						output_tokens: 1,
						tool_calls: 0,
						started_at: fields.finished_at - 1000,
						first_token_ms: 100,
						first_tool_ms: null,
						handoff_candidate: null,
						...fields,
					},
					fields.finished_at,
				)
			const start = 400 * day
			const goal = {
				name: "A message",
				agent_id: AgentId.make("agnt_a"),
				matcher: { type: "event", event_type: "user.message" },
			} as const
			for (let index = 0; index < 50; index++) {
				expect(tenant.createGoal("ws_1", `goal_${index}`, goal, 0)).toBe(true)
			}
			expect(tenant.createGoal("ws_1", "goal_over", goal, 0)).toBe(false)
			expect(tenant.createGoal("ws_2", "goal_other", goal, 0)).toBe(true)
			run("r1", { goal_results: { goal_0: true }, finished_at: start + 1, started_at: start - 999 })
			run("r2", { finished_at: start + 2, agent_id: "agnt_b", started_at: start - 2998 })
			run("r3", {
				goal_results: { goal_0: false },
				finished_at: start + 3,
				status: "failed",
				error_type: "tool_error",
				started_at: start - 4997,
				first_token_ms: 900,
				unpriced_requests: 2,
			})
			run("r4", { finished_at: day + 5, agent_id: "agnt_b" })
			run("other", { finished_at: start + 4, workspace_id: "ws_2" })
			// An older copy of a run arriving late changes nothing.
			run("r1", { finished_at: start, status: "failed", error_type: "stale" })

			const ids = (page: { readonly data: ReadonlyArray<{ readonly id: string }> }) =>
				page.data.map((row) => row.id)
			const first = tenant.listRunIndex({ workspace_id: "ws_1" }, null, 2)
			expect(ids(first)).toEqual(["r3", "r2"])
			const second = tenant.listRunIndex({ workspace_id: "ws_1" }, first.next, 2)
			expect(ids(second)).toEqual(["r1", "r4"])
			expect(second.next).toBeNull()
			expect(
				ids(tenant.listRunIndex({ workspace_id: "ws_1", agent_id: "agnt_b" }, null, 10)),
			).toEqual(["r2", "r4"])
			expect(
				ids(
					tenant.listRunIndex(
						{ workspace_id: "ws_1", error_type: "tool_error", finished_after_ms: start },
						null,
						10,
					),
				),
			).toEqual(["r3"])
			expect(
				tenant
					.listRunIndex({ workspace_id: "ws_1" }, null, 10)
					.data.map((row) => [row.id, row.unpriced_requests]),
			).toEqual([
				["r3", 2],
				["r2", 0],
				["r1", 0],
				["r4", 0],
			])

			expect(
				tenant.groupRunIndex({ workspace_id: "ws_1", finished_after_ms: start }, "agent"),
			).toEqual([
				{
					key: "agnt_a",
					runs: 2,
					completed: 1,
					failed: 1,
					cost_micro_usd: 20,
					unpriced_requests: 2,
					p50_duration_ms: 5000,
					p90_duration_ms: 5000,
					p90_first_token_ms: 900,
				},
				{
					key: "agnt_b",
					runs: 1,
					completed: 1,
					failed: 0,
					cost_micro_usd: 10,
					unpriced_requests: 0,
					p50_duration_ms: 3000,
					p90_duration_ms: 3000,
					p90_first_token_ms: 100,
				},
			])
			expect(
				tenant
					.groupRunIndex({ workspace_id: "ws_1" }, "day")
					.map((group) => [group.key, group.runs]),
			).toEqual([
				[String(start - (start % day)), 3],
				[String(day), 1],
			])

			tenant.pruneExpiredRetentionData(day + 5 + RUN_INDEX_RETENTION_MS + 1)
			expect(ids(tenant.listRunIndex({ workspace_id: "ws_1" }, null, 10))).toEqual([
				"r3",
				"r2",
				"r1",
			])
			for (let index = 0; index < 101; index++) {
				const actor = `person-${String(index).padStart(3, "0")}`
				run(actor, { actor, finished_at: start + index })
			}
			run("again", { actor: "person-100", finished_at: start + 500 })
			run("foreign", { actor: "person-100", workspace_id: "ws_2", finished_at: start + 600 })
			run("version", { agent_version: 2, finished_at: start + day, goal_results: { goal_0: true } })
			run("version", {
				agent_version: 2,
				finished_at: start + day,
				goal_results: { goal_0: false },
			})
			expect(tenant.goalRate("ws_2", "goal_0", null)).toBeNull()
			expect(tenant.goalRate("ws_1", "goal_0", null)).toEqual({
				data: [
					{ day: 401, agent_version: 2, runs: 1, hits: 1, rate: 1 },
					{ day: 400, agent_version: 1, runs: 2, hits: 1, rate: 0.5 },
				],
				more: false,
			})
			expect(tenant.goalRate("ws_1", "goal_0", { day: 401, version: 2 })?.data).toHaveLength(1)
			const people = tenant.listPeople("ws_1", null, 100)
			expect(people.data).toHaveLength(100)
			expect(people.next_page).toBe("person-099")
			expect(tenant.listPeople("ws_1", people.next_page, 100)).toEqual({
				data: [
					{ actor: "person-100", runs: 2, first_seen_at: start + 100, last_seen_at: start + 500 },
				],
				next_page: null,
			})
		} finally {
			close()
		}
	})
})
