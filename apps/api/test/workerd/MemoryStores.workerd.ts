import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { memoryStoreProjectDefinition } from "@checkfu/sdk/ResourceConfiguration"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { MemorySnapshot, MemoryStoreSnapshot } from "@checkfu/sdk/Schemas"
import type { MemoryListItem } from "@checkfu/sdk/Api"
import { afterAll, beforeAll, expect, it } from "vitest"
import { apiAt, sha256Hex as sha256, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

type StoreBody = typeof MemoryStoreSnapshot.Encoded
type MemoryBody = typeof MemorySnapshot.Encoded
type ListedMemory = typeof MemoryListItem.Encoded

let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const { apiJson } = apiAt(() => worker.baseUrl)

beforeAll(async () => {
	const unusedProvider = "http://127.0.0.1:1"
	worker = await startAlchemyDev(unusedProvider, unusedProvider)
}, 420_000)
afterAll(async () => {
	await worker?.stop()
}, 60_000)

const refused = (message: string) => ({ status: 409, body: { error: { message } } })
const anyString: unknown = expect.any(String)

const workspaceApi = async (signal: AbortSignal) => {
	const workspace = await apiJson<{ id: string }>("/v1/workspaces", {
		method: "POST",
		body: { name: "Memory" },
		signal,
	})
	expect(workspace.status).toBe(201)
	return <T = unknown>(
		method: string,
		path: string,
		body?: unknown,
		headers?: Record<string, string>,
	) =>
		apiJson<T>(path, {
			method,
			body,
			headers: { ...headers, [WORKSPACE_HEADER]: workspace.body.id },
			signal,
		})
}

it(
	"rejects misplaced archive guards before changing a Memory Store",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Reports" })).body
		const path = `/v1/memory_stores/${store.id}`
		const archive = path + "/archive"
		const hash = sha256(canonicalJson(memoryStoreProjectDefinition(store)))
		const current = archive + "?configuration_sha256=" + hash
		const stale = "0".repeat(64)
		const guard = { configuration_sha256: stale }
		for (const [url, body] of [
			[archive, guard],
			[archive, {}],
			[current, guard],
		] as const) {
			const response = await request("POST", url, body)
			expect(response.status).toBe(400)
			expect(response.body).toMatchObject({
				error: { message: expect.stringContaining("configuration_sha256 in the query") as unknown },
			})
		}
		expect((await request("GET", path)).body).toEqual(store)
		const refused = await request("POST", archive + "?configuration_sha256=" + stale)
		expect(refused.status).toBe(409)
		expect(refused.body).toMatchObject({
			error: { message: expect.stringContaining("send the hash of what it holds now") as unknown },
		})
		expect((await request("POST", current)).status).toBe(200)
	},
)

it(
	"says how to start a session again after a store it mounts was archived",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const post = <T = unknown>(path: string, body?: unknown) => request<T>("POST", path, body)
		const { body: store } = await post<StoreBody>("/v1/memory_stores", { name: "Notes" })
		const mount = { type: "memory_store", memory_store_id: store.id }
		const makeAgent = async (memory_stores: ReadonlyArray<typeof mount>) => {
			const created = await post<{ id: string }>("/v1/agents", {
				name: "Agent",
				model: TEST_MODEL,
				memory_stores,
			})
			expect(created.status).toBe(201)
			return created.body.id
		}
		const naming = await makeAgent([mount])
		const plain = await makeAgent([])
		await post(`/v1/memory_stores/${store.id}/archive`)

		const mounting = refused(
			`Memory store ${store.id} is archived. Remove it from resources, or from the agent's memory_stores if the agent names it.`,
		)
		expect(await post("/v1/sessions", { agent: naming })).toMatchObject(mounting)
		expect(await post(`/v1/agents/${naming}/message`, { input: "Hi" })).toMatchObject(mounting)
		expect(await post("/v1/sessions", { agent: plain, resources: [mount] })).toMatchObject(mounting)
		expect(await post(`/v1/agents/${plain}`, { memory_stores: [mount] })).toMatchObject(
			refused(`Memory store ${store.id} is archived. Remove it from memory_stores.`),
		)
		expect((await post(`/v1/agents/${naming}`, { memory_stores: [] })).status).toBe(200)
		expect((await post("/v1/sessions", { agent: naming })).status).toBe(201)
	},
)

