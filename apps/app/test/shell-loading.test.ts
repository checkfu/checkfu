// @vitest-environment happy-dom
import { Schema } from "effect"
import { waitFor } from "@testing-library/dom"
import { Html } from "effect/ui/html"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mountRoute, settle, stubApi } from "./native-dom.ts"

const held = vi.hoisted(() => {
	let open: () => void = () => undefined
	const gate = new Promise<void>((resolve) => {
		open = resolve
	})
	return { gate, open, started: [] as Array<string> }
})

// A screen's chunk, counted when it is asked for. The vaults one is held back until a test lets it in.
vi.mock("../src/pages/Webhooks.ts", () => {
	held.started.push("webhooks")
	return { Webhooks: undefined }
})
vi.mock("../src/pages/FileLibrary.ts", () => {
	held.started.push("files")
	return { FileLibrary: undefined }
})
vi.mock("../src/pages/VaultsIndex.ts", async () => {
	held.started.push("vaults")
	await held.gate
	const VaultsIndex = Html.component({
		name: "VaultsIndex",
		props: Schema.Struct({}),
		model: Schema.Null,
		message: Schema.Never,
		restore: false,
	}).make({
		init: () => null,
		update: ($) => $.model,
		view: (h) => h.h1("Vaults, drawn"),
	})
	return { VaultsIndex }
})

beforeEach(() => {
	stubApi(({ path }) =>
		path === "/auth/session"
			? { status: 204, body: null }
			: { body: { data: [], next_page: null, prev_page: null } },
	)
	// The browser is never idle here, so only the pointer asks for a chunk.
	vi.stubGlobal("requestIdleCallback", () => 0)
})
afterEach(() => {
	vi.unstubAllGlobals()
})

it("asks for a screen's chunk when the pointer comes to its sidebar link", async () => {
	const page = await mountRoute("/api-keys")
	await settle()
	expect(held.started).toEqual([])
	const link = [
		...page.container.querySelectorAll<HTMLAnchorElement>("#dashboard-navigation a"),
	].find((candidate) => candidate.textContent.trim() === "Webhooks")
	if (link === undefined) {
		throw new Error("No Webhooks link in the sidebar.")
	}
	// The watch starts after the shell is drawn: the pointer is brought until it is listening.
	await waitFor(() => {
		link.dispatchEvent(new Event("pointerover", { bubbles: true }))
		expect(held.started).toEqual(["webhooks"])
	})
})

it("shows the shape of a page, not a word, while a screen's chunk is on its way", async () => {
	const page = await mountRoute("/vaults")
	await waitFor(() => expect(page.container.querySelector(".page-skeleton")).not.toBeNull())
	expect(page.queryByText("Loading…")).toBeNull()
	expect(page.container.querySelector(".page-skeleton")?.getAttribute("role")).toBe("status")
	held.open()
	await waitFor(() => expect(page.getByRole("heading", { name: "Vaults, drawn" })).toBeTruthy())
	expect(page.container.querySelector(".page-skeleton")).toBeNull()
	await settle()
})
