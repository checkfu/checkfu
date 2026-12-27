import { expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { DEFAULT_WORKSPACE_ID, MemoryId, MemoryStoreId } from "@checkfu/sdk/Schemas"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeVersionedMemoryStoreFromStub } from "../src/Memory/VersionedMemoryStore.ts"
import { MemoryAccess } from "../src/MemoryAccess.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

interface Version {
	readonly id: string
	readonly type: string
	readonly path: string
	readonly author: string
	readonly created_at: string
	readonly redacted: boolean
	readonly redaction_reason: string | null
	readonly content?: string | null
}

interface Memory {
	readonly id: string
	readonly content: string
}

interface VersionPage {
	readonly data: ReadonlyArray<Version>
	readonly next_page: string | null
}

it("lists a memory's versions with their authors, reads one, and redacts one with its reason", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
					name: "History",
				})
				const base = `/v1/memory_stores/${store.body.id}/memories`
				const created = yield* call<Memory>("POST", base, {
					path: "/notes/a.md",
					content: "\uFEFFfirst",
				})
				expect(created.status).toBe(201)
				const other = yield* call<Memory>("POST", base, { path: "/notes/b.md", content: "other" })
				const memory = `${base}/${created.body.id}`
				yield* call("POST", memory, { content: "\uFEFF" })
				yield* call("POST", `${base}/${other.body.id}`, { content: "other, changed" })
				yield* call("POST", memory, { content: "secret: hunter2" })

				// Only this memory's versions, newest first, each with who saved it.
				const listed = yield* call<VersionPage>("GET", `${memory}/versions`)
				expect(listed.status).toBe(200)
				expect(listed.body.data).toHaveLength(3)
				expect(listed.body.data.every((version) => version.path === "/notes/a.md")).toBe(true)
				expect(listed.body.data[0]).toMatchObject({
					type: "memory_version",
					author: "api",
					redacted: false,
					redaction_reason: null,
				})
				expect(Date.parse(listed.body.data[0]?.created_at ?? "")).not.toBeNaN()

				// A page is a bounded part of the list, and its token continues it.
				const first = yield* call<VersionPage>("GET", `${memory}/versions?limit=2`)
				expect(first.body.data.map(({ id }) => id)).toEqual(
					listed.body.data.slice(0, 2).map(({ id }) => id),
				)
				expect(first.body.next_page).not.toBeNull()
				const second = yield* call<VersionPage>(
					"GET",
					`${memory}/versions?limit=2&page=${first.body.next_page}`,
				)
				expect(second.body.data.map(({ id }) => id)).toEqual(
					listed.body.data.slice(2).map(({ id }) => id),
				)
				expect(second.body.next_page).toBeNull()

				// One version reads with the content it had then.
				const [latest, middle, oldest] = listed.body.data
				const read = yield* call<Version>("GET", `${memory}/versions/${oldest?.id}`)
				expect(read.body.content).toBe("\uFEFFfirst")
				expect((yield* call<Version>("GET", `${memory}/versions/${middle?.id}`)).body.content).toBe(
					"\uFEFF",
				)
				// A commit of another memory is no version of this one.
				const foreign = yield* call<VersionPage>("GET", `${base}/${other.body.id}/versions`)
				const missing = yield* call<unknown>(
					"GET",
					`${memory}/versions/${foreign.body.data[0]?.id}`,
				)
				expect(missing.status).toBe(404)

				// Redacting an old version hides it and leaves the memory as it is.
				const redactedOld = yield* call<Version>("POST", `${memory}/redact`, {
					reason: "held a customer's name",
					version_id: oldest?.id,
				})
				expect(redactedOld.body).toMatchObject({
					redacted: true,
					redaction_reason: "held a customer's name",
					content: null,
				})
				expect((yield* call<Memory>("GET", memory)).body.content).toBe("secret: hunter2")

				// Redacting the latest version hides it and the live content, whatever a session reads.
				const redactedLatest = yield* call<Version>("POST", `${memory}/redact`, {
					reason: "a password",
				})
				expect(redactedLatest.body).toMatchObject({
					id: latest?.id,
					redacted: true,
					redaction_reason: "a password",
					content: null,
				})
				const after = yield* call<Memory>("GET", memory)
				expect(after.body.content).toBe("[redacted: a password]")
				expect(JSON.stringify(after.body)).not.toContain("hunter2")
				const history = yield* call<VersionPage>("GET", `${memory}/versions`)
				expect(history.body.data.map(({ redacted }) => redacted)).toEqual([
					false,
					true,
					false,
					true,
				])
				expect(
					(yield* call<Version>("GET", `${memory}/versions/${latest?.id}`)).body,
				).toMatchObject({ redacted: true, content: null })

				// Unknown ones are refused.
				const unknown = yield* call<unknown>("POST", `${memory}/redact`, {
					reason: "x",
					version_id: "no-such-version",
				})
				expect(unknown.status).toBe(404)
				const noReason = yield* call<unknown>("POST", `${memory}/redact`, { reason: "" })
				expect(noReason.status).toBe(400)
				const noMemory = yield* call<unknown>("GET", `${base}/mem_missing/versions`)
				expect(noMemory.status).toBe(404)

				// Deleting the store erases the history with it.
				const record = yield* (yield* TenantClient)
					.forTenant(DEFAULT_WORKSPACE_ID)
					.getMemoryStoreV2(MemoryStoreId.make(store.body.id))
				const versions = (yield* RepoClient).forLineage(record?.lineage_id ?? "")
				const saved = (yield* versions.listRefs())[0]?.commitId ?? ""
				expect(yield* versions.getCommit(saved)).not.toBeNull()
				expect((yield* call("DELETE", `/v1/memory_stores/${store.body.id}`)).status).toBe(200)
				expect(yield* versions.listRefs()).toEqual([])
				expect(yield* versions.getCommit(saved)).toBeNull()
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("redacts in an archived store, live content included, and lets nothing else be written there", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
					name: "Closed",
				})
				const at = `/v1/memory_stores/${store.body.id}`
				const { id } = (yield* call<Memory>("POST", `${at}/memories`, {
					path: "/a.md",
					content: "old secret",
				})).body
				const memory = `${at}/memories/${id}`
				yield* call("POST", memory, { content: "live secret" })
				const oldest = (yield* call<VersionPage>("GET", `${memory}/versions`)).body.data.at(-1)
				expect((yield* call("POST", `${at}/archive`)).status).toBe(200)

				const old = yield* call<Version>("POST", `${memory}/redact`, {
					reason: "private",
					version_id: oldest?.id,
				})
				expect(old).toMatchObject({ status: 200, body: { redacted: true, content: null } })
				expect((yield* call<Memory>("GET", memory)).body.content).toBe("live secret")

				const live = yield* call<Version>("POST", `${memory}/redact`, { reason: "private" })
				expect(live).toMatchObject({ status: 200, body: { redacted: true, content: null } })
				expect((yield* call<Memory>("GET", memory)).body.content).toBe("[redacted: private]")
				const versions = (yield* call<VersionPage>("GET", `${memory}/versions`)).body.data
				expect(versions.map(({ redacted }) => redacted)).toEqual([false, true, true])

				for (const [method, path, body] of [
					["POST", `${at}/memories`, { path: "/b.md", content: "new" }],
					["POST", memory, { content: "changed" }],
					["DELETE", memory, undefined],
				] as const) {
					expect((yield* call(method, path, body)).status, `${method} ${path}`).toBe(409)
				}
				expect((yield* call<Memory>("GET", memory)).body.content).toBe("[redacted: private]")
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("starts a history of its own for a memory created again at the path of a deleted one", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
					name: "Again",
				})
				const base = `/v1/memory_stores/${store.body.id}/memories`
				const { id } = (yield* call<Memory>("POST", base, { path: "/a.md", content: "one" })).body
				const memory = `${base}/${id}`
				const versionIds = (query = "") =>
					Effect.map(call<VersionPage>("GET", `${memory}/versions${query}`), ({ body }) =>
						body.data.map((version) => version.id),
					)
				yield* call("POST", memory, { content: "two" })
				const [second = "", first = ""] = yield* versionIds()

				// A deletion that stopped before the memory was gone leaves the memory its versions.
				const record = yield* (yield* TenantClient).getMemoryStoreById(store.body.id)
				const repo = (yield* RepoClient).forLineage(record?.lineage_id ?? "")
				yield* makeVersionedMemoryStoreFromStub(repo).deleteMemory({ path: "/a.md", author: "api" })
				expect(yield* versionIds()).toEqual([second, first])
				yield* call("POST", memory, { content: "two again" })
				const [kept = "", ...before] = yield* versionIds()
				expect(before).toEqual([second, first])
				for (const version_id of [kept, second, first]) {
					expect((yield* call("GET", `${memory}/versions/${version_id}`)).status).toBe(200)
				}

				yield* Effect.sleep("5 millis")
				expect((yield* call("DELETE", memory)).status).toBe(200)
				yield* call("POST", base, { path: "/b.md", content: "beside" })
				const again = yield* call<Memory>("POST", base, { path: "/a.md", content: "three" })
				expect(again.status).toBe(201)
				const [third = "", ...older] = yield* versionIds()
				expect(older).toEqual([])
				expect((yield* call<Version>("GET", `${memory}/versions/${third}`)).body.content).toBe(
					"three",
				)
				for (const version_id of [second, first]) {
					expect((yield* call("GET", `${memory}/versions/${version_id}`)).status).toBe(404)
					expect(
						(yield* call("POST", `${memory}/redact`, { reason: "old", version_id })).status,
					).toBe(200)
					expect((yield* call("GET", `${memory}/versions/${version_id}`)).status).toBe(404)
				}
				expect(yield* versionIds()).toEqual([third])
				expect((yield* call<Memory>("GET", memory)).body.content).toBe("three")
				expect(yield* versionIds(`?page=${second}`)).toEqual([])

				yield* call("POST", memory, { content: "four" })
				const [fourth = ""] = yield* versionIds("?limit=1")
				expect(yield* versionIds(`?limit=1&page=${fourth}`)).toEqual([third])
				expect(yield* versionIds(`?page=${third}`)).toEqual([])
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("keeps the versions of a memory whose deletion was refused", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const send = (handler: typeof fetch, method: string, path: string, body?: unknown) =>
					sendRequest(handler, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
				const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
				const store = yield* json<{ readonly id: string }>(
					yield* send(fetch, "POST", "/v1/memory_stores", { name: "Refused" }),
				)
				const base = `/v1/memory_stores/${store.id}/memories`
				const { id, content_sha256 } = yield* json<Memory & { readonly content_sha256: string }>(
					yield* send(fetch, "POST", base, { path: "/a.md", content: "one" }),
				)
				const memory = `${base}/${id}`
				const versionIds = Effect.gen(function* () {
					const page = yield* json<VersionPage>(yield* send(fetch, "GET", `${memory}/versions`))
					return page.data.map((version) => version.id)
				})
				const [first = ""] = yield* versionIds

				const tenants = yield* TenantClient
				const raced = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (workspace) => {
							const tenant = tenants.forTenant(workspace)
							return {
								...tenant,
								deleteMemoryV2: (input) =>
									Effect.andThen(
										Effect.orDie(send(fetch, "POST", memory, { content: "two" })),
										tenant.deleteMemoryV2(input),
									),
							}
						},
					}),
				)
				const refused = yield* send(
					raced.fetch,
					"DELETE",
					`${memory}?expected_content_sha256=${content_sha256}`,
				)
				expect(refused.status).toBe(409)
				const [second = "", ...older] = yield* versionIds
				expect(older).toEqual([first])
				for (const version of [second, first]) {
					expect((yield* send(fetch, "GET", `${memory}/versions/${version}`)).status).toBe(200)
				}
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it.each(["refused", "accepted"])(
	"keeps the version that is there when a save beside it is %s, and redacts that one",
	async (beside) => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = <A>(method: string, path: string, body?: unknown) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							}),
							(response) => Effect.promise(() => response.json() as Promise<A>),
						)
					const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
						name: "Beside",
					})
					const base = `/v1/memory_stores/${store.id}/memories`
					const gone = yield* call<Memory>("POST", base, { path: "/a.md", content: "gone" })
					yield* call("DELETE", `${base}/${gone.id}`)
					yield* Effect.sleep("5 millis")

					const tenants = yield* TenantClient
					/** Saves the version, then runs `first` before it writes the memory. */
					const save = (content: string, first: Effect.Effect<unknown>) =>
						Effect.flatMap(MemoryAccess, (memories) =>
							memories.write({
								storeId: MemoryStoreId.make(store.id),
								memoryId: MemoryId.make(gone.id),
								path: "/a.md",
								content,
								content_sha256: content.padEnd(64, "0"),
								content_size_bytes: content.length,
								precondition: { type: beside === "refused" ? "absent" : "none" },
								sessionId: null,
							}),
						).pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (workspace) => {
									const tenant = tenants.forTenant(workspace)
									return {
										...tenant,
										writeMemoryV2: (input) => Effect.andThen(first, tenant.writeMemoryV2(input)),
									}
								},
							}),
						)
					const context = yield* Effect.context<Effect.Services<ReturnType<typeof save>>>()
					const saved = yield* Deferred.make<void>()
					const written = yield* Deferred.make<void>()
					const other = yield* Deferred.make<boolean>()
					const saveBeside = Effect.exit(
						save(
							"beside",
							beside === "refused"
								? Effect.andThen(Deferred.succeed(saved, undefined), Deferred.await(written))
								: Effect.void,
						),
					).pipe(
						Effect.flatMap((exit) => Deferred.succeed(other, Exit.isSuccess(exit))),
						Effect.provideContext(context),
					)
					yield* save(
						"there",
						Effect.andThen(
							Effect.forkDetach(saveBeside),
							beside === "refused" ? Deferred.await(saved) : Deferred.await(other),
						),
					)
					yield* Deferred.succeed(written, undefined)
					expect(yield* Deferred.await(other)).toBe(beside === "accepted")

					const memory = `${base}/${gone.id}`
					expect((yield* call<Memory>("GET", memory)).content).toBe("there")
					const { data } = yield* call<VersionPage>("GET", `${memory}/versions`)
					const contents = yield* Effect.forEach(data, ({ id }) =>
						Effect.map(call<Version>("GET", `${memory}/versions/${id}`), ({ content }) => content),
					)
					expect(contents).toEqual(["beside", "there"])

					const redacted = yield* call<Version>("POST", `${memory}/redact`, { reason: "private" })
					expect(redacted).toMatchObject({ id: data[1]?.id, redacted: true, content: null })
					expect((yield* call<Memory>("GET", memory)).content).not.toBe("there")
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it("finds a version by its time, and an unknown one without reading the history", async () => {
	let time = 0
	const repos = makeRepoClientMemory(() => time)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				let pages = 0
				let questions = 0
				const repo = repos.service.forLineage("mem_times")
				const store = makeVersionedMemoryStoreFromStub(
					{
						...repo,
						listCommitHistory: (...args) =>
							Effect.suspend(() => {
								pages += 1
								return repo.listCommitHistory(...args)
							}),
						placeInMemoryHistory: (...args) =>
							Effect.suspend(() => {
								questions += 1
								return repo.placeInMemoryHistory(...args)
							}),
					},
					{ tenantId: "t", lineageId: "mem_times" },
				)
				const path = "/a.md"
				const save = (at: number, content: string, to = path) => {
					time = at
					return Effect.map(
						store.writeMemory({ path: to, content, author: "api" }),
						({ commitId }) => commitId,
					)
				}
				const old = yield* save(100, "old")
				time = 200
				const deletion = (yield* store.deleteMemory({ path, author: "api" })).commitId
				// The memory is written a moment after its first version, with other commits in between.
				const since = 310
				const first = yield* save(300, "first")
				const beside = yield* save(302, "beside", "/b.md")
				const second = yield* save(304, "second")
				time = 306
				const late = (yield* store.deleteMemory({ path, author: "api" })).commitId
				const later = yield* save(400, "later")
				time = 500
				yield* store.deleteMemory({ path, author: "api" })

				const list = (limit: number, before?: string) =>
					Effect.map(store.listVersionsOf(path, since, limit, before), ({ versions, next }) => ({
						ids: versions.map(({ commitId }) => commitId),
						next,
					}))
				expect(yield* list(10)).toEqual({ ids: [later, second, first], next: null })
				expect(yield* list(1)).toEqual({ ids: [later], next: later })
				expect(yield* list(1, later)).toEqual({ ids: [second], next: second })
				expect(yield* list(1, late)).toEqual({ ids: [second], next: second })
				expect(yield* list(1, second)).toEqual({ ids: [first], next: null })
				expect(yield* list(1, beside)).toEqual({ ids: [first], next: null })
				expect(yield* list(1, first)).toEqual({ ids: [], next: null })
				expect(yield* list(1, deletion)).toEqual({ ids: [], next: null })
				expect(yield* list(1, old)).toEqual({ ids: [], next: null })

				pages = 0
				questions = 0
				expect((yield* store.readVersionOf(later, path, since))?.content).toBe("later")
				expect(yield* store.readVersionOf("0".repeat(64), path, since)).toBeNull()
				expect(yield* store.readVersionOf(deletion, path, since)).toBeNull()
				expect(yield* store.readVersionOf(beside, path, since)).toBeNull()
				expect(questions).toBe(0)
				expect((yield* store.readVersionOf(second, path, since))?.content).toBe("second")
				expect((yield* store.readVersionOf(first, path, since))?.content).toBe("first")
				expect(yield* store.readVersionOf(old, path, since)).toBeNull()
				expect(questions).toBe(3)
				expect(pages).toBe(0)
				expect((yield* store.readVersionOf(old, path))?.content).toBe("old")
			}),
		)
	} finally {
		repos.close()
	}
})

