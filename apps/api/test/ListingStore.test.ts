import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as SQL from "@alchemy.run/cloudflare/D1/SQL"
import { ARCHIVED, DELETED, LISTED, ListingStore } from "@checkfu/domain/Listing/ListingStore"
import type { ListingFilter } from "@checkfu/domain/Listing/ListingStore"
import * as PgClient from "@effect/sql-pg/PgClient"
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import { AgentId, AutomationId, MemoryStoreId, ResourceListCursor } from "@checkfu/sdk/Schemas"
import { listingDatabaseProps } from "../src/D1ListingStore.ts"
import { POSTGRES_LISTING_SCHEMA } from "../src/PostgresListingSchema.ts"
import { SqlListingStore, listingPage, makeSqlListingStore } from "../src/SqlListingStore.ts"
import { startPostgres } from "./helpers/DockerPostgres.ts"
import type { Postgres } from "./helpers/DockerPostgres.ts"

const migration = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

const sqliteDdl = migration("../migrations/0001_listing.sql")
const sqliteSessionDdl = migration("../migrations/0002_session_listing.sql")

type D1Database = Effect.Success<Cloudflare.D1.QueryDatabaseClient["raw"]>

const sqliteDatabase = (sqlite: DatabaseSync): D1Database => {
	const statement = (query: string, values: ReadonlyArray<unknown>) => ({
		bind: (...next: ReadonlyArray<unknown>) => {
			if (next.length > 100) {
				throw new Error("D1 supports up to 100 bound parameters per statement.")
			}
			return statement(query, next)
		},
		all: () =>
			Promise.resolve({
				success: true,
				meta: {},
				results: sqlite.prepare(query).all(...(values as Array<never>)),
			}),
		raw: () => {
			const prepared = sqlite.prepare(query)
			prepared.setReturnArrays(true)
			return Promise.resolve(prepared.all(...(values as Array<never>)))
		},
	})
	return { prepare: (query: string) => statement(query, []) } as unknown as D1Database
}

const freshSqlite = () => {
	const sqlite = new DatabaseSync(":memory:")
	sqlite.exec(sqliteDdl)
	sqlite.exec(sqliteSessionDdl)
	return sqlite
}

const d1 = (sqlite: DatabaseSync) => SQL.D1Layer(Effect.succeed(sqliteDatabase(sqlite)))

let postgres: Postgres | undefined

beforeAll(async () => {
	postgres = await startPostgres()
}, 180_000)

afterAll(async () => {
	await postgres?.stop()
}, 60_000)

const resetPostgres = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.unsafe("DROP TABLE IF EXISTS listing")
	for (const statement of POSTGRES_LISTING_SCHEMA) {
		yield* sql.unsafe(statement)
	}
})

const stores = {
	memory: ListingStore.memory,
	d1: Layer.unwrap(Effect.sync(() => SqlListingStore.pipe(Layer.provide(d1(freshSqlite()))))),
	postgres: Layer.effect(ListingStore, Effect.andThen(resetPostgres, makeSqlListingStore)).pipe(
		Layer.provide(
			Layer.unwrap(
				Effect.sync(() => {
					if (postgres === undefined) {
						throw new Error("Postgres did not start.")
					}
					return PgClient.layer({ url: Redacted.make(postgres.url) })
				}),
			),
		),
		Layer.orDie,
	),
}

const filter = (overrides: Partial<ListingFilter> = {}): ListingFilter => ({
	kind: "session",
	include_archived: false,
	agent_id: null,
	order: "asc",
	...overrides,
})

const ids = (page: { readonly entries: ReadonlyArray<{ readonly id: string }> }) =>
	page.entries.map((entry) => entry.id)

const first = { after: undefined, take: 10 }

const row = (
	kind: "agent" | "environment" | "session",
	id: string,
	created_at: number,
	status: typeof LISTED | typeof ARCHIVED | typeof DELETED = LISTED,
	agent_id: string | null = null,
) => ({ kind, id, created_at, agent_id, status })

