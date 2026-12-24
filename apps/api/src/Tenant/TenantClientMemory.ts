import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { DatabaseSync } from "node:sqlite"
import * as Layer from "effect/Layer"
import { makeNodeDoSql } from "../Sqlite/NodeSqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"
import { TenantClient, makeTenantClientFromStores } from "./TenantClient.ts"
import { makeTenantStore, runTenantAlarmJobs } from "./TenantStore.ts"
import type { TenantStore } from "./TenantStore.ts"

const makeNodeMemoryDoSql = () => {
	const db = new DatabaseSync(":memory:")
	return { sql: makeNodeDoSql(db), db }
}

/**
 * In-memory `TenantClient` backed by real `node:sqlite` `:memory:` databases (one per tenantId),
 * executing the exact same `TENANT_MIGRATIONS` and `makeTenantStore` SQL as `TenantDO` in workerd.
 */
export const makeTenantClientMemory = (now: () => number = Date.now) => {
	const stores = new Map<
		string,
		{ readonly store: TenantStore; readonly db: DatabaseSync; readonly sql: DoSql }
	>()

	const entryFor = (tenantId: string) => {
		let entry = stores.get(tenantId)
		if (entry === undefined) {
			const { sql, db } = makeNodeMemoryDoSql()
			entry = { store: makeTenantStore(sql, now), db, sql }
			stores.set(tenantId, entry)
		}
		return entry
	}

	const service = makeTenantClientFromStores((tenantId) => entryFor(tenantId).store)

	return {
		service,
		layer: Layer.succeed(TenantClient, service),
		storeFor: (tenantId: string): TenantStore => entryFor(tenantId).store,
		runAlarms: async (
			tenantId: string,
			at: number,
			options: Parameters<typeof runTenantAlarmJobs>[3],
		) => {
			const { sql } = entryFor(tenantId)
			const alarms = makeAlarmJobs(sql, { setAlarm: () => undefined })
			await runTenantAlarmJobs(
				makeTenantStore(sql, () => at),
				alarms,
				at,
				options,
			)
			return alarms.list()
		},
		dbFor: (tenantId: string): DatabaseSync => entryFor(tenantId).db,
		close: () => {
			for (const entry of stores.values()) {
				entry.db.close()
			}
			stores.clear()
		},
	}
}
