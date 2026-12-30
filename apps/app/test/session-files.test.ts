// @vitest-environment happy-dom
import { Component } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { Effect, Schema } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import type { JsonSessionOutputs } from "../src/api.ts"
import { Navigate } from "../src/effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../src/effect-ui/query-result.ts"
import { ReadOutputs } from "../src/effect-ui/SessionData.ts"
import { SessionOutput } from "../src/pages/SessionOutput.ts"
import { button, click, flush, mountView, stubApi } from "./native-dom.ts"

const sessionId = "sess_record"

const FilesFixture = Html.component({
	name: "FilesFixture",
	props: Schema.Int,
	model: Schema.Null,
	message: Schema.Never,
	queries: { output: { query: ReadOutputs, args: () => ({ sessionId }) } },
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const result = h.queries.output
			return SessionOutput(h, {
				props: {
					sessionId,
					turn: h.props,
					writable: true,
					recovery: 0,
					waiting: result.waiting,
					output: valueOf(result),
					problem: errorOf(result),
				},
			})
		},
	})
	.pipe(Component.provide(ReadOutputs.layer))

const openFiles = (turn: number) =>
	mountView("/sessions/" + sessionId, (container) =>
		BrowserHost.mountEffect(FilesFixture, turn, container),
	)

const withOutput = async (
	output: JsonSessionOutputs,
	check: (container: HTMLElement) => Promise<void>,
	writable = true,
) => {
	const container = document.createElement("div")
	document.body.append(container)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* BrowserHost.mountEffect(
						SessionOutput,
						{ sessionId, turn: 0, recovery: 0, output, waiting: false, writable },
						container,
					)
					yield* Effect.promise(() => check(container))
				}),
			).pipe(Effect.provide(Navigate.layer(() => Promise.resolve()))),
		)
	} finally {
		container.remove()
	}
}
const path = `/v1/sessions/${sessionId}/outputs`
const at = "2026-11-28T00:00:00Z"
const file = {
	id: "file_report",
	type: "file",
	filename: "résumé.csv",
	content_type: "text/csv",
	size: 41,
	sha256: "a".repeat(64),
	origin: { type: "session", session_id: sessionId, turn: 2, path: "reports/résumé.csv" },
	created_at: at,
	expires_at: null,
} satisfies JsonSessionOutputs["files"][number]
const none = {
	type: "session_outputs",
	session_id: sessionId,
	status: "none",
	turn: 0,
	reason: null,
	recorded_at: null,
	files: [],
	skipped: [],
} satisfies JsonSessionOutputs
const saved = {
	...none,
	status: "saved",
	turn: 3,
	files: [file],
	recorded_at: at,
	skipped: [{ path: "huge.log", reason: "Larger than 1048576 bytes." }],
} satisfies JsonSessionOutputs

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

it("shows the first files of a long capture, and how many were not saved", () =>
	withOutput(
		{
			...saved,
			files: Array.from({ length: 31 }, (_, index) => ({
				...file,
				id: `file_${index}`,
				filename: `row ${index}.csv`,
				origin: { ...file.origin, turn: index === 30 ? 3 : 2 },
			})),
			skipped: [
				...Array.from({ length: 6 }, (_, index) => ({
					path: `link ${index}`,
					reason: "Not a regular file.",
				})),
				{
					path: "/mnt/session/outputs",
					reason: "601 files past the first 500, in path order, were not saved.",
				},
			],
		},
		(container) => {
			expect(container.querySelectorAll('[aria-label^="Download "]')).toHaveLength(20)
			expect(container.textContent).toContain("The newest 20 of 31 files.")
			expect(container.querySelector('[aria-label^="Download "]')?.getAttribute("aria-label")).toBe(
				"Download row 30.csv",
			)
			const all = [...container.querySelectorAll("a")].find(
				(link) => link.textContent === "See all files of this session",
			)
			expect(all?.getAttribute("href")).toBe(`/files?session_id=${sessionId}`)
			const skipped = container.querySelector("details")
			expect(skipped?.open).toBe(false)
			expect(skipped?.querySelector("summary")?.textContent).toBe(
				"Not everything was saved (7 reasons)",
			)
			expect(skipped?.textContent).toContain("link 5")
			expect(skipped?.textContent).toContain("601 files past the first 500")
			return Promise.resolve()
		},
	))

