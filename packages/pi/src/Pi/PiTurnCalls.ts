import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/SessionFields.ts"
import type { TurnCalls } from "../Protocol/ToolEventBounds.ts"
import * as Schema from "effect/Schema"
import type { SqlExecutor } from "./TurnFence.ts"

/** DDL statement creating the SQLite table recording admitted tool call task IDs per turn. */
export const TURN_CALLS_TABLE =
	"CREATE TABLE IF NOT EXISTS checkfu_turn_calls (turn INTEGER NOT NULL, task_id INTEGER NOT NULL, PRIMARY KEY (turn, task_id))"

const Placed = Schema.Struct({ task_id: Schema.Int })
const decodePlaced = Schema.decodeUnknownSync(Placed)

/** Creates a SQLite-backed `TurnCalls` factory enforcing `MAX_TOOL_CALLS_PER_TURN` per turn. */
export const turnCallLog = (
	sql: SqlExecutor,
): ((turn: number) => TurnCalls) & { readonly reset: () => void } => {
	let created = false
	let activeTurn: number | undefined
	let activeIds: Set<number> | undefined
	let prunedBefore: number | undefined
	const table = (): SqlExecutor => {
		if (!created) {
			sql.exec(TURN_CALLS_TABLE)
			created = true
		}
		return sql
	}
	const loadTurn = (turn: number): Set<number> => {
		if (activeTurn === turn && activeIds !== undefined) {
			return activeIds
		}
		const ids = new Set<number>()
		for (const row of table().exec(
			"SELECT task_id FROM checkfu_turn_calls WHERE turn = ? ORDER BY task_id",
			turn,
		)) {
			ids.add(decodePlaced(row).task_id)
		}
		activeTurn = turn
		activeIds = ids
		return ids
	}
	const forTurn = (turn: number): TurnCalls => ({
		admit: (taskId) => {
			const ids = loadTurn(turn)
			if (turn > 1 && (prunedBefore === undefined || turn > prunedBefore)) {
				table().exec("DELETE FROM checkfu_turn_calls WHERE turn < ?", turn)
				prunedBefore = turn
			}
			if (ids.has(taskId)) {
				return true
			}
			if (ids.size >= MAX_TOOL_CALLS_PER_TURN) {
				return false
			}
			table().exec(
				"INSERT OR IGNORE INTO checkfu_turn_calls (turn, task_id) VALUES (?, ?)",
				turn,
				taskId,
			)
			ids.add(taskId)
			return true
		},
		admitted: () => [...loadTurn(turn)].toSorted((a, b) => a - b),
	})
	return Object.assign(forTurn, {
		reset: () => {
			created = false
			activeTurn = undefined
			activeIds = undefined
			prunedBefore = undefined
		},
	})
}
