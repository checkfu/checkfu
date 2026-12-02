import { afterEach, expect, it, vi } from "vitest"
import { piSessionHelpers } from "./workerd/PiSessionStack.ts"

const cursor = "page + / & ="
const eventsPath = "/v1/sessions/sess_paging/events"
const memoriesPath = "/v1/memory_stores/mstr_paging/memories"

const api = (reply: (url: URL) => Response) => {
	const reads: Array<string> = []
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		reads.push(url.pathname + url.search)
		expect(request.method).toBe("GET")
		return reply(url)
	})
	return {
		reads,
		...piSessionHelpers({
			baseUrl: () => "http://127.0.0.1:1",
			agentId: () => "unused",
			environmentId: () => "unused",
		}),
	}
}

afterEach(() => vi.unstubAllGlobals())

it.each([3, 100])("reads all Session events past a first page of %s events", async (firstPage) => {
	const events = Array.from({ length: 101 }, (_, offset) => ({
		id: `evt_${offset}`,
		seq: offset + 1,
		type: offset === 100 ? "session.status_idle" : "user.message",
	}))
	const helper = api((url) => {
		expect(url.pathname).toBe(eventsPath)
		expect(url.searchParams.get("limit")).toBe("100")
		const page = url.searchParams.get("page")
		if (page === null) {
			return Response.json({ data: events.slice(0, firstPage), next_page: cursor })
		}
		expect(page).toBe(cursor)
		return Response.json({ data: events.slice(firstPage), next_page: null })
	})
	expect(await helper.listAllEvents("sess_paging")).toEqual(events)
	expect(helper.reads).toEqual([
		eventsPath + "?limit=100",
		eventsPath + "?" + new URLSearchParams({ limit: "100", page: cursor }),
	])
})

it("reads each of 51 Memories exactly once after both lists succeed", async () => {
	const entries = Array.from({ length: 51 }, (_, offset) => ({
		id: `mem_${offset}`,
		path: `/entry-${offset}.md`,
	}))
	const helper = api((url) => {
		if (url.pathname !== memoriesPath) {
			const entry = entries.find(({ id }) => url.pathname === `${memoriesPath}/${id}`)
			if (entry === undefined) {
				throw new Error("Unexpected Memory detail.")
			}
			return Response.json({ content: entry.id })
		}
		const page = url.searchParams.get("page")
		if (page === null) {
			return Response.json({ data: entries.slice(0, 50), next_page: cursor })
		}
		expect(page).toBe(cursor)
		return Response.json({ data: entries.slice(50), next_page: null })
	})
	expect(await helper.storedMemories("mstr_paging")).toEqual(
		Object.fromEntries(entries.map(({ path, id }) => [path, id])),
	)
	expect(helper.reads).toEqual([
		memoriesPath,
		memoriesPath + "?" + new URLSearchParams({ page: cursor }),
		...entries.map(({ id }) => `${memoriesPath}/${id}`),
	])
})

it("returns an empty terminal page and rejects later list and detail failures", async () => {
	const empty = api(() => Response.json({ data: [], next_page: null }))
	expect(await empty.listAllEvents("sess_paging")).toEqual([])
	expect(empty.reads).toEqual([eventsPath + "?limit=100"])

	const later = api((url) =>
		url.searchParams.has("page")
			? Response.json({ error: "Unavailable" }, { status: 503 })
			: Response.json({ data: [], next_page: cursor }),
	)
	await expect(later.listAllEvents("sess_paging")).rejects.toThrow(/503/u)
	expect(later.reads).toHaveLength(2)

	const missing = api((url) =>
		url.pathname === memoriesPath
			? Response.json({ data: [{ id: "mem_missing", path: "/missing.md" }], next_page: null })
			: Response.json({ error: "Missing" }, { status: 404 }),
	)
	await expect(missing.storedMemories("mstr_paging")).rejects.toThrow(/404/u)
	expect(missing.reads).toEqual([memoriesPath, memoriesPath + "/mem_missing"])
})
