import { expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

it("expires dashboard sessions at the boundary and bounds active sign-ins per key", () => {
	const { sql, close } = makeTestDoSql()
	try {
		let now = 10
		const store = makeTenantStore(sql, () => now)
		store.openDashboard("separate", "other", null, null, 200)
		for (let i = 0; i < 33; i++) {
			store.openDashboard(String(i), "key", null, null, 100)
			now++
		}
		expect(store.listDashboards("key")).toHaveLength(32)
		expect(store.getDashboard("0")).toBeNull()
		expect(store.getDashboard("1")).not.toBeNull()
		now = 100
		expect(store.getDashboard("1")).toBeNull()
		expect(store.listDashboards("key")).toEqual([])
		expect(store.getDashboard("separate")).not.toBeNull()
	} finally {
		close()
	}
})
