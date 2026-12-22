import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import type { CheckfuSdkError } from "../src/Errors.ts"
import { MAX_PART_UPLOAD_FILE_BYTES } from "../src/Limits.ts"

const id = "file_0123456789abcdef0123456789abcdef"
const etag = '"version"'
const common = { apiKey: "ck_test_key", baseURL: "http://localhost:1337" }
const effectContent = <T>(
	fetch: typeof globalThis.fetch,
	use: (client: typeof CheckfuClient.Service) => Effect.Effect<T, CheckfuSdkError>,
) =>
	Effect.runPromise(
		Effect.flatMap(CheckfuClient, use).pipe(
			Effect.provide(CheckfuClient.layerFetch({ ...common, fetch })),
		),
	)

it.each([
	{ status: 200, headers: { "content-length": "4" } },
	{ status: 206, headers: { "content-range": "bytes 1-3/9" } },
	{
		status: 206,
		headers: { "content-range": "bytes 9007199254740993-9007199254740995/9007199254740996" },
	},
])(
	"rejects a short identity response with status $status in both file facades",
	async ({ status, headers }) => {
		const fetch: typeof globalThis.fetch = async () =>
			new Response(Uint8Array.of(1, 2), { status, headers })
		const client = new Checkfu({ ...common, fetch, maxRetries: 0 })
		const error = { _tag: "APIConnectionError", transient: true }
		try {
			const request = client.files.bytes(id)
			await expect(request).rejects.toMatchObject(error)
			await expect(request.withResponse()).rejects.toMatchObject(error)
		} finally {
			await client.close()
		}
		await expect(
			effectContent(fetch, (sdk) => sdk.files.content(id, { maxRetries: 0 })),
		).rejects.toMatchObject(error)
	},
)

it.each([
	["bytes=2-3", "bytes 0-1/4"],
	["bytes=2-3", "bytes 2-2/4"],
	["bytes=2-99", "bytes 2-2/4"],
	["bytes=2-", "bytes 2-2/4"],
	["bytes=-2", "bytes 1-2/4"],
	["bytes=-4", "bytes 7-8/*"],
	["bytes=-1", "bytes 9007199254740993-9007199254740994/*"],
	["bytes=2-3", "bytes 2-4/*"],
	["bytes=0-1", null],
] as const)(
	"refuses a contradictory or missing interval for %s in both facades",
	async (range, interval) => {
		let calls = 0
		let cancellations = 0
		let reads = 0
		const fetch: typeof globalThis.fetch = async (input, init) => {
			calls += 1
			expect(new Request(input, init).headers.get("range")).toBe(range)
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						reads += 1
						controller.enqueue(Uint8Array.of(9, 9))
						controller.close()
					},
					cancel() {
						cancellations += 1
					},
				},
				{ highWaterMark: 0 },
			)
			return new Response(body, {
				status: 206,
				headers: {
					"content-length": "2",
					...(interval === null ? {} : { "content-range": interval }),
				},
			})
		}
		const headers = { RaNgE: range }
		const mismatch = {
			_tag: "APIConnectionError",
			transient: false,
			message: expect.stringContaining("does not match the requested byte range"),
		}
		const client = new Checkfu({
			...common,
			fetch,
			defaultHeaders: { range: "bytes=0-1" },
			maxRetries: 2,
		})
		try {
			const content = client.files.bytes(id, { headers })
			await expect(content).rejects.toMatchObject(mismatch)
			await expect(content.withResponse()).rejects.toMatchObject(mismatch)
		} finally {
			await client.close()
		}
		await expect(
			effectContent(fetch, (sdk) => sdk.files.download(id, { headers, maxRetries: 2 })),
		).rejects.toMatchObject(mismatch)
		expect(calls).toBe(2)
		expect(cancellations).toBe(2)
		expect(reads).toBe(0)
	},
)

it("retries a short file without exposing bytes from the unsuccessful response", async () => {
	const recovered = Uint8Array.of(0, 3, 128, 255)
	let calls = 0
	const client = new Checkfu({
		...common,
		maxRetries: 1,
		fetch: async () => {
			calls += 1
			return new Response(calls === 1 ? Uint8Array.of(9, 9) : recovered, {
				headers: { "content-length": "4", "request-id": `req_${calls}` },
			})
		},
	})
	try {
		const result = await client.files.bytes(id).withResponse()
		expect(result.data).toEqual(recovered)
		expect(result.requestId).toBe("req_2")
		expect(new Uint8Array(await result.response.arrayBuffer())).toEqual(recovered)
		expect(calls).toBe(2)
	} finally {
		await client.close()
	}
})