it("keeps every redaction made beside other redactions and writes", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const send = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(send(method, path, body), (response) =>
						Effect.promise(() => response.json() as Promise<A>),
					)
				const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
					name: "Beside",
				})
				const base = `/v1/memory_stores/${store.id}/memories`
				const { id } = yield* call<Memory>("POST", base, { path: "/a.md", content: "one" })
				const memory = `${base}/${id}`
				for (const content of ["two", "three", "four"]) {
					yield* call("POST", memory, { content })
				}
				const { data } = yield* call<VersionPage>("GET", `${memory}/versions`)
				yield* Effect.all(
					[
						...data
							.slice(1)
							.map((version) =>
								call("POST", `${memory}/redact`, { reason: "private", version_id: version.id }),
							),
						call("POST", base, { path: "/b.md", content: "beside" }),
					],
					{ concurrency: "unbounded" },
				)
				const redacted = Effect.map(call<VersionPage>("GET", `${memory}/versions`), (page) =>
					page.data.map((version) => version.redacted),
				)
				expect(yield* redacted).toEqual([false, true, true, true])
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("refuses a write under the store's own folder, and deletes an old memory there without touching the store's files", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
				const created = yield* call("POST", "/v1/memory_stores", { name: "Own" })
				const { id } = yield* Effect.promise(
					() => created.json() as Promise<{ readonly id: string }>,
				)
				const base = `/v1/memory_stores/${id}/memories`
				const write = (path: string) =>
					Effect.map(call("POST", base, { path, content: "mine" }), ({ status }) => status)
				expect(yield* write("/.checkfu")).toBe(409)
				expect(yield* write("/.checkfu/a.md")).toBe(409)
				expect(yield* write("/.checkfu-notes.md")).toBe(201)

				const tenants = yield* TenantClient
				const store = yield* tenants.getMemoryStoreById(id)
				const repo = (yield* RepoClient).forLineage(store?.lineage_id ?? "")
				const main = "refs/heads/main"
				yield* repo.applyFileChanges({
					refName: main,
					author: "store",
					message: "kept by the store",
					writes: [{ path: ".checkfu/a.md", bytes: new Uint8Array([1]) }],
				})
				const old = MemoryId.make("mem_e123456789abcdef01234567")
				yield* tenants.forTenant(DEFAULT_WORKSPACE_ID).writeMemoryV2({
					id: old,
					workspace_id: DEFAULT_WORKSPACE_ID,
					memory_store_id: id,
					path: "/.checkfu/a.md",
					content: "mine",
					content_sha256: "0".repeat(64),
					content_size_bytes: 4,
					precondition: { type: "if_not_exists" },
					max_memories: 10,
				})
				expect((yield* call("DELETE", `${base}/${old}`)).status).toBe(200)
				expect((yield* call("GET", `${base}/${old}`)).status).toBe(404)
				const kept = yield* repo.readFileAtRef(main, ".checkfu/a.md")
				expect(Array.from(kept?.bytes ?? [])).toEqual([1])
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it.each(["{}", "# not a record", null])(
	"rebuilds the store's record of redactions from its history when the record holds %s",
	async (held) => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = <A>(method: string, path: string, body?: unknown) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							}),
							(response) => Effect.promise(() => response.json() as Promise<A>),
						)
					const store = yield* call<{ readonly id: string }>("POST", "/v1/memory_stores", {
						name: "Rebuilt",
					})
					const base = `/v1/memory_stores/${store.id}/memories`
					const { id } = yield* call<Memory>("POST", base, { path: "/a.md", content: "one" })
					yield* call("POST", `${base}/${id}`, { content: "two" })
					yield* call("POST", `${base}/${id}`, { content: "three" })

					const main = "refs/heads/main"
					const record = yield* (yield* TenantClient).getMemoryStoreById(store.id)
					const repo = (yield* RepoClient).forLineage(record?.lineage_id ?? "")
					const [three, two, one] = yield* repo.listCommitHistory(main)
					const redact = (commitId: string | undefined, reason: string) =>
						makeVersionedMemoryStoreFromStub(repo).redactVersion({
							commitId: commitId ?? "",
							reason,
							author: "api",
						})
					yield* redact(one?.commitId, "a name")
					const path = ".checkfu/memory-redactions.json"
					const overwrite = repo.applyFileChanges({
						refName: main,
						author: "api",
						message: "not a redaction",
						...(held === null
							? { deletes: [path] }
							: { writes: [{ path, bytes: new TextEncoder().encode(held) }] }),
					})
					yield* overwrite
					yield* redact(two?.commitId, "a password")
					const written = yield* repo.readFileAtRef(main, path)
					expect(Object.keys(JSON.parse(new TextDecoder().decode(written?.bytes)))).toEqual([
						one?.commitId,
						two?.commitId,
					])
					yield* overwrite

					const versions = Effect.map(
						call<VersionPage>("GET", `${base}/${id}/versions`),
						({ data }) => data.map((version) => [version.id, version.redaction_reason]),
					)
					const expected = [
						[three?.commitId, null],
						[two?.commitId, "a password"],
						[one?.commitId, "a name"],
					]
					expect(yield* versions).toEqual(expected)
					const head = yield* repo.getRef(main)
					expect(yield* versions).toEqual(expected)
					expect(yield* repo.getRef(main)).toEqual(head)
					yield* overwrite
					expect(yield* versions).toEqual(expected)
					expect(
						yield* call<Version>("GET", `${base}/${id}/versions/${one?.commitId}`),
					).toMatchObject({ redacted: true, content: null })
					expect(
						yield* call<Version>("GET", `${base}/${id}/versions/${three?.commitId}`),
					).toMatchObject({ redacted: false, content: "three" })
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)

