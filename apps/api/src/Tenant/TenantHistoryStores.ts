import { HistoryStoreConfig } from "@checkfu/sdk/HistoryStore"
import * as Schema from "effect/Schema"
import { rowString, sqlOne, sqlAll } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

const config = Schema.fromJsonString(HistoryStoreConfig)
const encode = Schema.encodeSync(config)
const decode = Schema.decodeUnknownSync(config)

/** One explicit grant per reader session. Resolve agent membership from settled runs on each access. */
export const makeTenantHistoryStores = (sql: DoSql) => ({
	writeHistoryStore: (workspace: string, reader: string, value: HistoryStoreConfig | null) => {
		if (value === null) {
			return (
				sqlOne(
					sql,
					"DELETE FROM history_stores WHERE workspace_id=? AND reader=? RETURNING reader",
					workspace,
					reader,
				) !== undefined
			)
		}
		sql.exec(
			"INSERT INTO history_stores (workspace_id,reader,config) VALUES (?,?,?) ON CONFLICT(workspace_id,reader) DO UPDATE SET config=excluded.config",
			workspace,
			reader,
			encode(value),
		)
		return true
	},
	getHistoryStore: (workspace: string, reader: string) => {
		const row = sqlOne(
			sql,
			"SELECT config FROM history_stores WHERE workspace_id=? AND reader=?",
			workspace,
			reader,
		)
		if (row === undefined) {
			return null
		}
		const store = decode(rowString(row, "config"))
		const sessions = store.members.filter((m) => m.type === "session").map((m) => m.id)
		const agents = store.members.filter((m) => m.type === "agent").map((m) => m.id)
		const ids = sqlAll(
			sql,
			`SELECT session_id FROM runs_index
WHERE workspace_id=? AND actor=? AND session_id<>?
AND (session_id IN (SELECT value FROM json_each(?)) OR agent_id IN (SELECT value FROM json_each(?)))
GROUP BY session_id ORDER BY MAX(finished_at) DESC, session_id LIMIT 51`,
			workspace,
			store.actor,
			reader,
			JSON.stringify(sessions),
			JSON.stringify(agents),
		).map((r) => rowString(r, "session_id"))
		const selected = ids.slice(0, 50)
		return {
			store,
			ids: selected,
			more: ids.length > 50,
			skipped: sessions.filter((id) => !selected.includes(id)),
		}
	},
})
