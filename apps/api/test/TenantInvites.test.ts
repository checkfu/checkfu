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

it("archives only the keys of a member who is removed or left out of a sync", () => {
	const { sql, close } = makeTestDoSql()
	try {
		let now = 1000
		const store = makeTenantStore(sql, () => now)
		store.ensureDefaultWorkspace()
		const workspace = "ws_default"
		for (const id of ["one", "two", "three"]) {
			const member = { id, identifier: id, display_name: id, role: "admin" as const }
			store.changeMembership(workspace, { type: "create", member })
			const key = { id: `key-${id}`, name: id, hint: "hint", secret_hash: id }
			store.createNamedApiKey({ ...key, workspace_id: workspace, member_id: id })
		}
		const service = { id: "service", name: "CI", hint: "hint", secret_hash: "service" }
		store.createNamedApiKey({ ...service, workspace_id: workspace, created_by_member: "one" })
		const active = () =>
			store
				.listNamedApiKeys()
				.data.map(({ id }) => id)
				.toSorted()

		now = 2000
		store.changeMembership(workspace, { type: "delete", id: "one" })
		expect(active()).toEqual(["key-three", "key-two", "service"])
		now = 3000
		expect(store.changeMembership(workspace, { type: "delete", id: "one" })).toBe("missing")
		expect(store.getNamedApiKey("key-one")).toMatchObject({
			status: "archived",
			archived_at: 2000,
		})
		store.changeMembership(workspace, {
			type: "sync",
			revision: 4,
			watermark: 1,
			members: [{ id: "new", identifier: "two", display_name: "two", role: "admin" }],
		})
		expect(active()).toEqual(["key-two", "service"])
	} finally {
		close()
	}
})
