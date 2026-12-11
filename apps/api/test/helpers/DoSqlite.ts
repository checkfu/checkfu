import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import type { DoSql, SqlBinding } from "../../src/Sqlite/SqlStorage.ts"

export const makeTestDoSql = (path = ":memory:") => {
	const db = new DatabaseSync(path)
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
	return {
		sql,
		db,
		close: () => db.close(),
	}
}
