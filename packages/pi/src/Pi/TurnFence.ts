/** Minimal synchronous SQLite execution interface accepting parameterized statements. */
export interface SqlExecutor {
	exec(query: string, ...bindings: ReadonlyArray<unknown>): Iterable<object>
}

/** DDL statement creating the SQLite table tracking cancelled operation IDs. */
export const CANCELLED_OPS_TABLE =
	"CREATE TABLE IF NOT EXISTS checkfu_cancelled_ops (operation_id TEXT PRIMARY KEY)"

const MAX_CACHED_OPERATIONS = 64

/** Durable SQLite-backed cancellation fence preventing cancelled operations from starting or resuming. */
export class SqliteTurnFence {
	readonly #sql: SqlExecutor
	#created = false
	readonly #cached = new Map<string, boolean>()

	constructor(sql: SqlExecutor) {
		this.#sql = sql
	}

	#table(): SqlExecutor {
		if (!this.#created) {
			this.#sql.exec(CANCELLED_OPS_TABLE)
			this.#created = true
		}
		return this.#sql
	}

	#remember(operationId: string, cancelled: boolean): void {
		this.#cached.delete(operationId)
		this.#cached.set(operationId, cancelled)
		if (this.#cached.size > MAX_CACHED_OPERATIONS) {
			const oldest = this.#cached.keys().next().value
			if (oldest !== undefined) {
				this.#cached.delete(oldest)
			}
		}
	}

	isCancelled(operationId: string): boolean {
		const hit = this.#cached.get(operationId)
		if (hit !== undefined) {
			this.#cached.delete(operationId)
			this.#cached.set(operationId, hit)
			return hit
		}
		const rows = [
			...this.#table().exec(
				"SELECT 1 FROM checkfu_cancelled_ops WHERE operation_id = ? LIMIT 1",
				operationId,
			),
		]
		const cancelled = rows.length > 0
		this.#remember(operationId, cancelled)
		return cancelled
	}

	markCancelled(operationId: string): void {
		this.#table().exec(
			"INSERT OR IGNORE INTO checkfu_cancelled_ops (operation_id) VALUES (?)",
			operationId,
		)
		this.#remember(operationId, true)
	}

	reset(): void {
		this.#created = false
		this.#cached.clear()
	}
}