describe.each(Object.entries(stores))("ListingStore (%s)", (_name, store) => {
	const provided = <A, E>(effect: Effect.Effect<A, E, ListingStore | RuntimeContext>) =>
		effect.pipe(Effect.provide([store, RuntimeContext.phantom]))

	it.effect("preserves immutable Session filters through archive and page traversal", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const configuration = {
					session_agent_version: 3,
					session_automation_id: "auto_1",
					session_memory_store_ids: ["mem_1", "mem_other"],
				}
				yield* listing.record([
					{ ...row("session", "a", 1, LISTED, "a1"), ...configuration },
					{ ...row("session", "b", 2, LISTED, "a1"), ...configuration },
					{ ...row("session", "c", 2, LISTED, "a1"), ...configuration, session_agent_version: 2 },
					{
						...row("session", "d", 2, LISTED, "a1"),
						...configuration,
						session_automation_id: "auto_2",
					},
					{
						...row("session", "e", 2, LISTED, "a1"),
						...configuration,
						session_memory_store_ids: ["mem_10"],
					},
					{ ...row("session", "f", 4, LISTED, "a1"), ...configuration },
				])
				yield* listing.record([row("session", "b", 9, ARCHIVED)])
				const matching = filter({
					agent_id: "a1",
					agent_version: 3,
					automation_id: AutomationId.make("auto_1"),
					memory_store_id: MemoryStoreId.make("mem_1"),
					created_from: 1,
					created_through: 2,
				})
				expect(ids(yield* listing.page(matching, first))).toEqual(["a"])
				const forward = { ...matching, include_archived: true }
				const page = yield* listing.page(forward, { ...first, take: 1 })
				expect(page).toEqual({ entries: [{ id: "a", created_at: 1 }], cursor: "1:a" })
				expect(yield* listing.page(forward, { after: "1:a", take: 1 })).toEqual({
					entries: [{ id: "b", created_at: 2 }],
					cursor: null,
				})
				expect(ids(yield* listing.page({ ...forward, order: "desc" }, first))).toEqual(["b", "a"])
				yield* listing.record(
					Array.from({ length: 25 }, (_, index) => ({
						...row("session", `batch_${index}`, 20 + index, LISTED, "a1"),
						...configuration,
					})),
				)
				expect(
					(yield* listing.page(
						{ ...matching, created_from: 20, created_through: 44 },
						{ ...first, take: 25 },
					)).entries,
				).toHaveLength(25)
			}),
		),
	)

	it.effect("filters by kind, status and agent, and moves a status only forward", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				yield* listing.record([
					row("session", "s1", 1, LISTED, "a1"),
					row("session", "s2", 2, LISTED, "a2"),
					row("session", "s3", 3, LISTED, "a1"),
					row("environment", "e1", 4),
					row("agent", "s1", 5),
				])
				yield* listing.record([
					row("session", "s2", 9, ARCHIVED),
					row("session", "s2", 9, LISTED),
					row("environment", "e1", 9, DELETED),
					row("environment", "e1", 9, ARCHIVED),
				])
				yield* listing.record([])
				expect(ids(yield* listing.page(filter(), first))).toEqual(["s1", "s3"])
				expect(ids(yield* listing.page(filter({ include_archived: true }), first))).toEqual([
					"s1",
					"s2",
					"s3",
				])
				expect(
					ids(yield* listing.page(filter({ include_archived: true, agent_id: "a2" }), first)),
				).toEqual(["s2"])
				expect(ids(yield* listing.page(filter({ agent_id: "a1", order: "desc" }), first))).toEqual([
					"s3",
					"s1",
				])
				expect(
					ids(yield* listing.page(filter({ kind: "environment", include_archived: true }), first)),
				).toEqual([])
				expect(ids(yield* listing.page(filter({ kind: "agent" }), first))).toEqual(["s1"])
				expect(yield* listing.get("session", "s1")).toEqual({ id: "s1", created_at: 1 })
				expect(yield* listing.get("session", "s2")).toBeNull()
				expect(yield* listing.get("environment", "e1")).toBeNull()
				expect(yield* listing.get("agent", "s1")).toEqual({ id: "s1", created_at: 5 })
				expect(yield* listing.get("agent", "missing")).toBeNull()
			}),
		),
	)

	it.effect("moves a row to its new agent, and keeps the agent when a change names none", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				yield* listing.record([row("session", "s1", 1, LISTED, "a1")])
				yield* listing.record([row("session", "s1", 5, LISTED, "a2")])
				yield* listing.record([row("session", "s1", 9, ARCHIVED)])
				yield* listing.record([row("session", "s2", 3, LISTED, "a2")])
				expect(
					ids(yield* listing.page(filter({ agent_id: "a1", include_archived: true }), first)),
				).toEqual([])
				expect(
					ids(yield* listing.page(filter({ agent_id: "a2", include_archived: true }), first)),
				).toEqual(["s1", "s2"])
				expect(ids(yield* listing.page(filter({ include_archived: true }), first))).toEqual([
					"s1",
					"s2",
				])
			}),
		),
	)

	it.effect("records a batch larger than one statement may bind, in one call", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const many = Array.from({ length: 45 }, (_, index) =>
					row("session", `s${String(index).padStart(2, "0")}`, index, LISTED, "a1"),
				)
				yield* listing.record([...many, row("session", "s44", 99, ARCHIVED)])
				const page = yield* listing.page(filter({ agent_id: "a1" }), { after: undefined, take: 50 })
				expect(ids(page)).toEqual(many.slice(0, 44).map((each) => each.id))
				expect(yield* listing.get("session", "s44")).toBeNull()
			}),
		),
	)

	it.effect("orders by creation time, then id, whatever order the rows were recorded in", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				yield* listing.record([row("session", "s3", 30), row("session", "s2b", 20)])
				yield* listing.record([row("session", "s1", 10), row("session", "s2a", 20)])
				yield* listing.record([row("session", "s1", 99, ARCHIVED)])
				expect(ids(yield* listing.page(filter({ include_archived: true }), first))).toEqual([
					"s1",
					"s2a",
					"s2b",
					"s3",
				])
				expect(
					ids(yield* listing.page(filter({ include_archived: true, order: "desc" }), first)),
				).toEqual(["s3", "s2b", "s2a", "s1"])
			}),
		),
	)

	it.effect("pages by creation time in either order, through ties, and ends with no cursor", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				yield* listing.record([
					row("session", "s1", 10),
					row("session", "s2", 20),
					row("session", "s3", 20),
				])
				const head = yield* listing.page(filter(), { after: undefined, take: 2 })
				expect(ids(head)).toEqual(["s1", "s2"])
				expect(head.cursor).toEqual("20:s2")
				const tail = yield* listing.page(filter(), { after: head.cursor ?? undefined, take: 2 })
				expect(tail).toMatchObject({ cursor: null })
				expect(ids(tail)).toEqual(["s3"])
				expect((yield* listing.page(filter(), { after: undefined, take: 3 })).cursor).toBeNull()

				const newest = yield* listing.page(filter({ order: "desc" }), {
					after: undefined,
					take: 2,
				})
				expect(ids(newest)).toEqual(["s3", "s2"])
				const oldest = yield* listing.page(filter({ order: "desc" }), {
					after: newest.cursor ?? undefined,
					take: 2,
				})
				expect(oldest).toMatchObject({ cursor: null })
				expect(ids(oldest)).toEqual(["s1"])
			}),
		),
	)
})