it(
	"creates, reads, renames, lists, archives and deletes a store",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const created = await request<StoreBody>("POST", "/v1/memory_stores", {
			name: "User Preferences",
			description: "Per-user preferences.",
		})
		expect(created.status).toBe(201)
		const store = created.body
		expect(store).toEqual({
			id: expect.stringMatching(/^memstore_/) as unknown,
			type: "memory_store",
			name: "User Preferences",
			description: "Per-user preferences.",
			memory_count: 0,
			metadata: {},
			created_at: anyString,
			updated_at: store.created_at,
			archived_at: null,
		})
		const path = `/v1/memory_stores/${store.id}`
		expect((await request("GET", path)).body).toEqual(store)

		const renamed = (await request<StoreBody>("POST", path, { name: "Preferences" })).body
		expect([renamed.name, renamed.description]).toEqual(["Preferences", "Per-user preferences."])

		const bare = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Bare" })).body
		expect(bare.description).toBe("")
		expect(bare.id).not.toBe(store.id)

		const listed = async () => {
			const { body } = await request<{ data: ReadonlyArray<StoreBody> }>(
				"GET",
				"/v1/memory_stores?include_archived=true",
			)
			return body.data.map(({ name, archived_at }) => [name, archived_at === null])
		}
		expect(await listed()).toEqual([
			["Bare", true],
			["Preferences", true],
		])

		const firstPage = (
			await request<{ data: ReadonlyArray<StoreBody>; next_page: string | null }>(
				"GET",
				"/v1/memory_stores?limit=1",
			)
		).body
		expect(firstPage).toEqual({ data: [bare], next_page: anyString })
		const nextPage = (
			await request(
				"GET",
				`/v1/memory_stores?limit=1&page=${encodeURIComponent(firstPage.next_page ?? "")}`,
			)
		).body
		expect(nextPage).toEqual({ data: [renamed], next_page: null })

		const archived = (await request<StoreBody>("POST", `${path}/archive`)).body
		expect(archived.archived_at).not.toBeNull()
		expect(await listed()).toEqual([
			["Bare", true],
			["Preferences", false],
		])
		const active = (await request<{ data: ReadonlyArray<StoreBody> }>("GET", "/v1/memory_stores"))
			.body
		expect(active.data.map(({ name }) => name)).toEqual(["Bare"])
		expect((await request("POST", `${path}/archive`)).status).toBe(200)
		expect((await request("POST", path, { name: "Too late" })).status).toBe(409)

		const deleted = await request("DELETE", path)
		expect(deleted.body).toEqual({ id: store.id, type: "memory_store_deleted" })
		expect((await request("GET", path)).status).toBe(404)
		expect((await request("DELETE", path)).status).toBe(404)
		expect(await listed()).toEqual([["Bare", true]])
		expect((await request("POST", `${path}/archive`)).status).toBe(404)
		expect((await request("GET", "/v1/memory_stores/memstore_missing")).status).toBe(404)

		for (const body of [{}, { name: "" }, { name: "x".repeat(257) }, { name: 7 }]) {
			expect((await request("POST", "/v1/memory_stores", body)).status).toBe(400)
		}
	},
)

it(
	"counts the memories a store holds, on the store and in the list",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Counted" })).body
		const path = `/v1/memory_stores/${store.id}`
		const counts = async () => {
			const one = await request<StoreBody>("GET", path)
			const list = await request<{ data: ReadonlyArray<StoreBody> }>("GET", "/v1/memory_stores")
			return [one.body.memory_count, ...list.body.data.map(({ memory_count }) => memory_count)]
		}
		const write = async (at: string, content: string) =>
			(await request<MemoryBody>("POST", `${path}/memories`, { path: at, content })).body
		const first = await write("/a.md", "one")
		const second = await write("/b.md", "two")
		expect(await counts()).toEqual([2, 2])

		expect(await write("/b.md", "two")).toEqual(second)
		expect(await counts()).toEqual([2, 2])

		await request("DELETE", `${path}/memories/${first.id}`)
		expect(await counts()).toEqual([1, 1])
	},
)

