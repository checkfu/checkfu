import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { DurableObjectSqlLike, SqlRow } from "./SqlStorage.ts"

/** Environment variable pointing to a local loopback telemetry collector during `workerd` tests. */
export const TURN_TELEMETRY_URL_ENV = "CHECKFU_TURN_TELEMETRY_URL"

/** Durable Object names reported in SQLite row-budget telemetry. */
export type TelemetryObjectName =
	| "SessionDO"
	| "PiSession"
	| "TenantDO"
	| "AutomationDO"
	| "AutomationRunDO"

/** The client entry point identifies the role even when the same object serves both. */
export type TenantRpcRole = "directory" | "tenant"

interface TenantTiming {
	readonly role: TenantRpcRole
	readonly durationMs: number
}

/** Structured telemetry event posted to the local `workerd` test collector. */
export type TurnTelemetryEvent =
	| {
			readonly kind: "activation"
			readonly object: TelemetryObjectName
			readonly firstInIsolate: boolean
	  }
	| {
			readonly kind: "sql"
			readonly object: TelemetryObjectName
			readonly rowsRead: number
			readonly rowsWritten: number
			readonly statements: number
	  }
	| {
			readonly kind: "kv"
			readonly object: TelemetryObjectName
			readonly reads: number
			readonly writes: number
	  }
	| {
			readonly kind: "rpc"
			readonly from: string
			readonly to: string
			readonly method: string
			readonly tenant?: TenantTiming
	  }

/** Lightweight reporter active only when a local loopback collector URL is configured. */
export interface TurnTelemetryReporter {
	readonly activate?: (
		object: TelemetryObjectName,
		waitUntil?: (promise: Promise<unknown>) => void,
	) => void
	readonly recordSql: (
		object: TelemetryObjectName,
		rowsRead: number,
		rowsWritten: number,
		statements: number,
		waitUntil?: (promise: Promise<unknown>) => void,
	) => void
	readonly recordKv: (
		object: TelemetryObjectName,
		reads: number,
		writes: number,
		waitUntil?: (promise: Promise<unknown>) => void,
	) => void
	readonly recordRpc: (from: string, to: string, method: string, tenant?: TenantTiming) => void
}

const isLoopbackHttpUrl = (raw: string): boolean => {
	if (!URL.canParse(raw)) {
		return false
	}
	const parsed = new URL(raw)
	return (
		parsed.protocol === "http:" &&
		parsed.username === "" &&
		parsed.password === "" &&
		(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
	)
}

/** Resolve a loopback test collector URL from a read env value, or `undefined` in production. */
export const loopbackTestUrl = (
	read: Effect.Effect<Option.Option<string>, Config.ConfigError>,
): Effect.Effect<string | undefined> =>
	Effect.gen(function* () {
		const stage = yield* Config.option(Config.String("ALCHEMY_STAGE"))
		if (Option.getOrUndefined(stage) === "production") {
			return undefined
		}
		const value = Option.getOrUndefined(yield* read)
		return value !== undefined && isLoopbackHttpUrl(value) ? value : undefined
	}).pipe(Effect.orDie)

/** Resolve the loopback telemetry URL if explicitly configured outside production. */
export const readTurnTelemetryUrl: Effect.Effect<string | undefined> = loopbackTestUrl(
	Config.option(Config.String(TURN_TELEMETRY_URL_ENV)),
)

/** Worker `env` snippet forwarding `CHECKFU_TURN_TELEMETRY_URL` only when configured in dev/test. */
export const turnTelemetryWorkerEnv: Effect.Effect<Readonly<Record<string, string>>> = Effect.map(
	readTurnTelemetryUrl,
	(url): Readonly<Record<string, string>> =>
		url === undefined ? {} : { [TURN_TELEMETRY_URL_ENV]: url },
)

// A module instance approximates an isolate. Only the loopback collector receives this marker.
let observed = false

/** Create a microtask-batched loopback telemetry reporter, or `undefined` when disabled. */
export const makeTurnTelemetryReporter = (
	url: string | undefined,
): TurnTelemetryReporter | undefined => {
	if (url === undefined) {
		return undefined
	}
	const profiling = new URL(url).searchParams.get("profile") === "1"
	const pending: Array<TurnTelemetryEvent> = []
	let flushScheduled = false

	const flush = (waitUntil?: (promise: Promise<unknown>) => void) => {
		if (flushScheduled) {
			return
		}
		flushScheduled = true
		const send = Promise.resolve().then(async () => {
			flushScheduled = false
			if (pending.length === 0) {
				return
			}
			const batch = pending.splice(0, pending.length)
			try {
				await fetch(url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ events: batch }),
				})
			} catch {
				// Telemetry must never perturb runtime execution.
			}
		})
		if (waitUntil !== undefined) {
			try {
				waitUntil(send)
			} catch {
				// Ignore if outside an active waitUntil context.
			}
		}
	}

	const enqueue = (event: TurnTelemetryEvent, waitUntil?: (promise: Promise<unknown>) => void) => {
		pending.push(event)
		flush(waitUntil)
	}

	return {
		activate: (object, waitUntil) => {
			if (!profiling) {
				return
			}
			enqueue({ kind: "activation", object, firstInIsolate: !observed }, waitUntil)
			observed = true
		},
		recordSql: (object, rowsRead, rowsWritten, statements, waitUntil) => {
			enqueue({ kind: "sql", object, rowsRead, rowsWritten, statements }, waitUntil)
		},
		recordKv: (object, reads, writes, waitUntil) => {
			enqueue({ kind: "kv", object, reads, writes }, waitUntil)
		},
		recordRpc: (from, to, method, tenant) => {
			enqueue({ kind: "rpc", from, to, method, ...(tenant === undefined ? {} : { tenant }) })
		},
	}
}

