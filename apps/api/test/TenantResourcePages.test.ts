import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const workspace_id = "ws_pages"

let db: ReturnType<typeof makeTestDoSql>
let store: ReturnType<typeof makeTenantStore>

beforeEach(() => {
	db = makeTestDoSql()
	store = makeTenantStore(db.sql, () => 1000)
})
afterEach(() => db.close())

const reservationOf = (reserved: { readonly status: string; readonly reservation?: number }) => {
	if (reserved.reservation === undefined) {
		throw new Error(`Not reserved: ${reserved.status}`)
	}
	return reserved.reservation
}

interface PageOptions {
	readonly workspace_id: string
	readonly order: "asc" | "desc"
	readonly limit: number
	readonly created_from?: number
	readonly created_through?: number
	readonly cursor?: string
}
interface Page {
	readonly data: ReadonlyArray<{ readonly id: string }>
	readonly next_cursor: string | null
}

interface List {
	readonly create: (id: string, now_ms: number) => void
	readonly page: (options: PageOptions) => Page
}

const lists = {
	files: {
		create: (id, now_ms) => {
			const reservation = reservationOf(store.reserveFile({ id, workspace_id, now_ms }))
			store.createFile({
				id,
				workspace_id,
				reservation,
				filename: `${id}.txt`,
				content_type: "text/plain",
				size: 1,
				sha256: id,
				origin_session_id: "",
				origin_turn: 0,
				origin_path: "",
				expires_in_seconds: 0,
				internal: false,
				now_ms,
			})
		},
		page: (options) => store.listFiles(options),
	},
	environments: {
		create: (id, now_ms) => {
			store.createEnvironmentV2({
				id,
				workspace_id,
				name: id,
				description: null,
				config_json: "{}",
				metadata_json: "{}",
				now_ms,
			})
		},
		page: (options) => store.listEnvironmentsV2(options),
	},
	agents: {
		create: (id, now_ms) => {
			store.createAgentV2({
				id,
				workspace_id,
				version_id: `${id}_v1`,
				name: id,
				harness: "pi",
				replies_only: false,
				model_id: "openai/gpt-5",
				provider_credential_id: "",
				model_effort: "",
				has_system: false,
				system: "",
				has_description: false,
				description: "",
				mcp_servers: "[]",
				tools: "[]",
				skills: "[]",
				skill_history: "[]",
				subagents: "[]",
				metadata_json: "{}",
				now_ms,
			})
		},
		page: (options) => store.listAgentsV2(options),
	},
	artifacts: {
		create: (id, now_ms) => {
			const reservation = reservationOf(store.reserveArtifactV2({ id, workspace_id, now_ms }))
			store.createArtifactV2({
				id,
				workspace_id,
				reservation,
				name: id,
				manifest: id,
				capabilities: "",
				made_from: "",
				creation_request: "",
				file_count: 1,
				total_bytes: 1,
				now_ms,
			})
		},
		page: (options) => store.listArtifactsV2(options),
	},
	"memory stores": {
		create: (id, now_ms) => {
			store.createMemoryStoreV2({
				id,
				workspace_id,
				name: id,
				description: "",
				metadata_json: "{}",
				now_ms,
			})
		},
		page: (options) => store.listMemoryStoresV2(options),
	},
} satisfies Record<string, List>

describe.each(Object.entries(lists))("the list of %s", (_, { create, page }) => {
	const walk = (options: Omit<PageOptions, "workspace_id" | "limit" | "cursor">) => {
		const pages: Array<ReadonlyArray<string>> = []
		let cursor: string | null = null
		do {
			const found: Page = page({
				...options,
				workspace_id,
				limit: 2,
				...(cursor === null ? {} : { cursor }),
			})
			pages.push(found.data.map(({ id }) => id))
			cursor = found.next_cursor
		} while (cursor !== null && pages.length < 10)
		return pages
	}

	beforeEach(() => {
		for (const [id, at] of [
			["a", 10],
			["b", 20],
			["c", 20],
			["d", 20],
			["e", 30],
		] as const) {
			create(id, at)
		}
	})

	it("continues after its cursor in either order, also between rows of one moment", () => {
		expect(walk({ order: "asc" })).toEqual([["a", "b"], ["c", "d"], ["e"]])
		expect(walk({ order: "desc" })).toEqual([["e", "d"], ["c", "b"], ["a"]])
	})

	it("starts over for a cursor it cannot read", () => {
		for (const cursor of ["", "20", ":2", "soon:2", "20:c", "20:1:2"]) {
			const found = page({ workspace_id, order: "asc", limit: 2, cursor })
			expect(found.data.map(({ id }) => id)).toEqual(["a", "b"])
		}
	})

	it("keeps to the asked dates, the first and the last included, on every page", () => {
		expect(walk({ order: "asc", created_from: 20 })).toEqual([
			["b", "c"],
			["d", "e"],
		])
		expect(walk({ order: "desc", created_through: 20 })).toEqual([
			["d", "c"],
			["b", "a"],
		])
		expect(walk({ order: "desc", created_from: 20, created_through: 20 })).toEqual([
			["d", "c"],
			["b"],
		])
	})
})
