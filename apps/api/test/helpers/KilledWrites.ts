import type { DatabaseSync } from "node:sqlite"
import { makeNodeDoSql } from "../../src/Sqlite/NodeSqlStorage.ts"
import type { DoSql } from "../../src/Sqlite/SqlStorage.ts"

/** Storage of an object that dies just before its `at`th write, counted from `arm`. A transaction is one write. */
export const killedAtWrite = (db: DatabaseSync, at: number) => {
	const inner = makeNodeDoSql(db)
	let armed = false
	let dead = false
	let writes = 0
	let inTransaction = false
	const step = (write: boolean) => {
		if (!dead && armed && write && !inTransaction) {
			writes += 1
			dead = writes === at
		}
		if (dead) {
			throw new Error("The object was killed")
		}
	}
	const sql: DoSql = {
		exec: (query, ...bindings) => {
			step(!/^\s*(?:SELECT|PRAGMA|CREATE)/iu.test(query))
			return inner.exec(query, ...bindings)
		},
		transaction: (run) => {
			step(true)
			return inner.transaction(() => {
				const nested = inTransaction
				inTransaction = true
				try {
					return run()
				} finally {
					inTransaction = nested
				}
			})
		},
	}
	return {
		sql,
		arm: () => {
			armed = true
		},
		writes: () => writes,
		/** Stops the count and says whether the object died. */
		disarm: () => {
			armed = false
			return dead
		},
	}
}