it.each([
	{ result: none, text: "No files saved yet." },
	{ result: { ...saved, files: [] }, text: "No files available from turn 3" },
	{ result: saved, text: "Saved in turn 3" },
])("shows the saved-file result for $text", async ({ result, text }) => {
	stubApi(() => ({ body: result }))
	const page = await openFiles(0)
	try {
		await waitFor(() => expect(page.container.textContent).toContain(text))
		if (result.files.length > 0) {
			expect(page.container.textContent).toContain("41 B · Turn 2 · reports/résumé.csv")
			expect(page.container.textContent).toContain("huge.log · Larger than 1048576 bytes.")
			expect(page.container.querySelector("time")?.getAttribute("datetime")).toBe(at)
		}
	} finally {
		await page.unmount()
	}
})

it("keeps the prior file tied to its own turn when a later capture is skipped", async () => {
	stubApi(() => ({
		body: {
			...saved,
			status: "skipped",
			turn: 7,
			reason: "The output directory disappeared.",
			skipped: [],
		},
	}))
	const page = await openFiles(7)
	try {
		await waitFor(() => expect(page.container.textContent).toContain("Capture skipped in turn 7"))
		expect(page.container.textContent).toContain("The output directory disappeared.")
		expect(page.container.textContent).toContain("Previously saved files")
		expect(page.container.textContent).toContain("41 B · Turn 2 · reports/résumé.csv")
	} finally {
		await page.unmount()
	}
})

it("shows a late capture after a transient output read failure without manual refresh", async () => {
	vi.useFakeTimers()
	const firstRecheck = Date.now() + 400
	const publishedAt = Date.now() + 5500
	let refused = false
	stubApi(() => {
		if (Date.now() >= firstRecheck && !refused) {
			refused = true
			return {
				status: 503,
				body: { type: "error", error: { type: "api_error", message: "Try again." } },
			}
		}
		return { body: Date.now() >= publishedAt ? { ...saved, turn: 4 } : saved }
	})
	const page = await openFiles(4)
	try {
		await flush(async () => {
			await vi.advanceTimersByTimeAsync(8000)
		})
		expect(refused).toBe(true)
		expect(page.container.textContent).toContain("Saved in turn 4")
		expect(page.container.textContent).toContain("résumé.csv")
	} finally {
		await page.unmount()
	}
})

it("bounds background capture reads, keeps prior bytes visible and allows manual recovery", async () => {
	vi.useFakeTimers()
	let outcome: JsonSessionOutputs = saved
	const sent = stubApi(() => ({ body: outcome }))
	const page = await openFiles(4)
	try {
		await vi.advanceTimersByTimeAsync(0)
		const initial = sent.length
		await flush(async () => {
			await vi.advanceTimersByTimeAsync(120_000)
		})
		const bounded = sent.length
		expect(bounded).toBeGreaterThan(0)
		expect(bounded - initial).toBeLessThanOrEqual(8)
		expect(page.container.textContent).toContain("résumé.csv")
		expect(page.container.textContent).toContain("Automatic checks stopped")
		expect(page.container.textContent).not.toContain("Waiting for files")
		await flush(async () => {
			await vi.advanceTimersByTimeAsync(120_000)
		})
		expect(sent).toHaveLength(bounded)
		outcome = { ...saved, turn: 4, files: [] }
		await flush(async () => {
			button(page.container, "Refresh files").click()
		})
		await flush(async () => {
			await vi.advanceTimersByTimeAsync(0)
		})
		expect(page.container.textContent).toContain("No files available from turn 4")
		expect(page.container.textContent).not.toContain("Saved in turn 4")
		expect(sent.map(({ path: target }) => target)).toEqual(
			Array.from({ length: bounded + 1 }, () => path),
		)
	} finally {
		await page.unmount()
	}
})

