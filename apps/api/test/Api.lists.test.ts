import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import * as TestClock from "effect/testing/TestClock"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { apiError, RequestId } from "@checkfu/sdk/Api"
import { ARCHIVED, LISTED, LIST_PAGE_MAX } from "@checkfu/domain/Listing"
import { LIST_PAGE_BYTES, hydratePage, makeLister, pageBytesWith } from "../src/Http/Listing.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import { readFiles } from "../src/Tenant/TenantClient.ts"
import type { TenantStub } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>

interface Resource {
	readonly id: string
	readonly archived_at: string | null
}

interface ListBody {
	readonly data: ReadonlyArray<Resource>
	readonly next_page: string | null
}

interface SessionListBody extends ListBody {
	readonly prev_page: string | null
}

const call = <A>(
	apiFetch: ApiFetch,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
) =>
	Effect.gen(function* () {
		const response = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: {
				...AUTH_HEADERS,
				...(typeof body === "string"
					? { "content-type": "text/plain", "content-length": `${body.length}` }
					: {}),
				...headers,
			},
			...(typeof body === "string" ? { rawBody: body } : body === undefined ? {} : { body }),
		})
		return {
			status: response.status,
			body: (yield* Effect.promise(() => response.json())) as A,
		}
	})

const listed = (apiFetch: ApiFetch, path: string, count: number) =>
	call<ListBody>(apiFetch, "GET", path).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (page) => page.body.data.length === count,
		}),
	)

const idsOf = (page: { readonly body: ListBody }) => page.body.data.map((resource) => resource.id)

