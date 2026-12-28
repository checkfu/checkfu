import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import { MAX_ARTIFACT_FILE_BYTES } from "../src/Limits.ts"

const artifact = "art_download"
const file = "docs/résumé + 1.bin"
const version = 2
const bytes = Uint8Array.of(0, 127, 255, 128)
const config = { apiKey: "ck_test_key", baseURL: "http://localhost:1337" }

it.each([
	{ content: Uint8Array.of(0, 1), length: "4", transient: true },
	{ content: Uint8Array.of(0, 1, 2), length: "2", transient: false },
])(
	"rejects an Artifact body whose size differs from its identity Content-Length",
	async ({ content, length, transient }) => {
		const fetch: typeof globalThis.fetch = async () =>
			new Response(content, {
				headers: { "content-type": "application/octet-stream", "content-length": length },
			})
		const client = new Checkfu({ ...config, fetch, maxRetries: 0 })
		try {
			await expect(
				client.artifacts.versions.bytes(artifact, version, { file }).asResponse(),
			).rejects.toMatchObject({
				_tag: "APIConnectionError",
				transient,
			})
		} finally {
			await client.close()
		}
		await expect(
			Effect.runPromise(
				Effect.flatMap(CheckfuClient, (sdk) =>
					sdk.artifacts.versions.content(artifact, version, { file }, { maxRetries: 0 }),
				).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch }))),
			),
		).rejects.toMatchObject({ _tag: "APIConnectionError", transient })
	},
)

