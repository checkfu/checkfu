import { dashboardSessionData } from "../src/Http/DashboardSessionData.ts"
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

it("binds a single-use code to its proof and stops the whole grant on refresh replay", () => {
	const { sql, close } = makeTestDoSql()
	try {
		let now = 10
		const store = makeTenantStore(sql, () => now)
		store.openDashboard("member", "key", "ws", "alice", 4_000_000)
		const grant = store.oauthGrant
		const issue = {
			type: "issue",
			session: "member",
			hash: "code",
			binding: "client",
			proof: "pkce",
		} as const
		const exchange = {
			type: "exchange",
			hash: "code",
			binding: "client",
			proof: "pkce",
			access: "access",
			refresh: "refresh",
		} as const
		expect(grant(issue)).toBe("member")
		expect(grant({ ...exchange, proof: "wrong" })).toBeNull()
		expect(grant({ ...exchange, binding: "wrong" })).toBeNull()
		expect(grant(exchange)).toBe("member")
		const read = (hash: string) => grant({ type: "resolve", hash })
		expect(read("code")).toBeNull()
		expect(read("refresh")).toBeNull()
		expect(read("access")).toBe("member")
		now += 300_000
		expect(read("access")).toBeNull()
		const stands = (hash: string) => grant({ type: "standing", hash })
		expect(stands("access")).toBe("member")
		const rotate = { ...exchange, hash: "refresh", proof: null, access: "new", refresh: "next" }
		expect(grant(rotate)).toBe("member")
		expect(read("new")).toBe("member")
		expect(stands("access")).toBe("member")
		expect(grant(rotate)).toBeNull()
		expect(stands("access")).toBeNull()
		expect(read("new")).toBeNull()
		expect(grant({ ...rotate, hash: "next" })).toBeNull()
	} finally {
		close()
	}
})

it("copies Dashboard session data before releasing the directory result", () => {
	const record = { id: "test", principal: "root", member: null, workspace: null, expires_at: 2 }
	const owned = Object.assign(record, {
		[Symbol.dispose]() {
			record.id = "released"
		},
	})
	expect(dashboardSessionData(owned).id).toBe("test")
	expect(record.id).toBe("released")
	const row = { id: "test", created_at: 1, expires_at: 2 }
	const sessions = Object.assign([row], {
		[Symbol.dispose]() {
			row.id = "released"
		},
	})
	expect(dashboardSessionData(sessions)[0]?.id).toBe("test")
	expect(row.id).toBe("released")
})
