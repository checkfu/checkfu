import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import type { WorkerObjectState } from "../../src/Protocol/Cloudflare.ts"

export const bindSqliteValue = (value: unknown): SQLInputValue => {
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
	}
	if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
		return new Uint8Array(value as ArrayBuffer)
	}
	return value as SQLInputValue
}

const makeCursor = <T extends Record<string, unknown>>(rows: ReadonlyArray<T>) => {
	const values = rows[Symbol.iterator]()
	const cursor = {
		columnNames: Object.keys(rows[0] ?? {}),
		rowsRead: rows.length,
		rowsWritten: 0,
		next: () => values.next(),
		toArray: () => [...values],
		one: () => {
			const { done, value } = values.next()
			if (done === true) {
				throw new Error("Expected one SQLite row")
			}
			return value
		},
		raw: () => [...values].map((row) => Object.values(row))[Symbol.iterator](),
		[Symbol.iterator]: () => cursor,
	}
	return cursor
}

const withPrefix = (entries: ReadonlyMap<string, unknown>, prefix = "") =>
	[...entries].flatMap(([key, value]) =>
		key.startsWith(prefix) ? [[key, structuredClone(value)] as const] : [],
	)

/** An in-memory database that refuses the patterns and the number of bound values a Durable Object refuses. */
export const openObjectDatabase = () => {
	const db = new DatabaseSync(":memory:")
	if ("limits" in db) {
		db.limits.likePatternLength = 50
		db.limits.variableNumber = 100
	}
	return db
}

/** A Durable Object's state over an in-memory SQLite database, with what a test reads back from it. */
export const makeTestObjectState = (
	name: string,
	initialKv: ReadonlyArray<readonly [string, unknown]> = [],
) => {
	const db = openObjectDatabase()
	const kvStore = new Map(initialKv.map(([key, value]) => [key, structuredClone(value)]))
	const asyncStore = new Map<string, unknown>()
	const kvGets = new Map<string, number>()
	const sqlQueries: Array<string> = []
	let alarm: number | null = null
	let depth = 0
	let deleteAlarmCalls = 0
	let deleteAllCalls = 0

	const begin = () => {
		const savepoint = `sp_${depth}`
		depth += 1
		const [open, commit, rollback] =
			depth === 1
				? ["BEGIN", "COMMIT", "ROLLBACK"]
				: [`SAVEPOINT ${savepoint}`, `RELEASE ${savepoint}`, `ROLLBACK TO ${savepoint}`]
		db.exec(open)
		const end = (sql: string) => () => {
			depth -= 1
			db.exec(sql)
		}
		return { commit: end(commit), rollback: end(rollback) }
	}

	const storage = {
		sql: {
			databaseSize: 0,
			exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
				const sql = query.trim()
				sqlQueries.push(sql)
				if (bindings.length === 0 && sql.includes(";")) {
					db.exec(sql)
					return makeCursor([])
				}
				const statement = db.prepare(sql)
				const values = bindings.map(bindSqliteValue)
				if (statement.columns().length > 0) {
					return makeCursor(statement.all(...values))
				}
				statement.run(...values)
				return makeCursor([])
			},
		},
		kv: {
			get: (key: string) => {
				kvGets.set(key, (kvGets.get(key) ?? 0) + 1)
				return structuredClone(kvStore.get(key))
			},
			put: (key: string, value: unknown) => {
				kvStore.set(key, structuredClone(value))
			},
			delete: (key: string) => kvStore.delete(key),
			list: (options?: { readonly prefix?: string }) =>
				withPrefix(kvStore, options?.prefix)[Symbol.iterator](),
		},
		get: async (key: string) => structuredClone(asyncStore.get(key)),
		put: async (key: string, value: unknown) => {
			asyncStore.set(key, structuredClone(value))
		},
		delete: async (key: string) => asyncStore.delete(key),
		list: async (options?: { readonly prefix?: string }) =>
			new Map(withPrefix(asyncStore, options?.prefix)),
		deleteAll: async () => {
			deleteAllCalls += 1
			kvStore.clear()
			asyncStore.clear()
			alarm = null
			for (const table of db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
				.all()) {
				db.exec(`DROP TABLE IF EXISTS "${String(table["name"]).replaceAll('"', '""')}"`)
			}
		},
		transaction: async <T>(closure: () => Promise<T>) => {
			const { commit, rollback } = begin()
			try {
				const result = await closure()
				commit()
				return result
			} catch (error) {
				rollback()
				throw error
			}
		},
		transactionSync: <T>(closure: () => T) => {
			const { commit, rollback } = begin()
			try {
				const result = closure()
				commit()
				return result
			} catch (error) {
				rollback()
				throw error
			}
		},
		getAlarm: async () => alarm,
		setAlarm: async (at: number | Date) => {
			alarm = Number(at)
		},
		deleteAlarm: async () => {
			deleteAlarmCalls += 1
			alarm = null
		},
		sync: async () => undefined,
	}

	return {
		state: {
			id: { name },
			storage,
			waitUntil: (promise: Promise<unknown>) => {
				void promise.catch(() => undefined)
			},
			blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
			abort: (reason?: string) => {
				throw new Error(reason ?? "Durable Object aborted")
			},
		} as unknown as WorkerObjectState,
		kvStore,
		getsFor: (key: string) => kvGets.get(key) ?? 0,
		resetKvCounters: () => kvGets.clear(),
		asyncStore,
		sqlQueries,
		deleteAlarmCalls: () => deleteAlarmCalls,
		deleteAllCalls: () => deleteAllCalls,
		close: () => db.close(),
	}
}
