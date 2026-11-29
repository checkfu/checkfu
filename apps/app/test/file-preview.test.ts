import { afterEach, expect, it, vi } from "vitest"
import { loadFilePreview, previewKind } from "../src/file-preview.ts"

const file = { id: "file_source", content_type: "text/typescript", size: 29 }
afterEach(() => vi.unstubAllGlobals())

it("loads exact source text without interpreting its markup", async () => {
	const source = '<script>alert("source")</script>\n// café\n'
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(source)))
	expect(await loadFilePreview(file, new AbortController().signal)).toEqual({
		kind: "text",
		text: source,
		truncated: false,
	})
})

it("bounds the downloaded and retained preview when a server ignores Range", async () => {
	let cancelled = false
	let requests = 0
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
		expect(init.headers).toEqual({ range: "bytes=0-65536" })
		requests += 1
		return Promise.resolve(
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(128 * 1024).fill(97))
					},
					cancel() {
						cancelled = true
					},
				}),
			),
		)
	})
	const result = await loadFilePreview({ ...file, size: 10_000_000 }, new AbortController().signal)
	expect(result).toEqual({ kind: "text", text: "a".repeat(64 * 1024), truncated: true })
	expect(cancelled).toBe(true)
	expect(requests).toBe(1)
})

it("renders a bounded preview and releases the reader while the producer cancels", async () => {
	const cancelling = Promise.withResolvers<void>()
	const fetcher = globalThis.fetch
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(65_537).fill(97))
		},
		cancel() {
			return cancelling.promise
		},
	})
	try {
		globalThis.fetch = async () => new Response(body)
		const preview = await loadFilePreview(file, new AbortController().signal)
		expect(preview).toEqual({ kind: "text", text: "a".repeat(65_536), truncated: true })
		expect(body.locked).toBe(false)
	} finally {
		cancelling.resolve()
		globalThis.fetch = fetcher
	}
}, 1000)

it("rejects repeated reads that yield no bytes and releases the reader", async () => {
	const fetcher = globalThis.fetch
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array())
		},
	})
	try {
		globalThis.fetch = async () => new Response(body)
		await expect(loadFilePreview(file, new AbortController().signal)).rejects.toThrow(
			"preview response stopped sending data",
		)
		expect(body.locked).toBe(false)
	} finally {
		globalThis.fetch = fetcher
	}
}, 1000)

it("shows no image preview for active content, unknown binary types, or oversized images", () => {
	expect(previewKind({ ...file, content_type: "image/svg+xml" })).toBe("text")
	expect(previewKind({ ...file, content_type: "text/html" })).toBe("text")
	expect(previewKind({ ...file, content_type: "application/octet-stream" })).toBeUndefined()
	expect(
		previewKind({ ...file, content_type: "image/png", size: 2 * 1024 * 1024 + 1 }),
	).toBeUndefined()
})

it("loads a permitted image as data with its exact bytes and MIME type", async () => {
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(new Uint8Array([0, 1, 255]))))
	expect(
		await loadFilePreview({ ...file, content_type: "image/png" }, new AbortController().signal),
	).toEqual({
		kind: "image",
		source: "data:image/png;base64,AAH/",
	})
})

it.each([
	[401, "Sign in again"],
	[404, "no longer available"],
	[503, "Could not load"],
] as const)("refuses a %s content response with a useful message", async (status, message) => {
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status })))
	await expect(loadFilePreview(file, new AbortController().signal)).rejects.toThrow(message)
})
