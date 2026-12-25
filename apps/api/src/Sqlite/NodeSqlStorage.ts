import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import type { DoSql, SqlBinding } from "./SqlStorage.ts"

/** Durable Object SQL over a `node:sqlite` database, for the in-memory clients and tests. */
export const makeNodeDoSql = (db: DatabaseSync): DoSql => ({
	exec: (query, ...bindings: ReadonlyArray<SqlBinding>) => {
		const statement = db.prepare(query)
		const values = bindings as ReadonlyArray<SQLInputValue>
		if (statement.columns().length > 0) {
			return statement.all(...values)
		}
		statement.run(...values)
		return []
	},
	// As a Durable Object's transactionSync: one savepoint name nests, since SQLite takes the newest.
	transaction: (run) => {
		db.exec("SAVEPOINT do_transaction")
		try {
			const result = run()
			db.exec("RELEASE do_transaction")
			return result
		} catch (error) {
			db.exec("ROLLBACK TO do_transaction")
			db.exec("RELEASE do_transaction")
			throw error
		}
	},
})
