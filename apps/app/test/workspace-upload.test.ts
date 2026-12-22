// @vitest-environment happy-dom
import { fireEvent, waitFor } from "@testing-library/dom"
import { Schema } from "effect"
import { BrowserHost, Html } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { WorkspaceFileUpload } from "../src/pages/WorkspaceFiles.ts"
import { button, mountView, settle } from "./native-dom.ts"

const Pair = Html.component({
	name: "UploadPair",
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) =>
		h.div.children(
			h.input.attr("aria-label", "Draft"),
			WorkspaceFileUpload(h, { key: "first", props: { mode: "upload" } }),
			WorkspaceFileUpload(h, { key: "second", props: { mode: "upload" } }),
		),
})

afterEach(() => {
	vi.unstubAllGlobals()
})

it("keeps same-named upload attempts separate through cancellation, replacement and retry", async () => {
	const first = new File(["first"], "same.txt")
	const second = new File(["second"], "same.txt")
	const replacement = new File(["replacement"], "same.txt")
	const held = Promise.withResolvers<Response>()
	const aborted = vi.fn()
	const requests: Array<RequestInit> = []
	vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
		requests.push(init)
		if (init.body === first) {
			init.signal?.addEventListener("abort", aborted)
			return held.promise
		}
		return Promise.resolve(Response.json({}, { status: 503 }))
	})
	const page = await mountView("/files", (container) =>
		BrowserHost.mountEffect(Pair, {}, container),
	)
	try {
		const draft = page.container.querySelector<HTMLInputElement>("input[aria-label=Draft]")!
		draft.value = "keep"
		draft.focus()
		const pick = (index: number, file: File) =>
			fireEvent.change(page.container.querySelectorAll('input[type="file"]')[index]!, {
				target: { files: [file] },
			})
		pick(0, first)
		await waitFor(() => expect(requests).toHaveLength(1))
		pick(0, replacement)
		pick(1, second)
		await waitFor(() => expect(requests).toHaveLength(2))
		const key = (index: number) => new Headers(requests[index]?.headers).get("idempotency-key")
		expect(requests[1]?.body).toBe(second)
		expect(key(1)).toBeTruthy()
		expect(key(1)).not.toBe(key(0))
		button(page.container, "Cancel upload").click()
		await waitFor(() => expect(aborted).toHaveBeenCalledOnce())
		pick(0, replacement)
		await waitFor(() => expect(requests).toHaveLength(3))
		held.resolve(Response.json({ id: "late", filename: first.name }))
		await settle()
		const retries = [...page.container.querySelectorAll("button")].filter(
			(item) => item.textContent === "Retry upload",
		)
		expect(retries).toHaveLength(2)
		retries[1]!.click()
		await waitFor(() => expect(requests).toHaveLength(4))
		expect(requests[3]?.body).toBe(second)
		expect(key(3)).toBe(key(1))
		retries[0]!.click()
		await waitFor(() => expect(requests).toHaveLength(5))
		expect(requests[4]?.body).toBe(replacement)
		expect(key(4)).toBe(key(2))
		expect(key(4)).not.toBe(key(0))
		expect(document.activeElement).toBe(draft)
		expect(draft.value).toBe("keep")
	} finally {
		await page.unmount()
	}
})
