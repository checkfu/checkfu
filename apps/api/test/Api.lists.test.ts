import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import * as TestClock from "effect/testing/TestClock"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AGENT_SYSTEM_LENGTH,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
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

	it("refuses a query parameter close to a declared one, naming the one it meant, and ignores names far from any", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				for (const [path, sent, meant] of [
					["/v1/sessions?agent=agent_x", "agent", "agent_id"],
					["/v1/agents?nme=zz", "nme", "name"],
					["/v1/sessions?metadata[team]=x", "metadata[team]", "metadata"],
					["/v1/sessions?statuss=idle", "statuss", "statuses"],
				] as const) {
					const refused = yield* call<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"GET",
						path,
					)
					expect(refused.status).toBe(400)
					expect(refused.body.error.message).toBe(
						`Unknown query parameter ${sent}; did you mean ${meant}?`,
					)
				}
				expect(
					(yield* call<ListBody>(apiFetch, "GET", "/v1/sessions?statuses[]=idle")).status,
				).toBe(200)
				expect(yield* call<ListBody>(apiFetch, "GET", "/v1/agents?cache_buster=1")).toEqual({
					status: 200,
					body: { data: [], next_page: null },
				})
			}),
		))

	it("lists agents newest first by default, a page at a time in either order, without archived ones by default", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				expect(yield* call<ListBody>(apiFetch, "GET", "/v1/agents")).toEqual({
					status: 200,
					body: { data: [], next_page: null },
				})
				const ids: Array<string> = []
				for (const name of ["First", "Second", "Third"]) {
					ids.push(yield* create(apiFetch, "/v1/agents", { name, model: "gpt-4o-mini" }))
				}
				const all = yield* listed(apiFetch, "/v1/agents", 3)
				expect(idsOf(all)).toEqual([ids[2], ids[1], ids[0]])
				expect(all.body).toMatchObject({ next_page: null })
				const fetched = yield* call<Resource>(apiFetch, "GET", `/v1/agents/${ids[2]}`)
				expect(all.body.data[0]).toEqual(fetched.body)

				const newest = yield* call<ListBody>(apiFetch, "GET", "/v1/agents?limit=2")
				expect(idsOf(newest)).toEqual([ids[2], ids[1]])
				expect(newest.body.next_page).not.toBeNull()
				const oldest = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/agents?limit=2&page=${newest.body.next_page}`,
				)
				expect(idsOf(oldest)).toEqual([ids[0]])
				expect(oldest.body).toMatchObject({ next_page: null })

				const first = yield* call<ListBody>(apiFetch, "GET", "/v1/agents?order=asc&limit=2")
				expect(idsOf(first)).toEqual(ids.slice(0, 2))
				const second = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/agents?order=asc&limit=2&page=${first.body.next_page}`,
				)
				expect(idsOf(second)).toEqual(ids.slice(2))
				expect(second.body).toMatchObject({ next_page: null })

				yield* call(apiFetch, "POST", `/v1/agents/${ids[1]}/archive`)
				expect(idsOf(yield* listed(apiFetch, "/v1/agents", 2))).toEqual([ids[2], ids[0]])
				const withArchived = yield* call<ListBody>(
					apiFetch,
					"GET",
					"/v1/agents?include_archived=true&order=asc",
				)
				expect(idsOf(withArchived)).toEqual(ids)
				expect(withArchived.body.data[1]?.archived_at).not.toBeNull()
				expect(
					idsOf(yield* call<ListBody>(apiFetch, "GET", "/v1/agents?include_archived=false")),
				).toEqual([ids[2], ids[0]])
			}),
		))

	it("lists vaults newest first by default and oldest first on request, across pages", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const ids: Array<string> = []
				for (const name of ["First", "Second", "Third"]) {
					ids.push(yield* create(apiFetch, "/v1/vaults", { display_name: name }))
				}
				expect(idsOf(yield* listed(apiFetch, "/v1/vaults", 3))).toEqual([ids[2], ids[1], ids[0]])
				const newest = yield* call<ListBody>(apiFetch, "GET", "/v1/vaults?limit=2")
				expect(idsOf(newest)).toEqual([ids[2], ids[1]])
				const rest = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/vaults?limit=2&page=${newest.body.next_page}`,
				)
				expect(idsOf(rest)).toEqual([ids[0]])
				expect(rest.body).toMatchObject({ next_page: null })
				const oldest = yield* call<ListBody>(apiFetch, "GET", "/v1/vaults?order=asc&limit=2")
				expect(idsOf(oldest)).toEqual([ids[0], ids[1]])
				const later = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/vaults?order=asc&limit=2&page=${oldest.body.next_page}`,
				)
				expect(idsOf(later)).toEqual([ids[2]])
			}),
		))

	it("lists webhooks newest first by default and oldest first on request, across pages", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const ids: Array<string> = []
				for (const n of [1, 2, 3]) {
					ids.push(
						yield* create(apiFetch, "/v1/webhooks", {
							url: `https://hooks.example.com/${n}`,
							event_types: ["session.status_idled"],
						}),
					)
				}
				expect(idsOf(yield* listed(apiFetch, "/v1/webhooks", 3))).toEqual([ids[2], ids[1], ids[0]])
				const newest = yield* call<ListBody>(apiFetch, "GET", "/v1/webhooks?limit=2")
				expect(idsOf(newest)).toEqual([ids[2], ids[1]])
				const rest = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/webhooks?limit=2&page=${newest.body.next_page}`,
				)
				expect(idsOf(rest)).toEqual([ids[0]])
				expect(rest.body).toMatchObject({ next_page: null })
				const oldest = yield* call<ListBody>(apiFetch, "GET", "/v1/webhooks?order=asc&limit=2")
				expect(idsOf(oldest)).toEqual([ids[0], ids[1]])
				const later = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/webhooks?order=asc&limit=2&page=${oldest.body.next_page}`,
				)
				expect(idsOf(later)).toEqual([ids[2]])
			}),
		))

	it("lists environments, leaving out archived ones by default and deleted ones always", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const ids: Array<string> = []
				for (const name of ["kept", "archived", "deleted"]) {
					ids.push(yield* create(apiFetch, "/v1/environments", { name }))
				}
				expect(idsOf(yield* listed(apiFetch, "/v1/environments", 3))).toEqual([...ids].reverse())
				yield* call(apiFetch, "POST", `/v1/environments/${ids[1]}/archive`)
				yield* call(apiFetch, "DELETE", `/v1/environments/${ids[2]}`)
				expect(idsOf(yield* listed(apiFetch, "/v1/environments", 1))).toEqual([ids[0]])
				expect(idsOf(yield* listed(apiFetch, "/v1/environments?include_archived=true", 2))).toEqual(
					[ids[1], ids[0]],
				)
				const fetched = yield* call<Resource>(apiFetch, "GET", `/v1/environments/${ids[0]}`)
				const page = yield* call<ListBody>(apiFetch, "GET", "/v1/environments")
				expect(page.body.data).toEqual([fetched.body])
			}),
		))

	it.each([
		["agents", "name", { model: "gpt-4o-mini" }],
		["environments", "name", {}],
		["automations", "name", { start: "first", nodes: { first: { type: "end" } } }],
		["artifacts", "name", { files: [{ path: "a.txt", content: "a" }] }],
		["workspaces", "name", {}],
		["sessions", "title", {}],
		["files", "filename", {}],
	] as const)(
		"finds %s by a long part of their %s in any case, reading wildcards and escapes as plain text",
		(collection, parameter, fields) =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const session =
						collection === "sessions"
							? {
									agent: yield* create(apiFetch, "/v1/agents", { name: "A", model: "gpt-4o-mini" }),
									environment_id: yield* create(apiFetch, "/v1/environments", { name: "E" }),
								}
							: undefined
					const make = (name: string) =>
						collection === "files"
							? create(apiFetch, `/v1/files?filename=${encodeURIComponent(name)}`, "text")
							: create(apiFetch, `/v1/${collection}`, { ...fields, ...session, [parameter]: name })
					const long = "x".repeat(200)
					// A file name may not hold a backslash.
					const escapes = collection === "files" ? "!" : "!\\"
					const found = yield* make(`Report 50%_${escapes} OFF ${long} End`)
					yield* make(`Report 50AB${escapes} OFF ${long} End`)
					yield* make(`Report 50%_ OFF ${long} End`)
					if (session !== undefined) {
						yield* create(apiFetch, "/v1/sessions", session)
					}
					const search = (text: string) =>
						`/v1/${collection}?${parameter}=${encodeURIComponent(text)}`
					expect(
						idsOf(yield* listed(apiFetch, search(` rEPORT 50%_${escapes} off ${long} eND `), 1)),
					).toEqual([found])
					expect(idsOf(yield* call<ListBody>(apiFetch, "GET", search(`0%_${escapes} o`)))).toEqual([
						found,
					])
					expect(idsOf(yield* call<ListBody>(apiFetch, "GET", search(`${long}y`)))).toEqual([])
				}),
			),
	)

	it("filters a session's events by types repeated more often than one statement can bind", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", { name: "A", model: "gpt-4o-mini" })
				const environment_id = yield* create(apiFetch, "/v1/environments", { name: "E" })
				const session = yield* create(apiFetch, "/v1/sessions", {
					agent,
					environment_id,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hello" }] }],
				})
				const types = "types%5B%5D=user.message&".repeat(101)
				const page = yield* listed(apiFetch, `/v1/sessions/${session}/events?${types}`, 1)
				expect(page.status).toBe(200)
				expect(page.body.data).toMatchObject([{ type: "user.message" }])
			}),
		))

	it("lists artifacts in creation order with their latest size, never the deleted ones", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				expect(yield* call<ListBody>(apiFetch, "GET", "/v1/artifacts")).toEqual({
					status: 200,
					body: { data: [], next_page: null },
				})
				const ids: Array<string> = []
				for (const name of ["kept", "deleted", "updated"]) {
					ids.push(
						yield* create(apiFetch, "/v1/artifacts", {
							name,
							files: [{ path: "index.html", content: name }],
						}),
					)
				}
				expect(idsOf(yield* listed(apiFetch, "/v1/artifacts", 3))).toEqual([...ids].reverse())
				yield* call(apiFetch, "POST", `/v1/artifacts/${ids[2]}/versions`, {
					version: 1,
					files: [{ path: "next.html", content: "next" }],
				})
				expect((yield* call(apiFetch, "DELETE", `/v1/artifacts/${ids[1]}`)).status).toBe(200)
				const page = yield* listed(apiFetch, "/v1/artifacts", 2)
				expect(idsOf(page)).toEqual([ids[2], ids[0]])
				const fetched = yield* call<Resource>(apiFetch, "GET", `/v1/artifacts/${ids[2]}`)
				const { files: _files, ...summary } = fetched.body as Resource & { readonly files: unknown }
				expect(page.body.data[0]).toEqual(summary)
				expect(fetched.body).toMatchObject({ version: 2, files: [{ path: "next.html" }] })

				const first = yield* call<ListBody>(apiFetch, "GET", "/v1/artifacts?order=asc&limit=1")
				expect(idsOf(first)).toEqual([ids[0]])
				expect(first.body.next_page).not.toBeNull()
				const rest = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/artifacts?order=asc&limit=1&page=${first.body.next_page}`,
				)
				expect(idsOf(rest)).toEqual([ids[2]])
				expect(rest.body).toMatchObject({ next_page: null })
			}),
		))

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

	it("applies Session filters before pagination and reuses cursors with changed filters", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
				})
				const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const memory_store_id = yield* create(apiFetch, "/v1/memory_stores", { name: "Notes" })
				const resources = [{ type: "memory_store", memory_store_id }]
				const v1 = yield* create(apiFetch, "/v1/sessions", { agent, environment_id, resources })
				expect(
					(yield* call(apiFetch, "POST", `/v1/agents/${agent}`, {
						name: "Updated reporter",
						version: 1,
					})).status,
				).toBe(200)
				const first = yield* create(apiFetch, "/v1/sessions", { agent, environment_id, resources })
				const second = yield* create(apiFetch, "/v1/sessions", { agent, environment_id, resources })
				yield* create(apiFetch, "/v1/sessions", { agent, environment_id })
				const collection = `/v1/sessions?agent_id=${agent}&agent_version=2&memory_store_id=${memory_store_id}`
				const idle = collection + "&statuses=idle&statuses=running"
				expect(idsOf(yield* listed(apiFetch, idle, 2))).toEqual([second, first])
				expect((yield* call(apiFetch, "GET", "/v1/sessions?agent_version=5")).status).toBe(400)
				const page = yield* call<SessionListBody>(apiFetch, "GET", idle + "&limit=1")
				expect(idsOf(page)).toEqual([second])
				const next = "&limit=1&page=" + encodeURIComponent(page.body.next_page!)
				const earlier = yield* call<SessionListBody>(
					apiFetch,
					"GET",
					collection + "&statuses=running&statuses=idle" + next,
				)
				expect(idsOf(earlier)).toEqual([first])
				const narrowed = yield* call<SessionListBody>(
					apiFetch,
					"GET",
					collection + "&statuses=idle&limit=2&page=" + encodeURIComponent(page.body.next_page!),
				)
				expect(narrowed.status).toBe(200)
				expect(idsOf(narrowed)).toEqual([first])
				const forEarlierVersion = yield* call<SessionListBody>(
					apiFetch,
					"GET",
					`/v1/sessions?agent_id=${agent}&agent_version=1` + next,
				)
				expect(forEarlierVersion.status).toBe(200)
				expect(idsOf(forEarlierVersion)).toEqual([v1])
				expect(forEarlierVersion.body).toMatchObject({ next_page: null, prev_page: null })
				expect(
					idsOf(yield* call<ListBody>(apiFetch, "GET", idle + "&automation_id=auto_nonexistent")),
				).toEqual([])
				const created = yield* call<Resource>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: "Daily report",
						agent,
						environment_id,
						schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Draft a report." }] },
						],
						resources,
					},
					{ "idempotency-key": "list-session-automation" },
				)
				expect(created.status).toBe(201)
				const automation = created.body.id
				const fired = yield* call<{ readonly session_id: string }>(
					apiFetch,
					"POST",
					`/v1/automations/${automation}/run`,
				)
				expect(fired.status).toBe(201)
				expect(
					idsOf(yield* listed(apiFetch, collection + `&automation_id=${automation}`, 1)),
				).toEqual([fired.body.session_id])
				expect((yield* call(apiFetch, "POST", `/v1/sessions/${second}/archive`)).status).toBe(200)
				expect(
					idsOf(
						yield* listed(apiFetch, collection + "&include_archived=true&statuses=terminated", 1),
					),
				).toEqual([second])
			}),
		))

	it("lists sessions, filtered by agent when asked, without archived ones by default", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const reporter = yield* create(apiFetch, "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
				})
				const helper = yield* create(apiFetch, "/v1/agents", {
					name: "Helper",
					model: "gpt-4o-mini",
				})
				const environmentId = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const ids: Array<string> = []
				for (const agent of [reporter, helper, reporter]) {
					ids.push(
						yield* create(apiFetch, "/v1/sessions", { agent, environment_id: environmentId }),
					)
				}
				expect(idsOf(yield* listed(apiFetch, "/v1/sessions", 3))).toEqual(ids.toReversed())
				expect(idsOf(yield* listed(apiFetch, `/v1/sessions?agent_id=${reporter}`, 2))).toEqual([
					ids[2],
					ids[0],
				])
				for (const order of ["asc", "desc"] as const) {
					const first = yield* call<SessionListBody>(
						apiFetch,
						"GET",
						`/v1/sessions?limit=1&order=${order}`,
					)
					expect(idsOf(first)).toEqual([order === "asc" ? ids[0] : ids[2]])
					expect(first.body.prev_page).toBeNull()
					const nextQuery = `limit=1&page=${encodeURIComponent(first.body.next_page!)}`
					const next = yield* call<SessionListBody>(apiFetch, "GET", `/v1/sessions?${nextQuery}`)
					expect(idsOf(next)).toEqual([ids[1]])
					const previousQuery = `limit=1&page=${encodeURIComponent(next.body.prev_page!)}`
					const previous = yield* call<SessionListBody>(
						apiFetch,
						"GET",
						`/v1/sessions?${previousQuery}`,
					)
					expect(previous).toEqual(first)
					const opposite = order === "asc" ? "desc" : "asc"
					expect(
						(yield* call(apiFetch, "GET", `/v1/sessions?${nextQuery}&order=${opposite}`)).status,
					).toBe(400)
				}
				const fetched = yield* call<Resource & { readonly created_at: string }>(
					apiFetch,
					"GET",
					`/v1/sessions/${ids[1]}`,
				)
				const oldCursor = encodeURIComponent(
					`${Date.parse(fetched.body.created_at)}:${fetched.body.id}`,
				)
				expect((yield* call(apiFetch, "GET", `/v1/sessions?page=${oldCursor}`)).status).toBe(400)
				const middleTime = encodeURIComponent(fetched.body.created_at)
				const timeRange = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/sessions?created_at[gte]=${middleTime}&created_at[lte]=${middleTime}`,
				)
				expect(idsOf(timeRange)).toEqual([ids[1]])
				for (const [bound, expected] of [
					["gte", [ids[2], ids[1]]],
					["lte", [ids[1], ids[0]]],
				] as const) {
					const inclusive = yield* call<ListBody>(
						apiFetch,
						"GET",
						`/v1/sessions?created_at[${bound}]=${middleTime}`,
					)
					expect(idsOf(inclusive)).toEqual(expected)
				}
				const strictlyOlder = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/sessions?created_at[lt]=${middleTime}`,
				)
				expect(idsOf(strictlyOlder)).toEqual([ids[0]])
				const strictlyNewer = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/sessions?created_at[gt]=${middleTime}`,
				)
				expect(idsOf(strictlyNewer)).toEqual([ids[2]])
				const ascending = yield* call<SessionListBody>(
					apiFetch,
					"GET",
					"/v1/sessions?order=asc&limit=2",
				)
				const cursor = encodeURIComponent(ascending.body.next_page!)
				const excludedCursor = yield* call(
					apiFetch,
					"GET",
					`/v1/sessions?page=${cursor}&created_at[gt]=${middleTime}`,
				)
				expect(excludedCursor.status).toBe(400)
				const forHelper = yield* call<ListBody>(apiFetch, "GET", `/v1/sessions?agent_id=${helper}`)
				const settled = forHelper.body.data.map((session) => ({ ...session, settled: true }))
				expect(settled).toEqual([fetched.body])
				const exact = new URLSearchParams({
					"created_at[gte]": fetched.body.created_at,
					"created_at[lte]": fetched.body.created_at,
					agent_id: helper,
					agent_version: "1",
				})
				exact.append("statuses", "running")
				exact.append("statuses", "idle")
				expect(idsOf(yield* call<ListBody>(apiFetch, "GET", `/v1/sessions?${exact}`))).toEqual([
					ids[1],
				])
				exact.set("created_at[gt]", fetched.body.created_at)
				expect(idsOf(yield* call<ListBody>(apiFetch, "GET", `/v1/sessions?${exact}`))).toEqual([])
				for (const invalid of ["11/29/2026", "2026-02-30T00:00:00Z", "2026-11-29T00:00:00.0009Z"]) {
					const query = new URLSearchParams({ "created_at[gte]": invalid })
					expect((yield* call(apiFetch, "GET", `/v1/sessions?${query}`)).status).toBe(400)
				}

				yield* call(apiFetch, "POST", `/v1/sessions/${ids[0]}/archive`)
				expect(idsOf(yield* listed(apiFetch, `/v1/sessions?agent_id=${reporter}`, 1))).toEqual([
					ids[2],
				])
				const statusPage = yield* call<ListBody>(
					apiFetch,
					"GET",
					"/v1/sessions?statuses=terminated&include_archived=true",
				)
				expect(idsOf(statusPage)).toEqual([ids[0]])
				expect(
					idsOf(
						yield* call<ListBody>(
							apiFetch,
							"GET",
							`/v1/sessions?agent_id=${reporter}&include_archived=true&order=desc`,
						),
					),
				).toEqual([ids[2], ids[0]])
				expect(
					yield* call<ListBody>(apiFetch, "GET", "/v1/sessions?agent_id=agent_missing"),
				).toMatchObject({
					status: 200,
					body: { data: [], next_page: null },
				})
			}),
		))

	it("finds Sessions with the requested Memory Store mount", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", {
					name: "Reader",
					model: "gpt-4o-mini",
				})
				const environment = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const store = yield* create(apiFetch, "/v1/memory_stores", { name: "Notes" })
				const input = { agent, environment_id: environment }
				const mounted = yield* create(apiFetch, "/v1/sessions", {
					...input,
					resources: [{ type: "memory_store", memory_store_id: store }],
				})
				yield* create(apiFetch, "/v1/sessions", input)
				expect(idsOf(yield* listed(apiFetch, `/v1/sessions?memory_store_id=${store}`, 1))).toEqual([
					mounted,
				])
			}),
		))

	it("uses one byte budget across metadata scans in either direction", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* create(apiFetch, "/v1/agents", {
					name: "Large",
					model: "gpt-4o-mini",
					system: "界".repeat(MAX_AGENT_SYSTEM_LENGTH),
				})
				const environment_id = yield* create(apiFetch, "/v1/environments", { name: "Cloud" })
				const ids: Array<string> = []
				for (let n = 0; n < 15; n++) {
					ids.push(
						yield* create(apiFetch, "/v1/sessions", {
							agent,
							environment_id,
							metadata: { batch: "b" },
							title: `Report ${n}`,
						}),
					)
				}
				const utf8 = new TextEncoder()
				for (const order of ["asc", "desc"]) {
					const read = (cursor: string | null) =>
						call<SessionListBody>(
							apiFetch,
							"GET",
							`/v1/sessions?metadata=batch%3Db&limit=100&order=${order}` +
								(cursor === null ? "" : `&page=${encodeURIComponent(cursor)}`),
						)
					const first = yield* read(null)
					expect(first.status).toBe(200)
					expect(utf8.encode(JSON.stringify(first.body.data)).length).toBeLessThanOrEqual(
						LIST_PAGE_BYTES,
					)
					expect(first.body.next_page).not.toBeNull()
					const second = yield* read(first.body.next_page)
					expect(second.status).toBe(200)
					expect(utf8.encode(JSON.stringify(second.body.data)).length).toBeLessThanOrEqual(
						LIST_PAGE_BYTES,
					)
					expect(second.body.next_page).toBeNull()
					expect([...idsOf(first), ...idsOf(second)]).toEqual(
						order === "asc" ? ids : ids.toReversed(),
					)
					expect(second.body.prev_page).not.toBeNull()
					expect(idsOf(yield* read(second.body.prev_page))).toEqual(idsOf(first))
				}
			}),
		))

	it("ends a page before its UTF-8 JSON passes the byte budget and continues after it", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const system = "\u754c".repeat(MAX_AGENT_SYSTEM_LENGTH)
				const ids: Array<string> = []
				for (let n = 0; n < 20; n++) {
					ids.push(
						yield* create(apiFetch, "/v1/agents", {
							name: `Big ${n}`,
							model: "gpt-4o-mini",
							system,
						}),
					)
				}
				const utf8 = new TextEncoder()
				const traverse = Effect.gen(function* () {
					const seen: Array<string> = []
					const sizes: Array<readonly [count: number, bytes: number]> = []
					let path = "/v1/agents?limit=100"
					for (;;) {
						const page = yield* call<ListBody>(apiFetch, "GET", path)
						expect(page.status).toBe(200)
						sizes.push([page.body.data.length, utf8.encode(JSON.stringify(page.body.data)).length])
						seen.push(...idsOf(page))
						if (page.body.next_page === null) {
							return { seen, sizes }
						}
						path = `/v1/agents?limit=100&page=${encodeURIComponent(page.body.next_page)}`
					}
				})
				const { seen, sizes } = yield* traverse.pipe(
					Effect.repeat({
						schedule: Schedule.spaced("5 millis"),
						times: 400,
						until: (result) => result.seen.length === ids.length,
					}),
				)
				const pages = sizes.length
				for (const [count, bytes] of sizes) {
					expect(count === 1 || bytes <= LIST_PAGE_BYTES).toBe(true)
				}
				expect(pages).toBeGreaterThan(1)
				expect(seen).toEqual([...ids].reverse())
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

	it("refuses list paging values it cannot use", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				for (const path of [
					"/v1/agents",
					"/v1/automations",
					"/v1/environments",
					"/v1/sessions",
					"/v1/artifacts",
				]) {
					for (const query of [
						"limit=0",
						"limit=101",
						"page=-1",
						"page=3",
						"page=3:a%2Fb",
						"order=newest",
						...(path === "/v1/artifacts" ? [] : ["include_archived=yes"]),
					]) {
						const refused = yield* call<{ readonly error: { readonly message: string } }>(
							apiFetch,
							"GET",
							`${path}?${query}`,
						)
						expect([path, query, refused.status]).toEqual([path, query, 400])
						expect(refused.body.error.message).not.toContain("RegExp")
					}
				}
				const zero = yield* call<{ readonly error: { readonly message: string } }>(
					apiFetch,
					"GET",
					"/v1/agents?limit=0",
				)
				expect(zero.body.error.message).toContain("a whole number from 1 to 100")
				const foreignPage = yield* call<{ readonly error: { readonly message: string } }>(
					apiFetch,
					"GET",
					"/v1/sessions?page=garbage",
				)
				expect(foreignPage.body.error.message).toContain("a page token from this list's next_page")
			}),
		))
})
