import { afterEach, expect, it, vi } from "vitest"
import { checkfu } from "../src/api.ts"
import { stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("follows an empty history page to the first user task and preserves its literal blocks", async () => {
	const content = [
		{ type: "text", text: "  Keep literal code.\n" },
		{ type: "text", text: "café\n" },
	]
	const requests = stubApi(({ path }) => ({
		body: new URL(path, "https://dashboard.test").searchParams.has("page")
			? { data: [{ id: "event_first", type: "user.message", content }], next_page: "3" }
			: { data: [], next_page: "2" },
	}))
	expect(await checkfu.sessions.startingEvents("sess_source")).toEqual([
		{ type: "user.message", content },
	])
	expect(
		requests.map(({ path }) => {
			const url = new URL(path, "https://dashboard.test")
			return [
				url.pathname,
				url.searchParams.get("order"),
				url.searchParams.get("limit"),
				url.searchParams.getAll("types"),
				url.searchParams.get("page"),
			]
		}),
	).toEqual([
		["/v1/sessions/sess_source/events", "asc", "1", ["user.message"], null],
		["/v1/sessions/sess_source/events", "asc", "1", ["user.message"], "2"],
	])
})

it("refuses a repeated history cursor instead of fetching indefinitely", async () => {
	const requests = stubApi(() => ({ body: { data: [], next_page: "2" } }))
	await expect(checkfu.sessions.startingEvents("sess_source")).rejects.toThrow(
		"history cursor repeated",
	)
	expect(requests).toHaveLength(2)
})

it("allows a session with no messages to start an empty task draft", async () => {
	stubApi(() => ({ body: { data: [], next_page: null } }))
	expect(await checkfu.sessions.startingEvents("sess_source")).toEqual([])
})
