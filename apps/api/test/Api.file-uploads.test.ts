import { createHash } from "node:crypto"
import { FileId } from "@checkfu/domain/File"
import {
	FILE_PART_BYTES,
	MAX_FILE_BYTES,
	MAX_MULTIPART_FILE_BYTES,
	MAX_PART_UPLOAD_FILE_BYTES,
} from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { describe, expect, it } from "vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Stream from "effect/Stream"
import type { ByteRange } from "../src/Files/ByteRange.ts"
import { FileStore, FileStoreError } from "../src/Files/FileStore.ts"
import { makeStoreFile } from "../src/Files/StoreFile.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { tokenSigningFor } from "../src/Session/TokenSigning.ts"
import { DEFAULT_STORAGE_SCOPE as SCOPE } from "../src/Placement.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	TEST_RUNTIME,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type World = ReturnType<typeof makePiDurableTestLayer>

interface FileBody {
	readonly id: string
	readonly type: string
	readonly filename: string
	readonly content_type: string
	readonly mime_type: string
	readonly size: number
	readonly size_bytes: number
	readonly sha256: string
	readonly origin: { readonly type: string }
	readonly created_at: string
	readonly expires_at: string | null
}

interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string }
}

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const bytesOf = (length: number, seed = 11) =>
	Uint8Array.from({ length }, (_, index) => (index * 37 + seed) % 256)

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

// toEqual takes over a second of processor time for a file of 8 MB.
const sameBytes = (left: Uint8Array | undefined, right: Uint8Array) =>
	left !== undefined && Buffer.compare(left, right) === 0

const contentKey = (id: string) => `files/${SCOPE}/${id}/content`

const withFiles = <A>(
	run: (world: {
		readonly open: (path: string, headers?: Record<string, string>) => Effect.Effect<Response>
		readonly store: World["fileStore"]
		readonly storage: FileStore["Service"]
		readonly retryDeletes: (at: number) => Effect.Effect<void>
		readonly expired: ReadonlyArray<string>
		readonly call: (
			method: string,
			path: string,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
		readonly send: (input: {
			readonly method: string
			readonly path: string
			readonly body?: unknown
			readonly bytes?: Uint8Array
			readonly headers?: Record<string, string>
		}) => Effect.Effect<Response>
		readonly transfers: ReadonlyArray<{ readonly range: ByteRange | undefined; size: number }>
		readonly upload: (
			query: string,
			body: Uint8Array | ReadableStream<Uint8Array> | FormData,
			headers?: Record<string, string>,
		) => Effect.Effect<Response>
	}) => Effect.Effect<A>,
	beforePut: (reservation: number) => Effect.Effect<void> = () => Effect.void,
	now?: () => number,
	beforePurge?: (id: string) => Effect.Effect<void, FileStoreError>,
) => {
	const { layer, closeAll, fileStore, tenantClient } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	const withClock = <B, E, R>(effect: Effect.Effect<B, E, R>): Effect.Effect<B, E, R> =>
		now === undefined
			? effect
			: Effect.clockWith((clock) =>
					Effect.provideService(effect, Clock.Clock, {
						currentTimeMillisUnsafe: now,
						currentTimeMillis: Effect.sync(now),
						currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
						currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
						monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
						monotonicTimeNanos: clock.monotonicTimeNanos,
						sleep: (duration) => clock.sleep(duration),
					}),
				)
	return Effect.runPromise(
		withClock(
			Effect.gen(function* () {
				const storage = yield* FileStore
				const transfers: Array<{ readonly range: ByteRange | undefined; size: number }> = []
				const expired: Array<string> = []
				const runPurge = Effect.runPromiseWith(yield* Effect.context<never>())
				const purge = (id: string) =>
					beforePurge === undefined
						? storage.purge(id)
						: Effect.andThen(beforePurge(id), storage.purge(id))
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provide(tokenSigningFor("test-file-links")),
					Effect.provideService(FileStore, {
						...storage,
						put: (id, reservation, body, size) =>
							Effect.andThen(beforePut(reservation), storage.put(id, reservation, body, size)),
						purge,
						content: (id, range) =>
							Effect.gen(function* () {
								const transfer = { range, size: 0 }
								transfers.push(transfer)
								const body = yield* storage.content(id, range)
								return (
									body?.pipe(
										Stream.tap((chunk) =>
											Effect.sync(() => {
												transfer.size += chunk.byteLength
											}),
										),
									) ?? null
								)
							}),
					}),
				)
				return yield* run({
					open: (path, headers = {}) => sendRequest(apiFetch, { method: "GET", path, headers }),
					store: fileStore,
					storage,
					retryDeletes: (at) =>
						Effect.promise(() =>
							tenantClient.runAlarms(DEFAULT_WORKSPACE_ID, at, {
								purge: (_, id) => runPurge(purge(id)),
								announceExpired: async ({ id }) => {
									expired.push(id)
								},
							}),
						).pipe(Effect.asVoid),
					expired,
					transfers,
					call: (method, path, headers) =>
						sendRequest(apiFetch, { method, path, headers: { ...AUTH_HEADERS, ...headers } }),
					send: ({ bytes, headers, ...input }) =>
						sendRequest(apiFetch, {
							...input,
							...(bytes === undefined
								? {}
								: { rawBody: new Blob([new Uint8Array(bytes)]).stream() }),
							headers: {
								...AUTH_HEADERS,
								...(bytes === undefined
									? {}
									: {
											"content-type": "application/octet-stream",
											"content-length": String(bytes.byteLength),
										}),
								...headers,
							},
						}),
					upload: (query, body, headers) => {
						const isFormData = Object.prototype.toString.call(body) === "[object FormData]"
						const requestHeaders = new Headers({
							...AUTH_HEADERS,
							...(isFormData ? {} : { "content-type": "application/octet-stream" }),
							...headers,
						})
						const isBytes = ArrayBuffer.isView(body)
						if (isBytes && !requestHeaders.has("content-length")) {
							requestHeaders.set("content-length", String(body.byteLength))
						}
						const options = {
							method: "POST",
							headers: requestHeaders,
							body: isBytes ? new Blob([new Uint8Array(body)]) : body,
							duplex: "half",
						}
						return Effect.map(
							apiFetch.pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									HttpServerRequest.fromWeb(
										new Request(`http://localhost/v1/files?${query}`, options),
									),
								),
								Effect.provideService(RuntimeContext, TEST_RUNTIME),
							),
							HttpServerResponse.toWeb,
						)
					},
				})
			}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll))),
		),
	)
}

