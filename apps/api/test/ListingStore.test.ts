import {
	ARCHIVED,
	DELETED,
	LISTED,
	ListingStore,
	listingSearchKey,
	makeListingStoreMemory,
} from "@checkfu/domain/Listing"
import type { ListingFilter } from "@checkfu/domain/Listing"
import { AgentId, ResourceListCursor } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { TenantListingStore } from "../src/Tenant/TenantDataStores.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const stores = {
	memory: Layer.unwrap(Effect.sync(() => makeListingStoreMemory().layer)),
	tenant: Layer.unwrap(
		Effect.acquireRelease(
			Effect.sync(() => makeTenantClientMemory()),
			(client) => Effect.sync(() => client.close()),
		).pipe(Effect.map((client) => TenantListingStore.pipe(Layer.provide(client.layer)))),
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
	kind: "agent" | "environment" | "session" | "file",
	id: string,
	created_at: number,
	status: typeof LISTED | typeof ARCHIVED | typeof DELETED = LISTED,
	agent_id: string | null = null,
) => ({ kind, id, created_at, agent_id, status })

describe.each(Object.entries(stores))("ListingStore (%s)", (_name, store) => {
	const provided = <A, E>(effect: Effect.Effect<A, E, ListingStore | RuntimeContext>) =>
		effect.pipe(Effect.provide([store, RuntimeContext.phantom]))

	it.effect("finds literal filename fragments before paging and excludes deleted Files", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const filename = (id: string, time: number, name: string) => ({
					...row("file", id, time),
					file_name_search: listingSearchKey(name),
				})
				yield* listing.record([
					filename("oldest", 1, "Café %_!.txt"),
					filename("match", 2, "copy of CAFÉ %_!.txt"),
					filename("similar", 3, "Café AXYZ!.txt"),
					filename("removed", 4, "Café %_!.txt"),
				])
				yield* listing.record([row("file", "removed", 9, DELETED)])
				const search = {
					...filter({ kind: "file", order: "desc" }),
					filename_contains: listingSearchKey("  cafe\u0301 %_!  "),
				}
				const head = yield* listing.page(search, { after: undefined, take: 1 })
				expect(ids(head)).toEqual(["match"])
				expect(head.cursor).not.toBeNull()
				const tail = yield* listing.page(search, { after: head.cursor ?? undefined, take: 1 })
				expect(ids(tail)).toEqual(["oldest"])
				expect(tail.cursor).toBeNull()
			}),
		),
	)

	it.effect("pages only the Files a session produced", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const produced = (id: string, time: number, session: string) => ({
					...row("file", id, time),
					file_session_id: session,
				})
				yield* listing.record([
					produced("first", 1, "sesn_a"),
					produced("other", 2, "sesn_b"),
					row("file", "upload", 3),
					produced("second", 4, "sesn_a"),
					produced("removed", 5, "sesn_a"),
				])
				yield* listing.record([row("file", "removed", 9, DELETED)])
				const bySession = { ...filter({ kind: "file", order: "desc" }), session_id: "sesn_a" }
				const head = yield* listing.page(bySession, { after: undefined, take: 1 })
				expect(ids(head)).toEqual(["second"])
				const tail = yield* listing.page(bySession, { after: head.cursor ?? undefined, take: 1 })
				expect(ids(tail)).toEqual(["first"])
				expect(tail.cursor).toBeNull()
			}),
		),
	)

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
				const waiting = {
					kind: "deployment_run",
					id: "waiting",
					created_at: 20,
					agent_id: null,
					status: LISTED,
					deployment_id: "daily",
					run_trigger: "manual",
					run_status: "waiting",
				} as const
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
				yield* listing.record([waiting])
				const withoutErrors = { ...newest, trigger_type: "manual", has_error: false } as const
				expect(ids(yield* listing.page(withoutErrors, first))).toEqual(["waiting", "manual"])
				expect(ids(yield* listing.page({ ...withoutErrors, has_error: true }, first))).toEqual([])
				const firing = {
					...waiting,
					created_at: 19,
					resource_created_at: 19,
					run_status: "queued",
				} as const
				yield* listing.record([firing])
				expect((yield* listing.page({ ...newest, run_status: "waiting" }, first)).entries).toEqual([
					{ id: "waiting", created_at: 19 },
				])
				yield* listing.record([{ ...waiting, run_status: "failed", run_has_error: true }])
				yield* listing.record([firing])
				expect(ids(yield* listing.page(withoutErrors, first))).toEqual(["manual"])
				expect(ids(yield* listing.page({ ...withoutErrors, has_error: true }, first))).toEqual([
					"waiting",
				])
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
						{
							...row("session", "seeded", 10),
							session_status: { value: "running", requires_action: false, seq: 6 },
						},
					])
					const created = {
						...row("session", "seeded", 1, LISTED, "reporter"),
						session_agent_version: 2,
						session_title_search: listingSearchKey("Café 100%_!"),
						deployment_id: "automatic",
						memory_store_ids: ["notes"],
						session_status: { value: "idle", requires_action: false, seq: 1 },
					} as const
					yield* listing.record([
						created,
						created,
						{
							...row("session", "independent", 2, LISTED, "reporter"),
							session_agent_version: 1,
							session_title_search: listingSearchKey("Café 100ABC!"),
						},
					])
					const title_contains = listingSearchKey("  Cafe\u0301 100%_!   ")
					expect(ids(yield* listing.page(filter({ title_contains }), first))).toEqual(["seeded"])
					const filters = {
						title_contains,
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
							session_status: { value: "terminated", requires_action: false, seq: 20 },
						},
						{
							...row("session", "seeded", 9),
							session_status: { value: "idle", requires_action: false, seq: 5 },
						},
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

	it.effect("pages waiting Sessions and ignores an older pause after resumption", () =>
		provided(
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const waiting = { value: "idle", requires_action: true, seq: 3 } as const
				const ready = { value: "idle", requires_action: false, seq: 1 } as const
				yield* listing.record([
					{ ...row("session", "older", 1), session_status: waiting },
					{ ...row("session", "quiet", 2), session_status: ready },
					{ ...row("session", "newer", 3), session_status: waiting },
				])
				const pending = filter({ order: "desc", statuses: ["idle"], requires_action: true })
				const page = yield* listing.page(pending, { ...first, take: 1 })
				expect(page).toEqual({ entries: [{ id: "newer", created_at: 3 }], cursor: "3:newer" })
				expect(yield* listing.page(pending, { take: 1, after: "3:newer" })).toEqual({
					entries: [{ id: "older", created_at: 1 }],
					cursor: null,
				})
				yield* listing.record([
					{
						...row("session", "newer", 3),
						session_status: { value: "running", requires_action: false, seq: 4 },
					},
				])
				yield* listing.record([{ ...row("session", "newer", 3), session_status: waiting }])
				expect(ids(yield* listing.page(pending, first))).toEqual(["older"])
				expect(
					ids(yield* listing.page(filter({ statuses: ["idle"], requires_action: false }), first)),
				).toEqual(["quiet"])
			}),
		),
	)

	it.effect(
		"paginates literal name matches and keeps the latest name through replay and retirement",
		() =>
			provided(
				Effect.gen(function* () {
					const listing = yield* ListingStore
					const name = (value: string, version: number) => ({
						resource_name: { search: listingSearchKey(value), version },
					})
					yield* listing.record([
						{ ...row("agent", "unrelated", 1), ...name("Replaced", 1) },
						{ ...row("agent", "first", 2), ...name("Café %_! One", 1) },
						{ ...row("environment", "environment", 4), ...name("Café %_! Shared", 1) },
						{ ...row("agent", "decoy", 5), ...name("Café ABC One", 1) },
					])
					yield* listing.record([{ ...row("agent", "renamed", 0), ...name("Café %_! Two", 3) }])
					yield* listing.record([
						{ ...row("agent", "renamed", 6), ...name("Stale rename", 2) },
						{ ...row("agent", "renamed", 3), resource_created_at: 3, ...name("Old name", 1) },
					])
					const agents = filter({
						kind: "agent",
						name_contains: listingSearchKey("  cafe\u0301 %_! "),
					})
					const page = yield* listing.page(agents, { ...first, take: 1 })
					expect(page).toEqual({ entries: [{ id: "first", created_at: 2 }], cursor: "2:first" })
					expect(yield* listing.page(agents, { after: "2:first", take: 1 })).toEqual({
						entries: [{ id: "renamed", created_at: 3 }],
						cursor: null,
					})
					expect(ids(yield* listing.page({ ...agents, name_contains: "OLD NAME" }, first))).toEqual(
						[],
					)
					expect(ids(yield* listing.page({ ...agents, kind: "environment" }, first))).toEqual([
						"environment",
					])
					yield* listing.record([row("agent", "renamed", 9, ARCHIVED)])
					expect(ids(yield* listing.page(agents, first))).toEqual(["first"])
					expect(ids(yield* listing.page({ ...agents, include_archived: true }, first))).toEqual([
						"first",
						"renamed",
					])
					yield* listing.record([row("environment", "environment", 10, DELETED)])
					expect(
						ids(
							yield* listing.page(
								{ ...agents, kind: "environment", include_archived: true },
								first,
							),
						),
					).toEqual([])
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

	it.effect.each(Object.entries(stores))(
		"qualifies host-supplied resource IDs at the storage boundary (%s)",
		([backend, store]) =>
			Effect.gen(function* () {
				const listing = yield* ListingStore
				const generated = "agent_1234"
				const supplementary = "agent_" + String.fromCodePoint(65_536)
				const replacement = "agent_" + String.fromCodePoint(65_533)
				const unpaired = "agent_" + String.fromCharCode(55_296)
				const embeddedNul = "agent_" + String.fromCharCode(0) + "_end"
				expect(
					[generated, supplementary, replacement, unpaired, embeddedNul].every(Schema.is(AgentId)),
				).toBe(true)
				yield* listing.record(
					[generated, supplementary, replacement].map((id) => row("agent", id, 7)),
				)
				for (const order of ["asc", "desc"] as const) {
					const expected = [generated, replacement, supplementary]
					if (order === "desc") {
						expected.reverse()
					}
					let after: string | undefined
					for (const id of expected) {
						const next = yield* listing.page(filter({ kind: "agent", order }), { after, take: 1 })
						expect(next.entries).toEqual([{ id, created_at: 7 }])
						after = next.cursor ?? undefined
					}
					expect(after).toBeUndefined()
				}
				for (const id of [generated, supplementary, replacement]) {
					expect(yield* listing.get("agent", id)).toEqual({ id, created_at: 7 })
				}
				yield* listing.record([row("agent", replacement, 7, ARCHIVED)])
				expect(yield* listing.get("agent", replacement)).toBeNull()
				expect(yield* listing.get("agent", supplementary)).toEqual({
					id: supplementary,
					created_at: 7,
				})

				const nul = yield* Effect.exit(listing.record([row("agent", embeddedNul, 8)]))
				expect(Exit.isSuccess(nul)).toBe(true)
				expect(yield* listing.get("agent", embeddedNul)).toEqual({
					id: embeddedNul,
					created_at: 8,
				})

				yield* listing.record([row("agent", unpaired, 9)])
				const returned = yield* listing.get("agent", unpaired)
				if (backend === "memory") {
					expect(returned).toEqual({ id: unpaired, created_at: 9 })
				} else {
					expect(returned).toBeNull()
					const includingArchived = yield* listing.page(
						filter({ kind: "agent", include_archived: true }),
						first,
					)
					expect(includingArchived.entries.filter(({ id }) => id === replacement)).toEqual([
						{ id: replacement, created_at: 7 },
					])
				}
				const uniqueUnpaired = `distinct_${unpaired}`
				const uniqueReplacement = `distinct_${replacement}`
				yield* listing.record([row("agent", uniqueUnpaired, 10)])
				if (backend === "memory") {
					expect(yield* listing.get("agent", uniqueUnpaired)).toEqual({
						id: uniqueUnpaired,
						created_at: 10,
					})
					expect(yield* listing.get("agent", uniqueReplacement)).toBeNull()
				} else {
					const stored = { id: uniqueReplacement, created_at: 10 }
					expect(yield* listing.get("agent", uniqueUnpaired)).toEqual(stored)
					expect(yield* listing.get("agent", uniqueReplacement)).toEqual(stored)
				}
			}).pipe(Effect.provide([store, RuntimeContext.phantom])),
	)
})

describe("TenantDO SQLite listing, usage, and audit storage (zero D1)", () => {
	it("filters sessions by end user and keeps the end user a session was created with", () => {
		const testSql = makeTestDoSql()
		try {
			const store = makeTenantStore(testSql.sql)
			const session = (id: string, created_at: number, session_end_user?: string) => ({
				kind: "session",
				id,
				workspace_id: "ws_1",
				created_at,
				agent_id: "agent_1",
				status: 0,
				resource_created_at: null,
				resource_name_search: null,
				resource_name_version: null,
				session_agent_version: 1,
				session_title_search: null,
				file_name_search: null,
				file_session_id: null,
				deployment_id: null,
				run_trigger: null,
				run_has_error: null,
				run_status: null,
				session_status: "idle",
				session_status_seq: created_at,
				session_requires_action: 0,
				...(session_end_user === undefined ? {} : { session_end_user }),
			})
			store.recordListingRows(
				[
					session("sesn_a1", 1000, "user_alice"),
					session("sesn_b1", 2000, "user_bob"),
					session("sesn_a2", 3000, "user_alice"),
					session("sesn_none", 4000),
				],
				[],
			)
			const page = (end_user?: string) =>
				store
					.pageListingRows(
						{
							kind: "session",
							workspace_id: "ws_1",
							include_archived: false,
							agent_id: null,
							order: "desc",
							...(end_user === undefined ? {} : { end_user }),
						},
						undefined,
						10,
					)
					.map((entry) => entry.id)
			expect(page("user_alice")).toEqual(["sesn_a2", "sesn_a1"])
			expect(page("user_bob")).toEqual(["sesn_b1"])
			expect(page("user_carol")).toEqual([])
			expect(page()).toEqual(["sesn_none", "sesn_a2", "sesn_b1", "sesn_a1"])

			// A later status update carries no end user, and one that names another is ignored.
			store.recordListingRows(
				[
					{ ...session("sesn_a1", 1000), session_status: "running", session_status_seq: 5000 },
					{ ...session("sesn_b1", 2000, "user_alice"), session_status_seq: 6000 },
				],
				[],
			)
			expect(page("user_alice")).toEqual(["sesn_a2", "sesn_a1"])
			expect(page("user_bob")).toEqual(["sesn_b1"])
		} finally {
			testSql.close()
		}
	})

	it("persists and pages listings, audit chains, and usage ledgers directly in TenantDO SQLite", () => {
		const testSql = makeTestDoSql()
		try {
			const store = makeTenantStore(testSql.sql)
			store.recordListingRows(
				[
					{
						kind: "agent",
						id: "agent_1",
						workspace_id: "ws_1",
						created_at: 1000,
						agent_id: null,
						status: 0,
						resource_created_at: 1000,
						resource_name_search: "alpha",
						resource_name_version: 1,
						session_agent_version: null,
						session_title_search: null,
						file_name_search: null,
						file_session_id: null,
						deployment_id: null,
						run_trigger: null,
						run_has_error: null,
						run_status: null,
						session_status: null,
						session_status_seq: null,
						session_requires_action: null,
					},
					{
						kind: "agent",
						id: "agent_2",
						workspace_id: "ws_1",
						created_at: 2000,
						agent_id: null,
						status: 0,
						resource_created_at: 2000,
						resource_name_search: "beta",
						resource_name_version: 1,
						session_agent_version: null,
						session_title_search: null,
						file_name_search: null,
						file_session_id: null,
						deployment_id: null,
						run_trigger: null,
						run_has_error: null,
						run_status: null,
						session_status: null,
						session_status_seq: null,
						session_requires_action: null,
					},
				],
				[],
			)
			const page = store.pageListingRows(
				{
					kind: "agent",
					workspace_id: "ws_1",
					include_archived: false,
					agent_id: null,
					order: "desc",
				},
				undefined,
				10,
			)
			expect(page.map((e) => e.id)).toEqual(["agent_2", "agent_1"])
			expect(store.getListingRow("agent", "agent_1", "ws_1")).toEqual({
				id: "agent_1",
				created_at: 1000,
			})

			store.insertAuditChainRow({
				id: "aud_1",
				workspace_id: "ws_1",
				sequence: 1,
				action: "agent.created",
				actor_id: "key_1",
				resource_id: "agent_1",
				detail_json: "{}",
				previous_head_hash: "",
				content_hash: "c1",
				head_hash: "h1",
				redaction_target_record_id: "",
				redaction_original_hash: "",
				redaction_replacement_hash: "",
				occurred_at_ms: 1000,
			})
			expect(store.listAuditChainRows("ws_1").records).toHaveLength(1)
			expect(store.deleteAuditChainRowsByWorkspace("ws_1")).toBe(1)

			store.recordUsageLedgerRow({
				id: "req_1",
				workspace_id: "ws_1",
				session_id: "sess_1",
				agent_id: "agent_1",
				model: "claude-sonnet-4-6",
				input_tokens: 100,
				output_tokens: 50,
				total_tokens: 150,
				cost_micro_usd: 500,
				occurred_at_ms: 1500,
			})
			const usage = store.listUsageLedgerRows({ workspace_id: "ws_1" })
			expect(usage.totals.total_tokens).toBe(150)
			expect(store.deleteUsageLedgerRowsBySession("ws_1", "sess_1")).toBe(1)
		} finally {
			testSql.close()
		}
	})
})
