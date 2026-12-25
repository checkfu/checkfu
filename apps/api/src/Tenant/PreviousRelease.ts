import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { rowString, sqlAll } from "../Sqlite/SqlStorage.ts"
import {
	APPLIES_TO_SCOPE,
	computeBudgetPeriodKey,
	decodeWindowKind,
} from "./TenantControlPlaneStore.ts"
import { decodeMemoryRow } from "./TenantResourceStore.ts"

/**
 * Calls that only an API Worker of v0.0.9 still makes, for a rollout or a rollback that leaves it
 * behind this object. Its deletion of a workspace calls two more, left out on purpose: that walk
 * skips what this release erases, so it waits for this release instead of finishing early.
 * Delete this file once v0.0.9 is no longer a version to go back to.
 */
export const previousReleaseCalls = (database: () => DoSql) => ({
	/** This release's alarm deletes expired files, so none is left for the caller to delete. */
	listExpiredFiles: () => Effect.succeed([]),
	listMemoriesV2: (options: {
		readonly memory_store_id: string
		readonly after_path?: string
		readonly limit?: number
	}) =>
		Effect.sync(() => {
			const sql = database()
			const limit = Math.max(1, Math.min(options.limit ?? 100, 1000))
			const rows = sqlAll(
				sql,
				"SELECT * FROM memories_v2 WHERE memory_store_id = ? AND status = 'present' AND path > ? ORDER BY path ASC LIMIT ?",
				options.memory_store_id,
				options.after_path ?? "",
				limit + 1,
			).map(decodeMemoryRow)
			const data = rows.slice(0, limit)
			return { data, next_after_path: rows.length > limit ? (data.at(-1)?.path ?? null) : null }
		}),
	markWorkspaceBudgetsUnpriced: (input: {
		readonly workspace_id: string
		readonly agent_id: string
		readonly session_id: string
	}) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => {
			const sql = database()
			for (const row of sqlAll(
				sql,
				`SELECT id, window_kind FROM workspace_budgets
				 WHERE workspace_id = ? AND status = 'active' AND action = 'block'
				   AND metric = 'total_spend_micro_usd' AND active_since <= ? ${APPLIES_TO_SCOPE}`,
				input.workspace_id,
				nowMs,
				input.agent_id,
				input.session_id,
			)) {
				sql.exec(
					"UPDATE workspace_budgets SET unpriced_period_key = ? WHERE id = ?",
					computeBudgetPeriodKey(decodeWindowKind(rowString(row, "window_kind")), nowMs),
					rowString(row, "id"),
				)
			}
		}),
})
