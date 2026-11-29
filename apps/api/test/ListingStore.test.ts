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
import { AgentId, ResourceListCursor } from "@checkfu/sdk/Schemas"
import { listingDatabaseProps } from "../src/D1ListingStore.ts"
import { POSTGRES_LISTING_SCHEMA } from "../src/PostgresListingSchema.ts"
import { SqlListingStore, listingPage, makeSqlListingStore } from "../src/SqlListingStore.ts"
import { startPostgres } from "./helpers/DockerPostgres.ts"
import type { Postgres } from "./helpers/DockerPostgres.ts"

const migration = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")

const sqliteDdl =
	migration("../migrations/0001_listing.sql") +
	migration("../migrations/0002_session_listing_filters.sql") +
	migration("../migrations/0003_deployment_run_listing.sql")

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

const clearPostgres = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.unsafe("DROP TABLE IF EXISTS session_listing_memory")
	yield* sql.unsafe("DROP TABLE IF EXISTS listing")
})

const migratePostgres = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	for (const statement of POSTGRES_LISTING_SCHEMA) {
		yield* sql.unsafe(statement)
	}
})

const postgresClient = Layer.unwrap(
	Effect.sync(() => {
		if (postgres === undefined) {
			throw new Error("Postgres did not start.")
		}
		return PgClient.layer({ url: Redacted.make(postgres.url) })
	}),
)

const stores = {
	memory: ListingStore.memory,
	d1: Layer.unwrap(Effect.sync(() => SqlListingStore.pipe(Layer.provide(d1(freshSqlite()))))),
	postgres: Layer.effect(
		ListingStore,
		clearPostgres.pipe(Effect.andThen(migratePostgres), Effect.andThen(makeSqlListingStore)),
	).pipe(Layer.provide(postgresClient), Layer.orDie),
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

it.effect("upgrades retained PostgreSQL listings and supports repeated schema installation", () =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* clearPostgres
		yield* sql.unsafe(POSTGRES_LISTING_SCHEMA[0])
		yield* sql`INSERT INTO listing ${sql.insert(row("session", "retained", 10, ARCHIVED, "reporter"))}`
		yield* migratePostgres
		yield* migratePostgres
		const listing = yield* makeSqlListingStore
		const kept = filter({ include_archived: true })
		expect((yield* listing.page(kept, first)).entries).toEqual([{ id: "retained", created_at: 10 }])
		expect(ids(yield* listing.page({ ...kept, agent_version: 2 }, first))).toEqual([])
		yield* listing.record([
			{
				...row("session", "retained", 10, LISTED, "reporter"),
				session_agent_version: 2,
				memory_store_ids: ["notes"],
				session_status: { value: "idle", seq: 1 },
			},
		])
		expect(
			(yield* listing.page({ ...kept, agent_version: 2, memory_store_id: "notes" }, first)).entries,
		).toEqual([{ id: "retained", created_at: 10 }])
		expect(ids(yield* listing.page(filter({ memory_store_id: "notes" }), first))).toEqual([])
	}).pipe(Effect.provide([postgresClient, RuntimeContext.phantom])),
)