describe("version-pinned artifact bytes", () => {
	it("fetches the selected version and preserves binary bytes and metadata in both facades", async () => {
		let calls = 0
		const fetch: typeof globalThis.fetch = async (input, init) => {
			calls += 1
			const request = new Request(input, init)
			const url = new URL(request.url)
			expect(url.pathname).toBe("/v1/artifacts/" + artifact + "/versions/2/content")
			expect(url.searchParams.get("file")).toBe(file)
			expect(request.headers.get("authorization")).toBe("Bearer ck_test_key")
			return new Response(bytes, {
				status: 200,
				headers: { "content-type": "application/x-report", "request-id": "req_artifact" },
			})
		}
		const client = new Checkfu({ ...config, fetch })
		try {
			const call = client.artifacts.versions.bytes(
				artifact,
				version,
				{ file },
				{ maxBytes: bytes.length },
			)
			expect(await call).toEqual(bytes)
			const response = await call.asResponse()
			expect(response.headers.get("content-type")).toBe("application/x-report")
			expect(response.headers.get("request-id")).toBe("req_artifact")
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
			expect(calls).toBe(1)
			expect(typeof client.artifacts.versions.file).toBe("function")
		} finally {
			await client.close()
		}

		const checked = await Effect.runPromise(
			Effect.gen(function* () {
				const sdk = yield* CheckfuClient
				return yield* sdk.artifacts.versions.content(
					artifact,
					version,
					{ file },
					{ withResponse: true, maxBytes: bytes.length },
				)
			}).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch }))),
		)
		expect(checked.data).toEqual(bytes)
		expect(checked.status).toBe(200)
		expect(checked.requestId).toBe("req_artifact")
		expect(calls).toBe(2)
	})

	it("rejects invalid selectors and keys locally and keeps ordinary owner errors", async () => {
		let calls = 0
		const client = new Checkfu({
			...config,
			fetch: async () => {
				calls += 1
				return Response.json(
					{ type: "error", error: { type: "not_found_error", message: "Not found." } },
					{ status: 404 },
				)
			},
		})
		try {
			const content = client.artifacts.versions.bytes.bind(client.artifacts.versions)
			await expect(content(artifact, 0, { file })).rejects.toMatchObject({ status: 400 })
			await expect(content(artifact, version, { file: "../secrets" })).rejects.toMatchObject({
				status: 400,
			})
			await expect(
				content(artifact, version, { file }, { headers: { "Idempotency-Key": "key" } }),
			).rejects.toMatchObject({
				_tag: "CheckfuConfigError",
			})
			await expect(content(artifact, version, { file }, { maxBytes: -1 })).rejects.toMatchObject({
				_tag: "CheckfuConfigError",
			})
			expect(calls).toBe(0)
			await expect(content(artifact, version, { file })).rejects.toMatchObject({ status: 404 })
			expect(calls).toBe(1)
		} finally {
			await client.close()
		}
	})

	it("settles an abort when the underlying fetch body has not finished cancellation", async () => {
		const reading = Promise.withResolvers<void>()
		const stopped = new AbortController()
		let cancelled = 0
		const stream = new ReadableStream<Uint8Array>({
			pull: () => {
				reading.resolve()
				return new Promise<void>(() => {})
			},
			cancel: () => {
				cancelled += 1
				return new Promise<void>(() => {})
			},
		})
		const client = new Checkfu({ ...config, fetch: async () => new Response(stream) })
		try {
			const call = client.artifacts.versions.bytes(
				artifact,
				version,
				{ file },
				{ signal: stopped.signal },
			)
			await reading.promise
			stopped.abort()
			await expect(call).rejects.toMatchObject({ _tag: "APIUserAbortError" })
			expect(cancelled).toBe(1)
			expect(stream.locked).toBe(false)
		} finally {
			await client.close()
		}
	}, 2000)

	it("bounds an endless sequence of empty chunks by the request deadline", async () => {
		let cancelled = 0
		const stream = new ReadableStream<Uint8Array>({
			pull: (controller) => controller.enqueue(new Uint8Array(0)),
			cancel: () => {
				cancelled += 1
			},
		})
		const client = new Checkfu({ ...config, fetch: async () => new Response(stream) })
		try {
			await expect(
				client.artifacts.versions.bytes(
					artifact,
					version,
					{ file },
					{ timeout: 50, maxRetries: 0 },
				),
			).rejects.toMatchObject({ _tag: "APIConnectionTimeoutError" })
			expect(cancelled).toBe(1)
			expect(stream.locked).toBe(false)
		} finally {
			await client.close()
		}
	}, 2000)

	it.each([undefined, 8])("bounds artifact downloads (%s)", async (maxBytes) => {
		const limit = maxBytes ?? MAX_ARTIFACT_FILE_BYTES
		const chunk = new Uint8Array(limit / 8)
		let pulls = 0
		let requests = 0
		const client = new Checkfu({
			...config,
			fetch: async () => {
				requests += 1
				return new Response(
					new ReadableStream({
						pull: (controller) => {
							pulls += 1
							controller.enqueue(chunk)
							if (pulls === 12) {
								controller.close()
							}
						},
					}),
				)
			},
		})
		try {
			await expect(
				client.artifacts.versions.bytes(artifact, version, { file }, { maxBytes }),
			).rejects.toMatchObject({
				_tag: "APIConnectionError",
				retryable: false,
				message: `Artifact file content exceeds ${limit} bytes.`,
			})
			expect(requests).toBe(1)
			expect(pulls).toBeLessThan(12)
		} finally {
			await client.close()
		}
	})
})

it("streams Artifact file content from the Promise client", async () => {
	const gate = Promise.withResolvers<void>()
	let pulls = 0
	const client = new Checkfu({
		...config,
		fetch: async () =>
			new Response(
				new ReadableStream<Uint8Array>(
					{
						async pull(controller) {
							pulls += 1
							if (pulls === 1) {
								controller.enqueue(bytes.subarray(0, 2))
								return
							}
							await gate.promise
							controller.enqueue(bytes.subarray(2))
							controller.close()
						},
					},
					{ highWaterMark: 0 },
				),
				{ headers: { "content-type": "application/x-report" } },
			),
	})
	try {
		const response = await client.artifacts.versions.content(artifact, version, { file })
		expect(response.headers.get("content-type")).toBe("application/x-report")
		const reader = response.body!.getReader()
		expect(await reader.read()).toEqual({ done: false, value: bytes.subarray(0, 2) })
		gate.resolve()
		expect(await reader.read()).toEqual({ done: false, value: bytes.subarray(2) })
		expect((await reader.read()).done).toBe(true)
	} finally {
		gate.resolve()
		await client.close()
	}
})