it(
	"gives a retried create the same store and refuses the key for a different one",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const create = (name: string) =>
			request<StoreBody>("POST", "/v1/memory_stores", { name }, { "idempotency-key": "k1" })
		const first = (await create("Team")).body
		const second = (await create("Team")).body
		expect(second).toEqual(first)
		const reused = await create("Other")
		expect(reused.status).toBe(409)
		expect(reused.body).toMatchObject({
			error: { code: "idempotency_key_reused" },
		})
		const path = `/v1/memory_stores/${first.id}`
		expect((await request("POST", path, { name: "Renamed" })).status).toBe(200)
		expect((await create("Team")).body).toEqual(first)
		expect((await request("POST", `${path}/archive`)).status).toBe(200)
		expect((await create("Team")).body).toEqual(first)
		expect((await request("DELETE", path)).status).toBe(200)
		const afterDelete = await create("Team")
		expect(afterDelete.status).toBe(201)
		expect(afterDelete.body).toEqual(first)
	},
)

it(
	"stores memories by path with their hash and size, and lists them without content",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Notes" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const create = (path: string, content: string) =>
			request<MemoryBody>("POST", base, { path, content })

		const created = await create("/preferences/formatting.md", "Tabs, not spaces. ✓")
		expect(created.status).toBe(201)
		const formatting = created.body
		expect(formatting).toMatchObject({
			id: expect.stringMatching(/^mem_/) as unknown,
			type: "memory",
			memory_store_id: store.id,
			path: "/preferences/formatting.md",
			content: "Tabs, not spaces. ✓",
			content_sha256: sha256("Tabs, not spaces. ✓"),
			content_size_bytes: 21,
			version: 1,
		})
		const replay = await create("/preferences/formatting.md", "Tabs, not spaces. ✓")
		expect(replay.status).toBe(201)
		expect(replay.body).toEqual(formatting)
		expect((await create("/preferences/formatting.md", "again")).status).toBe(409)

		await create("/preferences/tone.md", "Brief.")
		await create("/preferences/archive/old.md", "Old.")
		await create("/todo.md", "Ship.")
		await create("/preferences-old/x.md", "Not under /preferences/.")

		const paths = async (query: string) => {
			const { body } = await request<{ data: ReadonlyArray<ListedMemory> }>(
				"GET",
				`${base}${query}`,
			)
			return body.data.map((entry) => entry.path)
		}
		expect(await paths("")).toEqual([
			"/preferences-old/x.md",
			"/preferences/archive/old.md",
			"/preferences/formatting.md",
			"/preferences/tone.md",
			"/todo.md",
		])
		expect(await paths("?path_prefix=/preferences/")).toEqual([
			"/preferences/archive/old.md",
			"/preferences/formatting.md",
			"/preferences/tone.md",
		])
		expect(await paths("?path_prefix=/preferences/&depth=1")).toEqual([
			"/preferences/formatting.md",
			"/preferences/tone.md",
		])
		expect(await paths("?path_prefix=/&depth=1")).toEqual(["/todo.md"])
		expect((await request("GET", `${base}?path_prefix=/preferences`)).status).toBe(400)
		expect((await request("GET", `${base}?depth=2`)).status).toBe(400)

		const listed = (
			await request<{ data: ReadonlyArray<ListedMemory> }>(
				"GET",
				`${base}?path_prefix=/preferences/&depth=1`,
			)
		).body
		expect(listed.data[0]).toEqual({
			id: formatting.id,
			type: "memory",
			memory_store_id: store.id,
			path: "/preferences/formatting.md",
			content_sha256: formatting.content_sha256,
			content_size_bytes: 21,
			created_at: anyString,
			updated_at: anyString,
		})

		expect((await request("GET", `${base}/${formatting.id}`)).body).toMatchObject({
			id: formatting.id,
			content: "Tabs, not spaces. ✓",
		})

		for (const body of [
			{ path: "notes.md", content: "x" },
			{ path: "/a/../b.md", content: "x" },
			{ path: "/a//b.md", content: "x" },
			{ path: "/", content: "x" },
			{ path: "/big.md", content: "é".repeat(50_001) },
			{ path: "/huge.md", content: "x".repeat(100_001) },
			{ path: "/no-content.md" },
		]) {
			expect([body.path, (await request("POST", base, body)).status]).toEqual([body.path, 400])
		}
		expect((await create("/limit.md", "x".repeat(100_000))).status).toBe(201)
	},
)

