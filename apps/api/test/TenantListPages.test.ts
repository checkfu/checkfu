import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const workspace_id = "ws_pages"
const vault_id = "vlt_pages"

let db: ReturnType<typeof makeTestDoSql>
let store: ReturnType<typeof makeTenantStore>

beforeEach(() => {
	db = makeTestDoSql()
	store = makeTenantStore(db.sql, () => 1000)
})
afterEach(() => db.close())

interface PageOptions {
	readonly order?: "asc" | "desc"
	readonly limit?: number
	readonly cursor?: string
}
interface Page {
	readonly data: ReadonlyArray<{ readonly id: string }>
	readonly next_cursor: string | null
}
interface List {
	readonly table: string
	readonly prepare?: () => void
	readonly create: (id: string, now_ms: number) => void
	readonly page: (options: PageOptions) => Page
}

const vaultOf = (id: string, now_ms: number) =>
	store.createVault({ id, workspace_id, display_name: id, metadata_json: "{}", now_ms })

const lists = {
	workspaces: {
		table: "workspaces",
		create: (id, now_ms) => {
			store.createWorkspace({
				id,
				name: `Paged ${id}`,
				description: "",
				metadata_json: "{}",
				now_ms,
			})
		},
		// Leaves out the default workspace.
		page: (options) => store.listWorkspaces({ ...options, name_contains: "paged" }),
	},
	"API keys": {
		table: "named_api_keys",
		create: (id, now_ms) => {
			store.createNamedApiKey({ id, name: id, hint: id, secret_hash: id, workspace_id, now_ms })
		},
		page: (options) => store.listNamedApiKeys({ ...options, workspace_id }),
	},
	budgets: {
		table: "workspace_budgets",
		create: (id, now_ms) => {
			store.createWorkspaceBudget({
				id,
				workspace_id,
				name: id,
				scope_kind: "workspace",
				scope_resource_id: "",
				metric: "total_tokens",
				window_kind: "lifetime",
				soft_limit: 1,
				hard_limit: 2,
				action: "alert",
				period_key: "lifetime",
				now_ms,
			})
		},
		page: (options) => store.listWorkspaceBudgets({ ...options, workspace_id }),
	},
	webhooks: {
		table: "webhook_endpoints",
		create: (id, now_ms) => {
			store.createWebhookEndpoint({
				id,
				workspace_id,
				url: `https://example.com/${id}`,
				description: "",
				event_types: "[]",
				secret_salt: id,
				now_ms,
			})
		},
		page: (options) => store.listWebhookEndpoints({ ...options, workspace_id }),
	},
	vaults: {
		table: "vaults",
		create: vaultOf,
		page: ({ cursor, ...options }) => {
			const { data, next_page } = store.listVaults({
				...options,
				workspace_id,
				...(cursor === undefined ? {} : { page: cursor }),
			})
			return { data, next_cursor: next_page }
		},
	},
	credentials: {
		table: "vault_credentials",
		prepare: () => {
			vaultOf(vault_id, 1)
		},
		create: (id, now_ms) => {
			store.createCredential({
				id,
				workspace_id,
				vault_id,
				auth_json: "{}",
				display_name: id,
				url_claim: id,
				metadata_json: "{}",
				max_credentials: 1000,
				now_ms,
			})
		},
		page: ({ cursor, ...options }) => {
			const { data, next_page } = store.listCredentials({
				...options,
				workspace_id,
				vault_id,
				...(cursor === undefined ? {} : { page: cursor }),
			})
			return { data, next_cursor: next_page }
		},
	},
} satisfies Record<string, List>

describe.each(Object.entries<List>(lists))(
	"the list of %s",
	(_, { table, prepare, create, page }) => {
		const ids = ({ data }: Page) => data.map(({ id }) => id)
		const after = ({ next_cursor }: Page) => {
			if (next_cursor === null) {
				throw new Error("This was the last page.")
			}
			return next_cursor
		}

		beforeEach(() => {
			prepare?.()
			for (const [id, at] of [
				["a", 10],
				["b", 20],
				["c", 20],
				["d", 20],
				["e", 30],
				["f", 40],
			] as const) {
				create(id, at)
			}
		})

		it("continues after its cursor in either order, also between rows of one moment", () => {
			for (const [order, pages] of [
				["asc", ["ab", "cd", "ef"]],
				["desc", ["fe", "dc", "ba"]],
			] as const) {
				const first = page({ order, limit: 2 })
				const second = page({ order, limit: 2, cursor: after(first) })
				const last = page({ order, limit: 2, cursor: after(second) })
				expect([first, second, last].map((found) => ids(found).join(""))).toEqual(pages)
				expect(last.next_cursor).toBeNull()
			}
		})

		it("continues at the same place when the row its cursor names is gone", () => {
			for (const [order, gone, rest] of [
				["asc", "c", ["d", "e", "f"]],
				["desc", "d", ["b", "a"]],
			] as const) {
				const first = page({ order, limit: 3 })
				expect(ids(first).at(-1)).toBe(gone)
				db.sql.exec(`DELETE FROM ${table} WHERE id = ?`, gone)
				expect(ids(page({ order, limit: 3, cursor: after(first) }))).toEqual(rest)
			}
		})

		it("starts at the newest, and at the start for a cursor it cannot read", () => {
			expect(ids(page({}))).toEqual(["f", "e", "d", "c", "b", "a"])
			for (const cursor of ["", "20", ":c", "soon:c"]) {
				expect(ids(page({ limit: 1, cursor }))).toEqual(["f"])
			}
		})

		it("answers at least one row and at most 200", () => {
			for (let index = 0; index < 200; index++) {
				create(`more_${index}`, 50 + index)
			}
			expect(page({ limit: 0 }).data).toHaveLength(1)
			expect(page({}).data).toHaveLength(50)
			expect(page({ limit: 500 }).data).toHaveLength(200)
		})
	},
)