it("uses delivered bytes when the transport has decoded the file", async () => {
	const fetch: typeof globalThis.fetch = async () =>
		new Response(Uint8Array.of(6, 7), {
			headers: { "content-encoding": "gzip", "content-length": "256" },
		})
	expect(await effectContent(fetch, (sdk) => sdk.files.content(id))).toEqual(Uint8Array.of(6, 7))
})

it("accepts an empty file with an explicit zero length", async () => {
	const fetch: typeof globalThis.fetch = async () =>
		new Response(null, { headers: { "content-length": "0" } })
	expect(await effectContent(fetch, (sdk) => sdk.files.content(id, { maxBytes: 0 }))).toEqual(
		new Uint8Array(),
	)
})

it.each([
	{ status: 200, headers: { "content-length": "4" }, maxBytes: 3 },
	{ status: 206, headers: { "content-length": "4", "content-range": "bytes 1-2/9" } },
	{ status: 200, headers: { "content-length": "9007199254740992" } },
	{ status: 206, headers: { "content-range": "bytes 0-9007199254740992/*" } },
])(
	"cancels contradictory or oversized $status bodies before reading",
	async ({ status, headers, maxBytes }) => {
		let calls = 0
		let reads = 0
		let cancellations = 0
		const releaseCancel = Promise.withResolvers<void>()
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					reads += 1
					controller.enqueue(Uint8Array.of(1, 2))
					controller.close()
				},
				cancel() {
					cancellations += 1
					return releaseCancel.promise
				},
			},
			{ highWaterMark: 0 },
		)
		const client = new Checkfu({
			...common,
			fetch: async () => {
				calls += 1
				return new Response(body, { status, headers })
			},
		})
		try {
			await expect(client.files.bytes(id, { maxBytes })).rejects.toMatchObject({
				_tag: "APIConnectionError",
				transient: false,
			})
			expect(calls).toBe(1)
			expect(reads).toBe(0)
			expect(cancellations).toBe(1)
			expect(body.locked).toBe(false)
		} finally {
			releaseCancel.resolve()
			await client.close()
		}
	},
)

