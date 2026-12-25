import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import { describe, expect, it } from "vitest"
import {
	queuedInputEventId,
	MAX_INLINE_TOOL_RESULT_BYTES,
	decodeSessionUsageSettlementOutboxPayload,
	makeSessionStore,
} from "../src/Session/SessionStore.ts"
import type { SubmitUserInputRequest } from "../src/Session/SessionStore.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const makeCountedDoSql = () => {
	const base = makeTestDoSql()
	let count = 0
	const sql: DoSql = {
		exec: (query, ...bindings) => {
			count += 1
			return base.sql.exec(query, ...bindings)
		},
		transaction: (run) => base.sql.transaction(run),
	}
	const measure = <T>(fn: () => T) => {
		const before = count
		return { value: fn(), statements: count - before }
	}
	const measureAsync = async <T>(fn: () => Promise<T>) => {
		const before = count
		return { value: await fn(), statements: count - before }
	}
	return { sql, db: base.db, close: base.close, measure, measureAsync }
}

const initInput = (sessionId: string) => ({
	sessionId,
	tenantId: "t_perf",
	agentId: "agnt_perf",
	agentVersion: 1,
	environmentId: "env_perf",
	harness: "pi",
	model: "provider/test-model",
})

describe("SessionDO SQLite hot-path statement efficiency", () => {
	it("runs <= 1 statement for inline appendEvent while keeping idempotency and R2 spillover", async () => {
		const { sql, close, measureAsync } = makeCountedDoSql()
		const r2 = new Map<string, Uint8Array>()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, {
				now: () => (clock += 1),
				spillover: {
					put: async (key, bytes) => void r2.set(key, bytes),
					get: async (key) => r2.get(key) ?? null,
				},
			})
			store.initSession(initInput("sess_evt"))
			const inline = await measureAsync(() =>
				store.appendEvent({ eventId: "evt_1", turn: 1, type: "agent.message", payload: { ok: 1 } }),
			)
			expect(inline.statements).toBeLessThanOrEqual(1)
			expect(inline.value).toMatchObject({ seq: 1, spilloverR2Key: null })
			expect(
				await store.appendEvent({
					eventId: "evt_1",
					turn: 1,
					type: "agent.message",
					payload: { ok: 2 },
				}),
			).toEqual(inline.value)

			const big = { output: "x".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 2048) }
			const spilled = await store.appendEvent({
				eventId: "evt_big",
				turn: 1,
				type: "agent.tool_result",
				payload: big,
			})
			expect(spilled.spilloverR2Key).toBe("session-spillover/t_perf/sess_evt/evt_big.json")
			expect(r2.has(spilled.spilloverR2Key!)).toBe(true)
			expect(
				await store.appendEvent({
					eventId: "evt_big",
					turn: 1,
					type: "agent.tool_result",
					payload: big,
				}),
			).toEqual(spilled)
		} finally {
			close()
		}
	})

	it("runs 1 statement for patchDetails and getSnapshot, preserves fields, and handles legacy DOs", () => {
		const { sql, db, close, measure } = makeCountedDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 2000 })
			store.initSession(initInput("sess_det"))
			expect(
				measure(() => store.patchDetails({ title: "Initial", metadata_json: '{"k":"v"}' }))
					.statements,
			).toBe(1)
			const updated = measure(() => store.patchDetails({ open_model_request_id: "req_open" }))
			expect(updated.statements).toBe(1)
			expect(updated.value).toMatchObject({
				title: "Initial",
				metadata_json: '{"k":"v"}',
				open_model_request_id: "req_open",
			})
			const cleared = measure(() => store.patchDetails({ open_model_request_id: null }))
			expect(cleared.statements).toBe(1)
			expect(cleared.value).toMatchObject({ title: "Initial", open_model_request_id: null })

			const snap = measure(() => store.getSnapshot())
			expect(snap.statements).toBe(1)
			expect(snap.value?.details).toEqual(cleared.value)

			// Simulate a legacy pre-existing DO missing its session_details row.
			db.exec("DELETE FROM session_details")
			const legacy = measure(() => store.patchDetails({ interrupted: true }))
			expect(legacy.statements).toBe(1)
			expect(legacy.value).toMatchObject({ interrupted: true, title: null, metadata_json: "{}" })
		} finally {
			close()
		}
	})

	it("minimizes statements for model requests, confirmations, and idempotency while preserving outbox", async () => {
		const { sql, close, measure } = makeCountedDoSql()
		let clock = 3000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 1) })
			store.initSession(initInput("sess_model"))
			await store.appendEvent({
				eventId: "evt_actor",
				turn: 1,
				type: "user.message",
				payload: { type: "user.message", actor: "alice", content: [] },
			})
			const req = {
				request_id: "req_1",
				turn: 1,
				provider: "provider",
				model: "provider/test-model",
			}
			const began = measure(() => store.beginModelRequest(req))
			expect(began.statements).toBe(1)
			expect(store.beginModelRequest({ ...req, model: "provider/other" })).toEqual(began.value)

			const settleInput = {
				request_id: "req_1",
				status: "settled" as const,
				input_tokens: 120,
				output_tokens: 45,
				total_tokens: 165,
				cost_micro_usd: 300,
				priced: true,
			}
			const settled = measure(() => store.settleModelRequest(settleInput))
			expect(settled.statements).toBeLessThanOrEqual(4)
			expect(store.countPendingOutbox()).toBe(1)
			store.settleModelRequest(settleInput)
			expect(store.countPendingOutbox()).toBe(1)

			store.beginModelRequest({ ...req, request_id: "req_unpriced" })
			store.settleModelRequest({
				...settleInput,
				request_id: "req_unpriced",
				cost_micro_usd: 0,
				priced: false,
			})
			const outbox: Array<ReturnType<typeof decodeSessionUsageSettlementOutboxPayload>> = []
			await store.flushTenantOutbox(async (item) => {
				if (item.kind === "usage_settlement") {
					outbox.push(decodeSessionUsageSettlementOutboxPayload(item.payloadJson))
				}
			}, clock + 10)
			expect(outbox).toMatchObject([
				{ requestId: "req_1", actor: "alice", costMicroUsd: 300, totalTokens: 165 },
				{ requestId: "req_unpriced", costMicroUsd: null, totalTokens: 165 },
			])
			expect(store.getUsageSummary()).toMatchObject({
				requests_started: 2,
				requests_settled: 2,
				unpriced_requests: 1,
				known_cost_micro_usd: 300,
			})

			expect(
				measure(() =>
					store.putToolConfirmation({
						id: "conf_1",
						turn: 1,
						tool_use_id: "tu_1",
						tool_name: "read_file",
						input_json: "{}",
						kind: "confirmation",
					}),
				).statements,
			).toBe(1)
			const resolved = measure(() =>
				store.resolveToolConfirmation({ id: "conf_1", status: "approved", approved: true }),
			)
			expect(resolved.statements).toBe(1)
			expect(resolved.value?.status).toBe("approved")
			expect(
				measure(() =>
					store.claimIdempotency({ key_hash: "k1", fingerprint: "fp1", result_json: "{}" }),
				),
			).toEqual({ value: { status: "claimed" }, statements: 1 })
			expect(
				measure(() =>
					store.claimIdempotency({ key_hash: "k1", fingerprint: "fp1", result_json: '{"ok":1}' }),
				),
			).toEqual({ value: { status: "reused", result_json: '{"ok":1}' }, statements: 1 })
		} finally {
			close()
		}
	})

	it("cuts full-turn SessionStore SQLite statements by >= 40% vs the 46-statement baseline", async () => {
		const { sql, close, measureAsync } = makeCountedDoSql()
		let clock = 4000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 1) })
			const turn = await measureAsync(async () => {
				store.initSession(initInput("sess_turn"))
				store.applyAction({ type: "start_turn", runId: "run_1" })
				store.patchDetails({ open_model_request_id: "req_t1", model_requests_started: 1 })
				store.beginModelRequest({
					request_id: "req_t1",
					turn: 1,
					provider: "provider",
					model: "provider/test-model",
				})
				for (let i = 0; i < 5; i += 1) {
					await store.appendEvent({
						eventId: `evt_${i}`,
						turn: 1,
						type: "agent.step",
						payload: { step: i },
					})
				}
				store.settleModelRequest({
					request_id: "req_t1",
					status: "settled",
					input_tokens: 100,
					output_tokens: 50,
					total_tokens: 150,
					cost_micro_usd: 200,
					priced: true,
				})
				store.patchDetails({ open_model_request_id: null })
				store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			})
			// Baseline prior to optimization is 46 statements; optimized path runs 22 (-52.2%).
			expect(turn.statements).toBeLessThanOrEqual(24)
		} finally {
			close()
		}
	})

	it("starts a turn as the sender's own exactly when no message waited before it", async () => {
		const { sql, close, measureAsync } = makeCountedDoSql()
		try {
			let store = makeSessionStore(sql, { now: () => 5000 })
			store.initSession(initInput("sess_opens"))
			const send = (inputId: string, more: Partial<SubmitUserInputRequest> = {}) =>
				store.submitUserInput({
					runId: `run_${inputId}`,
					inputId,
					text: inputId,
					images: [],
					maxPending: 5,
					eventPayload: { type: "user.message", content: [], actor: inputId },
					...more,
				})
			const from = (actor: string) => ({
				eventPayload: { type: "user.message", content: [], actor },
			})
			const end = () => store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			const opened = await measureAsync(() => send("alice"))
			expect(opened.value).toMatchObject({ status: "started", turn: 1, priorInputs: [] })
			expect(opened.statements).toBe(8)
			expect(store.getTurnActor(1)).toBe("alice")
			end()

			// Dropped, or taken back, and the object restarted since.
			await send("dropped", { awaitingAdmission: true })
			await store.appendEvent({
				eventId: queuedInputEventId(store.getMeta().sessionId, "dropped"),
				turn: 1,
				type: "session.status_queued",
				payload: {},
			})
			expect(store.dropLateInputs(5000 + ADMISSION_WAIT_MS)).toMatchObject({ turn: 1 })
			await send("taken_back", { awaitingAdmission: true })
			await store.cancelPendingInput("taken_back")
			store = makeSessionStore(sql, { now: () => 5000 })
			expect(await send("bob")).toMatchObject({ status: "started", turn: 4, priorInputs: [] })
			expect(store.getTurnActor(4)).toBe("bob")
			end()

			// Waiting across a restart.
			await send("carol", { awaitingAdmission: true })
			store = makeSessionStore(sql, { now: () => 5000 })
			expect(await send("dave", from("carol"))).toMatchObject({
				turn: 5,
				priorInputs: [{ event_id: "carol" }],
			})
			expect(store.getTurnActor(5)).toBe("carol")
			end()

			// Come due just before.
			store.scheduleUserMessage({
				inputId: "due",
				text: "due",
				images: [],
				eventPayload: { type: "user.message", content: [], actor: "due" },
				scheduledFor: 5000,
				maxScheduled: 5,
				atMs: 4000,
			})
			store.releaseScheduledInput("due", 5000)
			expect(await send("erin", from("due"))).toMatchObject({
				turn: 6,
				priorInputs: [{ event_id: "due" }],
			})
			expect(store.getTurnActor(6)).toBe("due")
			end()

			// Waiting without an event of its own, so it has no sender and its turn is nobody else's.
			await send("no_event", { awaitingAdmission: true, eventPayload: undefined })
			expect(await send("frank")).toMatchObject({ status: "queued", turn: 8, startsWaiting: true })
			expect(store.getTurnActor(7)).toBeNull()
			expect(store.getTurnActor(8)).toBe("frank")
		} finally {
			close()
		}
	})

	it("reads a fork's cut, and spilled and archived results, through indexes, not the whole log", async () => {
		const { sql, db, close } = makeCountedDoSql()
		const plans: Array<string> = []
		const store = makeSessionStore({
			...sql,
			exec: (query, ...bindings) => {
				if (/^(SELECT|WITH)/.test(query)) {
					for (const row of db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bindings)) {
						plans.push(String(row["detail"]))
					}
				}
				return sql.exec(query, ...bindings)
			},
		})
		const plansOf = <A>(run: () => A) => {
			plans.length = 0
			run()
			return plans.join("\n")
		}
		try {
			store.initSession(initInput("sess_plans"))
			await store.appendEvent({
				eventId: "evt_1",
				turn: 1,
				type: "user.message",
				payload: { content: [{ type: "text", text: "hello" }] },
			})
			expect(plansOf(() => store.exportForkSnapshot(1))).toContain("events_commit_idx")
			const search = plansOf(() => store.searchHistory({ terms: ["hello"] }))
			expect(search).toContain("events_spilled_idx")
			expect(search).toContain(
				[
					"SEARCH e USING INDEX events_turn_idx (turn>? AND turn<?)",
					"SCALAR SUBQUERY 1",
					"SEARCH session_meta USING INTEGER PRIMARY KEY (rowid=?)",
				].join("\n"),
			)
		} finally {
			close()
		}
	})

	it("stops reading a page of large events at its byte budget", async () => {
		const { sql, close } = makeCountedDoSql()
		let read = 0
		const counted = function* <A>(rows: Iterable<A>) {
			for (const row of rows) {
				read += 1
				yield row
			}
		}
		const store = makeSessionStore({
			...sql,
			exec: (query, ...bindings) => counted(sql.exec(query, ...bindings)),
		})
		try {
			store.initSession(initInput("sess_page"))
			for (let index = 0; index < 20; index += 1) {
				await store.appendEvent({
					eventId: `evt_${index}`,
					turn: 1,
					type: "agent.message",
					payload: { text: "x".repeat(1000) },
				})
			}
			read = 0
			const page = store.listEvents({ limit: 20, maxBytes: 2500 })
			expect(page.data.map((event) => event.seq)).toEqual([1, 2])
			expect(page).toMatchObject({ hasMore: true, nextAfterSeq: 2 })
			expect(read).toBe(3)
			const rest = store.listEvents({ limit: 18, afterSeq: 2 })
			expect(rest.data).toHaveLength(18)
			expect(rest).toMatchObject({ hasMore: false, nextAfterSeq: null })
		} finally {
			close()
		}
	})
})