it("cancels the output read when the session page closes", async () => {
	let signal: AbortSignal | null | undefined
	vi.stubGlobal("fetch", (_input: string, init: RequestInit) => {
		signal = init.signal
		return new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(signal?.reason), { once: true })
		})
	})
	const page = await openFiles(4)
	expect(page.container.textContent).toContain("Loading saved files")
	expect(signal?.aborted).toBe(false)
	await page.unmount()
	expect(signal?.aborted).toBe(true)
})

it("uses HEAD before a native download and handles failed checks independently", async () => {
	const url = `/v1/files/${file.id}/content`
	const downloads: Array<{ href: string | null; suggested: string }> = []
	vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
		this: HTMLAnchorElement,
	) {
		downloads.push({ href: this.getAttribute("href"), suggested: this.download })
	})
	const statuses = [503, 401, 200, 404]
	let outcome: JsonSessionOutputs = saved
	const sent = stubApi(({ path, method }) => {
		if (method === "HEAD" && path === url) {
			const status = statuses.shift() ?? 500
			if (status === 404) {
				outcome = { ...saved, files: [] }
			}
			return { status, body: {} }
		}
		return { body: outcome }
	})
	const page = await openFiles(0)
	const download = () => {
		const control = page.container.querySelector<HTMLButtonElement>(
			`[aria-label="Download ${file.filename}"]`,
		)
		if (control === null) {
			throw new Error("Missing download action.")
		}
		return click(control)
	}
	try {
		await waitFor(() => expect(page.container.textContent).toContain(file.filename))
		await download()
		await waitFor(() => expect(page.container.textContent).toContain("Could not check résumé.csv."))
		await download()
		await waitFor(() =>
			expect(page.container.textContent).toContain("Sign in again to download saved files."),
		)
		expect(downloads).toEqual([])
		await download()
		await waitFor(() => expect(downloads).toEqual([{ href: url, suggested: "" }]))
		await download()
		await waitFor(() =>
			expect(page.container.textContent).toContain("No files available from turn 3"),
		)
		expect(page.container.textContent).toContain("résumé.csv is no longer available.")
		expect(downloads).toHaveLength(1)
		expect(sent.filter(({ method }) => method === "HEAD").map((request) => request.path)).toEqual([
			url,
			url,
			url,
			url,
		])
	} finally {
		await page.unmount()
	}
})

it("never resumes an offline download after the operator leaves the session", async () => {
	let online = true
	const delivered: Array<string> = []
	stubApi(({ method, path }) => {
		if (method === "HEAD") {
			if (!online) {
				throw new TypeError("Offline")
			}
			delivered.push(path)
		}
		return { body: saved }
	})
	const download = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => undefined)
	const page = await openFiles(0)
	try {
		await waitFor(() => expect(page.container.textContent).toContain(file.filename))
		await flush(async () => {
			online = false
			window.dispatchEvent(new Event("offline"))
		})
		const control = page.container.querySelector<HTMLButtonElement>(
			`[aria-label="Download ${file.filename}"]`,
		)
		if (control === null) {
			throw new Error("Missing download action.")
		}
		await click(control)
		expect(delivered).toHaveLength(0)
		await page.unmount()
		await flush(async () => {
			online = true
			window.dispatchEvent(new Event("online"))
		})
		expect(delivered).toHaveLength(0)
		expect(download).not.toHaveBeenCalled()
	} finally {
		online = true
		window.dispatchEvent(new Event("online"))
	}
})

it("cancels a native download preflight when the Files panel closes", async () => {
	let signal: AbortSignal | null | undefined
	const response = Promise.withResolvers<Response>()
	vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
		expect(init.method).toBe("HEAD")
		signal = init.signal
		return response.promise
	})
	const download = vi
		.spyOn(HTMLAnchorElement.prototype, "click")
		.mockImplementation(() => undefined)
	await withOutput(saved, async (container) => {
		const control = container.querySelector<HTMLButtonElement>(
			`[aria-label="Download ${file.filename}"]`,
		)
		expect(control).not.toBeNull()
		control?.click()
		await waitFor(() => expect(signal?.aborted).toBe(false))
	})
	expect(signal?.aborted).toBe(true)
	response.resolve(new Response(null, { status: 200 }))
	await response.promise
	await Promise.resolve()
	expect(download).not.toHaveBeenCalled()
})