it(
	"continues an ordered memory list across changes and scopes its token to the filters",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Notes" })).body
		const another = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Other" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const create = (path: string) => request("POST", base, { path, content: "note" })
		for (const path of [
			"/todo/z.md",
			"/todo/b.md",
			"/todo/a.md",
			"/todo/sub/child.md",
			"/outside.md",
		]) {
			expect((await create(path)).status).toBe(201)
		}
		const filters = "path_prefix=%2Ftodo%2F&depth=1"
		const first = (
			await request<{
				readonly data: ReadonlyArray<ListedMemory>
				readonly next_page: string
			}>("GET", `${base}?${filters}&limit=2`)
		).body
		expect(first.data.map(({ path }) => path)).toEqual(["/todo/a.md", "/todo/b.md"])
		expect(first.next_page).toEqual(anyString)
		expect((await request("DELETE", `${base}/${first.data[1]?.id}`)).status).toBe(200)
		expect((await create("/todo/c.md")).status).toBe(201)
		const suffix = `&page=${encodeURIComponent(first.next_page)}`
		const tail = (
			await request<{
				readonly data: ReadonlyArray<ListedMemory>
				readonly next_page: null
			}>("GET", `${base}?${filters}&limit=3${suffix}`)
		).body
		expect(tail.data.map(({ path }) => path)).toEqual(["/todo/c.md", "/todo/z.md"])
		expect(tail.next_page).toBeNull()
		for (const path of [
			`${base}?path_prefix=%2Ftodo%2F&depth=0${suffix}`,
			`${base}?path_prefix=%2Felse%2F&depth=1${suffix}`,
			`/v1/memory_stores/${another.id}/memories?${filters}${suffix}`,
			`${base}?${filters}&page=bad-token`,
		]) {
			expect((await request("GET", path)).status).toBe(400)
		}
	},
)

it(
	"takes any memory within its size however it escapes, and refuses text that is not Unicode",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Edges" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const tabs = await request<MemoryBody>("POST", base, {
			path: "/tabs.md",
			content: "\t".repeat(90_000),
		})
		expect(tabs.status).toBe(201)
		const written = tabs.body
		const updated = await request("POST", `${base}/${written.id}`, {
			content: "\t".repeat(89_999),
		})
		expect(updated.status).toBe(200)
		const broken = await request("POST", base, {
			path: "/broken.md",
			content: "half a pair: \ud800",
		})
		expect(broken.status).toBe(400)
	},
)

it(
	"refuses a path that would be both a memory and a directory of memories, in either order",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Notes" })).body
		const create = async (path: string) => {
			const res = await request<{ error?: { message: string } }>(
				"POST",
				`/v1/memory_stores/${store.id}/memories`,
				{ path, content: "x" },
			)
			return [res.status, res.body.error?.message] as const
		}
		expect((await create("/notes"))[0]).toBe(201)
		expect(await create("/notes/todo.md")).toEqual([
			409,
			"Memory path /notes/todo.md conflicts with /notes: a path cannot be both a memory and a directory of memories.",
		])
		expect((await create("/team/plan/q3.md"))[0]).toBe(201)
		expect(await create("/team")).toEqual([
			409,
			"Memory path /team conflicts with /team/plan/q3.md: a path cannot be both a memory and a directory of memories.",
		])
		expect((await create("/notes-archive"))[0]).toBe(201)
		expect((await create("/team/plan/q3.md.bak"))[0]).toBe(201)
		expect((await create("/team/plans"))[0]).toBe(201)

		expect((await request("DELETE", `/v1/memory_stores/${store.id}`)).status).toBe(200)
		const [status, message] = await create("/notes/after-delete.md")
		expect(status).toBe(404)
		expect(message).not.toContain("/notes")
	},
)

