import { describe, expect, it } from "@effect/vitest"
import { Cause, Exit } from "effect"
import * as Effect from "effect/Effect"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import { BadRequestError } from "../src/Errors.ts"
import { toFile } from "../src/FileTransfer.ts"
import { sha256Hex } from "../src/UploadBody.ts"
import type { UploadFileParams } from "../src/FileTransfer.ts"
import { FILE_PART_BYTES, MAX_PART_UPLOAD_FILE_BYTES } from "../src/Limits.ts"

const file = {
	id: "file_0123456789abcdef0123456789abcdef",
	type: "file",
	filename: "report.html",
	content_type: "text/html",
	size: 5,
	sha256: "a".repeat(64),
	origin: { type: "upload" },
	created_at: "2026-11-28T00:00:00.000Z",
	expires_at: null,
}

/** The two ways a caller names an idempotency key. */
interface UploadKey {
	readonly idempotencyKey?: string
	readonly headers?: { readonly "Idempotency-Key": string }
}

const upload = async (
	facade: "promise" | "effect",
	fetch: typeof globalThis.fetch,
	params: UploadFileParams,
	options: UploadKey = { idempotencyKey: "same-upload" },
) => {
	const config = { apiKey: "ck_test_key", baseURL: "http://localhost:1337", fetch, maxRetries: 1 }
	if (facade === "promise") {
		const client = new Checkfu(config)
		try {
			return await client.files.upload(params, options)
		} finally {
			await client.close()
		}
	}
	return Effect.runPromise(
		Effect.gen(function* () {
			const client = yield* CheckfuClient
			return yield* client.files.upload(params, options)
		}).pipe(Effect.provide(CheckfuClient.layerFetch(config))),
	)
}

