import { expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
it("rolls back redemption on a key conflict and refuses a token at expiry", () => {
	const { sql, close } = makeTestDoSql()
	try {
		let now = 1000
		const store = makeTenantStore(sql, () => now)
		store.ensureDefaultWorkspace()
		const workspace = "ws_default"
		const invite = { id: "invite", identifier: "one", display_name: "One", role: "admin" as const }
		const key = { id: "existing", hint: "hint", secret_hash: "hash" }
		store.createNamedApiKey({ ...key, name: "other", workspace_id: workspace })
		store.createInvite(workspace, invite, "digest", "root")
		expect(() => store.acceptInvite("digest", "member", key)).toThrow()
		expect(store.membership(workspace)).toMatchObject({ members: [], revision: 0 })
		expect(store.listInvites(workspace)).toHaveLength(1)
		now += 86_400_000
		expect(
			store.acceptInvite("digest", "member", { ...key, id: "another", secret_hash: "other" }),
		).toBeNull()
		expect(store.listInvites(workspace)).toEqual([])
		expect(store.membership(workspace)).toMatchObject({ members: [], revision: 0 })
	} finally {
		close()
	}
})
