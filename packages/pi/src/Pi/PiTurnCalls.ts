import { MAX_TOOL_CALLS_PER_TURN } from "../Protocol/SessionFields.ts"
import type { TurnCalls } from "../Protocol/ToolEventBounds.ts"
import * as Schema from "effect/Schema"
import type { SqlExecutor } from "./TurnFence.ts"

/** DDL statement creating the SQLite table recording admitted tool call task IDs per turn. */
export const TURN_CALLS_TABLE =
	"CREATE TABLE IF NOT EXISTS checkfu_turn_calls (turn INTEGER NOT NULL, task_id INTEGER NOT NULL, PRIMARY KEY (turn, task_id))"

const Counted = Schema.Struct({ calls: Schema.Int })
const Placed = Schema.Struct({ task_id: Schema.Int })
const decodeCounted = Schema.decodeUnknownSync(Counted)
const decodePlaced = Schema.decodeUnknownSync(Placed)

/** Creates a SQLite-backed `TurnCalls` factory enforcing `MAX_TOOL_CALLS_PER_TURN` per turn. */
export const turnCallLog = (
	sql: SqlExecutor,
): ((turn: number) => TurnCalls) & { readonly reset: () => void } => {
	let created = false
	const table = (): SqlExecutor => {
		if (!created) {
			sql.exec(TURN_CALLS_TABLE)
			created = true
		}
		return sql
	}
	const forTurn = (turn: number): TurnCalls => ({
		admit: (taskId) => {
			const placed = table().exec(
				"SELECT task_id FROM checkfu_turn_calls WHERE turn = ? AND task_id = ?",
				turn,
				taskId,
			)
			if ([...placed].length > 0) {
				return true
			}
			const [counted] = table().exec(
				"SELECT COUNT(*) AS calls FROM checkfu_turn_calls WHERE turn = ?",
				turn,
			)
			if (decodeCounted(counted).calls >= MAX_TOOL_CALLS_PER_TURN) {
				return false
			}
			table().exec(
				"INSERT OR IGNORE INTO checkfu_turn_calls (turn, task_id) VALUES (?, ?)",
				turn,
				taskId,
			)
			return true
		},
		admitted: () =>
			[
				...table().exec(
					"SELECT task_id FROM checkfu_turn_calls WHERE turn = ? ORDER BY task_id",
					turn,
				),
			].map((row) => decodePlaced(row).task_id),
	})
	return Object.assign(forTurn, {
		reset: () => {
			created = false
		},
	})
}