describe("files.upload / files.content (hand-written: Forge skips byte bodies)", () => {
	it.each([17, 16 * 1024 * 1024 + 1])(
		"keeps upload options from the instant a %i-byte upload starts",
		async (size) => {
			const paths: Array<string> = []
			const requests: Array<[string | null, string | null]> = []
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseURL: "http://localhost:1337",
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const path = new URL(request.url).pathname
					paths.push(path.replace(file.id, "ID"))
					requests.push([
						request.headers.get("x-checkfu-workspace"),
						request.headers.get("idempotency-key"),
					])
					if (path === "/v1/files/uploads") {
						return Response.json(
							{
								id: file.id,
								type: "file_upload",
								filename: file.filename,
								content_type: file.content_type,
								size,
								part_size: FILE_PART_BYTES,
								parts: 3,
								uploaded_parts: [],
								expires_at: "2026-11-29T00:00:00.000Z",
							},
							{ status: 201 },
						)
					}
					return Response.json({ ...file, size }, { status: 201 })
				},
			})
			const options = {
				headers: { "x-checkfu-workspace": "original" },
				idempotencyKey: "original-key",
				timeout: 30_000,
			}
			try {
				const upload = client.files.upload(
					{ filename: file.filename, body: new Uint8Array(size) },
					options,
				)
				options.headers["x-checkfu-workspace"] = "changed"
				options.idempotencyKey = "changed-key"
				options.timeout = 0
				await upload
				expect(paths).toEqual(
					size === 17
						? ["/v1/files"]
						: [
								"/v1/files/uploads",
								"/v1/files/ID/parts/1",
								"/v1/files/ID/parts/2",
								"/v1/files/ID/parts/3",
								"/v1/files/ID/complete",
							],
				)
				expect(requests).toEqual(paths.map(() => ["original", size === 17 ? "original-key" : null]))
			} finally {
				await client.close()
			}
		},
	)

	it.each(["abort", "closed", "pre-aborted", "response", "effect"])(
		"releases a pending upload without dispatch on %s",
		async (mode) => {
			const started = Promise.withResolvers<void>()
			const controller = new AbortController()
			let cancellations = 0
			let requests = 0
			const stream = new ReadableStream<Uint8Array>(
				{
					pull() {
						started.resolve()
					},
					cancel() {
						cancellations++
						return new Promise<void>(() => {})
					},
				},
				{ highWaterMark: 0 },
			)
			const config = {
				apiKey: "ck_test_key",
				baseURL: "http://localhost:1337",
				fetch: async () => {
					requests++
					return Response.json(file)
				},
			}
			const params = {
				body: mode === "response" ? new Response(stream) : stream,
				filename: file.filename,
			}
			const { signal } = controller
			if (mode === "effect") {
				const result = Effect.runPromiseExit(
					Effect.flatMap(CheckfuClient, (client) => client.files.upload(params)).pipe(
						Effect.provide(CheckfuClient.layerFetch(config)),
					),
					{ signal },
				)
				await started.promise
				controller.abort()
				const exit = await result
				expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
			} else {
				const client = new Checkfu(config)
				try {
					if (mode === "pre-aborted") {
						controller.abort()
					}
					const pending = client.files.upload(params, { signal })
					if (!signal.aborted) {
						await started.promise
					}
					if (mode === "closed") {
						await client.close()
					} else {
						controller.abort()
					}
					await expect(pending).rejects.toMatchObject({ _tag: "APIUserAbortError" })
				} finally {
					await client.close()
				}
			}
			expect(stream.locked).toBe(false)
			expect(cancellations).toBe(mode === "pre-aborted" ? 0 : 1)
			expect(requests).toBe(0)
		},
	)

	it.each(["pending", "construct", "throws"])(
		"returns a cancelled upload iterator (%s)",
		async (mode) => {
			const started = Promise.withResolvers<void>()
			const late = Promise.withResolvers<IteratorResult<Uint8Array>>()
			const controller = new AbortController()
			let reads = 0
			let returned = 0
			let requests = 0
			const body = {
				[Symbol.asyncIterator]() {
					if (mode === "construct") {
						controller.abort()
					}
					return {
						next() {
							reads++
							started.resolve()
							return late.promise
						},
						return() {
							returned++
							if (mode === "throws") {
								throw new Error("cleanup failed")
							}
							return new Promise<IteratorResult<Uint8Array>>(() => {})
						},
					}
				},
			}
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseURL: "http://localhost:1337",
				fetch: async () => {
					requests++
					return Response.json(file)
				},
			})
			try {
				const call = client.files.upload(
					{ body, filename: file.filename },
					{ signal: controller.signal },
				)
				if (mode !== "construct") {
					await started.promise
					controller.abort()
				}
				await expect(call).rejects.toMatchObject({ _tag: "APIUserAbortError" })
				expect(returned).toBe(1)
				late.resolve({ done: false, value: Uint8Array.of(1) })
				await Promise.resolve()
				expect(requests).toBe(0)
				expect(reads).toBe(mode === "construct" ? 0 : 1)
			} finally {
				await client.close()
			}
		},
	)

	it("uploads raw bytes with the filename and content type, and decodes the File", async () => {
		const seen: Array<{
			url: string
			method: string
			body: Uint8Array
			contentType: string | null
			key: string | null
		}> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			fetch: async (input, init) => {
				const request = new Request(input, init)
				seen.push({
					url: request.url,
					method: request.method,
					body: new Uint8Array(await request.arrayBuffer()),
					contentType: request.headers.get("content-type"),
					key: request.headers.get("idempotency-key"),
				})
				return Response.json(file, { status: 201 })
			},
		})
		const created = await client.files.upload(
			{
				body: new TextEncoder().encode("hello"),
				filename: "report.html",
				content_type: "text/html",
			},
			{ idempotencyKey: "upload-report-1" },
		)
		expect(created.id).toBe(file.id)
		expect(seen[0]?.method).toBe("POST")
		expect(new URL(seen[0]!.url).pathname).toBe("/v1/files")
		expect(new URL(seen[0]!.url).searchParams.get("filename")).toBe("report.html")
		expect(seen[0]?.contentType).toBe("application/octet-stream")
		expect(new TextDecoder().decode(seen[0]!.body)).toBe("hello")
		expect(seen[0]?.key).toBe("upload-report-1")
	})

	it("accepts Blob and ArrayBuffer bodies", async () => {
		const sizes: Array<number> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			fetch: async (input, init) => {
				sizes.push((await new Request(input, init).arrayBuffer()).byteLength)
				return Response.json(file, { status: 201 })
			},
		})
		await client.files.upload({ body: new Blob(["abc"]), filename: "a.txt" })
		await client.files.upload({ body: new Uint8Array([1, 2, 3, 4]).buffer, filename: "b.bin" })
		expect(sizes).toEqual([3, 4])
	})

	it.each([{ expected: [0, 127, 255] }, { expected: [] }])(
		"preserves downloaded bytes through each response accessor ($expected)",
		async ({ expected }) => {
			const bytes = Uint8Array.from([19, ...expected, 23]).subarray(1, -1)
			let requests = 0
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseURL: "http://localhost:1337",
				fetch: async (input, init) => {
					requests += 1
					expect(new URL(new Request(input, init).url).pathname).toBe(
						`/v1/files/${file.id}/content`,
					)
					return new Response(new Uint8Array(bytes), {
						status: 200,
						headers: { "content-type": "application/octet-stream", "request-id": "req_download" },
					})
				},
			})
			const direct = client.files.bytes(file.id)
			const decoded = await direct
			expect(Array.from(decoded)).toEqual(expected)
			decoded.fill(5)
			const response = await direct.asResponse()
			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toBe("application/octet-stream")
			expect(response.headers.get("request-id")).toBe("req_download")
			expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(expected)
			expect(requests).toBe(1)

			const {
				data,
				response: raw,
				status,
				requestId,
			} = await client.files.bytes(file.id).withResponse()
			expect([status, requestId]).toEqual([200, "req_download"])
			expect(Array.from(data)).toEqual(expected)
			data.fill(0)
			expect(Array.from(new Uint8Array(await raw.arrayBuffer()))).toEqual(expected)
			expect(requests).toBe(2)
		},
	)

	it("keeps the generated file methods", () => {
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			fetch: async () => new Response(null),
		})
		expect(typeof client.files.list).toBe("function")
		expect(typeof client.files.retrieve).toBe("function")
		expect(typeof client.files.delete).toBe("function")
	})

	describe.each(["promise", "effect"] as const)("%s upload retries", (facade) => {
		it.each([" ", "file-界", "file\u0001key", "file\u007fkey"])(
			"rejects an unusable upload key before reading the Blob (%j)",
			async (key) => {
				let reads = 0
				let calls = 0
				class CountedBlob extends Blob {
					override arrayBuffer() {
						reads++
						return super.arrayBuffer()
					}
				}
				await expect(
					upload(
						facade,
						async () => {
							calls++
							return Response.json(file, { status: 201 })
						},
						{ body: new CountedBlob(["abc"]), filename: "report.txt" },
						{ idempotencyKey: key },
					),
				).rejects.toBeInstanceOf(BadRequestError)
				expect({ reads, calls }).toEqual({ reads: 0, calls: 0 })
			},
		)

		it.each(["buffer", "view", "blob"] as const)(
			"keeps the original %s and metadata",
			async (kind) => {
				const original = Uint8Array.from([99, 10, 255, 3, 44])
				const selected = original.subarray(1, -1)
				const params = {
					body:
						kind === "blob" ? new Blob([selected]) : kind === "buffer" ? original.buffer : selected,
					filename: "first.bin",
					content_type: "application/test-first",
				}
				const attempts: Array<{
					body: Array<number>
					filename: string | null
					type: string | null
					key: string | null
				}> = []
				await upload(
					facade,
					async (input, init) => {
						const request = new Request(input, init)
						const query = new URL(request.url).searchParams
						attempts.push({
							body: Array.from(new Uint8Array(await request.arrayBuffer())),
							filename: query.get("filename"),
							type: query.get("content_type"),
							key: request.headers.get("idempotency-key"),
						})
						if (attempts.length === 1) {
							original.fill(42)
							params.filename = "second.bin"
							params.content_type = "application/test-second"
							return Response.json(
								{ type: "error", error: { type: "service_unavailable", message: "Retry" } },
								{
									status: 503,
									headers: { "retry-after-ms": "1" },
								},
							)
						}
						return Response.json(file, { status: 201 })
					},
					params,
				)
				const expected = {
					body: kind === "buffer" ? [99, 10, 255, 3, 44] : [10, 255, 3],
					filename: "first.bin",
					type: "application/test-first",
					key: "same-upload",
				}
				expect(attempts).toEqual([expected, expected])
			},
		)

		it("owns bytes returned by a Blob implementation", async () => {
			const source = new Uint8Array([0, 127, 255])
			let reads = 0
			class RetainedBytes extends Blob {
				override async arrayBuffer() {
					reads += 1
					return source.buffer
				}
			}
			const attempts: Array<Array<number>> = []
			await upload(
				facade,
				async (input, init) => {
					attempts.push(Array.from(new Uint8Array(await new Request(input, init).arrayBuffer())))
					if (attempts.length === 1) {
						source.fill(5)
						return new Response("Try again", { status: 503, headers: { "retry-after-ms": "1" } })
					}
					return Response.json(file, { status: 201 })
				},
				{ body: new RetainedBytes([source]), filename: "retained.bin" },
			)
			expect(reads).toBe(1)
			expect(attempts).toEqual([
				[0, 127, 255],
				[0, 127, 255],
			])
		})

		it("reads a Blob that has no arrayBuffer method", async () => {
			const bytes = new Blob([new Uint8Array([7, 0, 9])])
			Object.defineProperty(bytes, "arrayBuffer", { value: undefined })
			const attempts: Array<Array<number>> = []
			await upload(
				facade,
				async (input, init) => {
					attempts.push(Array.from(new Uint8Array(await new Request(input, init).arrayBuffer())))
					return Response.json(file, { status: 201 })
				},
				{ body: bytes, filename: "native.bin" },
			)
			expect(attempts).toEqual([[7, 0, 9]])
		})

		it("refuses a Blob whose read length differs from its size", async () => {
			const fetch = async () => {
				throw new Error("Local refusal must not fetch")
			}
			class NativeBlob {
				readonly data = { blobId: "b1", offset: 0, size: 5 }
				get size() {
					return 5
				}
				get type() {
					return "text/plain"
				}
				slice() {
					return this
				}
			}
			class ShortBlob extends Blob {
				override get size() {
					return 5
				}
			}
			for (const body of [new NativeBlob(), new ShortBlob(["ab"])]) {
				await expect(
					upload(facade, fetch, { body: body as unknown as Blob, filename: "a.txt" }),
				).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
					message: "Could not read the file upload body.",
				})
			}
		})

		it.each<readonly [string, UploadKey]>([
			["an option", { idempotencyKey: "same-upload" }],
			["a header", { headers: { "Idempotency-Key": "same-upload" } }],
		])(
			"sends a file over 16 MiB in parts, retries a failed part, and completes it with its SHA-256, leaving out a key given as %s",
			async (_form, keyed) => {
				const partSize = FILE_PART_BYTES
				const data = new Uint8Array(2 * partSize + 5)
				for (let index = 0; index < data.length; index++) {
					data[index] = (index * 13) % 256
				}
				const digest = await sha256Hex(data)
				const parts = new Map<number, Uint8Array>()
				const seen: Array<string> = []
				let failedOnce = false
				let started = false
				let completed: unknown
				const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
					const request = new Request(input, init)
					const path = new URL(request.url).pathname
					seen.push(`${request.method} ${path} key=${request.headers.get("idempotency-key")}`)
					const uploadBody = {
						id: file.id,
						type: "file_upload",
						filename: "big.bin",
						content_type: "application/x-big",
						size: data.byteLength,
						part_size: partSize,
						parts: 3,
						uploaded_parts: [...parts.keys()],
						expires_at: "2026-11-29T00:00:00.000Z",
					}
					if (path === "/v1/files/uploads" && !started) {
						started = true
						return Response.json(
							{ error: { type: "api_error", message: "busy" } },
							{ status: 503, headers: { "retry-after-ms": "0" } },
						)
					}
					if (path === "/v1/files/uploads") {
						expect(await request.json()).toEqual({
							filename: "big.bin",
							size: data.byteLength,
							content_type: "application/x-big",
						})
						return Response.json(uploadBody, { status: 201 })
					}
					const part = /\/parts\/(\d+)$/u.exec(path)
					if (part !== null) {
						if (part[1] === "2" && !failedOnce) {
							failedOnce = true
							return Response.json(
								{ error: { type: "api_error", message: "busy" } },
								{ status: 503, headers: { "retry-after-ms": "0" } },
							)
						}
						parts.set(Number(part[1]), new Uint8Array(await request.arrayBuffer()))
						return Response.json({ ...uploadBody, uploaded_parts: [...parts.keys()] })
					}
					completed = await request.json()
					return Response.json(
						{
							...file,
							filename: "big.bin",
							size: data.byteLength,
							sha256: digest,
						},
						{ status: 201 },
					)
				}
				const created = await upload(
					facade,
					fetch,
					{ body: data, filename: "big.bin", content_type: "application/x-big" },
					keyed,
				)
				expect(created).toMatchObject({ id: file.id, size: data.byteLength })
				expect(completed).toEqual({ sha256: digest })
				expect([...parts.keys()]).toEqual([1, 2, 3])
				const joined = new Uint8Array(data.byteLength)
				for (const [number, bytes] of parts) {
					joined.set(bytes, (number - 1) * partSize)
				}
				expect(await sha256Hex(joined)).toBe(digest)
				expect(seen.map((line) => line.replace(file.id, "ID"))).toEqual([
					"POST /v1/files/uploads key=null",
					"POST /v1/files/uploads key=null",
					"PUT /v1/files/ID/parts/1 key=null",
					"PUT /v1/files/ID/parts/2 key=null",
					"PUT /v1/files/ID/parts/2 key=null",
					"PUT /v1/files/ID/parts/3 key=null",
					"POST /v1/files/ID/complete key=null",
				])
			},
		)

		it("rejects oversized and unreadable files locally", async () => {
			const fetch = async () => {
				throw new Error("Local refusal must not fetch")
			}
			let blobReads = 0
			class OversizedBlob extends Blob {
				override get size() {
					return MAX_PART_UPLOAD_FILE_BYTES + 1
				}
				override async arrayBuffer() {
					blobReads += 1
					return new ArrayBuffer(0)
				}
			}
			class UnreadableBlob extends Blob {
				override async arrayBuffer(): Promise<ArrayBuffer> {
					blobReads += 1
					throw new Error("Local source unavailable")
				}
			}
			await expect(
				upload(facade, fetch, { body: new OversizedBlob(), filename: "size.bin" }),
			).rejects.toMatchObject({
				_tag: "CheckfuConfigError",
				message: `File uploads may be at most ${MAX_PART_UPLOAD_FILE_BYTES} bytes.`,
			})
			expect(blobReads).toBe(0)
			await expect(
				upload(facade, fetch, { body: new UnreadableBlob(), filename: "read.bin" }),
			).rejects.toMatchObject({
				_tag: "CheckfuConfigError",
				message: "Could not read the file upload body.",
			})
			expect(blobReads).toBe(1)
		})
	})
})

