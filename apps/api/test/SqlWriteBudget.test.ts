import { describe, expect, it } from "vitest"
import { makeSessionStore } from "../src/Session/SessionStore.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const SQL_WRITE_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i

const wrapWriteCountingSql = (inner: DoSql) => {
	const writes: Array<string> = []
	const sql: DoSql = {
		exec: (query, ...bindings) => {
			if (SQL_WRITE_RE.test(query)) {
				writes.push(query.trim())
			}
			return inner.exec(query, ...bindings)
		},
		transaction: (run) => inner.transaction(run),
	}
	return {
		sql,
		reset: () => {
			writes.length = 0
		},
		count: () => writes.length,
		writes: () => [...writes],
	}
}

const initTestSession = (sql: DoSql, now: () => number) => {
	const store = makeSessionStore(sql, { now })
	store.initSession({
		sessionId: "sess_budget",
		tenantId: "t_acme",
		agentId: "agnt_1",
		agentVersion: 1,
		environmentId: "env_1",
		harness: "pi",
		model: "test-provider/test-model",
	})
	return store
}

describe("SessionDO SQLite write budget", () => {
	it("stays within <= 16 SQLite writes for a plain turn lifecycle", async () => {
		const { sql: rawSql, close } = makeTestDoSql()
		const counter = wrapWriteCountingSql(rawSql)
		let clock = 10_000
		const nextTick = () => {
			clock += 10
			return clock
		}
		try {
			const store = initTestSession(counter.sql, nextTick)
			counter.reset()

			store.applyAction({ type: "enqueue_input", inputId: "inp_1" })
			store.applyAction({ type: "start_turn", runId: "run_plain_1" })
			await store.appendEvent({
				eventId: "evt_user_1",
				turn: 1,
				type: "user.message",
				payload: { text: "Summarize the changelog." },
			})
			store.applyAction({ type: "model_started" })
			await store.appendEvent({
				eventId: "evt_asst_1",
				turn: 1,
				type: "agent.message",
				payload: { text: "Here is the summary." },
			})
			await store.recordStep({
				runId: "run_plain_1",
				turn: 1,
				kind: "model_step",
				payload: { response: "Here is the summary." },
			})
			store.applyAction({ type: "model_settled", costMicroUsd: 120 })
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })

			expect(counter.count()).toBeGreaterThan(0)
			expect(counter.count()).toBeLessThanOrEqual(16)
		} finally {
			close()
		}
	})

	it("stays within <= 28 SQLite writes for a tool-call turn lifecycle", async () => {
		const { sql: rawSql, close } = makeTestDoSql()
		const counter = wrapWriteCountingSql(rawSql)
		let clock = 20_000
		const nextTick = () => {
			clock += 10
			return clock
		}
		try {
			const store = initTestSession(counter.sql, nextTick)
			counter.reset()

			store.applyAction({ type: "enqueue_input", inputId: "inp_tool_1" })
			store.applyAction({ type: "start_turn", runId: "run_tool_1" })
			await store.appendEvent({
				eventId: "evt_user_tool_1",
				turn: 1,
				type: "user.message",
				payload: { text: "Read package.json and report the name." },
			})
			store.applyAction({ type: "model_started" })
			await store.appendEvent({
				eventId: "evt_tool_use_1",
				turn: 1,
				type: "agent.tool_use",
				payload: { callId: "call_1", name: "read_file", input: { path: "package.json" } },
			})
			store.applyAction({ type: "model_settled", costMicroUsd: 150 })
			store.applyAction({
				type: "tool_started",
				callId: "call_1",
				toolName: "read_file",
				atMs: nextTick(),
			})
			store.applyAction({ type: "tool_finished", callId: "call_1" })
			await store.appendEvent({
				eventId: "evt_tool_result_1",
				turn: 1,
				type: "agent.tool_result",
				payload: { callId: "call_1", output: '{"name":"checkfu"}' },
			})
			await store.recordStep({
				runId: "run_tool_1",
				turn: 1,
				kind: "tool_step",
				payload: { callId: "call_1", toolName: "read_file" },
			})
			store.applyAction({ type: "model_started" })
			await store.appendEvent({
				eventId: "evt_asst_tool_1",
				turn: 1,
				type: "agent.message",
				payload: { text: "The package name is checkfu." },
			})
			await store.recordStep({
				runId: "run_tool_1",
				turn: 1,
				kind: "model_step",
				payload: { response: "The package name is checkfu." },
			})
			store.applyAction({ type: "model_settled", costMicroUsd: 110 })
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })

			expect(counter.count()).toBeGreaterThan(0)
			expect(counter.count()).toBeLessThanOrEqual(28)
		} finally {
			close()
		}
	})
})
