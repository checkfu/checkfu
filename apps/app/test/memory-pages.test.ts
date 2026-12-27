// @vitest-environment happy-dom
import type { JsonMemoryStore } from "@checkfu/sdk/client"
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import type { JsonMemoryEntry } from "../src/api.ts"
import {
	button,
	click,
	mountRoute,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

const at = "2026-11-27T00:00:00.000Z"
const store = {
	id: "mstore_notes",
	type: "memory_store",
	metadata: {},
	name: "Notes",
	description: "",
	created_at: at,
	updated_at: at,
	archived_at: null,
} satisfies JsonMemoryStore
const other = { ...store, id: "mstore_other", name: "Other notes" }
const endpoint = `/v1/memory_stores/${store.id}`
const memoriesPath = `${endpoint}/memories`

const row = (number: number, owner = store.id): JsonMemoryEntry => ({
	id: `mem_${number}`,
	type: "memory",
	memory_store_id: owner,
	path: `/note-${number}.md`,
	content_sha256: "a".repeat(64),
	content_size_bytes: 12,
	created_at: at,
	updated_at: at,
})

const open = async (
	reply: (
		cursor: string | null,
		method: string,
		owner: string,
	) => ReturnType<Parameters<typeof stubApi>[0]>,
	entries: ReadonlyArray<JsonMemoryEntry & { content: string; version: number }> = [],
) => {
	const requested: Array<string | null> = []
	const stores = new Map<string, JsonMemoryStore>([
		[store.id, store],
		[other.id, other],
	])
	const requests = stubApi(({ path, method }) => {
		const url = new URL(path, "https://dashboard.test")
		const entry = entries.find(
			({ id, memory_store_id }) =>
				url.pathname === `/v1/memory_stores/${memory_store_id}/memories/${id}`,
		)
		if (method === "GET" && entry !== undefined) {
			return { body: entry }
		}
		for (const [id, saved] of stores) {
			const base = "/v1/memory_stores/" + id
			if (url.pathname === base) {
				return { body: saved }
			}
			if (url.pathname === base + "/memories") {
				const cursor = url.searchParams.get("page")
				if (method === "GET" && id === store.id) {
					requested.push(cursor)
				}
				return reply(cursor, method, id)
			}
		}
		if (url.pathname === "/v1/memory_stores") {
			return { body: { data: [store], next_page: null } }
		}
		if (url.pathname === "/auth/session") {
			return { body: {} }
		}
		throw new Error(`Unexpected request ${path}`)
	})
	const page = await mountRoute(`/memory-stores/${store.id}`)
	await page.findByRole("heading", { name: store.name }, { timeout: 5000 })
	await page.findByText("/note-1.md")
	return {
		...page,
		requested,
		requests,
		archive: (id: string) => {
			const saved = stores.get(id)
			if (saved === undefined) {
				throw new Error("Unknown fixture store.")
			}
			stores.set(id, { ...saved, archived_at: at })
		},
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

const changeStore = (page: Awaited<ReturnType<typeof open>>, id: string) =>
	page.navigate(`/memory-stores/${id}`)

it("isolates drafts between stores and preserves a draft across refresh and paging", async () => {
	const saved = { ...row(3, other.id), path: "/other.md", content: "Other content", version: 1 }
	const page = await open(
		(cursor, method, owner) => {
			if (method === "POST") {
				return { status: 201, body: saved }
			}
			return {
				body: {
					data: [row(cursor === null ? 1 : 2, owner)],
					next_page: cursor === null ? "2" : null,
				},
			}
		},
		[saved],
	)
	const path = () => page.container.querySelector<HTMLInputElement>("#memory-path")
	const content = () => page.container.querySelector("textarea")
	await type(path(), "/private-note.md")
	await type(content(), "Only for the first store")
	await changeStore(page, other.id)
	await click(await page.findByRole("button", { name: "Keep editing" }))
	expect(path()?.value).toBe("/private-note.md")
	expect(content()?.value).toBe("Only for the first store")
	await changeStore(page, other.id)
	await click(await page.findByRole("button", { name: "Discard and leave" }))
	expect(await page.findByRole("heading", { name: other.name })).toBeDefined()
	expect(path()?.value).toBe("")
	expect(content()?.value).toBe("")
	await type(path(), "/other.md")
	await type(content(), "Other content")
	await refreshFromVisibility()
	await click(button(page.container, "Load more"))
	expect(await page.findByText("/note-2.md")).toBeDefined()
	expect(path()?.value).toBe("/other.md")
	expect(content()?.value).toBe("Other content")
	await submit(page.container.querySelector("form"))
	await page.findByRole("heading", { name: saved.path })
	expect(
		page.requests
			.filter(({ method }) => method === "POST")
			.map(({ path, body }) => ({ path, body })),
	).toEqual([
		{
			path: "/v1/memory_stores/" + other.id + "/memories",
			body: { path: "/other.md", content: "Other content" },
		},
	])
	await click(page.getByRole("link", { name: other.name }))
	await page.findByRole("heading", { name: other.name })
	await type(path(), "/disappears-after-archive.md")
	page.archive(other.id)
	await refreshFromVisibility()
	expect(await page.findByText(/An archived store is read-only/)).toBeDefined()
	expect(path()).toBeNull()
	expect(content()).toBeNull()
	await changeStore(page, store.id)
	expect(await page.findByRole("heading", { name: store.name })).toBeDefined()
	expect(path()?.value).toBe("")
	expect(content()?.value).toBe("")
}, 30_000)

it("keeps delayed archive failure feedback isolated between stores", async () => {
	const page = await open((_cursor, _method, owner) => ({
		body: { data: [row(1, owner)], next_page: null },
	}))
	const fallback = globalThis.fetch
	const started = Promise.withResolvers<void>()
	const reply = Promise.withResolvers<Response>()
	const heldPath = endpoint + "/archive"
	vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).startsWith(heldPath) && init?.method === "POST") {
			started.resolve()
			return reply.promise
		}
		return fallback(input, init)
	})
	try {
		await click(button(page.container, "Archive"))
		await click(await page.findByRole("button", { name: "Archive store" }))
		await started.promise
		await changeStore(page, other.id)
		expect(await page.findByRole("heading", { name: other.name })).toBeDefined()
		expect(button(page.container, "Archive").disabled).toBe(false)
		await type(page.container.querySelector<HTMLInputElement>("#memory-path"), "/other.md")
		await type(page.container.querySelector("textarea"), "Other store")

		reply.resolve(
			Response.json(
				{
					type: "error",
					error: {
						type: "conflict_error",
						message: "The first store could not be archived.",
					},
				},
				{ status: 409 },
			),
		)
		await settle()
		expect(page.container.querySelector<HTMLInputElement>("#memory-path")?.value).toBe("/other.md")
		expect(page.container.querySelector("textarea")?.value).toBe("Other store")
		expect(button(page.container, "Add memory").disabled).toBe(false)
		expect(button(page.container, "Archive").disabled).toBe(false)
		expect(page.container.querySelector('[role="alert"]')).toBeNull()
	} finally {
		reply.resolve(new Response(null, { status: 503 }))
	}
}, 30_000)