describe("list cursors", () => {
	it.effect.each(Object.entries(stores))(
		"page through every id a resource id may hold (%s)",
		([, store]) =>
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const odd = ["agent.v2", "a:b", "x y", "\u00fc", "a%2F", "\u{10000}", "\uE000"]
				expect(odd.every(Schema.is(AgentId))).toBe(true)
				yield* listing.record(odd.map((id) => row("agent", id, 7)))
				const seen: Array<string> = []
				let after: string | undefined
				for (let page = 0; page < odd.length; page++) {
					const next = yield* listing.page(filter({ kind: "agent" }), { after, take: 1 })
					seen.push(...ids(next))
					if (next.cursor === null) {
						break
					}
					expect(Schema.is(ResourceListCursor)(next.cursor)).toBe(true)
					after = next.cursor
				}
				expect(seen).toEqual(["a%2F", "a:b", "agent.v2", "x y", "\u00fc", "\uE000", "\u{10000}"])
			}).pipe(Effect.provide([store, RuntimeContext.phantom])),
	)
})

describe("D1 listing queries", () => {
	it.effect("seek through the partial index that holds only the rows the page may return", () => {
		const sqlite = freshSqlite()
		return Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const plan = (order: "asc" | "desc", archived: boolean, byAgent: boolean, after: boolean) => {
				const [query, params] = listingPage(
					sql,
					filter({ order, include_archived: archived, agent_id: byAgent ? "a1" : null }),
					after ? { created_at: 1, id: "s1" } : undefined,
					2,
				).compile()
				return sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...(params as Array<never>))
					.map((step) => String(step["detail"]))
					.join(" | ")
			}
			for (const order of ["asc", "desc"] as const) {
				for (const after of [false, true]) {
					for (const [archived, prefix] of [
						[false, "listing_live"],
						[true, "listing_kept"],
					] as const) {
						expect(plan(order, archived, true, after)).toMatch(
							new RegExp(`USING (COVERING )?INDEX ${prefix}_by_agent \\(`),
						)
						expect(plan(order, archived, false, after)).toMatch(
							new RegExp(`USING (COVERING )?INDEX ${prefix} \\(`),
						)
						expect(plan(order, archived, true, after)).not.toContain("TEMP B-TREE")
						expect(plan(order, archived, false, after)).not.toContain("TEMP B-TREE")
					}
				}
			}
		}).pipe(Effect.provide([d1(sqlite), RuntimeContext.phantom]))
	})
})

describe("listing database placement", () => {
	it.effect("follows the Durable Objects' jurisdiction and ignores their location hint", () =>
		Effect.gen(function* () {
			const migrations = "apps/api/migrations"
			expect(yield* listingDatabaseProps({})).toEqual({ migrations })
			expect(yield* listingDatabaseProps({ jurisdiction: "eu", locationHint: "weur" })).toEqual({
				migrations,
				jurisdiction: "eu",
			})
			expect(yield* listingDatabaseProps({ jurisdiction: "us" })).toEqual({
				migrations,
				jurisdiction: "us",
			})
			expect(yield* listingDatabaseProps({ locationHint: "enam" })).toEqual({ migrations })
			const refused = yield* Effect.exit(listingDatabaseProps({ jurisdiction: "fedramp-high" }))
			expect(refused._tag).toBe("Failure")
		}),
	)
})
