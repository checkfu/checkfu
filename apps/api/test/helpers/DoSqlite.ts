import { DatabaseSync } from "node:sqlite"
import { makeNodeDoSql } from "../../src/Sqlite/NodeSqlStorage.ts"

export const makeTestDoSql = (path = ":memory:") => {
	const db = new DatabaseSync(path)
	return { sql: makeNodeDoSql(db), db, close: () => db.close() }
}