describe("Uploadable bodies and toFile", () => {
	const recording = () => {
		const seen: Array<{ query: string; bytes: Array<number> }> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseURL: "http://localhost:1337",
			maxRetries: 0,
			fetch: async (input, init) => {
				const request = new Request(input, init)
				seen.push({
					query: new URL(request.url).search,
					bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
				})
				return Response.json(file, { status: 201 })
			},
		})
		return { client, seen }
	}

	const chunks = (...parts: ReadonlyArray<ReadonlyArray<number>>) =>
		parts.map((part) => Uint8Array.from(part))

	const readStreamLike = (path: string, parts: ReadonlyArray<Uint8Array>) => ({
		path,
		async *[Symbol.asyncIterator]() {
			yield* parts
		},
	})

	const withUrl = (response: Response, url: string): Response =>
		Object.defineProperty(response, "url", { value: url })

	it("says what to pass instead of text", async () => {
		const { client, seen } = recording()
		const lines = {
			async *[Symbol.asyncIterator]() {
				yield "a line"
			},
		}
		try {
			for (const text of ["hello", lines]) {
				await expect(
					client.files.upload({ body: text as unknown as Blob, filename: "a.txt" }),
				).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
					message: expect.stringContaining("For text, pass new Blob([text])"),
				})
			}
			expect(seen).toEqual([])
		} finally {
			await client.close()
		}
	})

	it.each([
		["hello", undefined, "For text, pass new Blob([text])"],
		[undefined, undefined, "The upload body is missing"],
		[undefined, "a.txt", "The upload body is missing"],
		[null, "a.txt", "The upload body is missing"],
	])(
		"says what is wrong with the body %j when the filename is %j",
		async (body, filename, said) => {
			const { client, seen } = recording()
			const params = { body, filename } as unknown as UploadFileParams
			const refused = { _tag: "CheckfuConfigError", message: expect.stringContaining(said) }
			try {
				await expect(client.files.upload(params)).rejects.toMatchObject(refused)
				await expect(toFile(params.body, filename)).rejects.toMatchObject(refused)
				const failed = await Effect.runPromise(
					Effect.gen(function* () {
						const effect = yield* CheckfuClient
						return yield* Effect.flip(effect.files.upload(params))
					}).pipe(Effect.provide(CheckfuClient.layerFetch({ apiKey: "ck_test" }))),
				)
				expect(failed).toMatchObject(refused)
				expect(seen).toEqual([])
			} finally {
				await client.close()
			}
		},
	)

	it("infers the filename and type from each kind of body", async () => {
		const { client, seen } = recording()
		try {
			await client.files.upload({
				body: new File([Uint8Array.from([1, 2])], "report.pdf", { type: "application/pdf" }),
			})
			await client.files.upload({
				body: withUrl(new Response(Uint8Array.from([3])), "https://example.test/a/q%201.csv?x=1"),
			})
			await client.files.upload({ body: readStreamLike("/tmp/out/notes.txt", chunks([4], [5, 6])) })
			await client.files.upload({
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(Uint8Array.from([7]))
						controller.enqueue(Uint8Array.from([8]))
						controller.close()
					},
				}),
				filename: "stream.bin",
			})
			await client.files.upload({ body: Uint8Array.from([9]), filename: "bytes.bin" })
			await client.files.upload({ body: Uint8Array.from([10]).buffer, filename: "buffer.bin" })
			await client.files.upload({
				body: new File(["x"], "typed.txt", { type: "text/plain; charset=utf-8" }),
			})
		} finally {
			await client.close()
		}
		expect(seen).toEqual([
			{ query: "?filename=report.pdf&content_type=application%2Fpdf", bytes: [1, 2] },
			{ query: "?filename=q+1.csv", bytes: [3] },
			{ query: "?filename=notes.txt", bytes: [4, 5, 6] },
			{ query: "?filename=stream.bin", bytes: [7, 8] },
			{ query: "?filename=bytes.bin", bytes: [9] },
			{ query: "?filename=buffer.bin", bytes: [10] },
			{
				query: "?filename=typed.txt&content_type=text%2Fplain%3B+charset%3Dutf-8",
				bytes: [120],
			},
		])
	})

	it("asks for a filename it cannot infer before reading the body", async () => {
		const { client, seen } = recording()
		let reads = 0
		const body = {
			async *[Symbol.asyncIterator]() {
				reads += 1
				yield Uint8Array.from([1])
			},
		}
		try {
			for (const unnamed of [new Blob(["x"]), new Response("x"), body]) {
				await expect(client.files.upload({ body: unnamed })).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
					message: expect.stringContaining("Pass a filename"),
				})
			}
		} finally {
			await client.close()
		}
		expect([reads, seen.length]).toEqual([0, 0])
	})

	it("refuses streamed bodies past the size limit and releases the source", async () => {
		const { client, seen } = recording()
		let released = false
		const body = {
			async *[Symbol.asyncIterator]() {
				try {
					yield new Uint8Array(1)
					yield new Uint8Array(MAX_PART_UPLOAD_FILE_BYTES)
					yield new Uint8Array(1)
				} finally {
					released = true
				}
			},
		}
		const declared = new Response("x", {
			headers: { "content-length": String(MAX_PART_UPLOAD_FILE_BYTES + 1) },
		})
		try {
			for (const oversized of [body, declared]) {
				await expect(
					client.files.upload({ body: oversized, filename: "big.bin" }),
				).rejects.toMatchObject({
					_tag: "CheckfuConfigError",
					message: `File uploads may be at most ${MAX_PART_UPLOAD_FILE_BYTES} bytes.`,
				})
			}
		} finally {
			await client.close()
		}
		expect([released, seen.length]).toEqual([true, 0])
	})

	it("turns any body into a File with toFile", async () => {
		const fromStream = await toFile(
			readStreamLike("/srv/data.json", chunks([123], [125])),
			undefined,
			{ type: "application/json" },
		)
		expect([fromStream.name, fromStream.type, fromStream.size]).toEqual([
			"data.json",
			"application/json",
			2,
		])
		const renamed = await toFile(new File(["abc"], "old.txt", { type: "text/plain" }), "new.txt")
		expect([renamed.name, renamed.type, await renamed.text()]).toEqual([
			"new.txt",
			"text/plain",
			"abc",
		])
		const fromResponse = await toFile(withUrl(new Response("hi"), "https://example.test/hello.txt"))
		expect([fromResponse.name, await fromResponse.text()]).toEqual(["hello.txt", "hi"])
		await expect(toFile(Uint8Array.from([1]))).rejects.toMatchObject({
			_tag: "CheckfuConfigError",
		})
	})
})