it(
	"updates and deletes a memory only as its precondition allows, and only in its own store",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Notes" })).body
		const other = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Other" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const memory = (
			await request<MemoryBody>("POST", base, { path: "/style.md", content: "Tabs." })
		).body
		const path = `${base}/${memory.id}`

		const stale = await request("POST", path, {
			content: "Spaces.",
			precondition: { type: "content_sha256", content_sha256: sha256("Something else.") },
		})
		expect(stale.status).toBe(409)
		const changed = {
			error: {
				message: `Memory ${memory.id} changed since it was read. Read it again before you repeat the request; a content_sha256 you send must be its current one.`,
			},
		}
		expect(stale.body).toMatchObject(changed)
		const taken = await request("POST", base, {
			path: "/style.md",
			content: "Other.",
		})
		expect(taken.status).toBe(409)
		expect(taken.body).toMatchObject({
			error: {
				message: "A memory already exists at /style.md. Update that one, or choose another path.",
			},
		})

		const guarded = (
			await request<MemoryBody>("POST", path, {
				content: "Two spaces.",
				precondition: { type: "content_sha256", content_sha256: memory.content_sha256 },
			})
		).body
		expect(guarded).toMatchObject({
			id: memory.id,
			content: "Two spaces.",
			content_sha256: sha256("Two spaces."),
			version: 2,
		})
		const plain = (await request<MemoryBody>("POST", path, { content: "Four spaces." })).body
		expect([plain.content, plain.version]).toEqual(["Four spaces.", 3])

		const elsewhere = `/v1/memory_stores/${other.id}/memories/${memory.id}`
		expect((await request("GET", elsewhere)).status).toBe(404)
		expect((await request("POST", elsewhere, { content: "x" })).status).toBe(404)
		expect((await request("DELETE", elsewhere)).status).toBe(404)
		expect((await request("GET", `${base}/mem_missing`)).status).toBe(404)
		expect((await request("POST", `${base}/mem_missing`, { content: "x" })).status).toBe(404)

		const kept = await request("DELETE", `${path}?expected_content_sha256=${sha256("Two spaces.")}`)
		expect(kept.status).toBe(409)
		expect(kept.body).toMatchObject(changed)
		const deleted = await request(
			"DELETE",
			`${path}?expected_content_sha256=${sha256("Four spaces.")}`,
		)
		expect(deleted.body).toEqual({ id: memory.id, type: "memory_deleted" })
		expect((await request("GET", path)).status).toBe(404)
		expect((await request("DELETE", path)).status).toBe(404)
		expect((await request("POST", path, { content: "back?" })).status).toBe(404)

		const again = (await request<MemoryBody>("POST", base, { path: "/style.md", content: "Back." }))
			.body
		expect([again.id, again.version]).toEqual([memory.id, 5])
	},
)

it(
	"makes an archived store's memories read-only and a deleted store's unreachable",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Notes" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const memory = (
			await request<MemoryBody>("POST", base, { path: "/style.md", content: "Tabs." })
		).body
		await request("POST", `/v1/memory_stores/${store.id}/archive`)

		expect((await request("GET", `${base}/${memory.id}`)).status).toBe(200)
		expect((await request("GET", base)).status).toBe(200)
		expect((await request("POST", base, { path: "/new.md", content: "x" })).status).toBe(409)
		expect((await request("POST", `${base}/${memory.id}`, { content: "x" })).status).toBe(409)
		expect((await request("DELETE", `${base}/${memory.id}`)).status).toBe(409)

		await request("DELETE", `/v1/memory_stores/${store.id}`)
		expect((await request("GET", `${base}/${memory.id}`)).status).toBe(404)
		expect((await request("GET", base)).status).toBe(404)
		expect((await request("POST", base, { path: "/new.md", content: "x" })).status).toBe(404)
	},
)

it(
	"commits just one of two concurrent edits based on the same memory hash",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "Shared" })).body
		const base = `/v1/memory_stores/${store.id}/memories`
		const made = await request<MemoryBody>("POST", base, {
			path: "/handoff.md",
			content: "Original",
		})
		expect(made.status).toBe(201)
		const path = `${base}/${made.body.id}`
		const precondition = { type: "content_sha256", content_sha256: made.body.content_sha256 }
		const edit = (content: string) => request<MemoryBody>("POST", path, { content, precondition })
		const [a, b] = await Promise.all([edit("One"), edit("Two")])
		expect([a.status, b.status].toSorted((left, right) => left - right)).toEqual([200, 409])
		const winner = a.status === 200 ? a : b
		const content = a.status === 200 ? "One" : "Two"
		expect(winner.body).toMatchObject({
			id: made.body.id,
			version: 2,
			content,
			content_sha256: sha256(content),
		})
		expect(await request("GET", path)).toEqual(winner)
	},
)

