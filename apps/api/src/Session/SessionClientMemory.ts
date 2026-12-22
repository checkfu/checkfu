import { DatabaseSync } from "node:sqlite"
import * as Layer from "effect/Layer"
import type { RepoClientService } from "../Repo/RepoClient.ts"
import type { DoSql, SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { AutomationClientService } from "../Workflow/AutomationClient.ts"
import { makeSessionObjectController } from "./Session.do.ts"
import type {
	SessionObjectController,
	SessionObjectControllerOptions,
	SessionTeardownService,
} from "./Session.do.ts"
import { SessionClient } from "./SessionClient.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SessionSpilloverR2Port, SessionStore } from "./SessionStore.ts"

const wrapNodeSqlite = (db: DatabaseSync): DoSql => ({
	exec: (query: string, ...bindings: ReadonlyArray<SqlBinding>): Iterable<SqlRow> => {
		const stmt = db.prepare(query)
		if (stmt.columns().length > 0) {
			return stmt.all(...bindings) as ReadonlyArray<SqlRow>
		}
		stmt.run(...bindings)
		return []
	},
	transaction: <A>(fn: () => A): A => {
		db.exec("BEGIN IMMEDIATE")
		try {
			const out = fn()
			db.exec("COMMIT")
			return out
		} catch (error) {
			db.exec("ROLLBACK")
			throw error
		}
	},
})

/** Optional collaborator services wired into in-memory `SessionDO` controllers for tests. */
export interface SessionClientMemoryOptions {
	readonly evalSettlement?: SessionObjectControllerOptions["evalSettlement"]
	readonly tenants?: TenantClientService
	readonly repos?: RepoClientService
	readonly teardown?: SessionTeardownService
	readonly automations?: AutomationClientService
	readonly admissionRunner?: SessionObjectControllerOptions["admissionRunner"]
}

/** Creates an in-memory SQLite-backed `SessionClient` layer, controllers, and store map for tests. */
export const makeSessionClientMemory = (
	now: () => number = Date.now,
	options?: SessionClientMemoryOptions,
) => {
	const dbs = new Map<string, DatabaseSync>()
	const controllers = new Map<string, SessionObjectController>()
	const scheduledAlarms = new Map<string, number>()
	const spilloverObjects = new Map<string, Uint8Array>()

	const spillover: SessionSpilloverR2Port = {
		put: async (key, bytes) => {
			spilloverObjects.set(key, new Uint8Array(bytes))
		},
		get: async (key) => {
			const found = spilloverObjects.get(key)
			return found === undefined ? null : new Uint8Array(found)
		},
		delete: async (key) => {
			spilloverObjects.delete(key)
		},
		list: async ({ prefix, cursor, limit }) => {
			const pageLimit = Math.max(1, limit ?? 1000)
			const matching = Array.from(spilloverObjects.keys())
				.filter((key) => key.startsWith(prefix) && (cursor === undefined || key > cursor))
				.toSorted()
			const keys = matching.slice(0, pageLimit)
			const truncated = matching.length > pageLimit
			const lastKey = keys.at(-1)
			return truncated && lastKey !== undefined
				? { keys, truncated: true, cursor: lastKey }
				: { keys, truncated: false }
		},
		deleteMany: async (keys) => {
			for (const key of keys) {
				spilloverObjects.delete(key)
			}
		},
	}

	const controllerFor = (sessionId: string): SessionObjectController => {
		let controller = controllers.get(sessionId)
		if (controller === undefined) {
			const db = dbs.get(sessionId) ?? new DatabaseSync(":memory:")
			dbs.set(sessionId, db)
			controller = makeSessionObjectController({
				sql: wrapNodeSqlite(db),
				alarmPlatform: {
					setAlarm: (atMs) => {
						scheduledAlarms.set(sessionId, atMs)
					},
					deleteAlarm: () => {
						scheduledAlarms.delete(sessionId)
					},
				},
				spillover,
				...(options?.evalSettlement === undefined
					? {}
					: { evalSettlement: options.evalSettlement }),
				now,
				...(options?.tenants === undefined ? {} : { tenants: options.tenants }),
				...(options?.repos === undefined ? {} : { repos: options.repos }),
				...(options?.teardown === undefined ? {} : { teardown: options.teardown }),
				...(options?.automations === undefined ? {} : { automations: options.automations }),
				...(options?.admissionRunner === undefined
					? {}
					: { admissionRunner: options.admissionRunner }),
			})
			controllers.set(sessionId, controller)
		}
		return controller
	}

	const storeFor = (sessionId: string): SessionStore => controllerFor(sessionId).store

	const dbFor = (sessionId: string): DatabaseSync => {
		controllerFor(sessionId)
		const db = dbs.get(sessionId)
		if (db === undefined) {
			throw new Error(`Missing SQLite database for session ${sessionId}`)
		}
		return db
	}

	const service: SessionClientService = {
		forSession: (sessionId) => controllerFor(sessionId),
	}
	const layer = Layer.succeed(SessionClient, service)

	const close = () => {
		for (const db of dbs.values()) {
			db.close()
		}
		dbs.clear()
		controllers.clear()
		scheduledAlarms.clear()
		spilloverObjects.clear()
	}

	return {
		service,
		layer,
		storeFor,
		dbFor,
		restart: (sessionId: string) => {
			controllers.delete(sessionId)
		},
		controllerFor,
		scheduledAlarms,
		spilloverObjects,
		close,
	}
}
