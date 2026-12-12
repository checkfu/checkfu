import { DatabaseSync } from "node:sqlite"
import * as Layer from "effect/Layer"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"
import { SessionClient, makeSessionClientFromStores } from "./SessionClient.ts"
import { makeSessionStore } from "./SessionStore.ts"
import type { SessionSpilloverR2Port, SessionStore } from "./SessionStore.ts"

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

/** Creates an in-memory SQLite-backed `SessionClient` layer and store map for tests. */
export const makeSessionClientMemory = (now: () => number = Date.now) => {
	const dbs = new Map<string, DatabaseSync>()
	const stores = new Map<string, SessionStore>()
	const spilloverObjects = new Map<string, Uint8Array>()

	const spillover: SessionSpilloverR2Port = {
		put: async (key, bytes) => {
			spilloverObjects.set(key, new Uint8Array(bytes))
		},
		get: async (key) => {
			const found = spilloverObjects.get(key)
			return found === undefined ? null : new Uint8Array(found)
		},
	}

	const storeFor = (sessionId: string): SessionStore => {
		let store = stores.get(sessionId)
		if (store === undefined) {
			const db = new DatabaseSync(":memory:")
			dbs.set(sessionId, db)
			store = makeSessionStore(wrapNodeSqlite(db), { spillover, now })
			stores.set(sessionId, store)
		}
		return store
	}

	const service = makeSessionClientFromStores(storeFor)
	const layer = Layer.succeed(SessionClient, service)

	const close = () => {
		for (const db of dbs.values()) {
			db.close()
		}
		dbs.clear()
		stores.clear()
		spilloverObjects.clear()
	}

	return {
		service,
		layer,
		storeFor,
		spilloverObjects,
		close,
	}
}
