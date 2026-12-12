import { DatabaseSync } from "node:sqlite"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"
import { AutomationClient, makeAutomationClientFromStores } from "./AutomationClient.ts"
import { makeAutomationRunStore, makeAutomationStore } from "./AutomationStore.ts"
import type { AutomationRunStore, AutomationStore } from "./AutomationStore.ts"

const wrapNodeSqlite = (db: DatabaseSync): DoSql => ({
	exec: (query: string, ...bindings: ReadonlyArray<SqlBinding>): Iterable<SqlRow> => {
		const stmt = db.prepare(query)
		if (stmt.columns().length > 0) {
			return stmt.all(...bindings) as ReadonlyArray<SqlRow>
		}
		stmt.run(...bindings)
		return []
	},
	transaction: <A>(fn: () => A): A => {
		db.exec("BEGIN IMMEDIATE")
		try {
			const out = fn()
			db.exec("COMMIT")
			return out
		} catch (error) {
			db.exec("ROLLBACK")
			throw error
		}
	},
})

export const makeAutomationClientMemory = (now?: () => number) => {
	const dbs = new Map<string, DatabaseSync>()
	const automationStores = new Map<string, AutomationStore>()
	const runStores = new Map<string, AutomationRunStore>()
	let clockNow: () => number = now ?? Date.now
	const readNow = () => clockNow()
	const runSync = <A>(fn: () => A): Effect.Effect<A> =>
		now !== undefined
			? Effect.sync(fn)
			: Effect.flatMap(Clock.currentTimeMillis, (ms) => {
					clockNow = () => ms
					return Effect.sync(fn)
				})

	const automationStoreFor = (automationId: string): AutomationStore => {
		let store = automationStores.get(automationId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			dbs.set(`auto:${automationId}`, db)
			store = makeAutomationStore(wrapNodeSqlite(db), readNow)
			automationStores.set(automationId, store)
		}
		return store
	}

	const runStoreFor = (runId: string): AutomationRunStore => {
		let store = runStores.get(runId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			dbs.set(`run:${runId}`, db)
			store = makeAutomationRunStore(wrapNodeSqlite(db), readNow)
			runStores.set(runId, store)
		}
		return store
	}

	const service = makeAutomationClientFromStores(automationStoreFor, runStoreFor, runSync)
	const layer = Layer.succeed(AutomationClient, service)

	const close = () => {
		for (const db of dbs.values()) {
			db.close()
		}
		dbs.clear()
		automationStores.clear()
		runStores.clear()
	}

	return {
		service,
		layer,
		automationStoreFor,
		runStoreFor,
		close,
	}
}