interface UploadBody {
	readonly id: string
	readonly type: string
	readonly size: number
	readonly part_size: number
	readonly parts: number
	readonly uploaded_parts: ReadonlyArray<number>
	readonly expires_at: string
}

describe("Files API", () => {
	it("shares only one file until the exact expiry, including range reads without credentials", () => {
		let now = Date.UTC(2026, 11, 19)
		return withFiles(
			({ send, open, upload, call }) =>
				Effect.gen(function* () {
					const file = yield* json<FileBody>(yield* upload("filename=one.txt", bytesOf(16)))
					const other = yield* json<FileBody>(yield* upload("filename=two.txt", bytesOf(16)))
					const link = (expires_in_seconds: number) =>
						send({
							method: "POST",
							path: `/v1/files/${file.id}/links`,
							body: { expires_in_seconds },
						})
					const result = yield* link(900)
					expect(result.status).toBe(201)
					const { url, expires_at } = yield* json<{ url: string; expires_at: string }>(result)
					expect(expires_at).toBe(DateTime.formatIso(DateTime.makeUnsafe(now + 900_000)))
					const address = new URL(url)
					expect(address.origin).toBe("http://localhost")
					const path = address.pathname + address.search
					const part = yield* open(path, { range: "bytes=3-6" })
					expect(part.status).toBe(206)
					expect(part.headers.get("cache-control")).toContain("no-store")
					expect(new Uint8Array(yield* Effect.promise(() => part.arrayBuffer()))).toEqual(
						bytesOf(16).slice(3, 7),
					)
					expect((yield* open(path.replace(file.id, other.id))).status).toBe(404)
					expect((yield* open(path.replace(".", ".x"))).status).toBe(404)
					for (const ttl of [899, 900.1, 86_401]) {
						expect((yield* link(ttl)).status).toBe(400)
					}
					const longer = yield* json<{ url: string }>(yield* link(86_400))
					now += 899_999
					expect((yield* open(path)).status).toBe(200)
					now++
					expect((yield* open(path)).status).toBe(404)
					yield* call("DELETE", `/v1/files/${file.id}`)
					expect((yield* open(longer.url.slice(address.origin.length))).status).toBe(404)
				}),
			undefined,
			() => now,
		)
	})
	it("pins an artifact link to its version and path", () =>
		withFiles(({ send, open }) =>
			Effect.gen(function* () {
				const { id } = yield* json<{ id: string }>(
					yield* send({
						method: "POST",
						path: "/v1/artifacts",
						body: {
							name: "Report",
							files: [
								{ path: "dir/a.txt", content: "first" },
								{ path: "b.txt", content: "other" },
							],
						},
					}),
				)
				const path = `/v1/artifacts/${id}`
				const create = (file: string) =>
					send({
						method: "POST",
						path: path + "/links",
						body: { version: 1, file, expires_in_seconds: 900 },
					})
				expect((yield* create("missing.txt")).status).toBe(404)
				const link = new URL((yield* json<{ url: string }>(yield* create("dir/a.txt"))).url)
				expect(
					(yield* send({
						method: "POST",
						path: path + "/versions",
						body: { version: 1, files: [{ path: "dir/a.txt", content: "second" }] },
					})).status,
				).toBe(201)
				const response = yield* open(link.pathname + link.search + "&file=b.txt&version=2")
				expect(yield* Effect.promise(() => response.text())).toBe("first")
			}),
		))

	it("uploads a file in parts, resumes after a missing part, and completes it once its SHA-256 matches", () => {
		let clock = Date.UTC(2026, 11, 19)
		return withFiles(
			({ send, call, store, storage }) =>
				Effect.gen(function* () {
					const data = bytesOf(FILE_PART_BYTES + 1000)
					const started = yield* send({
						method: "POST",
						path: "/v1/files/uploads",
						body: { filename: "big.bin", size: data.byteLength },
					})
					expect(started.status).toBe(201)
					const upload = yield* json<UploadBody>(started)
					expect(upload).toMatchObject({
						type: "file_upload",
						size: data.byteLength,
						part_size: FILE_PART_BYTES,
						parts: 2,
						uploaded_parts: [],
						expires_at: DateTime.formatIso(DateTime.makeUnsafe(clock + 24 * 60 * 60 * 1000)),
					})
					const part = (n: number, bytes: Uint8Array) =>
						send({ method: "PUT", path: `/v1/files/${upload.id}/parts/${n}`, bytes })
					const complete = (digest: string) =>
						send({
							method: "POST",
							path: `/v1/files/${upload.id}/complete`,
							body: { sha256: digest },
						})

					const second = yield* part(2, data.subarray(FILE_PART_BYTES))
					expect(second.status).toBe(200)
					expect((yield* json<UploadBody>(second)).uploaded_parts).toEqual([2])
					const early = yield* complete(sha256(data))
					expect(early.status).toBe(409)
					expect((yield* json<ErrorBody>(early)).error.message).toContain("missing parts 1")
					expect((yield* part(1, data.subarray(0, 1000))).status).toBe(400)
					expect((yield* part(3, data.subarray(0, 1000))).status).toBe(400)
					expect(
						(yield* json<UploadBody>(yield* call("GET", `/v1/files/${upload.id}/upload`)))
							.uploaded_parts,
					).toEqual([2])

					expect((yield* part(1, data.subarray(0, FILE_PART_BYTES))).status).toBe(200)
					// a completion cut after it joined the parts leaves the upload to be completed again
					yield* Effect.orDie(storage.joinParts(upload.id))
					expect(
						(yield* json<UploadBody>(yield* call("GET", `/v1/files/${upload.id}/upload`)))
							.uploaded_parts,
					).toEqual([1, 2])
					const done = yield* complete(sha256(data))
					expect(done.status).toBe(201)
					const file = yield* json<FileBody>(done)
					expect(file).toMatchObject({
						id: upload.id,
						type: "file",
						filename: "big.bin",
						content_type: "application/octet-stream",
						size: data.byteLength,
						sha256: sha256(data),
						origin: { type: "upload" },
					})
					expect(sameBytes(store.objects.get(contentKey(upload.id)), data)).toBe(true)
					expect(yield* json(yield* complete(sha256(data)))).toEqual(file)
					expect((yield* call("GET", `/v1/files/${upload.id}/upload`)).status).toBe(404)
					const download = yield* call("GET", `/v1/files/${upload.id}/content`)
					const downloaded = new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))
					expect(sameBytes(downloaded, data)).toBe(true)

					const other = yield* json<UploadBody>(
						yield* send({
							method: "POST",
							path: "/v1/files/uploads",
							body: { filename: "other.bin", size: 10 },
						}),
					)
					expect(other.parts).toBe(1)
					yield* send({ method: "PUT", path: `/v1/files/${other.id}/parts/1`, bytes: bytesOf(10) })
					const wrong = yield* send({
						method: "POST",
						path: `/v1/files/${other.id}/complete`,
						body: { sha256: sha256(bytesOf(10, 3)) },
					})
					expect(wrong.status).toBe(400)
					expect((yield* call("GET", `/v1/files/${other.id}/upload`)).status).toBe(404)
					expect((yield* call("GET", `/v1/files/${other.id}`)).status).toBe(404)
					expect(store.objects.has(contentKey(other.id))).toBe(false)

					const lapsing = yield* json<UploadBody>(
						yield* send({
							method: "POST",
							path: "/v1/files/uploads",
							body: { filename: "late.bin", size: 10 },
						}),
					)
					clock += 24 * 60 * 60 * 1000
					expect((yield* call("GET", `/v1/files/${lapsing.id}/upload`)).status).toBe(404)
					expect(
						(yield* send({
							method: "PUT",
							path: `/v1/files/${lapsing.id}/parts/1`,
							bytes: bytesOf(10),
						})).status,
					).toBe(404)
					expect(
						(yield* send({
							method: "POST",
							path: "/v1/files/uploads",
							body: { filename: "huge.bin", size: MAX_PART_UPLOAD_FILE_BYTES + 1 },
						})).status,
					).toBe(400)
				}),
			undefined,
			() => clock,
		)
	})

	it("admits one multipart file through the same guarded upload path", () =>
		withFiles(({ upload, call }) =>
			Effect.gen(function* () {
				const bytes = bytesOf(80_000)
				const form = new FormData()
				form.append("file", new Blob([bytes], { type: "application/pdf" }), "report.pdf")
				const key = { "idempotency-key": "same-file" }
				const response = yield* upload("", form, key)
				expect(response.status).toBe(201)
				const file = yield* json<FileBody>(response)
				expect(file).toMatchObject({
					filename: "report.pdf",
					content_type: "application/pdf",
					mime_type: "application/pdf",
					size: bytes.length,
					size_bytes: bytes.length,
					sha256: sha256(bytes),
				})
				const retried = yield* upload("filename=report.pdf", bytes, key)
				expect(retried.status).toBe(201)
				expect(yield* json<FileBody>(retried)).toEqual(file)
				const downloaded = yield* call("GET", `/v1/files/${file.id}/content`)
				expect(new Uint8Array(yield* Effect.promise(() => downloaded.arrayBuffer()))).toEqual(bytes)

				const extra = new FormData()
				extra.append("file", new Blob([bytes]), "first.bin")
				extra.append("file", new Blob([bytes]), "second.bin")
				expect((yield* upload("", extra)).status).toBe(400)
				const oversized = new FormData()
				oversized.append(
					"file",
					new Blob([new Uint8Array(MAX_MULTIPART_FILE_BYTES + 1)]),
					"large.bin",
				)
				expect((yield* upload("", oversized)).status).toBe(413)
				const listed = yield* json<{ data: ReadonlyArray<FileBody> }>(
					yield* call("GET", "/v1/files"),
				)
				expect(listed.data).toEqual([file])
			}),
		))

	it("passes a single file range to storage and checks request conditions first", () =>
		withFiles(({ upload, call, transfers }) =>
			Effect.gen(function* () {
				const block = 64 * 1024
				const data = bytesOf(4 * block)
				const file = yield* json<FileBody>(yield* upload("filename=report.bin", data))
				const path = `/v1/files/${file.id}/content`
				const etag = `"${file.sha256}"`
				const downloaded = yield* call("GET", path)
				expect(new Uint8Array(yield* Effect.promise(() => downloaded.arrayBuffer()))).toEqual(data)
				expect(downloaded.headers.get("accept-ranges")).toBe("bytes")
				for (const [header, offset, length] of [
					[`bytes=0-${block - 1}`, 0, block],
					[`bytes=-${block}`, data.length - block, block],
					[`bytes=${block * 2}-`, block * 2, block * 2],
				] as const) {
					const response = yield* call("GET", path, { range: header, "if-range": etag })
					expect(response.status, header).toBe(206)
					expect(response.headers.get("content-range")).toBe(
						`bytes ${offset}-${offset + length - 1}/${data.length}`,
					)
					expect(response.headers.get("content-length")).toBe(String(length))
					expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
						data.subarray(offset, offset + length),
					)
				}
				expect(transfers).toEqual([
					{ range: undefined, size: data.length },
					{ range: { offset: 0, length: block }, size: block },
					{ range: { offset: data.length - block, length: block }, size: block },
					{ range: { offset: block * 2, length: block * 2 }, size: block * 2 },
				])
				const unrelated = '"draft,*,old"'
				const mismatches = [unrelated, '"*"', '"draft,*,old', `${etag}, *`, `w/${etag}`]
				for (const validator of mismatches) {
					const response = yield* call("GET", path, { "if-none-match": validator })
					expect(response.status, validator).toBe(200)
					expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(data)
				}
				expect(transfers.slice(4)).toEqual(
					mismatches.map(() => ({ range: undefined, size: data.length })),
				)
				const range = { range: "bytes=0-1" }
				const reads = transfers.length + 1
				const changed = yield* call("GET", path, { ...range, "if-none-match": unrelated })
				expect(changed.status).toBe(206)
				expect(new Uint8Array(yield* Effect.promise(() => changed.arrayBuffer()))).toEqual(
					data.subarray(0, 2),
				)
				expect(transfers.at(-1)).toEqual({ range: { offset: 0, length: 2 }, size: 2 })
				for (const validator of [
					"*",
					`${unrelated}, \tW/${etag}`,
					`, ${etag}, ${unrelated},`,
					`"draft\\", W/${etag}`,
				]) {
					const response = yield* call("GET", path, { ...range, "if-none-match": validator })
					expect(response.status, validator).toBe(304)
					expect((yield* Effect.promise(() => response.arrayBuffer())).byteLength).toBe(0)
				}
				const atEnd = { range: `bytes=${data.length}-` }
				const cached = yield* call("GET", path, { ...atEnd, "if-none-match": `W/${etag}` })
				expect(cached.status).toBe(304)
				const unsatisfied = yield* call("GET", path, atEnd)
				expect(unsatisfied.status).toBe(416)
				expect(unsatisfied.headers.get("content-range")).toBe(`bytes */${data.length}`)
				expect(transfers).toHaveLength(reads)
				const head = yield* call("HEAD", path, atEnd)
				expect(head.status).toBe(200)
				expect(head.headers.get("content-range")).toBeNull()
				expect(head.headers.get("content-length")).toBe(String(data.length))
				expect((yield* Effect.promise(() => head.arrayBuffer())).byteLength).toBe(0)
				expect(transfers).toHaveLength(reads)
				for (const headers of [
					{ range: "bytes=3-1" },
					{ range: "bytes=9007199254740993-9007199254740992" },
					{ range: "bytes=0-1,6-9" },
					{ range: "items=0-1" },
					{ range: "bytes=0-1", "if-range": `W/${etag}` },
				]) {
					const full = yield* call("GET", path, headers)
					expect(full.status).toBe(200)
					expect((yield* Effect.promise(() => full.arrayBuffer())).byteLength).toBe(data.length)
				}
				const empty = yield* json<FileBody>(yield* upload("filename=empty.bin", new Uint8Array()))
				expect(
					(yield* call("GET", `/v1/files/${empty.id}/content`, { range: "bytes=-1" })).status,
				).toBe(416)
				yield* call("DELETE", `/v1/files/${file.id}`)
				expect((yield* call("GET", path, { range: "bytes=0-1" })).status).toBe(404)
			}),
		))

	it("uploads a file, then retrieves, lists, downloads and deletes it", () =>
		withFiles(({ call, upload, store }) =>
			Effect.gen(function* () {
				const data = bytesOf(70_000)
				const uploaded = yield* upload("filename=report.pdf", data)
				expect(uploaded.status).toBe(201)
				const file = yield* json<FileBody>(uploaded)
				expect(file).toEqual({
					id: expect.stringMatching(/^file_[0-9a-f]{24}$/),
					type: "file",
					filename: "report.pdf",
					content_type: "application/pdf",
					mime_type: "application/pdf",
					size: 70_000,
					size_bytes: 70_000,
					sha256: sha256(data),
					origin: { type: "upload" },
					created_at: expect.any(String),
					expires_at: null,
				})
				expect(yield* json(yield* call("GET", `/v1/files/${file.id}`))).toEqual(file)
				expect(
					(yield* json<{ data: ReadonlyArray<FileBody> }>(yield* call("GET", "/v1/files"))).data,
				).toEqual([file])

				const download = yield* call("GET", `/v1/files/${file.id}/content`)
				expect(download.status).toBe(200)
				expect(download.headers.get("content-type")).toBe("application/pdf")
				expect(download.headers.get("content-length")).toBe("70000")
				expect(download.headers.get("content-disposition")).toBe(
					"attachment; filename*=UTF-8''report.pdf",
				)
				expect(new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))).toEqual(data)

				const deleted = yield* call("DELETE", `/v1/files/${file.id}`)
				expect(yield* json(deleted)).toEqual({ id: file.id, type: "file_deleted" })
				expect(store.objects.size).toBe(0)
				expect((yield* call("GET", `/v1/files/${file.id}`)).status).toBe(404)
				expect((yield* call("GET", `/v1/files/${file.id}/content`)).status).toBe(404)
				expect((yield* call("DELETE", `/v1/files/${file.id}`)).status).toBe(200)
				expect(
					(yield* json<{ data: ReadonlyArray<FileBody> }>(yield* call("GET", "/v1/files"))).data,
				).toEqual([])
				expect((yield* call("GET", "/v1/files/file_missing")).status).toBe(404)
			}),
		))

	it("refuses a file from the moment its lifetime ends", () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		return withFiles(
			({ call, upload, store }) =>
				Effect.gen(function* () {
					const status = (query: string) =>
						Effect.map(upload(query, bytesOf(8)), (response) => response.status)
					expect(yield* status("filename=a.txt&expires_in_seconds=3599")).toBe(400)
					expect(yield* status("filename=a.txt&expires_in_seconds=31536001")).toBe(400)
					expect(yield* status("filename=a.txt&expires_in_seconds=1.5")).toBe(400)
					expect(store.objects.size).toBe(0)

					const expiring = yield* json<FileBody>(
						yield* upload("filename=a.txt&expires_in_seconds=3600", bytesOf(8)),
					)
					expect(expiring.created_at).toBe("2026-01-05T12:00:00.000Z")
					expect(expiring.expires_at).toBe("2026-01-05T13:00:00.000Z")
					expect(yield* json(yield* call("GET", `/v1/files/${expiring.id}`))).toEqual(expiring)
					const deletedFirst = yield* json<FileBody>(
						yield* upload("filename=b.txt&expires_in_seconds=3600", bytesOf(8, 3)),
					)
					expect((yield* call("DELETE", `/v1/files/${deletedFirst.id}`)).status).toBe(200)
					const kept = yield* json<FileBody>(yield* upload("filename=c.txt", bytesOf(8, 5)))
					expect(kept.expires_at).toBeNull()

					now += 3_600_000 - 1
					expect((yield* call("GET", `/v1/files/${expiring.id}`)).status).toBe(200)

					now += 1
					expect((yield* call("GET", `/v1/files/${expiring.id}`)).status).toBe(404)
					expect((yield* call("GET", `/v1/files/${expiring.id}/content`)).status).toBe(404)
					expect((yield* call("GET", `/v1/files/${deletedFirst.id}`)).status).toBe(404)
					expect((yield* call("DELETE", `/v1/files/${expiring.id}`)).status).toBe(200)
					expect([...store.objects.keys()]).toEqual([contentKey(kept.id)])
					expect(
						(yield* json<{ data: ReadonlyArray<FileBody> }>(yield* call("GET", "/v1/files"))).data,
					).toEqual([kept])
				}),
			undefined,
			() => now,
		)
	})

	it("deletes a file whose lifetime ended without anyone asking for it", () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		return withFiles(
			({ upload, store, retryDeletes, expired }) =>
				Effect.gen(function* () {
					const file = (query: string) => Effect.flatMap(upload(query, bytesOf(8)), json<FileBody>)
					const expiring = yield* file("filename=a.txt&expires_in_seconds=3600")
					const kept = yield* file("filename=b.txt")
					now += 3_600_000 - 1
					yield* retryDeletes(now)
					expect(expired).toEqual([])
					expect(store.objects.size).toBe(2)
					now += 1
					yield* retryDeletes(now)
					expect(expired).toEqual([expiring.id])
					yield* retryDeletes(now + 60_000)
					expect([...store.objects.keys()]).toEqual([contentKey(kept.id)])
					expect(expired).toEqual([expiring.id])
				}),
			undefined,
			() => now,
		)
	})

	it("refuses a workflow's File step from the moment the File's lifetime ends, and does not keep the File", () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		return withFiles(
			({ call, send, upload, store, retryDeletes, expired }) =>
				Effect.gen(function* () {
					const { id } = yield* json<FileBody>(
						yield* upload("filename=a.txt&expires_in_seconds=3600", bytesOf(8), {
							"content-type": "text/plain",
						}),
					)
					const graph = {
						start: "read",
						nodes: {
							read: { type: "file", action: "read", file_id: id, then: { out: null, error: null } },
						},
					}
					const save = (name: string) =>
						send({
							method: "POST",
							path: "/v1/automations",
							headers: { "idempotency-key": name },
							body: { name, ...graph },
						})
					const preview = Effect.flatMap(
						send({
							method: "POST",
							path: "/v1/automations/test",
							body: { ...graph, trigger: { body: {} }, step: { node: "read" } },
						}),
						(answer) =>
							Effect.map(json<unknown>(answer), (body) => ({ status: answer.status, body })),
					)

					now += 3_600_000 - 1
					expect((yield* save("before")).status).toBeLessThan(300)
					expect((yield* preview).status).toBe(200)

					now += 1
					const refused = {
						status: 400,
						body: {
							error: { message: "read: choose an available resource in this workspace." },
						},
					}
					const late = yield* save("after")
					expect({ status: late.status, body: yield* json<unknown>(late) }).toMatchObject(refused)
					expect(yield* preview).toMatchObject(refused)

					yield* retryDeletes(now)
					yield* retryDeletes(now + 60_000)
					expect(expired).toEqual([id])
					expect(store.objects.size).toBe(0)
					expect((yield* call("GET", `/v1/files/${id}`)).status).toBe(404)
				}),
			undefined,
			() => now,
		)
	})

	it("marks a session's mounted File as deleted once the File is deleted or its lifetime ends", () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		return withFiles(
			({ send, upload }) =>
				Effect.gen(function* () {
					const post = (path: string, body: unknown) => send({ method: "POST", path, body })
					const file = (query: string) => Effect.flatMap(upload(query, bytesOf(8)), json<FileBody>)
					const expiring = yield* file("filename=a.txt&expires_in_seconds=3600")
					const deleted = yield* file("filename=b.txt")
					const kept = yield* file("filename=c.txt")
					const agent = yield* json<{ id: string }>(
						yield* post("/v1/agents", { name: "Agent", model: "gpt-4o-mini" }),
					)
					const environment = yield* json<{ id: string }>(
						yield* post("/v1/environments", { name: "Env" }),
					)
					const created = yield* post("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						resources: [expiring, deleted, kept].map(({ id }) => ({ type: "file", file_id: id })),
					})
					expect(created.status).toBe(201)
					const session = yield* json<{
						readonly id: string
						readonly resources: ReadonlyArray<{ readonly id: string; readonly file_status: string }>
					}>(created)
					const statuses = Effect.gen(function* () {
						const listed = yield* json<{
							readonly data: ReadonlyArray<{
								readonly file_id: string
								readonly file_status: string
							}>
						}>(yield* send({ method: "GET", path: `/v1/sessions/${session.id}/resources` }))
						const read = yield* json<{
							readonly resources: ReadonlyArray<{ readonly file_status: string }>
						}>(yield* send({ method: "GET", path: `/v1/sessions/${session.id}` }))
						const one = yield* json<{ readonly file_status: string }>(
							yield* send({
								method: "GET",
								path: `/v1/sessions/${session.id}/resources/${session.resources[0]?.id}`,
							}),
						)
						const fromList = listed.data.map(({ file_status }) => file_status)
						expect(read.resources.map(({ file_status }) => file_status)).toEqual(fromList)
						expect(one.file_status).toBe(fromList[0])
						return fromList
					})
					expect(session.resources.map(({ file_status }) => file_status)).toEqual([
						"available",
						"available",
						"available",
					])

					expect((yield* send({ method: "DELETE", path: `/v1/files/${deleted.id}` })).status).toBe(
						200,
					)
					now += 3_600_000 - 1
					expect(yield* statuses).toEqual(["available", "deleted", "available"])
					now += 1
					expect(yield* statuses).toEqual(["deleted", "deleted", "available"])
				}),
			undefined,
			() => now,
		)
	})

	it("takes the content type from the query, then the header, then the filename, then a default", () =>
		withFiles(({ upload }) =>
			Effect.gen(function* () {
				const typeOf = (query: string, header = "application/octet-stream") =>
					Effect.map(
						Effect.flatMap(upload(query, bytesOf(4), { "content-type": header }), json<FileBody>),
						(file) => file.content_type,
					)
				expect(yield* typeOf("filename=notes.md")).toBe("text/markdown")
				expect(yield* typeOf("filename=notes.md&content_type=text%2Fplain")).toBe("text/plain")
				expect(yield* typeOf("filename=data")).toBe("application/octet-stream")
				expect(yield* typeOf("filename=data", "text/csv; charset=utf-8")).toBe(
					"text/csv; charset=utf-8",
				)
				expect(yield* typeOf("filename=notes.md", "text/plain")).toBe("text/plain")
				expect(yield* typeOf("filename=data&content_type=text%2Fplain", "text/csv")).toBe(
					"text/plain",
				)
				for (const untyped of ["application/x-www-form-urlencoded", "not a type"]) {
					expect(yield* typeOf("filename=notes.md", untyped), untyped).toBe("text/markdown")
				}
			}),
		))

	it("names the download after the file, however the name is spelled", () =>
		withFiles(({ call, upload }) =>
			Effect.gen(function* () {
				const file = yield* json<FileBody>(
					yield* upload(`filename=${encodeURIComponent("résumé (final)'s.pdf")}`, bytesOf(4)),
				)
				expect(file.filename).toBe("résumé (final)'s.pdf")
				const download = yield* call("GET", `/v1/files/${file.id}/content`)
				expect(download.headers.get("content-disposition")).toBe(
					"attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29%27s.pdf",
				)
			}),
		))

	it("stores an empty file", () =>
		withFiles(({ call, upload }) =>
			Effect.gen(function* () {
				const empty = new Uint8Array(0)
				const file = yield* json<FileBody>(yield* upload("filename=empty.txt", empty))
				expect(file).toMatchObject({ size: 0, sha256: sha256(empty) })
				const download = yield* call("GET", `/v1/files/${file.id}/content`)
				expect((yield* Effect.promise(() => download.arrayBuffer())).byteLength).toBe(0)
			}),
		))

	it("stops reading when a streamed upload exceeds its declared length", () =>
		withFiles(({ upload, store }) =>
			Effect.gen(function* () {
				let pulled = 0
				let cancelled = false
				const body = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							pulled += 1
							if (pulled > 1) {
								controller.error(new Error("Unexpected additional read"))
								return
							}
							controller.enqueue(bytesOf(1))
						},
						cancel() {
							cancelled = true
						},
					},
					{ highWaterMark: 0 },
				)
				const response = yield* upload("filename=empty.txt", body, { "content-length": "0" })
				expect(response.status).toBe(400)
				expect(pulled).toBe(1)
				expect(cancelled).toBe(true)
				expect(store.writes()).toBe(0)
			}),
		))

	it("refuses a missing or unsafe filename, a missing length, and a body over the limit", () =>
		withFiles(({ upload, store }) =>
			Effect.gen(function* () {
				const status = (query: string, headers?: Record<string, string>) =>
					Effect.map(upload(query, bytesOf(8), headers), (response) => response.status)
				expect(yield* status("")).toBe(400)
				expect(yield* status("filename=a%2Fb.txt")).toBe(400)
				expect(yield* status("filename=..")).toBe(400)
				expect(yield* status("filename=a.txt&content_type=nonsense")).toBe(400)
				expect(yield* status("filename=a.txt", { "content-length": "eight" })).toBe(400)
				const missingLength = yield* upload(
					"filename=a.txt",
					new ReadableStream({
						start(controller) {
							controller.close()
						},
					}),
				)
				expect(missingLength.status).toBe(400)
				expect((yield* json<ErrorBody>(missingLength)).error.message).toContain("Content-Length")
				expect(store.writes()).toBe(0)

				const tooLarge = yield* upload("filename=a.txt", bytesOf(8), {
					"content-length": String(MAX_FILE_BYTES + 1),
				})
				expect(tooLarge.status).toBe(413)
				expect((yield* json<ErrorBody>(tooLarge)).error.message).toContain("at most")

				const short = yield* upload("filename=a.txt", bytesOf(8), { "content-length": "9" })
				expect(short.status).toBe(400)
				expect((yield* json<ErrorBody>(short)).error.message).toContain("8 bytes, not the 9")
				const nonempty = yield* upload("filename=a.txt", bytesOf(8), { "content-length": "0" })
				expect(nonempty.status).toBe(400)
				expect(store.objects.size).toBe(0)
			}),
		))

	it("answers a retried upload with the same file, and refuses the key for other bytes", () =>
		withFiles(({ call, upload, store }) =>
			Effect.gen(function* () {
				const data = bytesOf(5000)
				const key = { "idempotency-key": "upload-report" }
				const first = yield* json<FileBody>(yield* upload("filename=report.pdf", data, key))
				const again = yield* upload("filename=report.pdf", data, key)
				expect(again.status).toBe(201)
				expect(yield* json(again)).toEqual(first)
				expect(store.writes()).toBe(1)
				expect(store.objects.has(contentKey(first.id))).toBe(true)

				const mismatched = yield* upload("filename=report.pdf", data, {
					...key,
					"content-length": "4999",
				})
				expect(mismatched.status).toBe(400)
				expect((yield* json<ErrorBody>(mismatched)).error.message).toContain(
					"5000 bytes, not the 4999",
				)
				expect((yield* upload("filename=report.pdf", bytesOf(5000, 7), key)).status).toBe(409)
				expect((yield* upload("filename=other.pdf", data, key)).status).toBe(409)
				expect(store.writes()).toBe(1)

				yield* call("DELETE", `/v1/files/${first.id}`)
				expect((yield* upload("filename=report.pdf", data, key)).status).toBe(409)
				expect(store.objects.size).toBe(0)
			}),
		))

	it("keeps the bytes of the upload that created the file when two share a key", () => {
		const secondReserved = Deferred.makeUnsafe<void>()
		return withFiles(
			({ call, upload, store }) =>
				Effect.gen(function* () {
					const key = { "idempotency-key": "contended" }
					const slow = bytesOf(4000, 1)
					const quick = bytesOf(4000, 2)
					const storing = yield* Deferred.make<void>()
					const proceed = yield* Deferred.make<void>()
					store.setBeforeStore(
						Effect.andThen(Deferred.succeed(storing, undefined), Deferred.await(proceed)),
					)
					const first = yield* Effect.forkChild(upload("filename=a.bin", slow, key))
					yield* Deferred.await(storing)
					const second = yield* Effect.forkChild(upload("filename=a.bin", quick, key))
					yield* Deferred.await(secondReserved)
					yield* Deferred.succeed(proceed, undefined)
					const lost = yield* Fiber.join(first)
					const won = yield* Fiber.join(second)
					expect(lost.status).toBe(503)
					expect(won.status).toBe(201)
					const file = yield* json<FileBody>(won)
					expect(file.sha256).toBe(sha256(quick))
					const download = yield* call("GET", `/v1/files/${file.id}/content`)
					expect(new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))).toEqual(quick)
					expect((yield* upload("filename=a.bin", slow, key)).status).toBe(409)
					expect((yield* upload("filename=a.bin", quick, key)).status).toBe(201)
				}),
			(reservation) =>
				reservation === 2
					? Effect.asVoid(Deferred.succeed(secondReserved, undefined))
					: Effect.void,
		)
	})

	it("answers an upload that finished after its retry created the file with that file", () =>
		withFiles(({ upload, store }) =>
			Effect.gen(function* () {
				const key = { "idempotency-key": "overtaken" }
				const data = bytesOf(4000, 3)
				const stored = yield* Deferred.make<void>()
				const proceed = yield* Deferred.make<void>()
				store.setAfterPut(
					Effect.andThen(Deferred.succeed(stored, undefined), Deferred.await(proceed)),
				)
				const first = yield* Effect.forkChild(upload("filename=a.bin", data, key))
				yield* Deferred.await(stored)
				store.setAfterPut(Effect.void)
				const retry = yield* upload("filename=a.bin", data, key)
				expect(retry.status).toBe(201)
				yield* Deferred.succeed(proceed, undefined)
				const overtaken = yield* Fiber.join(first)
				expect(overtaken.status).toBe(201)
				expect(yield* json(overtaken)).toEqual(yield* json(retry))
			}),
		))

	it("refuses an upload that finished after other bytes took its key", () =>
		withFiles(({ call, upload, store }) =>
			Effect.gen(function* () {
				const key = { "idempotency-key": "taken" }
				const mine = bytesOf(4000, 5)
				const theirs = bytesOf(4000, 6)
				const stored = yield* Deferred.make<void>()
				const proceed = yield* Deferred.make<void>()
				store.setAfterPut(
					Effect.andThen(Deferred.succeed(stored, undefined), Deferred.await(proceed)),
				)
				const first = yield* Effect.forkChild(upload("filename=a.bin", mine, key))
				yield* Deferred.await(stored)
				store.setAfterPut(Effect.void)
				const other = yield* upload("filename=a.bin", theirs, key)
				expect(other.status).toBe(201)
				const file = yield* json<FileBody>(other)
				yield* Deferred.succeed(proceed, undefined)
				expect((yield* Fiber.join(first)).status).toBe(409)
				const download = yield* call("GET", `/v1/files/${file.id}/content`)
				expect(new Uint8Array(yield* Effect.promise(() => download.arrayBuffer()))).toEqual(theirs)
			}),
		))

	it("answers 503 and keeps nothing when storage fails, and stores the file on a retry", () =>
		withFiles(({ call, upload, store }) =>
			Effect.gen(function* () {
				const data = bytesOf(100)
				const key = { "idempotency-key": "flaky" }
				store.setFailing(true)
				expect((yield* upload("filename=a.bin", data, key)).status).toBe(503)
				expect(store.objects.size).toBe(0)
				expect(
					(yield* json<{ data: ReadonlyArray<FileBody> }>(yield* call("GET", "/v1/files"))).data,
				).toEqual([])
				store.setFailing(false)
				store.setBeforeStore(Effect.fail(new FileStoreError({ cause: "write failed" })))
				expect((yield* upload("filename=a.bin", data, key)).status).toBe(503)
				expect(store.objects.size).toBe(0)
				store.setBeforeStore(Effect.void)
				const retried = yield* upload("filename=a.bin", data, key)
				expect(retried.status).toBe(201)
				expect((yield* json<FileBody>(retried)).sha256).toBe(sha256(data))
			}),
		))

	it("answers 503 to every step of an upload in parts while storage fails, and completes it after", () =>
		withFiles(({ call, send, store }) =>
			Effect.gen(function* () {
				const data = bytesOf(100)
				const start = () =>
					send({
						method: "POST",
						path: "/v1/files/uploads",
						body: { filename: "a.bin", size: data.byteLength },
					})
				const upload = yield* json<UploadBody>(yield* start())
				const part = () =>
					send({ method: "PUT", path: `/v1/files/${upload.id}/parts/1`, bytes: data })
				const complete = () =>
					send({
						method: "POST",
						path: `/v1/files/${upload.id}/complete`,
						body: { sha256: sha256(data) },
					})
				const read = () => call("GET", `/v1/files/${upload.id}/upload`)

				store.setFailing(true)
				for (const step of [start, read, part, complete]) {
					const refused = yield* step()
					expect(refused.status).toBe(503)
					expect((yield* json<ErrorBody>(refused)).error.message).toBe(
						"File storage is unavailable. Retry the request.",
					)
				}
				store.setFailing(false)
				expect((yield* part()).status).toBe(200)
				const done = yield* complete()
				expect(done.status).toBe(201)
				expect((yield* json<FileBody>(done)).sha256).toBe(sha256(data))
			}),
		))

	it("releases R2 bytes and expires reservations when StoreFile aborts in beforeCommit, verify, or size mismatch", async () => {
		const { layer, closeAll, fileStore } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const storage = yield* FileStore
					const released: Array<readonly [string, number]> = []
					const expired: Array<readonly [string, number]> = []
					const storeFile = yield* makeStoreFile.pipe(
						Effect.provideService(FileStore, {
							...storage,
							release: (fileId, reservation) =>
								Effect.tap(storage.release(fileId, reservation), () =>
									Effect.sync(() => {
										released.push([fileId, reservation])
									}),
								),
						}),
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (workspaceId) => {
								const inner = tenants.forTenant(workspaceId)
								return {
									...inner,
									expireFileReservation: (fileId, reservation) =>
										Effect.tap(inner.expireFileReservation(fileId, reservation), () =>
											Effect.sync(() => {
												expired.push([fileId, reservation])
											}),
										),
								}
							},
						}),
					)
					const body = bytesOf(32)
					const newFile = (id: FileId, size = body.byteLength) => ({
						id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						filename: "a.bin",
						content_type: "application/octet-stream",
						origin: null,
						body: Stream.make(body),
						size,
					})
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

					const beforeId = FileId.make("file_abort_before_commit_01")
					const beforeExit = yield* Effect.exit(
						storeFile(newFile(beforeId), { beforeCommit: Effect.fail("aborted" as const) }),
					)
					expect(beforeExit._tag).toBe("Failure")
					expect(fileStore.objects.size).toBe(0)
					expect((yield* tenant.getFile(beforeId))?.open_reservation).toBe(0)
					expect(released).toContainEqual([beforeId, 1])
					expect(expired).toContainEqual([beforeId, 1])

					const verifyId = FileId.make("file_abort_verify_00000001")
					const verifyExit = yield* Effect.exit(
						storeFile(newFile(verifyId), { verify: () => Effect.fail("invalid" as const) }),
					)
					expect(verifyExit._tag).toBe("Failure")
					expect(fileStore.objects.size).toBe(0)
					expect((yield* tenant.getFile(verifyId))?.open_reservation).toBe(0)
					expect(expired).toContainEqual([verifyId, 1])

					const mismatchId = FileId.make("file_abort_size_mismatch_01")
					const mismatch = yield* storeFile(newFile(mismatchId, body.byteLength + 1))
					expect(mismatch._tag).toBe("SizeMismatch")
					expect(fileStore.objects.size).toBe(0)
					expect((yield* tenant.getFile(mismatchId))?.open_reservation).toBe(0)
					expect(expired).toContainEqual([mismatchId, 1])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("retries a transient FileStoreError from the persisted alarm when deleting a file", () => {
		let purgeAttempts = 0
		return withFiles(
			({ call, upload, store, retryDeletes }) =>
				Effect.gen(function* () {
					const file = yield* json<FileBody>(yield* upload("filename=retry.bin", bytesOf(64)))
					expect(store.objects.size).toBe(1)
					const deleted = yield* call("DELETE", `/v1/files/${file.id}`)
					expect(deleted.status).toBe(200)
					const at = (yield* Clock.currentTimeMillis) + 60_000
					yield* retryDeletes(at)
					expect(store.objects.size).toBe(1)
					yield* retryDeletes(at + 60_000)
					expect(purgeAttempts).toBeGreaterThanOrEqual(3)
					expect(store.objects.size).toBe(0)
				}),
			undefined,
			undefined,
			() =>
				Effect.suspend(() => {
					purgeAttempts += 1
					return purgeAttempts < 3
						? Effect.fail(new FileStoreError({ cause: "transient purge error" }))
						: Effect.void
				}),
		)
	})

	it("rejects expired files in artifacts, session mounts, and message images", async () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		const PNG_BYTES = Uint8Array.from(
			atob(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			),
			(ch) => ch.charCodeAt(0),
		)
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.clockWith((clock) =>
					Effect.provideService(
						Effect.gen(function* () {
							const { fetch: apiFetch } = yield* makeApiHandler
							const storeFile = yield* makeStoreFile
							const call = (method: string, path: string, body?: unknown) =>
								sendRequest(apiFetch, {
									method,
									path,
									headers: AUTH_HEADERS,
									...(body === undefined ? {} : { body }),
								})
							const fileId = FileId.make("file_e123456789abcdef01234567")
							const stored = yield* storeFile({
								id: fileId,
								workspace_id: DEFAULT_WORKSPACE_ID,
								filename: "ephemeral.png",
								content_type: "image/png",
								origin: null,
								body: Stream.succeed(PNG_BYTES),
								size: PNG_BYTES.byteLength,
								expires_in_seconds: 1,
							})
							expect(stored._tag).toBe("Stored")

							const agent = yield* json<{ id: string }>(
								yield* call("POST", "/v1/agents", { name: "Expiry Viewer", model: "gpt-4o-mini" }),
							)
							const env = yield* json<{ id: string }>(
								yield* call("POST", "/v1/environments", { name: "Expiry Env" }),
							)
							const session = yield* json<{ id: string }>(
								yield* call("POST", "/v1/sessions", { agent: agent.id, environment_id: env.id }),
							)

							// Advance clock past expires_at WITHOUT hitting GET /v1/files/:id first
							now += 1000

							expect(
								(yield* call("POST", "/v1/artifacts", {
									name: "Expired Artifact",
									files: [{ path: "ephemeral.png", file_id: fileId }],
								})).status,
							).toBe(404)

							expect(
								(yield* call("POST", "/v1/sessions", {
									agent: agent.id,
									environment_id: env.id,
									resources: [{ type: "file", file_id: fileId }],
								})).status,
							).toBe(404)

							expect(
								(yield* call("POST", `/v1/sessions/${session.id}/events`, {
									events: [
										{
											type: "user.message",
											content: [{ type: "image", source: { type: "file", file_id: fileId } }],
										},
									],
								})).status,
							).toBe(404)
						}).pipe(Effect.scoped, Effect.provide(layer)),
						Clock.Clock,
						{
							currentTimeMillisUnsafe: () => now,
							currentTimeMillis: Effect.sync(() => now),
							currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
							monotonicTimeNanos: clock.monotonicTimeNanos,
							sleep: (duration) => clock.sleep(duration),
						},
					),
				),
			)
		} finally {
			await closeAll()
		}
	})
})
