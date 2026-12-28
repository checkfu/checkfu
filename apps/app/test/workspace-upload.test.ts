// @vitest-environment happy-dom
import { fireEvent, waitFor } from "@testing-library/dom"
import { Schema } from "effect"
import { BrowserHost, Html } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { WorkspaceFileUpload } from "../src/pages/WorkspaceFiles.ts"
import { button, click, mountRoute, mountView, settle, stubApi } from "./native-dom.ts"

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

it.each(["pending", "failed"])(
	"keeps a %s library upload through Back to Session files",
	async (phase) => {
		const gate = Promise.withResolvers<{ status: number; body: unknown }>()
		const saved = {
			type: "file",
			id: "file_report",
			filename: "report.txt",
			origin: { type: "upload" },
			size: 5,
			created_at: "2026-01-01T00:00:00Z",
			content_type: "text/plain",
			expires_at: null,
		}
		const sent = stubApi(({ method, path }) => {
			if (path === "/auth/session") {
				return { status: 204, body: null }
			}
			if (method === "POST") {
				return phase === "pending" ? gate.promise : { status: 503, body: {} }
			}
			if (path === "/v1/files/file_report") {
				return { body: saved }
			}
			return { body: { data: [], next_page: null } }
		})
		const page = await mountRoute("/files?session_id=sess_1")
		try {
			await page.findByRole("heading", { name: "Session files" })
			const link = page.container.querySelector<HTMLAnchorElement>('main a[href="/files"]')!
			await click(link)
			await click(await page.findByRole("button", { name: "Upload file" }))
			fireEvent.change(page.container.querySelector('input[type="file"]')!, {
				target: { files: [new File(["hello"], saved.filename)] },
			})
			await page.findByRole("button", {
				name: phase === "failed" ? "Retry upload" : "Cancel upload",
			})
			await page.back()
			await page.findByRole("heading", { name: "Session files" })
			expect(page.container.textContent).toContain(saved.filename)
			await page.navigate("/files")
			await settle()
			if (phase === "failed") {
				expect(button(page.container, "Retry upload").disabled).toBe(false)
				await click(button(page.container, "Cancel upload"))
				expect(button(page.container, "Close upload").disabled).toBe(false)
			} else {
				gate.resolve({ status: 201, body: saved })
				await waitFor(() => expect(sent.some((r) => r.path === "/v1/files/file_report")).toBe(true))
			}
			expect(sent.filter((r) => r.method === "POST")).toHaveLength(1)
		} finally {
			gate.resolve({ status: 201, body: saved })
			await page.unmount()
		}
	},
)