/** Read a configured loopback telemetry reporter, or `undefined` when inactive (zero overhead). */
export const readTurnTelemetryReporter: Effect.Effect<TurnTelemetryReporter | undefined> =
	Effect.map(readTurnTelemetryUrl, makeTurnTelemetryReporter)

interface RuntimeRowCountedIterable extends Iterable<SqlRow> {
	readonly rowsRead?: number
	readonly rowsWritten?: number
}

const isRowCounted = (value: Iterable<SqlRow>): value is RuntimeRowCountedIterable =>
	"rowsRead" in value || "rowsWritten" in value

const finiteCount = (value: number | undefined): number =>
	typeof value === "number" && Number.isFinite(value) ? value : 0

const wrapRowIterable = (
	cursor: Iterable<SqlRow>,
	objectName: TelemetryObjectName,
	reporter: TurnTelemetryReporter,
	waitUntil?: (promise: Promise<unknown>) => void,
): Iterable<SqlRow> => {
	let reportedRead = 0
	let reportedWritten = 0
	let reportedStatement = false

	const flushDelta = () => {
		const currentRead = isRowCounted(cursor) ? finiteCount(cursor.rowsRead) : 0
		const currentWritten = isRowCounted(cursor) ? finiteCount(cursor.rowsWritten) : 0
		const deltaRead = Math.max(0, currentRead - reportedRead)
		const deltaWritten = Math.max(0, currentWritten - reportedWritten)
		const statements = reportedStatement ? 0 : 1
		if (deltaRead > 0 || deltaWritten > 0 || statements > 0) {
			reportedRead = Math.max(reportedRead, currentRead)
			reportedWritten = Math.max(reportedWritten, currentWritten)
			reportedStatement = true
			reporter.recordSql(objectName, deltaRead, deltaWritten, statements, waitUntil)
		}
	}

	flushDelta()

	return {
		[Symbol.iterator]() {
			const inner = cursor[Symbol.iterator]()
			return {
				next() {
					const step = inner.next()
					flushDelta()
					return step
				},
				return(value?: unknown) {
					flushDelta()
					return inner.return !== undefined
						? inner.return(value)
						: { done: true as const, value: undefined }
				},
			}
		},
	}
}

/**
 * Wrap a `DurableObjectSqlLike` storage handle so `storage.sql.exec` reports live runtime
 * `rowsRead` and `rowsWritten` deltas to `reporter`. Returns `storage` untouched when disabled.
 */
