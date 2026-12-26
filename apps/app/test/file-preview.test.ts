import { afterEach, expect, it, vi } from "vitest"
import { loadFilePreview, previewKind } from "../src/file-preview.ts"

const file = { id: "file_source", content_type: "text/typescript", size: 12 }
afterEach(() => vi.unstubAllGlobals())

it("loads exact source text without interpreting its markup", async () => {
	const source = '<script>alert("source")</script>\n// café\n'
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(source)))
	expect(
		await loadFilePreview(
			{ ...file, size: new TextEncoder().encode(source).length },
			new AbortController().signal,
		),
	).toEqual({
		kind: "text",
		text: source,
		truncated: false,
	})
})

it.each([
	["text/plain; charset=windows-1252", [99, 97, 102, 233], "café"],
	["text/plain; ; charset=windows-1252;", [99, 97, 102, 233], "café"],
	['text/plain; title="note; charset=utf-8"; CHARSET="windows-1252"', [99, 97, 102, 233], "café"],
	["text/plain; charset=utf-16le", [99, 0, 97, 0, 102, 0, 233, 0], "café"],
	["text/plain; charset=unknown", [99, 97, 102, 195, 169], "café"],
	["text/plain; charset=", [99, 97, 102, 195, 169], "café"],
	['text/plain; charset="windows-1252', [99, 97, 102, 195, 169], "café"],
	["text/plain; metadata-charSet=windows-1252", [99, 97, 102, 195, 169], "café"],
	["text/plain; charset=UTF-8", [99, 97, 102, 233], "caf�"],
] as const)("decodes text using saved metadata %s", async (content_type, bytes, text) => {
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response(Uint8Array.from(bytes), {
				headers: { "content-type": "text/plain; charset=utf-8" },
			}),
	)
	expect(
		await loadFilePreview(
			{ ...file, content_type, size: bytes.length },
			new AbortController().signal,
		),
	).toEqual({ kind: "text", text, truncated: false })
})

it.each([
	["utf8", 65_535, [240, 159, 152, 128], 65_535],
	["UTF-16LE", 65_534, [61, 216, 0, 222], 32_767],
] as const)(
	"omits a split %s character only when the byte cap cuts through it",
	async (charset, prefix, suffix, length) => {
		const bytes = new Uint8Array(prefix + suffix.length).fill(97)
		if (charset === "UTF-16LE") {
			for (let index = 1; index < prefix; index += 2) {
				bytes[index] = 0
			}
		}
		bytes.set(suffix, prefix)
		vi.stubGlobal("fetch", async () => new Response(bytes))
		expect(
			await loadFilePreview(
				{ ...file, content_type: `text/plain; charset=${charset}`, size: bytes.length },
				new AbortController().signal,
			),
		).toEqual({ kind: "text", text: "a".repeat(length), truncated: true })
		const tail = bytes.subarray(prefix)
		vi.stubGlobal("fetch", async () => new Response(tail))
		expect(
			await loadFilePreview(
				{ ...file, content_type: `text/plain; charset=${charset}`, size: tail.length },
				new AbortController().signal,
			),
		).toEqual({ kind: "text", text: "😀", truncated: false })
	},
)

it("bounds the downloaded and retained preview when a server ignores Range", async () => {
	let cancelled = false
	let requests = 0
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
		expect(Object.fromEntries(new Headers(init.headers))).toEqual({ range: "bytes=0-65536" })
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
		const preview = await loadFilePreview({ ...file, size: 100_000 }, new AbortController().signal)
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
		await loadFilePreview(
			{ ...file, content_type: "image/png", size: 3 },
			new AbortController().signal,
		),
	).toEqual({
		kind: "image",
		source: "data:image/png;base64,AAH/",
	})
})

it.each(["text/plain", "image/png"])(
	"refuses an incomplete or contradictory 206 response for %s",
	async (content_type) => {
		for (const [range, body, length] of [
			["bytes 0-4/12", "first", "5"],
			["bytes 0-11/12", "first", "12"],
			["bytes 1-11/12", "hello world!", "12"],
			["bytes 0-11/13", "hello world!", "12"],
			["bytes 0-11/12", "hello world!x", "12"],
			["bytes 0-11/12", "hello world!", "13"],
			["bad range", "hello world!", "12"],
			[null, "hello world!", "12"],
		] as const) {
			const bodyStream = new Response(body).body
			vi.stubGlobal(
				"fetch",
				async () =>
					new Response(bodyStream, {
						status: 206,
						headers: {
							...(range === null ? {} : { "content-range": range }),
							"content-length": length,
						},
					}),
			)
			await expect(
				loadFilePreview({ ...file, content_type }, new AbortController().signal),
			).rejects.toThrow("Could not load")
			expect(bodyStream?.locked).toBe(false)
		}
	},
)

it.each([0, 12, 65_536, 65_537, 100_000])(
	"accepts the exact saved prefix for a %i byte text file",
	async (size) => {
		const expected = Math.min(size, 65_537)
		vi.stubGlobal("fetch", async () =>
			size === 0
				? new Response(null, { headers: { "content-length": "0" } })
				: new Response(new Uint8Array(expected).fill(97), {
						status: 206,
						headers: {
							"content-range": `bytes 0-${expected - 1}/${size}`,
							"content-length": String(expected),
						},
					}),
		)
		expect(await loadFilePreview({ ...file, size }, new AbortController().signal)).toEqual({
			kind: "text",
			text: "a".repeat(Math.min(size, 65_536)),
			truncated: size > 65_536,
		})
	},
)

it("checks all bytes for a full decoded response and ignores the encoded length", async () => {
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response("hello world!", {
				headers: { "content-encoding": "gzip", "content-length": "80" },
			}),
	)
	expect(await loadFilePreview(file, new AbortController().signal)).toEqual({
		kind: "text",
		text: "hello world!",
		truncated: false,
	})
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response("five", { headers: { "content-encoding": "gzip", "content-length": "80" } }),
	)
	await expect(loadFilePreview(file, new AbortController().signal)).rejects.toThrow(
		"Could not load",
	)
})

it("refuses a full response that claims to contain a different range", async () => {
	vi.stubGlobal(
		"fetch",
		async () =>
			new Response("hello world!", {
				headers: { "content-range": "bytes 9-20/21", "content-length": "12" },
			}),
	)
	await expect(loadFilePreview(file, new AbortController().signal)).rejects.toThrow(
		"Could not load",
	)
})

it("releases the response reader when a preview is aborted during a read", async () => {
	const aborter = new AbortController()
	const reading = Promise.withResolvers<void>()
	const body = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				aborter.signal.addEventListener("abort", () => controller.error(aborter.signal.reason), {
					once: true,
				})
			},
			pull() {
				reading.resolve()
				return new Promise<void>(() => {})
			},
		},
		{ highWaterMark: 0 },
	)
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		expect(init.signal).toBe(aborter.signal)
		return new Response(body)
	})
	const preview = loadFilePreview(file, aborter.signal)
	await reading.promise
	const reason = new DOMException("Preview closed", "AbortError")
	const failure = expect(preview).rejects.toBe(reason)
	aborter.abort(reason)
	await failure
	expect(body.locked).toBe(false)
})

it.each([
	[401, "Sign in again"],
	[404, "no longer available"],
	[503, "Could not load"],
] as const)("refuses a %s content response with a useful message", async (status, message) => {
	vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status })))
	await expect(loadFilePreview(file, new AbortController().signal)).rejects.toThrow(message)
})