describe("conditional file downloads", () => {
	it.each([
		{
			status: 206,
			headers: { range: "bytes=1-2", "if-range": etag },
			contentRange: "bytes 1-2/4",
			expected: [127, 255],
		},
		{
			status: 206,
			headers: { range: "bytes=2-" },
			contentRange: "bytes 2-3/4",
			expected: [255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=-2" },
			contentRange: "bytes 2-3/4",
			expected: [255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=2-50" },
			contentRange: "bytes 2-3/4",
			expected: [255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=2-50" },
			contentRange: "bytes 2-3/*",
			expected: [255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=-2" },
			contentRange: "bytes 2-3/*",
			expected: [255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=-9" },
			contentRange: "bytes 0-3/*",
			expected: [0, 127, 255, 19],
		},
		{
			status: 206,
			headers: { range: "bytes=-9" },
			contentRange: "bytes 0-3/4",
			expected: [0, 127, 255, 19],
		},
		{
			status: 200,
			headers: { range: "bytes=1-2", "if-range": '"older"' },
			contentRange: null,
			expected: [0, 127, 255, 19],
		},
		{
			status: 304,
			headers: { "if-none-match": etag },
			contentRange: null,
			expected: [],
		},
	])(
		"decodes $status once for each facade and keeps the raw response",
		async ({ headers, status, expected, contentRange }) => {
			let calls = 0
			const fetch: typeof globalThis.fetch = async (input, init) => {
				calls += 1
				const request = new Request(input, init)
				expect(new URL(request.url).pathname).toBe("/v1/files/" + id + "/content")
				for (const [name, value] of Object.entries(headers)) {
					expect(request.headers.get(name)).toBe(value)
				}
				return new Response(status === 304 ? null : Uint8Array.from(expected), {
					status,
					headers: {
						etag,
						"content-type": "application/octet-stream",
						"request-id": "req_range",
						...(contentRange === null ? {} : { "content-range": contentRange }),
					},
				})
			}
			const client = new Checkfu({ ...common, fetch })
			try {
				const { data, response, requestId } = await client.files
					.bytes(id, { headers })
					.withResponse()
				expect([
					response.status,
					requestId,
					response.headers.get("etag"),
					response.headers.get("content-range"),
				]).toEqual([status, "req_range", etag, contentRange])
				expect(Array.from(data)).toEqual(expected)
				expect(response.body === null).toBe(status === 304)
				expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(expected)
				expect(calls).toBe(1)
			} finally {
				await client.close()
			}

			const effect = await effectContent(fetch, (client) =>
				client.files.download(id, { headers, withResponse: true }),
			)
			expect([
				effect.status,
				effect.requestId,
				effect.headers["etag"],
				effect.headers["content-range"] ?? null,
			]).toEqual([status, "req_range", etag, contentRange])
			expect(Array.from(effect.data)).toEqual(expected)
			expect(calls).toBe(2)
		},
	)

	it.each([
		[416, "UnexpectedStatusError", null],
		[401, "AuthenticationError", "authentication_error"],
		[404, "NotFoundError", "not_found"],
	] as const)("settles %i as a terminal error for both facades", async (status, tag, errorType) => {
		let calls = 0
		const fetch: typeof globalThis.fetch = async () => {
			calls += 1
			return errorType === null
				? new Response(null, {
						status,
						headers: { "content-range": "bytes */4", "x-should-retry": "true" },
					})
				: Response.json(
						{ type: "error", error: { type: errorType, message: "Refused." } },
						{ status },
					)
		}
		const client = new Checkfu({ ...common, fetch })
		try {
			await expect(
				client.files.bytes(id, { headers: { range: "bytes=9-20" } }),
			).rejects.toMatchObject({ _tag: tag, status })
			expect(calls).toBe(1)
		} finally {
			await client.close()
		}
		await expect(
			effectContent(fetch, (client) =>
				client.files.content(id, { headers: { range: "bytes=9-20" } }),
			),
		).rejects.toMatchObject({ _tag: tag, status })
		expect(calls).toBe(2)
	})

	it.each([
		[200, {}],
		[
			206,
			{
				"content-range": `bytes 0-${MAX_PART_UPLOAD_FILE_BYTES - 1}/${MAX_PART_UPLOAD_FILE_BYTES}`,
			},
		],
	] as const)("stops at the actual byte limit on a %i response", async (status, headers) => {
		const chunk = new Uint8Array(MAX_PART_UPLOAD_FILE_BYTES / 8)
		const releaseCancel = Promise.withResolvers<void>()
		let pulls = 0
		let cancelled = 0
		let requests = 0
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls += 1
					controller.enqueue(chunk)
					if (pulls === 10) {
						controller.close()
					}
				},
				cancel() {
					cancelled += 1
					return releaseCancel.promise
				},
			},
			{ highWaterMark: 0 },
		)
		const client = new Checkfu({
			...common,
			fetch: async () => {
				requests += 1
				return new Response(body, { status, headers })
			},
		})
		try {
			await expect(client.files.bytes(id).asResponse()).rejects.toMatchObject({
				_tag: "APIConnectionError",
				retryable: false,
				message: `File content exceeds ${MAX_PART_UPLOAD_FILE_BYTES} bytes.`,
			})
			expect(requests).toBe(1)
			expect(pulls).toBe(9)
			expect(cancelled).toBe(1)
			expect(body.locked).toBe(false)
		} finally {
			releaseCancel.resolve()
			await client.close()
		}
	})

	it("aborts a stalled partial response while releasing its reader", async () => {
		const reading = Promise.withResolvers<void>()
		const releaseRead = Promise.withResolvers<void>()
		const releaseCancel = Promise.withResolvers<void>()
		const caller = new AbortController()
		let cancelled = 0
		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					reading.resolve()
					return releaseRead.promise
				},
				cancel() {
					cancelled += 1
					return releaseCancel.promise
				},
			},
			{ highWaterMark: 0 },
		)
		const client = new Checkfu({
			...common,
			fetch: async () =>
				new Response(body, {
					status: 206,
					headers: { "content-type": "application/octet-stream", "content-range": "bytes 1-2/4" },
				}),
		})
		try {
			const received = client.files
				.bytes(id, { headers: { range: "bytes=1-2" }, signal: caller.signal })
				.catch((error: unknown) => error)
			await reading.promise
			caller.abort()
			expect(await received).toMatchObject({ _tag: "APIUserAbortError" })
			expect(cancelled).toBe(1)
			expect(body.locked).toBe(false)
		} finally {
			releaseCancel.resolve()
			releaseRead.resolve()
			await client.close()
		}
	})

	it("rejects explicit keys and mixed-case key headers before fetching", async () => {
		let calls = 0
		const fetch: typeof globalThis.fetch = async () => {
			calls += 1
			return new Response(null, { status: 304 })
		}
		const client = new Checkfu({ ...common, fetch })
		try {
			for (const options of [
				{ idempotencyKey: "key" },
				{ headers: { "IdEmPoTeNcY-KeY": "key" } },
			]) {
				const unchecked = options as Parameters<typeof client.files.bytes>[1]
				await expect(client.files.bytes(id, unchecked)).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
				})
				await expect(
					effectContent(fetch, (client) =>
						client.files.content(id, options as Parameters<typeof client.files.content>[1]),
					),
				).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
				})
			}
		} finally {
			await client.close()
		}
		expect(calls).toBe(0)
	})
})