describe.each(Object.entries(stores))("ListingStore (%s)", (_name, store) => {
	const provided = <A, E>(effect: Effect.Effect<A, E, ListingStore | RuntimeContext>) =>
		effect.pipe(Effect.provide([store, RuntimeContext.phantom]))

	it.effect("filters deployment run history by owner, trigger and outcome", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const scheduled = {
					kind: "deployment_run",
					id: "scheduled",
					created_at: 20,
					agent_id: "reporter",
					status: LISTED,
					deployment_id: "daily",
					run_trigger: "schedule",
					run_has_error: true,
				} as const
				yield* listing.record([
					scheduled,
					{ ...scheduled, id: "manual", run_trigger: "manual", run_has_error: false },
					{ ...scheduled, id: "different", created_at: 10, deployment_id: "weekly" },
					{ ...row("session", "opened", 20), deployment_id: "daily" },
				])
				yield* listing.record([scheduled])
				const newest = filter({ kind: "deployment_run", order: "desc" })
				const head = yield* listing.page(newest, { ...first, take: 1 })
				expect(ids(head)).toEqual(["scheduled"])
				expect(
					ids(yield* listing.page(newest, { ...first, after: head.cursor ?? undefined })),
				).toEqual(["manual", "different"])
				expect(
					ids(yield* listing.page({ ...newest, trigger_type: "manual", has_error: false }, first)),
				).toEqual(["manual"])
				expect(
					ids(yield* listing.page({ ...newest, deployment_id: "weekly", has_error: true }, first)),
				).toEqual(["different"])
				expect(
					ids(
						yield* listing.page({ ...newest, created_from: 20, trigger_type: "schedule" }, first),
					),
				).toEqual(["scheduled"])
			}),
		),
	)

	it.effect(
		"filters Sessions after replaying retained create events and reordered status changes",
		() =>
			provided(
				Effect.gen(function* () {
					const listing = yield* ListingStore
					// A late historical create restores stable identity and position. It cannot undo a newer status.
					yield* listing.record([
						{ ...row("session", "seeded", 10), session_status: { value: "running", seq: 6 } },
					])
					const created = {
						...row("session", "seeded", 1, LISTED, "reporter"),
						session_agent_version: 2,
						deployment_id: "automatic",
						memory_store_ids: ["notes"],
						session_status: { value: "idle", seq: 1 },
					} as const
					yield* listing.record([
						created,
						created,
						{ ...row("session", "independent", 2, LISTED, "reporter"), session_agent_version: 1 },
					])
					const filters = {
						agent_id: "reporter",
						agent_version: 2,
						deployment_id: "automatic",
						memory_store_id: "notes",
					}
					expect(
						(yield* listing.page(filter({ ...filters, statuses: ["running"] }), first)).entries,
					).toEqual([{ id: "seeded", created_at: 1 }])
					expect(
						ids(yield* listing.page(filter({ ...filters, statuses: ["idle"] }), first)),
					).toEqual([])
					expect(
						ids(yield* listing.page(filter({ ...filters, memory_store_id: "note" }), first)),
					).toEqual([])
					yield* listing.record([
						{
							...row("session", "seeded", 12, ARCHIVED),
							session_status: { value: "terminated", seq: 20 },
						},
						{ ...row("session", "seeded", 9), session_status: { value: "idle", seq: 5 } },
					])
					expect(
						ids(yield* listing.page(filter({ ...filters, statuses: ["terminated"] }), first)),
					).toEqual([])
					expect(
						ids(
							yield* listing.page(
								filter({ ...filters, statuses: ["terminated", "running"], include_archived: true }),
								first,
							),
						),
					).toEqual(["seeded"])
				}),
			),
	)

	it.effect("preserves immutable Session filters through archive and page traversal", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const configuration = {
					session_agent_version: 3,
					deployment_id: "auto_1",
					memory_store_ids: ["mem_1", "mem_other"],
				}
				yield* listing.record([
					{ ...row("session", "a", 1, LISTED, "a1"), ...configuration },
					{ ...row("session", "b", 2, LISTED, "a1"), ...configuration },
					{ ...row("session", "c", 2, LISTED, "a1"), ...configuration, session_agent_version: 2 },
					{ ...row("session", "d", 2, LISTED, "a1"), ...configuration, deployment_id: "auto_2" },
					{
						...row("session", "e", 2, LISTED, "a1"),
						...configuration,
						memory_store_ids: ["mem_10"],
					},
					{ ...row("session", "f", 4, LISTED, "a1"), ...configuration },
				])
				yield* listing.record([row("session", "b", 9, ARCHIVED)])
				const matching = filter({
					agent_id: "a1",
					agent_version: 3,
					deployment_id: "auto_1",
					memory_store_id: "mem_1",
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
					ids(
						yield* listing.page(
							filter({ include_archived: true, created_from: 2, created_through: 2 }),
							first,
						),
					),
				).toEqual(["s2"])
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
	it.effect("upgrades retained rows and replays Session filter fields in place", () => {
		const sqlite = new DatabaseSync(":memory:")
		sqlite.exec(migration("../migrations/0001_listing.sql"))
		sqlite.exec(
			"INSERT INTO listing (kind, id, created_at, agent_id, status) VALUES ('session', 'retained', 10, 'reporter', 1)",
		)
		sqlite.exec(migration("../migrations/0002_session_listing_filters.sql"))
		sqlite.exec(migration("../migrations/0003_deployment_run_listing.sql"))
		return Effect.gen(function* () {
			const listing = yield* ListingStore
			const kept = filter({ include_archived: true })
			expect(ids(yield* listing.page(kept, first))).toEqual(["retained"])
			expect(ids(yield* listing.page({ ...kept, agent_version: 2 }, first))).toEqual([])
			yield* listing.record([
				{
					...row("session", "retained", 10, LISTED, "reporter"),
					session_agent_version: 2,
					memory_store_ids: ["notes"],
					session_status: { value: "idle", seq: 1 },
				},
			])
			expect(
				(yield* listing.page({ ...kept, memory_store_id: "notes", agent_version: 2 }, first))
					.entries,
			).toEqual([{ id: "retained", created_at: 10 }])
			expect(ids(yield* listing.page(filter({ memory_store_id: "notes" }), first))).toEqual([])
		}).pipe(
			Effect.provide([SqlListingStore.pipe(Layer.provide(d1(sqlite))), RuntimeContext.phantom]),
		)
	})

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