it("lists artifact versions as summaries through client.artifacts.versions.list", async () => {
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const url = new URL(new Request(input, init).url)
		expect(url.pathname).toBe("/v1/artifacts/" + artifact + "/versions")
		expect(url.searchParams.get("limit")).toBe("1")
		return Response.json({
			data: [
				{
					type: "artifact_version",
					artifact_id: artifact,
					version: 2,
					capabilities: {},
					made_from: null,
					file_count: 1,
					total_bytes: 4,
					created_at: "2026-12-01T00:00:00.000Z",
				},
			],
			next_page: "page_art_download:1",
		})
	}
	const client = new Checkfu({ ...config, fetch })
	try {
		const page = await client.artifacts.versions.list(artifact, { limit: 1 })
		expect(page.data.map((entry) => [entry.version, entry.file_count])).toEqual([[2, 1]])
		expect(page.next_page).toBe("page_art_download:1")
	} finally {
		await client.close()
	}
})

it.each([206, 304])(
	"preserves Artifact download status %s and reads the body once",
	async (status) => {
		const data = status === 206 ? bytes.slice(2) : new Uint8Array(0)
		const headers = status === 206 ? { range: "bytes=2-3" } : { "if-none-match": '"current"' }
		const fetch: typeof globalThis.fetch = async () =>
			status === 206
				? new Response(data, {
						status,
						headers: { "content-range": "bytes 2-3/4", "content-length": "2" },
					})
				: new Response(null, { status })
		const client = new Checkfu({ ...config, fetch })
		try {
			const versions = client.artifacts.versions
			const raw = await versions.content(artifact, version, { file }, { headers })
			expect(raw.status).toBe(status)
			expect(new Uint8Array(await raw.arrayBuffer())).toEqual(data)
			const buffered = await versions.bytes(artifact, version, { file }, { headers }).withResponse()
			expect(buffered.data).toEqual(data)
			expect(buffered.response.status).toBe(status)
		} finally {
			await client.close()
		}
		const result = await Effect.runPromise(
			Effect.flatMap(CheckfuClient, (sdk) =>
				sdk.artifacts.versions.content(
					artifact,
					version,
					{ file },
					{ headers, withResponse: true, maxRetries: 0 },
				),
			).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch }))),
		)
		expect(result.status).toBe(status)
		expect(result.data).toEqual(data)
	},
)

it("refuses bytes from a different Artifact range", async () => {
	const fetch: typeof globalThis.fetch = async () =>
		new Response(bytes.slice(0, 2), {
			status: 206,
			headers: { "content-range": "bytes 0-1/4", "content-length": "2" },
		})
	const options = { headers: { range: "bytes=2-3" }, maxRetries: 0 }
	const error = {
		_tag: "APIConnectionError",
		transient: false,
		message: expect.stringContaining("Content-Range"),
	}
	const client = new Checkfu({ ...config, fetch })
	try {
		const versions = client.artifacts.versions
		await expect(versions.content(artifact, version, { file }, options)).rejects.toMatchObject(
			error,
		)
		await expect(versions.bytes(artifact, version, { file }, options)).rejects.toMatchObject(error)
	} finally {
		await client.close()
	}
	await expect(
		Effect.runPromise(
			Effect.flatMap(CheckfuClient, (sdk) =>
				sdk.artifacts.versions.content(artifact, version, { file }, options),
			).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch }))),
		),
	).rejects.toMatchObject(error)
})