export const instrumentDurableObjectSql = (
	objectName: TelemetryObjectName,
	storage: DurableObjectSqlLike,
	reporter: TurnTelemetryReporter | undefined,
	waitUntil?: (promise: Promise<unknown>) => void,
): DurableObjectSqlLike => {
	if (reporter === undefined || storage?.sql === undefined) {
		return storage
	}
	reporter.activate?.(objectName, waitUntil)
	return {
		sql: {
			get databaseSize() {
				return storage.sql.databaseSize
			},
			exec: (query, ...bindings) =>
				wrapRowIterable(storage.sql.exec(query, ...bindings), objectName, reporter, waitUntil),
		},
		transactionSync: (run) => storage.transactionSync(run),
	}
}

type RawDurableObjectState = Effect.Success<typeof Cloudflare.DurableObjectState>["raw"]
type RawDurableObjectStorage = RawDurableObjectState["storage"]
type RawSqlStorage = RawDurableObjectStorage["sql"]
type RawSyncKvStorage = RawDurableObjectStorage["kv"]
type RawSqlValue =
	ReturnType<RawSqlStorage["exec"]> extends Iterable<Record<string, infer V>> ? V : never

/**
 * Wrap a Cloudflare `DurableObjectState` (used by `PiSession`) so every `storage.sql.exec`
 * cursor reports exact runtime `rowsRead` and `rowsWritten` and `storage.kv` reports read/write
 * counts. Returns `state` untouched when `reporter` is `undefined`.
 */
