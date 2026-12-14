import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import * as Layer from "effect/Layer"
import type { DoSql, SqlBinding } from "../Sqlite/SqlStorage.ts"
import { RepoClient, makeRepoClientFromStores } from "./RepoClient.ts"
import { makeRepoStore, putStreamBuffered } from "./RepoStore.ts"
import type { RepoR2Port, RepoStore } from "./RepoStore.ts"

const makeNodeMemoryDoSql = () => {
	const db = new DatabaseSync(":memory:")
	const sql: DoSql = {
		exec: (query, ...bindings: ReadonlyArray<SqlBinding>) => {
			const statement = db.prepare(query)
			const values = bindings as ReadonlyArray<SQLInputValue>
			if (statement.columns().length > 0) {
				return statement.all(...values)
			}
			statement.run(...values)
			return []
		},
		transaction: (run) => {
			db.exec("BEGIN")
			try {
				const result = run()
				db.exec("COMMIT")
				return result
			} catch (error) {
				db.exec("ROLLBACK")
				throw error
			}
		},
	}
	return { sql, db }
}

/** A `RepoR2Port` over a map of objects. */
export const makeMemoryR2 = (objects: Map<string, Uint8Array>): RepoR2Port => {
	const put: RepoR2Port["put"] = async (key, bytes) => {
		objects.set(key, Uint8Array.from(bytes))
	}
	return {
		put,
		putStream: putStreamBuffered(put),
		get: async (key) => {
			const existing = objects.get(key)
			return existing === undefined ? null : Uint8Array.from(existing)
		},
		deleteMany: async (keys) => {
			for (const key of keys) {
				objects.delete(key)
			}
		},
	}
}

/**
 * In-memory `RepoClient` backed by real `node:sqlite` `:memory:` databases (one per lineageId)
 * and a shared in-memory `RepoR2Port` map, executing the exact same `REPO_MIGRATIONS` and
 * `makeRepoStore` SQL as `RepoLineageDO` in workerd.
 */
export const makeRepoClientMemory = (now: () => number = Date.now) => {
	const stores = new Map<string, { readonly store: RepoStore; readonly db: DatabaseSync }>()
	const r2Objects = new Map<string, Uint8Array>()

	const r2 = makeMemoryR2(r2Objects)

	const entryFor = (lineageId: string) => {
		let entry = stores.get(lineageId)
		if (entry === undefined) {
			const { sql, db } = makeNodeMemoryDoSql()
			entry = { store: makeRepoStore(sql, r2, { now }), db }
			stores.set(lineageId, entry)
		}
		return entry
	}

	const service = makeRepoClientFromStores((lineageId) => entryFor(lineageId).store)

	return {
		service,
		layer: Layer.succeed(RepoClient, service),
		r2Objects,
		storeFor: (lineageId: string): RepoStore => entryFor(lineageId).store,
		dbFor: (lineageId: string): DatabaseSync => entryFor(lineageId).db,
		close: () => {
			for (const entry of stores.values()) {
				entry.db.close()
			}
			stores.clear()
		},
	}
}
