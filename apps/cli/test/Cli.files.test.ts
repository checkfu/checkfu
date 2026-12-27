import { CLIENT_EVENT_ID_MAX_LENGTH } from "@checkfu/sdk/IdempotencyKey"
import { MAX_MULTIPART_FILE_BYTES } from "@checkfu/sdk/Limits"
import { createHash } from "node:crypto"
import { AUTH_EXIT_CODE, RETRY_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { readdir, rename, symlink, unlink, writeFile } from "node:fs/promises"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunResult } from "./helpers/CliHarness.ts"

interface Uploaded {
	readonly id: string
	readonly filename: string
	readonly content_type: string
	readonly size: number
}

describe("CLI files", () => {
	it.live("reports the upload key so a second invocation can recover a lost receipt", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const source = path.join(root, "source.bin")
				const cli = yield* makeTestServer()
				yield* fs.writeFile(source, Uint8Array.of(0, 1, 255))
				const options = { fileSystem: NodeFileSystem.layer }
				let invalidRequests = 0
				const invalid = yield* cli.run(["files", "upload", source, "--content-type", "invalid"], {
					...options,
					interceptFetch: (next, request) => {
						invalidRequests += 1
						return next(request)
					},
				})
				expect(invalid.exitCode).toBe(USAGE_EXIT_CODE)
				expect(invalid.stdout).toBe("")
				expect(invalid.stderr).toContain("--content-type must be a valid media type")
				expect(invalid.stderr).not.toContain("Idempotency-Key:")
				expect(invalidRequests).toBe(0)
				const mediaType = "text/plain; charset=utf-8"
				const valid = yield* cli.run(
					["files", "upload", source, "--content-type", mediaType],
					options,
				)
				expect(valid.exitCode, valid.stderr).toBe(0)
				expect(JSON.parse(valid.stdout)).toMatchObject({ content_type: mediaType, size: 3 })
				const sends: Array<string | null> = []
				let preflight = ""
				let owner: string | undefined
				const lost = yield* cli.run(["files", "upload", source], {
					...options,
					onStderrChunk: (chunk) =>
						Effect.sync(() => {
							preflight += chunk
						}),
					interceptFetch: async (next, request) => {
						if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/files") {
							return next(request)
						}
						sends.push(request.headers.get("idempotency-key"))
						expect(preflight).toContain(`Idempotency-Key: ${sends.at(-1)}\n`)
						const response = await next(request)
						expect(response.status).toBe(201)
						owner = ((await response.json()) as Uploaded).id
						return Response.json(
							{ error: { type: "api_error", message: "Receipt lost." } },
							{ status: 503 },
						)
					},
				})
				expect(lost.exitCode).toBe(RETRY_EXIT_CODE)
				expect(lost.stdout).toBe("")
				const key = /^Idempotency-Key: (\S+)$/mu.exec(lost.stderr)?.[1]
				expect(key).toBeDefined()
				expect(sends).toEqual([key])
				const replay = yield* cli.run(
					["files", "upload", source, "--idempotency-key", key!],
					options,
				)
				expect(replay.exitCode).toBe(0)
				expect(replay.stderr).toBe("")
				expect(JSON.parse(replay.stdout)).toMatchObject({ id: owner })
				yield* fs.writeFile(source, Uint8Array.of(0, 1, 254))
				const changed = yield* cli.run(
					["files", "upload", source, "--idempotency-key", key!],
					options,
				)
				expect(changed.errorMessage).toContain("409")
				expect(changed.stderr).not.toContain("Idempotency-Key:")
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("uploads a file that expires, and refuses a lifetime out of range", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const source = path.join(root, "source.bin")
				const cli = yield* makeTestServer()
				yield* fs.writeFile(source, Uint8Array.of(1, 2, 3))
				const options = { fileSystem: NodeFileSystem.layer }
				const short = yield* cli.run(
					["files", "upload", source, "--expires-in-seconds", "59"],
					options,
				)
				expect(short.exitCode).toBe(USAGE_EXIT_CODE)
				expect(short.stderr).toContain("--expires-in-seconds must be between 3600 and 31536000")
				const kept = yield* cli.run(["files", "upload", source], options)
				expect(JSON.parse(kept.stdout)).toMatchObject({ expires_at: null })
				const expiring = yield* cli.run(
					["files", "upload", source, "--expires-in-seconds", "3600"],
					options,
				)
				expect(expiring.exitCode, expiring.stderr).toBe(0)
				const file = JSON.parse(expiring.stdout) as { created_at: string; expires_at: string }
				expect(Date.parse(file.expires_at) - Date.parse(file.created_at)).toBe(3_600_000)
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("validates a supplied upload key before accessing the source file", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const source = path.join(root, "source.bin")
				const cli = yield* makeTestServer()
				yield* fs.writeFile(source, Uint8Array.of(1, 2, 3))
				const io: Array<string> = []
				const requests: Array<string | null> = []
				const fileSystem = Layer.succeed(FileSystem.FileSystem, {
					...fs,
					stat: (file) => {
						if (file === source) {
							io.push("stat")
						}
						return fs.stat(file)
					},
					stream: (file, options) => {
						if (file === source) {
							io.push("stream")
						}
						return fs.stream(file, options)
					},
				})
				for (const key of [
					"",
					" padded-secret ",
					"x".repeat(CLIENT_EVENT_ID_MAX_LENGTH + 1),
					"private-🔑",
					"private\ntext",
				]) {
					const result = yield* cli.run(["files", "upload", source, "--idempotency-key", key], {
						fileSystem,
						interceptFetch: (next, request) => {
							requests.push(request.headers.get("idempotency-key"))
							return next(request)
						},
					})
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stdout).toBe("")
					expect(result.stderr).toContain("--idempotency-key must be")
					expect(result.stderr).not.toMatch(/padded-secret|private/u)
					expect(result.stderr).not.toContain("Idempotency-Key:")
					expect(io).toEqual([])
					expect(requests).toEqual([])
				}
				const key = "a".repeat(CLIENT_EVENT_ID_MAX_LENGTH)
				const result = yield* cli.run(["files", "upload", source, "--idempotency-key", key], {
					fileSystem,
					interceptFetch: (next, request) => {
						requests.push(request.headers.get("idempotency-key"))
						return next(request)
					},
				})
				expect(result.exitCode, result.stderr).toBe(0)
				expect(result.stderr).toBe("")
				expect(JSON.parse(result.stdout)).toMatchObject({ size: 3 })
				expect(io).toEqual(["stat", "stream"])
				expect(requests).toEqual([key])
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live(
		"sends a file over 16 MiB from the same open file across retries and path replacement",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const source = path.join(root, "large.bin")
					const bytes = new Uint8Array(MAX_MULTIPART_FILE_BYTES + 5)
					for (let index = 0; index < bytes.length; index += 4093) {
						bytes[index] = index % 251
					}
					yield* fs.writeFile(source, bytes)
					const replacement = path.join(root, "next.bin")
					yield* fs.writeFile(replacement, new Uint8Array(bytes.length).fill(65))
					const cli = yield* makeTestServer()
					const requests: Array<string> = []
					const failed = new Set<string>()
					const result = yield* cli.run(["files", "upload", source], {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: async (next, request) => {
							const url = new URL(request.url)
							requests.push(`${request.method} ${url.pathname.replace(/file_[^/]+/u, "{id}")}`)
							const step = /\/(uploads|parts\/2|complete)$/u.exec(url.pathname)?.[1]
							if (step !== undefined && !failed.has(step)) {
								failed.add(step)
								return new Response("busy", { status: 503 })
							}
							const response = await next(request)
							if (response.ok && url.pathname.endsWith("/parts/1")) {
								await rename(replacement, source)
							}
							return response
						},
					})
					expect(result.exitCode, result.stderr).toBe(0)
					const uploaded = JSON.parse(result.stdout) as Uploaded & { readonly sha256: string }
					expect((yield* fs.readFile(source))[0]).toBe(65)
					expect(uploaded.size).toBe(bytes.length)
					expect(uploaded.sha256).toBe(createHash("sha256").update(bytes).digest("hex"))
					expect(requests).toEqual([
						"POST /v1/files/uploads",
						"POST /v1/files/uploads",
						"PUT /v1/files/{id}/parts/1",
						"PUT /v1/files/{id}/parts/2",
						"PUT /v1/files/{id}/parts/2",
						"PUT /v1/files/{id}/parts/3",
						"POST /v1/files/{id}/complete",
						"POST /v1/files/{id}/complete",
					])
					const target = path.join(root, "back.bin")
					const download = yield* cli.run(
						["files", "download", "--file-id", uploaded.id, "--output", target],
						{ fileSystem: NodeFileSystem.layer },
					)
					expect(download.exitCode, download.stderr).toBe(0)
					const back = yield* fs.readFile(target)
					expect(createHash("sha256").update(back).digest("hex")).toBe(uploaded.sha256)
				}),
			).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live.each([
		["changed", 0],
		["grew", 1],
		["shrank", -10],
	] as const)(
		"refuses to complete an upload if the file %s after the first part",
		([change, delta]) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const source = path.join(root, "changing.bin")
					const bytes = new Uint8Array(MAX_MULTIPART_FILE_BYTES + 5)
					yield* fs.writeFile(source, bytes)
					yield* fs.utimes(source, 0, 0)
					const cli = yield* makeTestServer()
					const requests: Array<string> = []
					const result = yield* cli.run(["files", "upload", source], {
						fileSystem: NodeFileSystem.layer,
						interceptFetch: async (next, request) => {
							const { pathname } = new URL(request.url)
							requests.push(pathname)
							const response = await next(request)
							if (response.ok && pathname.endsWith("/parts/1")) {
								await writeFile(source, new Uint8Array(bytes.length + delta).fill(65))
							}
							return response
						},
					})
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.stdout).toBe("")
					expect(result.errorMessage).toContain(`${change} while it was being read`)
					expect(requests.some((url) => url.endsWith("/complete"))).toBe(false)
				}),
			).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("asks once for a part the API refuses, and reports the refusal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const source = path.join(root, "large.bin")
				yield* fs.writeFile(source, new Uint8Array(MAX_MULTIPART_FILE_BYTES + 5))
				const cli = yield* makeTestServer()
				const requests: Array<string> = []
				const result = yield* cli.run(["files", "upload", source], {
					fileSystem: NodeFileSystem.layer,
					interceptFetch: (next, request) => {
						const url = new URL(request.url)
						requests.push(`${request.method} ${url.pathname.replace(/file_[^/]+/u, "{id}")}`)
						return url.pathname.endsWith("/parts/2")
							? Promise.resolve(
									Response.json(
										{
											type: "error",
											error: { type: "permission_error", message: "This key cannot write files." },
											request_id: "req_refused_part",
										},
										{ status: 403 },
									),
								)
							: next(request)
					},
				})
				expect(result.exitCode, result.stderr).toBe(AUTH_EXIT_CODE)
				expect(result.stdout).toBe("")
				expect(requests).toEqual([
					"POST /v1/files/uploads",
					"PUT /v1/files/{id}/parts/1",
					"PUT /v1/files/{id}/parts/2",
				])
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("refuses a read error or oversized chunk before posting an upload", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const source = path.join(root, "source.bin")
				yield* fs.writeFile(source, Uint8Array.of(1, 2, 3, 4))
				const cli = yield* makeTestServer()
				let reachedTail = false
				const prefix = Stream.fromIterable([Uint8Array.of(1), Uint8Array.of(2)])
				const failReading = Stream.fromEffect(
					fs.stat(path.join(root, "missing.bin")).pipe(Effect.as(Uint8Array.of(3))),
				)
				const oversized = Stream.concat(
					Stream.succeed(Uint8Array.of(3, 4, 5, 6, 7)),
					Stream.fromEffect(
						Effect.sync(() => {
							reachedTail = true
							return Uint8Array.of(8)
						}),
					),
				)
				for (const [rest, reason] of [
					[failReading, "missing.bin"],
					[oversized, "grew while it was being read"],
				] as const) {
					const posts: Array<string> = []
					const result = yield* cli.run(["files", "upload", source], {
						fileSystem: Layer.succeed(FileSystem.FileSystem, {
							...fs,
							stream: (file, options) => {
								if (file !== source) {
									return fs.stream(file, options)
								}
								expect(Number(options?.bytesToRead)).toBe(5)
								return Stream.concat(prefix, rest)
							},
						}),
						interceptFetch: (next, request) => {
							if (request.method === "POST") {
								posts.push(request.url)
							}
							return next(request)
						},
					})
					expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
					expect(result.errorMessage).toContain(reason)
					expect(posts).toEqual([])
				}
				expect(reachedTail).toBe(false)
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("owns download staging before requesting File or Artifact bytes", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const cli = yield* makeTestServer()
				const source = path.join(root, "source.bin")
				const options = { fileSystem: NodeFileSystem.layer }
				yield* fs.writeFile(source, Uint8Array.of(0, 1, 255))
				const uploaded = yield* cli.run(["files", "upload", source], options)
				expect(uploaded.exitCode).toBe(0)
				const file = JSON.parse(uploaded.stdout) as Uploaded
				const created = yield* cli.run(["artifacts", "create"], {
					stdin: JSON.stringify({
						name: "Report",
						files: [{ path: "docs/report.txt", content: "ready" }],
					}),
				})
				expect(created.exitCode).toBe(0)
				const artifact = JSON.parse(created.stdout) as { id: string }
				for (const [args, metadata] of [
					[["files", "download", "--file-id", file.id], `/v1/files/${file.id}`],
					[
						[
							"artifacts",
							"download",
							"--artifact-id",
							artifact.id,
							"--file",
							"docs/report.txt",
							"--at-version",
							"1",
						],
						`/v1/artifacts/${artifact.id}/versions/1`,
					],
				] as const) {
					const requests: Array<string> = []
					const missingParent = yield* cli.run(
						[...args, "--output", path.join(root, "missing", "copy.bin")],
						{
							...options,
							interceptFetch: (next, request) => {
								requests.push(new URL(request.url).pathname)
								return next(request)
							},
						},
					)
					expect(missingParent.exitCode).toBe(USAGE_EXIT_CODE)
					expect(missingParent.errorMessage).toContain("missing")
					expect(requests).toEqual([metadata])
					requests.length = 0
					let stages: Array<string> = []
					const refused = yield* cli.run([...args, "--output", path.join(root, "copy.bin")], {
						...options,
						interceptFetch: async (next, request) => {
							const pathname = new URL(request.url).pathname
							requests.push(pathname)
							if (!pathname.endsWith("/content")) {
								return next(request)
							}
							stages = (await readdir(root)).filter((name) => name.startsWith("checkfu-download-"))
							return Response.json(
								{
									type: "error",
									error: { type: "not_found_error", message: "Content unavailable." },
								},
								{ status: 404 },
							)
						},
					})
					expect(refused.errorMessage).toContain("404")
					expect(requests).toEqual([metadata, `${metadata}/content`])
					expect(stages).toHaveLength(1)
					expect(yield* fs.readDirectory(root)).toEqual(["source.bin"])
				}

				const original = path.join(root, "original")
				const replacement = path.join(root, "replacement")
				const alias = path.join(root, "alias")
				yield* fs.makeDirectory(original)
				yield* fs.makeDirectory(replacement)
				yield* fs.symlink(original, alias)
				let stagesBeforeMove: Array<string> = []
				const moved = yield* cli.run(
					["files", "download", "--file-id", file.id, "--output", path.join(alias, "copy.bin")],
					{
						...options,
						interceptFetch: async (next, request) => {
							if (!request.url.endsWith("/content")) {
								return next(request)
							}
							stagesBeforeMove = await readdir(original)
							await unlink(alias)
							await symlink(replacement, alias)
							return new Response(null, { status: 404 })
						},
					},
				)
				expect(moved.errorMessage).toContain("404")
				expect(stagesBeforeMove).toEqual([expect.stringMatching(/^checkfu-download-/)])
				expect(yield* fs.readDirectory(original)).toEqual([])
				expect(yield* fs.readDirectory(replacement)).toEqual([])
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live("publishes only downloads that match the stored size and SHA-256", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const cli = yield* makeTestServer()
				const source = path.join(root, "source.bin")
				const target = path.join(root, "copy.bin")
				const original = Uint8Array.of(0, 30, 180, 255)
				yield* fs.writeFile(source, original)
				const options = { fileSystem: NodeFileSystem.layer }
				const upload = yield* cli.run(["files", "upload", source], options)
				expect(upload.exitCode).toBe(0)
				const { id } = JSON.parse(upload.stdout) as Uploaded
				const download = (fileId: string) => [
					"files",
					"download",
					"--file-id",
					fileId,
					"--output",
					target,
				]

				for (const [chunks, diagnostic] of [
					[[original.subarray(0, 3)], "Expected 4 bytes and received 3"],
					[[original, Uint8Array.of(1), Uint8Array.of(2)], "exceeds the expected 4 bytes"],
					[[Uint8Array.of(1, 30, 180, 255)], "SHA-256 digest differs"],
				] as const) {
					let pulls = 0
					let cancelled = false
					const corrupt = yield* cli.run(download(id), {
						...options,
						interceptFetch: (next, request) =>
							request.url.endsWith("/content")
								? Promise.resolve(
										new Response(
											new ReadableStream<Uint8Array>(
												{
													pull(controller) {
														const chunk = chunks[pulls]
														pulls += 1
														if (chunk === undefined) {
															controller.close()
														} else {
															controller.enqueue(chunk)
														}
													},
													cancel() {
														cancelled = true
													},
												},
												{ highWaterMark: 0 },
											),
											{ headers: { "content-type": "application/octet-stream" } },
										),
									)
								: next(request),
					})
					expect(corrupt.exitCode).toBe(USAGE_EXIT_CODE)
					expect(corrupt.errorMessage).toContain("failed integrity verification")
					expect(corrupt.errorMessage).toContain(diagnostic)
					expect(yield* fs.readDirectory(root)).toEqual(["source.bin"])
					if (chunks.length > 1) {
						expect(pulls).toBe(2)
						expect(cancelled).toBe(true)
					}
				}

				let unexpectedPulls = 0
				let partialCancelled = false
				const oversizedPartial = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							unexpectedPulls += 1
							controller.enqueue(new Uint8Array(8))
							controller.close()
						},
						cancel() {
							partialCancelled = true
						},
					},
					{ highWaterMark: 0 },
				)
				for (const [response, diagnostic] of [
					[new Response(null, { status: 304 }), "HTTP 304 for a full download"],
					[
						new Response(oversizedPartial, {
							status: 206,
							headers: {
								"content-type": "application/octet-stream",
								"content-range": "bytes 0-1/4",
							},
						}),
						"HTTP 206 for a full download",
					],
				] as const) {
					const unexpected = yield* cli.run(download(id), {
						...options,
						interceptFetch: (next, request) =>
							request.url.endsWith("/content") ? Promise.resolve(response) : next(request),
					})
					expect(unexpected.exitCode).toBe(USAGE_EXIT_CODE)
					expect(unexpected.errorMessage).toContain(diagnostic)
					expect(yield* fs.readDirectory(root)).toEqual(["source.bin"])
				}

				expect(unexpectedPulls).toBe(0)
				expect(partialCancelled).toBe(true)

				yield* fs.writeFile(source, new Uint8Array())
				const empty = yield* cli.run(["files", "upload", source], options)
				expect(empty.exitCode).toBe(0)
				const { id: emptyId } = JSON.parse(empty.stdout) as Uploaded
				const result = yield* cli.run(download(emptyId), options)
				expect(result.exitCode, result.stderr).toBe(0)
				expect(JSON.parse(result.stdout)).toEqual({ id: emptyId, path: target, size: 0 })
				expect(yield* fs.readFile(target)).toHaveLength(0)
				expect((yield* fs.readDirectory(root)).sort()).toEqual(["copy.bin", "source.bin"])
			}),
		).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
	)

	it.live(
		"uploads a local file, lists it, downloads the same bytes, and refuses to overwrite",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const root = yield* fs.makeTempDirectoryScoped()
					const cli = yield* makeTestServer()
					const run = (...args: Array<string>) =>
						cli.run(args, { fileSystem: NodeFileSystem.layer })
					const source = path.join(root, "report.csv")
					const data = Uint8Array.from({ length: 300_000 }, (_, index) => (index * 31) % 251)
					yield* fs.writeFile(source, data)

					const uploaded = yield* run("files", "upload", source)
					expect(uploaded.stderr).toMatch(/^Idempotency-Key: \S+\n$/u)
					expect(uploaded.exitCode).toBe(0)
					const file = JSON.parse(uploaded.stdout) as Uploaded
					expect(file).toMatchObject({
						filename: "report.csv",
						content_type: "text/csv",
						size: 300_000,
					})

					const renamed = yield* run(
						"files",
						"upload",
						source,
						"--filename",
						"data.bin",
						"--content-type",
						"application/octet-stream",
					)
					expect(JSON.parse(renamed.stdout)).toMatchObject({
						filename: "data.bin",
						content_type: "application/octet-stream",
					})

					for (const named of ["../../etc/passwd", ""]) {
						const refused = yield* run("files", "upload", source, "--filename", named)
						expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
						expect(refused.errorMessage).toContain(
							`--filename "${named}" is not a usable file name: one name of at most 255 characters, without /, \\ or control characters, not . or ..`,
						)
					}

					const second = (JSON.parse(renamed.stdout) as Uploaded).id
					const names = (result: CliRunResult) =>
						(JSON.parse(result.stdout) as { data: ReadonlyArray<Uploaded> }).data.map(
							(entry) => entry.filename,
						)
					const listed = yield* run("files", "list").pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 200,
							until: (result) => result.stdout.includes(second),
						}),
					)
					expect(names(listed)).toEqual(["data.bin", "report.csv"])

					const target = path.join(root, "copy.csv")
					const downloaded = yield* run(
						"files",
						"download",
						"--file-id",
						file.id,
						"--output",
						target,
					)
					expect(downloaded.stderr).toBe("")
					expect(JSON.parse(downloaded.stdout)).toEqual({
						id: file.id,
						path: target,
						size: 300_000,
					})
					expect(new Uint8Array(yield* fs.readFile(target))).toEqual(data)

					const again = yield* run("files", "download", "--file-id", file.id, "--output", target)
					expect(again.exitCode).toBe(USAGE_EXIT_CODE)
					expect(again.errorMessage).toContain(
						`${target} already exists; choose another --output path or remove the file.`,
					)

					const folder = path.join(root, "folder")
					yield* fs.makeDirectory(folder)
					const inFolder = yield* run("files", "download", "--file-id", file.id, "-o", folder)
					expect(JSON.parse(inFolder.stdout)).toEqual({
						id: file.id,
						path: path.join(folder, "report.csv"),
						size: 300_000,
					})
					expect(new Uint8Array(yield* fs.readFile(path.join(folder, "report.csv")))).toEqual(data)
					for (const [output, says] of [
						[folder, `${path.join(folder, "report.csv")} already exists`],
						[
							path.join(root, "none", "a.csv"),
							`the folder ${path.join(root, "none")} does not exist or cannot be opened.`,
						],
						["-", "--output takes a file or a folder, not - for standard output."],
					] as const) {
						const refused = yield* run("files", "download", "--file-id", file.id, "-o", output)
						expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
						expect(refused.errorMessage).toContain(says)
					}
					yield* fs.remove(folder, { recursive: true })

					const raced = path.join(root, "raced.csv")
					const racedDownload = yield* cli.run(
						["files", "download", "--file-id", file.id, "--output", raced],
						{
							fileSystem: NodeFileSystem.layer,
							interceptFetch: async (next, request) => {
								if (request.url.endsWith("/content")) {
									await writeFile(raced, "another writer")
								}
								return next(request)
							},
						},
					)
					expect(racedDownload.exitCode).toBe(USAGE_EXIT_CODE)
					expect(racedDownload.errorMessage).toContain("already exists")
					expect(yield* fs.readFileString(raced)).toBe("another writer")
					yield* fs.remove(raced)

					const cut = yield* cli.run(
						["files", "download", "--file-id", file.id, "--output", path.join(root, "cut.csv")],
						{
							fileSystem: NodeFileSystem.layer,
							interceptFetch: async (next, request) => {
								const response = await next(request)
								if (!request.url.endsWith("/content")) {
									return response
								}
								const reader = response.body?.getReader()
								let sent = false
								return new Response(
									new ReadableStream<Uint8Array>({
										pull: async (controller) => {
											if (sent) {
												controller.error(new Error("connection lost"))
												return
											}
											sent = true
											const chunk = await reader?.read()
											controller.enqueue(chunk?.value?.slice(0, 10) ?? new Uint8Array(1))
										},
									}),
									{ status: response.status, headers: response.headers },
								)
							},
						},
					)
					expect(cut.exitCode).not.toBe(0)
					expect(yield* fs.readDirectory(root)).toEqual(["copy.csv", "report.csv"])

					const physical = path.join(root, "physical")
					const child = path.join(physical, "child")
					const alias = path.join(root, "alias")
					yield* fs.makeDirectory(child, { recursive: true })
					yield* fs.symlink(child, alias)
					const throughAlias = `${alias}${path.sep}..${path.sep}copy.csv`
					const sameParent = Layer.succeed(FileSystem.FileSystem, {
						...fs,
						link: (partial, target) => {
							const directory = path.basename(path.dirname(partial))
							const adjacent = path.join(physical, directory, path.basename(partial))
							return fs.stat(adjacent).pipe(Effect.andThen(fs.link(partial, target)))
						},
					})
					const aliased = yield* cli.run(
						["files", "download", "--file-id", file.id, "--output", throughAlias],
						{ fileSystem: sameParent },
					)
					expect(aliased.stderr).toBe("")
					expect(new Uint8Array(yield* fs.readFile(path.join(physical, "copy.csv")))).toEqual(data)
					expect((yield* fs.readDirectory(physical)).sort()).toEqual(["child", "copy.csv"])

					const missing = yield* run("files", "upload", path.join(root, "absent.txt"))
					expect(missing.exitCode).toBe(USAGE_EXIT_CODE)
					expect(missing.errorMessage).toContain("no such file")

					for (const [length, change] of [
						[data.byteLength + 1, "grew"],
						[data.byteLength - 1, "shrank"],
						[0, "shrank"],
					] as const) {
						yield* fs.writeFile(source, data)
						const changing = Layer.succeed(FileSystem.FileSystem, {
							...fs,
							stat: (filePath) =>
								fs
									.stat(filePath)
									.pipe(
										Effect.tap(() =>
											filePath === source
												? fs.writeFile(source, new Uint8Array(length))
												: Effect.void,
										),
									),
						})
						const result = yield* cli.run(["files", "upload", source], {
							fileSystem: changing,
							interceptFetch: (next, request) => {
								expect(request.method).not.toBe("POST")
								return next(request)
							},
						})
						expect(result.exitCode, result.stderr).toBe(USAGE_EXIT_CODE)
						expect(result.errorMessage).toContain(`${change} while it was being read`)
					}
					expect((yield* run("files", "upload", source)).exitCode).toBe(0)

					expect((yield* run("files", "delete", "--file-id", file.id)).exitCode).toBe(0)
					expect(
						(yield* run("files", "download", "--file-id", file.id, "--output", target)).exitCode,
					).not.toBe(0)
				}),
			).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
		30_000,
	)
})