export const instrumentPiDurableObjectState = (
	objectName: TelemetryObjectName,
	state: RawDurableObjectState,
	reporter: TurnTelemetryReporter | undefined,
): RawDurableObjectState => {
	if (reporter === undefined || state?.storage?.sql === undefined) {
		return state
	}
	const waitUntil = (promise: Promise<unknown>) => {
		state.waitUntil(promise)
	}
	reporter.activate?.(objectName, waitUntil)
	const innerSql = state.storage.sql
	const wrappedSql: RawSqlStorage = {
		exec<T extends Record<string, RawSqlValue>>(query: string, ...bindings: Array<unknown>) {
			const cursor = innerSql.exec<T>(query, ...bindings)
			let reportedRead = 0
			let reportedWritten = 0
			let reportedStatement = false

			const flushDelta = () => {
				const currentRead = finiteCount(cursor.rowsRead)
				const currentWritten = finiteCount(cursor.rowsWritten)
				const deltaRead = Math.max(0, currentRead - reportedRead)
				const deltaWritten = Math.max(0, currentWritten - reportedWritten)
				const statements = reportedStatement ? 0 : 1
				if (deltaRead > 0 || deltaWritten > 0 || statements > 0) {
					reportedRead = Math.max(reportedRead, currentRead)
					reportedWritten = Math.max(reportedWritten, currentWritten)
					reportedStatement = true
					reporter.recordSql(objectName, deltaRead, deltaWritten, statements, waitUntil)
				}
			}

			flushDelta()

			const wrapped: typeof cursor = {
				get columnNames() {
					return cursor.columnNames
				},
				get rowsRead() {
					return cursor.rowsRead
				},
				get rowsWritten() {
					return cursor.rowsWritten
				},
				next: () => {
					const res = cursor.next()
					flushDelta()
					return res
				},
				toArray: () => {
					const res = cursor.toArray()
					flushDelta()
					return res
				},
				one: () => {
					const res = cursor.one()
					flushDelta()
					return res
				},
				close: () => {
					cursor.close()
					flushDelta()
				},
				raw<U extends Array<RawSqlValue>>() {
					const inner = cursor.raw<U>()
					const rawIter: typeof inner = {
						next: () => {
							const res = inner.next()
							flushDelta()
							return res
						},
						[Symbol.iterator]() {
							return rawIter
						},
					}
					return rawIter
				},
				[Symbol.iterator]() {
					return wrapped
				},
			}

			return wrapped
		},
		get databaseSize() {
			return innerSql.databaseSize
		},
		Cursor: innerSql.Cursor,
		Statement: innerSql.Statement,
	}

	const innerKv = state.storage.kv
	const wrappedKv: RawSyncKvStorage = {
		get: <T = unknown>(key: string) => {
			reporter.recordKv(objectName, 1, 0, waitUntil)
			return innerKv.get<T>(key)
		},
		put: <T = unknown>(key: string, value: T) => {
			reporter.recordKv(objectName, 0, 1, waitUntil)
			innerKv.put(key, value)
		},
		delete: (key: string) => {
			reporter.recordKv(objectName, 0, 1, waitUntil)
			return innerKv.delete(key)
		},
		list: <T = unknown>(options?: Parameters<RawSyncKvStorage["list"]>[0]) => {
			reporter.recordKv(objectName, 1, 0, waitUntil)
			return innerKv.list<T>(options)
		},
	}

	const innerStorage = state.storage
	const wrappedStorage: RawDurableObjectStorage = {
		get: innerStorage.get.bind(innerStorage),
		put: innerStorage.put.bind(innerStorage),
		delete: innerStorage.delete.bind(innerStorage),
		deleteAll: innerStorage.deleteAll.bind(innerStorage),
		list: innerStorage.list.bind(innerStorage),
		transaction: innerStorage.transaction.bind(innerStorage),
		transactionSync: innerStorage.transactionSync.bind(innerStorage),
		getAlarm: innerStorage.getAlarm.bind(innerStorage),
		setAlarm: innerStorage.setAlarm.bind(innerStorage),
		deleteAlarm: innerStorage.deleteAlarm.bind(innerStorage),
		sync: innerStorage.sync.bind(innerStorage),
		getCurrentBookmark: innerStorage.getCurrentBookmark.bind(innerStorage),
		getBookmarkForTime: innerStorage.getBookmarkForTime.bind(innerStorage),
		onNextSessionRestoreBookmark: innerStorage.onNextSessionRestoreBookmark.bind(innerStorage),
		sql: wrappedSql,
		kv: wrappedKv,
	}

	return {
		id: state.id,
		storage: wrappedStorage,
		props: state.props,
		exports: state.exports,
		facets: state.facets,
		waitUntil: state.waitUntil.bind(state),
		blockConcurrencyWhile: state.blockConcurrencyWhile.bind(state),
		acceptWebSocket: state.acceptWebSocket.bind(state),
		getWebSockets: state.getWebSockets.bind(state),
		setWebSocketAutoResponse: state.setWebSocketAutoResponse.bind(state),
		getWebSocketAutoResponse: state.getWebSocketAutoResponse.bind(state),
		getWebSocketAutoResponseTimestamp: state.getWebSocketAutoResponseTimestamp.bind(state),
		setHibernatableWebSocketEventTimeout: state.setHibernatableWebSocketEventTimeout.bind(state),
		getHibernatableWebSocketEventTimeout: state.getHibernatableWebSocketEventTimeout.bind(state),
		getTags: state.getTags.bind(state),
		abort: state.abort.bind(state),
	}
}

/** Optional caller identity attached to RPC telemetry edges when shared clients run inside a DO. */
export const TurnTelemetryCaller = Context.Reference<string | undefined>(
	"@checkfu/api/Sqlite/TurnTelemetryCaller",
	{ defaultValue: () => undefined },
)

/** Record an object-to-object RPC invocation around an Effect when telemetry is active. */
export const traceRpcEffect = <A, E, R>(
	reporter: TurnTelemetryReporter | undefined,
	from: string,
	to: string,
	method: string,
	effect: Effect.Effect<A, E, R>,
	role?: TenantRpcRole,
): Effect.Effect<A, E, R> =>
	reporter === undefined
		? effect
		: Effect.flatMap(TurnTelemetryCaller, (caller) => {
				if (role !== undefined) {
					return Effect.flatMap(Clock.currentTimeMillis, (start) =>
						effect.pipe(
							Effect.onExit(() =>
								Effect.map(Clock.currentTimeMillis, (finish) =>
									reporter.recordRpc(caller ?? from, to, method, {
										role,
										durationMs: Math.max(0, finish - start),
									}),
								),
							),
						),
					)
				}
				reporter.recordRpc(caller ?? from, to, method)
				return effect
			})