it("fetches one page at a time and keeps earlier rows across ten pages", async () => {
	const page = await open((cursor) => {
		const number = cursor === null ? 1 : Number(cursor)
		return { body: { data: [row(number)], next_page: number < 10 ? String(number + 1) : null } }
	})
	expect(page.requested).toEqual([null])
	for (let number = 2; number <= 10; number++) {
		await click(button(page.container, "Load more"))
		expect(page.getByText(`/note-${number}.md`)).toBeDefined()
	}
	expect(page.getByText("/note-1.md")).toBeDefined()
	expect(page.requested).toEqual([null, "2", "3", "4", "5", "6", "7", "8", "9", "10"])
	expect(page.queryByRole("button", { name: "Load more" })).toBeNull()
})

it.each(["missing", "blank", "repeated", "cyclic"] as const)(
	"stops on a %s cursor",
	async (kind) => {
		const page = await open((cursor) => {
			if (kind === "missing") {
				return { body: { data: [row(1)] } }
			}
			if (cursor === null) {
				return { body: { data: [row(1)], next_page: kind === "blank" ? "" : "2" } }
			}
			return {
				body: {
					data: [row(Number(cursor))],
					next_page: kind === "cyclic" && cursor === "2" ? "3" : "2",
				},
			}
		})
		if (kind === "repeated" || kind === "cyclic") {
			await click(button(page.container, "Load more"))
			if (kind === "cyclic") {
				await click(button(page.container, "Load more"))
			}
			expect(page.getByText("Listing stopped because the next page repeated.")).toBeDefined()
		}
		expect(page.queryByRole("button", { name: "Load more" })).toBeNull()
		expect(page.getByText("/note-1.md")).toBeDefined()
		expect(page.requested).toEqual(
			kind === "repeated" ? [null, "2"] : kind === "cyclic" ? [null, "2", "3"] : [null],
		)
	},
)