it("answers 409 to a redaction when other changes to the store come first each time", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const repos = yield* RepoClient
				let tries = 0
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(RepoClient, {
						forLineage: (lineage) => {
							const versions = repos.forLineage(lineage)
							return {
								...versions,
								commitRef: (input) =>
									input.refName === "refs/heads/main"
										? Effect.andThen(
												versions.applyFileChanges({
													refName: input.refName,
													author: "beside",
													message: "beside",
													writes: [{ path: "beside.md", bytes: new Uint8Array([(tries += 1)]) }],
												}),
												versions.commitRef(input),
											)
										: versions.commitRef(input),
							}
						},
					}),
				)
				const call = (method: string, path: string, body?: unknown) =>
					sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
				const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
				const store = yield* json<{ readonly id: string }>(
					yield* call("POST", "/v1/memory_stores", { name: "Busy" }),
				)
				const base = `/v1/memory_stores/${store.id}/memories`
				const { id } = yield* json<Memory>(
					yield* call("POST", base, { path: "/a.md", content: "one" }),
				)
				const refused = yield* call("POST", `${base}/${id}/redact`, { reason: "private" })
				expect(refused.status).toBe(409)
				expect(tries).toBe(16)
				const kept = yield* json<Memory>(yield* call("GET", `${base}/${id}`))
				expect(kept.content).toBe("one")
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("leaves a store archived and deletable when its history could not be erased", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const repos = yield* RepoClient
				let failing = true
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(RepoClient, {
						forLineage: (lineage) => {
							const versions = repos.forLineage(lineage)
							return {
								...versions,
								deleteRefsAndGc: (refs) =>
									failing
										? Effect.die(new Error("History offline"))
										: versions.deleteRefsAndGc(refs),
							}
						},
					}),
				)
				const call = (method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.map(
								Effect.promise(() => response.json()),
								(json) => ({ status: response.status, body: json as { readonly id: string } }),
							),
					)
				const { id } = (yield* call("POST", "/v1/memory_stores", { name: "Notes" })).body
				const path = `/v1/memory_stores/${id}`
				expect((yield* call("DELETE", path)).status).toBe(500)
				expect((yield* call("GET", path)).body).toMatchObject({ archived_at: expect.any(String) })
				expect((yield* call("GET", "/v1/memory_stores")).body).toMatchObject({ data: [] })
				failing = false
				expect((yield* call("DELETE", path)).status).toBe(200)
				expect((yield* call("GET", path)).status).toBe(404)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it.each(["before the store is marked", "after the store is gone"])(
	"leaves no version of a write that lands %s",
	async (when) => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const created = yield* call("POST", "/v1/memory_stores", { name: "Raced" })
					const { id } = (yield* Effect.promise(() => created.json())) as { readonly id: string }
					const storeId = MemoryStoreId.make(id)
					const drop = Effect.map(call("DELETE", `/v1/memory_stores/${id}`), (response) =>
						expect(response.status).toBe(200),
					)
					const repos = yield* RepoClient
					const write = Effect.flatMap(MemoryAccess, (memories) =>
						memories.write({
							storeId,
							memoryId: MemoryId.make("mem_raced"),
							path: "/late.md",
							content: "private note",
							content_sha256: "0".repeat(64),
							content_size_bytes: 12,
							precondition: { type: "none" },
							sessionId: null,
						}),
					)
					if (when === "after the store is gone") {
						const written = yield* Effect.exit(
							write.pipe(
								Effect.provideService(RepoClient, {
									forLineage: (lineage) => {
										const versions = repos.forLineage(lineage)
										return {
											...versions,
											applyFileChanges: (input) =>
												Effect.andThen(drop, versions.applyFileChanges(input)),
										}
									},
								}),
							),
						)
						expect(Exit.isFailure(written)).toBe(true)
					} else {
						const tenants = yield* TenantClient
						const raced = yield* makeApiHandler.pipe(
							Effect.provideService(TenantClient, {
								...tenants,
								forTenant: (workspace) => {
									const tenant = tenants.forTenant(workspace)
									return {
										...tenant,
										archiveMemoryStoreV2: (input) =>
											Effect.andThen(Effect.orDie(write), tenant.archiveMemoryStoreV2(input)),
									}
								},
							}),
						)
						const response = yield* sendRequest(raced.fetch, {
							method: "DELETE",
							path: `/v1/memory_stores/${id}`,
							headers: AUTH_HEADERS,
						})
						expect(response.status).toBe(200)
					}
					expect(yield* repos.forLineage(`mem:${id}`).listRefs()).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