it("reports a malformed capture response without interrupting the session view", async () => {
	stubApi(() => ({ body: { type: "session", id: sessionId } }))
	const page = await openFiles(0)
	try {
		await waitFor(() => expect(page.container.textContent).toContain("Could not load saved files."))
		expect(button(page.container, "Retry files")).toBeDefined()
	} finally {
		await page.unmount()
	}
})

it(
	"previews HTML as literal text and removes it when closed",
	{ tags: ["acceptance"] },
	async () => {
		const source = "<script>window.unexpected = true</script>\n<h1>Output</h1>"
		const html = {
			...file,
			filename: "index.html",
			content_type: "text/html",
			size: new TextEncoder().encode(source).byteLength,
		}
		const fetch = globalThis.fetch
		vi.stubGlobal("fetch", (input: string, init: RequestInit) =>
			input.endsWith("/content") ? Promise.resolve(new Response(source)) : fetch(input, init),
		)
		await withOutput({ ...saved, files: [html] }, async (container) => {
			await waitFor(() => expect(container.textContent).toContain("index.html"))
			const control = container.querySelector<HTMLButtonElement>(
				'[aria-label="Preview index.html"]',
			)
			if (control === null) {
				throw new Error("Missing preview action.")
			}
			control.click()
			await waitFor(() => expect(container.querySelector("pre code")?.textContent).toBe(source))
			expect(container.querySelector("script, h1")).toBeNull()
			control.click()
			await waitFor(() => expect(container.querySelector("pre code")).toBeNull())
		})
	},
)

it(
	"opens output history on demand and follows its cursor to the original file",
	{ tags: ["acceptance"] },
	async () => {
		const prior = {
			...file,
			id: "file_original",
			filename: "original.csv",
			origin: { ...file.origin, turn: 1 },
		}
		const capture = {
			type: "session_output_capture",
			session_id: sessionId,
			turn: 3,
			status: "saved",
			reason: null,
			files: [file],
			skipped: [],
			recorded_at: at,
		}
		const sent = stubApi(({ path }) => ({
			body: path.includes("/history")
				? path.includes("page=2")
					? { data: [{ ...capture, turn: 1, files: [prior] }], next_page: null }
					: { data: [capture], next_page: "2" }
				: saved,
		}))
		await withOutput(saved, async (container) => {
			await waitFor(() => expect(container.textContent).toContain(file.filename))
			expect(sent.some(({ path }) => path.includes("/history"))).toBe(false)
			button(container, "Output history").click()
			await waitFor(() => expect(container.textContent).toContain("Turn 3 · Saved"))
			button(container, "Older captures").click()
			await waitFor(() => expect(container.textContent).toContain("original.csv"))
			expect(container.querySelector('a[href="/sessions/new?file=file_original"]')).not.toBeNull()
			expect(container.textContent).toContain("Turn 1 · Saved")
			expect(container.textContent).not.toContain("Older captures")
			expect(
				sent
					.filter(({ path }) => path.includes("/history"))
					.map(({ path }) => Object.fromEntries(new URL(path, "https://app.test").searchParams)),
			).toEqual([
				{ order: "desc", limit: "10" },
				{ order: "desc", limit: "10", page: "2" },
			])
		})
	},
)

it.each([true, false])(
	"keeps downloads and checks permission to reuse saved files (write access %s)",
	async (writable) => {
		await withOutput(
			saved,
			async (container) => {
				await waitFor(() => expect(container.textContent).toContain("Download"))
				for (const action of ["Use in new session", "Use in new automation"]) {
					expect(container.textContent?.includes(action)).toBe(writable)
				}
			},
			writable,
		)
	},
)