it("keeps existing rows if a continuation fails and lets the operator retry it", async () => {
	let failed = false
	const page = await open((cursor) => {
		if (cursor === null) {
			return { body: { data: [row(1)], next_page: "2" } }
		}
		if (!failed) {
			failed = true
			return {
				status: 503,
				body: {
					error: { type: "service_unavailable", message: "The list is temporarily unavailable." },
				},
			}
		}
		return { body: { data: [row(2)], next_page: null } }
	})
	await click(button(page.container, "Load more"))
	expect(page.getByText("The list is temporarily unavailable.")).toBeDefined()
	expect(page.getByText("/note-1.md")).toBeDefined()
	await click(button(page.container, "Load more"))
	expect(page.getByText("/note-2.md")).toBeDefined()
	expect(page.requested).toEqual([null, "2", "2"])
})

it("opens the new memory and shows it when the user returns to the store", async () => {
	let created = false
	const saved = { ...row(2), content: "Remember it.", version: 1 }
	const page = await open(
		(_cursor, method) => {
			if (method === "POST") {
				created = true
				return { status: 201, body: saved }
			}
			return { body: { data: created ? [row(1), row(2)] : [row(1)], next_page: null } }
		},
		[saved],
	)
	await type(page.container.querySelector<HTMLInputElement>("#memory-path"), "/note-2.md")
	await type(page.container.querySelector("textarea"), "Remember it.")
	await submit(page.container.querySelector("form"))
	await page.findByRole("heading", { name: saved.path })
	expect(page.container.querySelector("textarea")?.value).toBe(saved.content)
	await click(page.getByRole("link", { name: store.name }))
	expect(await page.findByRole("link", { name: saved.path })).toBeDefined()
})

it("keeps the first row visible while a continuation waits and cancels it on navigation", async () => {
	const page = await open(() => ({ body: { data: [row(1)], next_page: "2" } }))
	const fallback = globalThis.fetch
	let signal: AbortSignal | null | undefined
	vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).startsWith(memoriesPath)) {
			signal = init?.signal
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(signal?.reason), { once: true })
			})
		}
		return fallback(input, init)
	})
	await click(button(page.container, "Load more"))
	expect(page.getByText("/note-1.md")).toBeDefined()
	expect(button(page.container, "Loading…").disabled).toBe(true)
	expect(signal).toBeDefined()
	await page.navigate("/memory-stores")
	await waitFor(() => expect(signal?.aborted).toBe(true))
})

it("keeps unsaved text available to copy after a store is archived", async () => {
	const page = await open(() => ({ body: { data: [row(1, store.id)], next_page: null } }))
	await type(page.container.querySelector<HTMLInputElement>("#memory-path"), "/notes/new.md")
	await type(page.container.querySelector("textarea"), "Keep these words")
	page.archive(store.id)
	await refreshFromVisibility()
	await page.findByText(/An archived store is read-only/)
	expect(page.getByDisplayValue("/notes/new.md").hasAttribute("readonly")).toBe(true)
	expect(page.getByDisplayValue("Keep these words").hasAttribute("readonly")).toBe(true)
	expect(page.queryByRole("button", { name: "Add memory" })).toBeNull()
	await changeStore(page, other.id)
	await click(await page.findByRole("button", { name: "Keep editing" }))
	expect(page.getByDisplayValue("Keep these words")).toBeDefined()
})

it("asks for sign-in when loading the next page with a draft expires", async () => {
	const page = await open((cursor) =>
		cursor === null
			? { body: { data: [row(1, store.id)], next_page: "2" } }
			: {
					status: 401,
					body: { type: "error", error: { type: "authentication_error", message: "Expired" } },
				},
	)
	await type(page.container.querySelector("textarea"), "Unfinished")
	await click(button(page.container, "Load more"))
	expect(await page.findByText(/Your draft is still here/)).toBeDefined()
})