const run = async <A>(
	body: (
		apiFetch: ApiFetch,
		recordListing: ReturnType<typeof makePiDurableTestLayer>["recordListing"],
	) => Effect.Effect<A, never, RuntimeContext>,
): Promise<A> => {
	const { layer, closeAll, recordListing } = makePiDurableTestLayer(async (model, context) =>
		makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body(apiFetch, recordListing)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

const create = (apiFetch: ApiFetch, path: string, body: unknown) =>
	call<Resource>(apiFetch, "POST", path, body).pipe(
		Effect.map((created) => created.body.id),
		Effect.tap(() => Effect.sleep("2 millis")),
	)

describe("List endpoints", () => {
	it.effect(
		"keeps a continuation row for the next page if its separator would exceed the limit",
		() =>
			Effect.gen(function* () {
				const row = { id: "a" }
				const one = JSON.stringify([row]).length
				const limit = JSON.stringify([row, row]).length - 1
				const page = yield* hydratePage([1], () => Effect.succeed(row), limit, 1, one)
				expect(page).toEqual({ data: [], bytes: one, firstOmitted: 1, lastHandled: undefined })
			}),
	)

	it.effect("stops loading rows once the page is full", () =>
		Effect.gen(function* () {
			const loaded: Array<number> = []
			const page = yield* hydratePage(
				Array.from({ length: LIST_PAGE_MAX }, (_, row) => row),
				(row) =>
					Effect.sync(() => {
						loaded.push(row)
						return row % 2 === 0 ? { row } : null
					}),
				LIST_PAGE_BYTES,
				3,
			)
			expect(page).toEqual({
				data: [{ row: 0 }, { row: 2 }, { row: 4 }],
				lastHandled: 5,
				firstOmitted: 6,
				bytes: JSON.stringify(page.data).length,
			})
			expect(loaded.length).toBeLessThan(LIST_PAGE_MAX / 2)
		}),
	)

	it.effect(
		"reads a page's files in one call, and one by one from a workspace on the previous release",
		() => {
			const tenants = makeTenantClientMemory()
			const tenant = tenants.service.forTenant(DEFAULT_WORKSPACE_ID)
			const calls: Array<string> = []
			const counted = (getFiles: TenantStub["getFiles"]): TenantStub => ({
				...tenant,
				getFile: (id) =>
					Effect.suspend(() => {
						calls.push(id)
						return tenant.getFile(id)
					}),
				getFiles: (ids) =>
					Effect.suspend(() => {
						calls.push(`${ids.length} files`)
						return getFiles(ids)
					}),
			})
			const store = (id: string, expires_in_seconds: number) =>
				Effect.gen(function* () {
					const reserved = yield* tenant.reserveFile({ id, workspace_id: DEFAULT_WORKSPACE_ID })
					if (reserved.status !== "reserved") {
						return yield* Effect.die(new Error(reserved.status))
					}
					yield* tenant.createFile({
						id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						reservation: reserved.reservation,
						filename: id,
						content_type: "text/plain",
						size: 1,
						sha256: "0".repeat(64),
						origin_session_id: "",
						origin_turn: 0,
						origin_path: "",
						expires_in_seconds,
						internal: false,
					})
				})
			return Effect.gen(function* () {
				yield* store("file_kept", 0)
				yield* store("file_ended", 3600)
				yield* store("file_deleted", 0)
				yield* tenant.deleteFile("file_deleted")
				yield* TestClock.adjust("2 hours")
				const ids = ["file_kept", "file_ended", "file_deleted", "file_missing"]
				for (const [stub, expected] of [
					[counted(tenant.getFiles), ["4 files"]],
					[
						counted(() => Effect.die(new ObjectUpdating({ method: "getFiles" }))),
						["4 files", ...ids],
					],
				] as const) {
					const files = yield* readFiles(stub, [...ids, "file_kept"])
					expect(new Map([...files].map(([id, { status }]) => [id, status]))).toEqual(
						new Map([
							["file_kept", "ready"],
							["file_ended", "deleted"],
							["file_deleted", "deleted"],
						]),
					)
					expect(calls.splice(0)).toEqual(expected)
					expect((yield* readFiles(stub, [])).size).toBe(0)
					expect(calls).toEqual([])
				}
			}).pipe(Effect.ensuring(Effect.sync(() => tenants.close())))
		},
	)

	it(
		"walks sparse Session pages past tied stale rows without gaps in either order",
		{ timeout: 30_000 },
		() =>
			run((apiFetch, recordListing) =>
				Effect.gen(function* () {
					const agent = yield* create(apiFetch, "/v1/agents", {
						name: "Reporter",
						model: "gpt-4o-mini",
					})
					const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
					const session = (team: string) =>
						create(apiFetch, "/v1/sessions", { agent, environment_id, metadata: { team } })
					const first = yield* session("one")
					yield* session("two")
					const archived = yield* session("one")
					expect((yield* call(apiFetch, "POST", `/v1/sessions/${archived}/archive`)).status).toBe(
						200,
					)
					const last = yield* session("one")
					const firstTime = Date.parse(
						(yield* call<{ created_at: string }>(apiFetch, "GET", `/v1/sessions/${first}`)).body
							.created_at,
					)
					const budget = LIST_PAGE_MAX * 4
					yield* recordListing(
						Array.from({ length: budget + 1 }, (_, i) => ({
							kind: "session" as const,
							id: `ses_stale_${String(i).padStart(3, "0")}`,
							created_at: 1,
							agent_id: agent,
							status: LISTED,
						})),
					)
					const read = (order: "asc" | "desc", page: string | null) =>
						call<SessionListBody>(
							apiFetch,
							"GET",
							`/v1/sessions?metadata=team%3Done&order=${order}&limit=1` +
								(page === null ? "" : `&page=${encodeURIComponent(page)}`),
						)
					const cursorBefore = `${firstTime}:~asc-next~${first}`
					const workspace = yield* call<Resource>(
						apiFetch,
						"POST",
						"/v1/workspaces",
						{ name: "Other" },
						{ "idempotency-key": "other-workspace" },
					)
					expect(workspace.status).toBe(201)
					const isolated = yield* call<SessionListBody>(
						apiFetch,
						"GET",
						`/v1/sessions?metadata=team%3Done&page=${encodeURIComponent(cursorBefore)}`,
						undefined,
						{ [WORKSPACE_HEADER]: workspace.body.id },
					)
					expect(isolated.status).toBe(200)
					expect(isolated.body).toEqual({ data: [], next_page: null, prev_page: null })
					const replay = yield* read("asc", cursorBefore)
					expect(idsOf(replay)).toEqual([last])
					for (const order of ["asc", "desc"] as const) {
						const expected = order === "asc" ? [first, last] : [last, first]
						const ids: Array<string> = []
						let cursor: string | null = null
						let empty = false
						let back: string | null = null
						do {
							const page: typeof replay = yield* read(order, cursor)
							expect(page.status).toBe(200)
							ids.push(...idsOf(page))
							if (page.body.data.length === 0) {
								empty = true
								if (order === "asc") {
									expect(page.body.next_page).toBe("1:~asc-next~ses_stale_399")
								}
							}
							if (ids.length === 2 && page.body.data.length > 0) {
								back = page.body.prev_page
							}
							cursor = page.body.next_page
						} while (cursor !== null)
						expect(empty).toBe(true)
						expect(ids).toEqual(expected)
						expect(back).not.toBeNull()
						expect(idsOf(yield* read(order, back))).toEqual([expected[0]])
					}
				}),
			),
	)

	it("omits sessions whose current title or agent version no longer matches the search", () =>
		run((apiFetch, recordListing) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
				})
				const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const id = yield* create(apiFetch, "/v1/sessions", {
					agent,
					environment_id,
					title: "Current title",
				})
				expect(idsOf(yield* listed(apiFetch, "/v1/sessions?title=current", 1))).toEqual([id])
				yield* recordListing([
					{
						kind: "session",
						id,
						created_at: 1,
						agent_id: agent,
						status: LISTED,
						session_title_search: "OLD TITLE",
						session_agent_version: 2,
					},
				])
				for (const query of ["title=old", `agent_id=${agent}&agent_version=2`]) {
					const page = yield* call<ListBody>(apiFetch, "GET", `/v1/sessions?${query}`)
					expect(page.status).toBe(200)
					expect.soft(idsOf(page), query).toEqual([])
				}
				expect(idsOf(yield* call<ListBody>(apiFetch, "GET", "/v1/sessions"))).toEqual([id])
			}),
		))

	it("keeps navigation when a stale indexed status leaves an empty page", () =>
		run((apiFetch, recordListing) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
				})
				const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const session = () => create(apiFetch, "/v1/sessions", { agent, environment_id })
				const first = yield* session()
				const stale = yield* session()
				const last = yield* session()
				expect((yield* call(apiFetch, "POST", `/v1/sessions/${stale}/archive`)).status).toBe(200)
				yield* recordListing([
					{
						kind: "session",
						id: stale,
						created_at: 0,
						agent_id: null,
						status: ARCHIVED,
						session_status: { value: "idle", requires_action: false, seq: Number.MAX_SAFE_INTEGER },
					},
				])
				const collection = "/v1/sessions?limit=1&include_archived=true&statuses=idle"
				const page = (cursor: string | null = null, order: "asc" | "desc" = "asc", bound = "") =>
					call<SessionListBody>(
						apiFetch,
						"GET",
						`${collection}&order=${order}${bound}` +
							(cursor === null ? "" : `&page=${encodeURIComponent(cursor)}`),
					)
				const start = yield* page()
				expect(idsOf(start)).toEqual([first])
				const empty = yield* page(start.body.next_page)
				expect(empty.body).toMatchObject({
					data: [],
					next_page: expect.any(String),
					prev_page: expect.any(String),
				})
				const end = yield* page(empty.body.next_page)
				expect(idsOf(end)).toEqual([last])
				expect(end.body.prev_page).toEqual(expect.any(String))
				const back = yield* page(end.body.prev_page)
				expect(back.body).toMatchObject({ data: [], prev_page: expect.any(String) })
				expect(idsOf(yield* page(back.body.prev_page))).toEqual([first])

				const stored = yield* call<{ readonly created_at: string }>(
					apiFetch,
					"GET",
					`/v1/sessions/${stale}`,
				)
				const timestamp = encodeURIComponent(stored.body.created_at)
				for (const [order, edge, visible] of [
					["asc", "lte", first],
					["desc", "gte", last],
				] as const) {
					const bound = `&created_at[${edge}]=${timestamp}`
					const visiblePage = yield* page(null, order, bound)
					expect(idsOf(visiblePage)).toEqual([visible])
					const terminal = yield* page(visiblePage.body.next_page, order, bound)
					expect(terminal.body).toMatchObject({
						data: [],
						next_page: null,
						prev_page: expect.any(String),
					})
					expect(idsOf(yield* page(terminal.body.prev_page, order, bound))).toEqual([visible])
				}
			}),
		))

	it.each([
		["fails", () => Effect.fail(apiError(503, "not ready", RequestId.make("req_test")))],
		["never finishes", () => Effect.never],
	] as const)(
		"returns the page a byte cutoff ends when a later entry's read %s",
		async (_, beyond) => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
				makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
			)
			try {
				const page = await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const agent = yield* create(apiFetch, "/v1/agents", {
							name: "Agent",
							model: "gpt-4o-mini",
						})
						const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Env" })
						const ids: Array<string> = []
						for (const title of ["Fails", "Overflows", "Fits"]) {
							ids.push(yield* create(apiFetch, "/v1/sessions", { agent, environment_id, title }))
						}
						yield* listed(apiFetch, "/v1/sessions", 3)
						const list = yield* makeLister
						const half = "x".repeat(LIST_PAGE_BYTES / 2)
						return yield* list("session", { limit: 100 }, (id) =>
							id === ids[0] ? beyond() : Effect.succeed({ id, archived_at: null, half }),
						).pipe(Effect.timeout("2 seconds"))
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
				expect(page.data.map((resource) => resource.id)).toHaveLength(1)
				expect(page.next_page).not.toBeNull()
			} finally {
				await closeAll()
			}
		},
	)

	it("counts a page's brackets and commas against its byte budget", () => {
		const half = (LIST_PAGE_BYTES - 2) / 2
		const fill = (sizes: ReadonlyArray<number>) => sizes.reduce(pageBytesWith, 0)
		expect(fill([half - 1, half - 1])).toBe(LIST_PAGE_BYTES - 1)
		expect(fill([half, half])).toBe(LIST_PAGE_BYTES + 1)
		expect(fill([LIST_PAGE_BYTES - 2])).toBe(LIST_PAGE_BYTES)
		expect(JSON.stringify(["ab", "cd"]).length).toBe(fill([4, 4]))
	})
})