const MOUNT = "/mnt/memory/team-notes"
const teamNotes = async (request: Awaited<ReturnType<typeof workspaceApi>>) =>
	(
		await request<StoreBody>("POST", "/v1/memory_stores", {
			name: "Team Notes",
			description: "What the team has learned.",
		})
	).body

it(
	"answers a retried create with the session first admitted, whatever became of its store",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = await teamNotes(request)
		const agent = (
			await request<{ id: string }>("POST", "/v1/agents", { name: "Retry", model: TEST_MODEL })
		).body
		const environment = (
			await request<{ id: string }>("POST", "/v1/environments", { name: "Retry" })
		).body
		const create = (key: string, access?: string) =>
			request<{ id: string; resources: ReadonlyArray<{ name: string }> }>(
				"POST",
				"/v1/sessions",
				{
					agent: agent.id,
					environment_id: environment.id,
					resources: [
						{
							type: "memory_store",
							memory_store_id: store.id,
							...(access === undefined ? {} : { access }),
						},
					],
				},
				{ "idempotency-key": key },
			)
		const first = (await create("retry-1")).body
		expect(first.resources[0]?.name).toBe("Team Notes")

		await request("POST", `/v1/memory_stores/${store.id}`, { name: "Renamed" })
		const afterRename = await create("retry-1")
		expect(afterRename.status).toBe(201)
		expect(afterRename.body).toMatchObject({
			id: first.id,
			resources: [{ name: "Team Notes", mount_path: MOUNT }],
		})
		expect((await create("retry-1", "read_only")).status).toBe(409)

		await request("POST", `/v1/memory_stores/${store.id}/archive`)
		expect((await create("retry-1")).body).toMatchObject({ id: first.id })
		await request("DELETE", `/v1/memory_stores/${store.id}`)
		const afterDelete = await create("retry-1")
		expect(afterDelete.status).toBe(201)
		expect(afterDelete.body).toMatchObject({ id: first.id })
		expect((await create("retry-2")).status).toBe(404)
	},
)

it(
	"refuses a store that is missing, archived, attached twice or mounted where another is",
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const request = await workspaceApi(signal)
		const store = await teamNotes(request)
		const agent = await request<{ id: string }>("POST", "/v1/agents", {
			name: "Agent",
			model: TEST_MODEL,
		})
		const environment = await request<{ id: string }>("POST", "/v1/environments", { name: "Env" })
		const createSession = (resources: ReadonlyArray<object>) =>
			request<{ resources: ReadonlyArray<{ mount_path: string }> }>("POST", "/v1/sessions", {
				agent: agent.body.id,
				environment_id: environment.body.id,
				resources,
			})
		const mount = { type: "memory_store", memory_store_id: store.id }
		expect((await createSession([{ ...mount, memory_store_id: "memstore_nope" }])).status).toBe(404)
		expect((await createSession([mount, mount])).status).toBe(400)
		expect((await createSession([{ ...mount, access: "write_only" }])).status).toBe(400)
		expect((await createSession([{ ...mount, instructions: "x".repeat(4097) }])).status).toBe(400)

		const twin = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "team notes!" }))
			.body
		expect(
			(await createSession([mount, { type: "memory_store", memory_store_id: twin.id }])).status,
		).toBe(400)

		const unnamed = (await request<StoreBody>("POST", "/v1/memory_stores", { name: "!!!" })).body
		const mixed = (
			await createSession([
				mount,
				{ type: "memory_store", memory_store_id: unnamed.id },
				{ type: "github_repository", url: "https://github.com/acme/api" },
			])
		).body
		expect(mixed.resources.map((resource) => resource.mount_path)).toEqual([
			MOUNT,
			`/mnt/memory/${unnamed.id}`,
			"/workspace/api",
		])

		await request("POST", `/v1/memory_stores/${store.id}/archive`)
		expect((await createSession([mount])).status).toBe(409)
	},
)