describe("streamed file downloads", () => {
	const gatedBody = () => {
		const gate = Promise.withResolvers<void>()
		let pulls = 0
		let cancelled = 0
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					pulls += 1
					if (pulls === 1) {
						controller.enqueue(Uint8Array.of(1, 2))
						return
					}
					await gate.promise
					controller.enqueue(Uint8Array.of(3))
					controller.close()
				},
				cancel() {
					cancelled += 1
				},
			},
			{ highWaterMark: 0 },
		)
		return {
			body,
			release: () => gate.resolve(),
			cancelled: () => cancelled,
		}
	}

	it("returns the response before the body has been read", async () => {
		const source = gatedBody()
		const client = new Checkfu({
			...common,
			fetch: async () =>
				new Response(source.body, {
					headers: { "content-type": "application/octet-stream", "request-id": "req_stream" },
				}),
		})
		try {
			const call = client.files.content(id)
			const response = await call
			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toBe("application/octet-stream")
			expect((await call.withResponse()).requestId).toBe("req_stream")
			expect(await call.asResponse()).toBe(response)
			const reader = response.body!.getReader()
			expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(1, 2) })
			source.release()
			expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(3) })
			expect((await reader.read()).done).toBe(true)
		} finally {
			source.release()
			await client.close()
		}
	})

	it("cancels the body when the caller aborts after the response arrives", async () => {
		const source = gatedBody()
		const caller = new AbortController()
		const client = new Checkfu({
			...common,
			fetch: async () => new Response(source.body),
		})
		try {
			const response = await client.files.download(id, { signal: caller.signal })
			const reader = response.body!.getReader()
			expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(1, 2) })
			const pending = reader.read()
			caller.abort()
			await expect(pending).rejects.toBeDefined()
			expect(source.cancelled()).toBe(1)
		} finally {
			source.release()
			await client.close()
		}
	})

	it("returns an unchanged response without a body and rejects error statuses", async () => {
		let status = 304
		const client = new Checkfu({
			...common,
			fetch: async () =>
				status === 304
					? new Response(null, { status })
					: Response.json(
							{ type: "error", error: { type: "not_found", message: "Missing." } },
							{ status },
						),
		})
		try {
			const unchanged = await client.files.content(id, { headers: { "if-none-match": etag } })
			expect([unchanged.status, unchanged.body]).toEqual([304, null])
			status = 404
			await expect(client.files.content(id)).rejects.toMatchObject({
				_tag: "NotFoundError",
				status: 404,
			})
		} finally {
			await client.close()
		}
	})
})

it.each([
	["file", "abort"],
	["artifact", "abort"],
	["workspace", "abort"],
	["file", "close"],
	["file", "timeout"],
	["file", "abort before first byte"],
])("rejects a stalled %s download on %s", async (resource, reason) => {
	const caller = new AbortController()
	const reading = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	let requests = 0
	let cancelled = 0
	let first = true
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (first && reason !== "abort before first byte") {
					first = false
					controller.enqueue(Uint8Array.of(1, 2, 3))
					return
				}
				reading.resolve()
				return release.promise
			},
			cancel() {
				cancelled++
				return release.promise
			},
		},
		{ highWaterMark: 0 },
	)
	const client = new Checkfu({
		...common,
		maxRetries: 0,
		fetch: async () => {
			requests++
			return new Response(body)
		},
	})
	try {
		const options = { signal: caller.signal, timeout: reason === "timeout" ? 100 : 3000 }
		const request =
			resource === "artifact"
				? client.artifacts.versions.bytes("art_download", 2, { file: "output.bin" }, options)
				: resource === "workspace"
					? client.sessions.workspace.downloadBytes(
							"sess_download",
							{ path: "/workspace/out.bin" },
							options,
						)
					: client.files.bytes(id, options)
		const rejected = expect(request).rejects.toMatchObject({
			_tag: reason === "timeout" ? "APIConnectionTimeoutError" : "APIUserAbortError",
		})
		await reading.promise
		if (reason === "close") {
			await client.close()
		} else if (reason !== "timeout") {
			caller.abort()
		}
		await rejected
		expect(requests).toBe(1)
		expect(cancelled).toBe(1)
		expect(body.locked).toBe(false)
	} finally {
		release.resolve()
		await client.close()
	}
})

it.each([true, false])("accepts clean EOF with declared length %s", async (declared) => {
	const bytes = Uint8Array.of(1, 2, 3)
	const client = new Checkfu({
		...common,
		maxRetries: 0,
		fetch: async () => new Response(bytes, { headers: declared ? { "content-length": "3" } : {} }),
	})
	try {
		expect(await client.files.bytes(id)).toEqual(bytes)
	} finally {
		await client.close()
	}
})
