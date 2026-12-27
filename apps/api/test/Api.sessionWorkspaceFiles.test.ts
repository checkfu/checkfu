import { describe, expect, it, vi } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { createHash } from "node:crypto"
import { makeApiHandler } from "../src/Http/Router.ts"
import { MAX_CACHED_BLOB_BYTES } from "../src/Repo/RepoStore.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const text = (value: string) => new TextEncoder().encode(value)

describe("Session workspace files", () => {
	it("lists, reads and searches the saved workspace, and lists its commits", async () => {
		const world = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "Done.", 8, 4)),
		)
		const get = <A>(apiFetch: ApiFetch, path: string) =>
			Effect.gen(function* () {
				const res = yield* sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS })
				return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
			})
		const save = async (
			sessionId: string,
			message: string,
			writes: ReadonlyArray<{
				readonly path: string
				readonly bytes: Uint8Array
				readonly mode?: number
			}>,
		) => {
			const meta = world.sessionClient.storeFor(sessionId).getMeta()
			const repo = world.repoClient.storeFor(meta.lineageId)
			repo.ensureLineage(meta.tenantId, meta.lineageId)
			const { commit } = await repo.applyFileChanges({
				refName: meta.refName,
				author: "test",
				message,
				writes,
			})
			return commit.commitId
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const other = yield* createIdleSession(apiFetch)
					const base = `/v1/sessions/${session.id}/workspace`

					// Nothing is saved before the machine first runs.
					expect((yield* get(apiFetch, `${base}/files`)).body).toEqual({
						data: [],
						next_page: null,
					})
					expect((yield* get(apiFetch, `${base}/commits`)).body).toEqual({
						data: [],
						next_page: null,
					})

					const first = yield* Effect.promise(() =>
						save(session.id, "first save", [
							{ path: "workspace", bytes: new Uint8Array(), mode: 0o4_0755 },
							{ path: "workspace/notes.txt", bytes: text("alpha\nneedle here\n") },
							{ path: "workspace/src/app.ts", bytes: text("export const needle = 1\n") },
							{ path: "workspace/image.bin", bytes: Uint8Array.of(255, 0, 2) },
						]),
					)
					const second = yield* Effect.promise(() =>
						save(session.id, "second save", [
							{ path: "workspace/big.txt", bytes: new Uint8Array(1024 * 1024 + 1).fill(97) },
						]),
					)

					expect((yield* get(apiFetch, `${base}/files`)).body).toEqual({
						data: [{ type: "directory", name: "workspace", path: "/workspace", size: null }],
						next_page: null,
					})
					const page = yield* get<{ readonly next_page: string | null }>(
						apiFetch,
						`${base}/files?path=/workspace&limit=2`,
					)
					expect(page.body).toEqual({
						data: [
							{ type: "file", name: "big.txt", path: "/workspace/big.txt", size: 1024 * 1024 + 1 },
							{ type: "file", name: "image.bin", path: "/workspace/image.bin", size: 3 },
						],
						next_page: "image.bin",
					})
					expect(
						(yield* get(
							apiFetch,
							`${base}/files?path=/workspace&limit=2&page=${page.body.next_page}`,
						)).body,
					).toEqual({
						data: [
							{ type: "file", name: "notes.txt", path: "/workspace/notes.txt", size: 18 },
							{ type: "directory", name: "src", path: "/workspace/src", size: null },
						],
						next_page: null,
					})

					expect(
						(yield* get(apiFetch, `${base}/files/content?path=/workspace/notes.txt`)).body,
					).toEqual({
						type: "session_workspace_file",
						path: "/workspace/notes.txt",
						size: 18,
						sha256: createHash("sha256").update("alpha\nneedle here\n").digest("hex"),
						encoding: "utf8",
						content: "alpha\nneedle here\n",
					})
					expect(
						(yield* get(apiFetch, `${base}/files/content?path=/workspace/image.bin`)).body,
					).toMatchObject({ encoding: "base64", content: "/wAC", size: 3 })

					expect((yield* get(apiFetch, `${base}/search?query=needle`)).body).toEqual({
						type: "session_workspace_search",
						matches: [
							{ path: "/workspace/notes.txt", line: 2, text: "needle here" },
							{ path: "/workspace/src/app.ts", line: 1, text: "export const needle = 1" },
						],
						truncated: false,
					})
					expect(
						(yield* get(apiFetch, `${base}/search?query=needle&path=/workspace/src`)).body,
					).toMatchObject({ matches: [{ path: "/workspace/src/app.ts" }] })
					expect((yield* get(apiFetch, `${base}/search?query=needle&limit=1`)).body).toMatchObject({
						matches: [{ path: "/workspace/notes.txt" }],
						truncated: true,
					})

					const commits = yield* get<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly created_at: string }>
						readonly next_page: string | null
					}>(apiFetch, `${base}/commits?limit=1`)
					expect(commits.body).toMatchObject({
						data: [{ type: "session_workspace_commit", id: second, message: "second save" }],
						next_page: second,
					})
					expect(
						(yield* get(apiFetch, `${base}/commits?limit=1&page=${second}`)).body,
					).toMatchObject({ data: [{ id: first, message: "first save" }], next_page: null })

					for (const [path, status] of [
						[`${base}/files?path=/workspace/notes.txt`, 404],
						[`${base}/files?path=/nowhere`, 404],
						[`${base}/files?path=workspace`, 400],
						[`${base}/files?path=/workspace/../etc`, 400],
						[`${base}/files/content?path=/workspace/missing.txt`, 404],
						[`${base}/files/content?path=/workspace/src`, 404],
						[`${base}/files/content?path=/workspace`, 404],
						[`${base}/files/content?path=/`, 404],
						[`${base}/files/content?path=/workspace/big.txt`, 400],
						[`${base}/files/content`, 400],
						[`${base}/search`, 400],
						[`/v1/sessions/sesn_missing/workspace/files`, 404],
					] as const) {
						expect([path, (yield* get(apiFetch, path)).status]).toEqual([path, status])
					}
					const large = [...world.repoClient.r2Objects].find(
						([, bytes]) => bytes.length === 1024 * 1024 + 1,
					)
					if (!large) {
						throw new Error("Expected the uncached workspace file")
					}
					const search = `${base}/search?query=aaa&path=/workspace/big.txt`
					world.repoClient.r2Objects.delete(large[0])
					try {
						expect((yield* get(apiFetch, search)).status).toBe(503)
					} finally {
						world.repoClient.r2Objects.set(...large)
					}
					expect((yield* get(apiFetch, search)).body).toMatchObject({
						matches: [{ path: "/workspace/big.txt" }],
					})
					expect(
						(yield* get(apiFetch, `${base}/search?query=needle&path=/workspace/src&limit=1`)).body,
					).toMatchObject({
						matches: [{ path: "/workspace/src/app.ts" }],
						truncated: false,
					})

					// One session never reads another's files.
					expect((yield* get(apiFetch, `/v1/sessions/${other.id}/workspace/files`)).body).toEqual({
						data: [],
						next_page: null,
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	}, 30_000)

	it("reads a file at an earlier commit, and downloads a large file by range", async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Done.", 8, 4),
		)
		const big = Uint8Array.from({ length: 2 * 1024 * 1024 + 3 }, (_, index) => (index * 31) % 251)
		const save = async (
			sessionId: string,
			message: string,
			writes: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
		) => {
			const meta = world.sessionClient.storeFor(sessionId).getMeta()
			const repo = world.repoClient.storeFor(meta.lineageId)
			repo.ensureLineage(meta.tenantId, meta.lineageId)
			const { commit } = await repo.applyFileChanges({
				refName: meta.refName,
				author: "test",
				message,
				writes,
			})
			return commit.commitId
		}
		const get = (apiFetch: ApiFetch, path: string, headers: Record<string, string> = {}) =>
			sendRequest(apiFetch, { method: "GET", path, headers: { ...AUTH_HEADERS, ...headers } })
		const bytesOf = (res: Response) =>
			Effect.promise(async () => new Uint8Array(await res.arrayBuffer()))
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const other = yield* createIdleSession(apiFetch)
					const base = `/v1/sessions/${session.id}/workspace/files`
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/runs`,
						headers: AUTH_HEADERS,
						body: { prompt: "Go", wait: true, timeout_ms: 10_000 },
					})
					const first = yield* Effect.promise(() =>
						save(session.id, "first", [{ path: "workspace/notes.txt", bytes: text("one\n") }]),
					)
					const second = yield* Effect.promise(() =>
						save(session.id, "second", [
							{ path: "workspace/notes.txt", bytes: text("two\n") },
							{ path: "workspace/big.bin", bytes: big },
						]),
					)
					const foreign = yield* Effect.promise(() =>
						save(other.id, "foreign", [{ path: "workspace/notes.txt", bytes: text("other\n") }]),
					)

					const json = (path: string) =>
						Effect.flatMap(get(apiFetch, path), (res) =>
							Effect.promise(async () => ({
								status: res.status,
								body: (await res.json()) as { content?: string; error?: { message: string } },
							})),
						)
					expect((yield* json(`${base}/content?path=/workspace/notes.txt`)).body.content).toBe(
						"two\n",
					)
					expect(
						(yield* json(`${base}/content?path=/workspace/notes.txt&at_commit=${first}`)).body
							.content,
					).toBe("one\n")
					expect(
						(yield* json(`${base}/content?path=/workspace/big.bin&at_commit=${first}`)).status,
					).toBe(404)
					for (const commit of [foreign, "0".repeat(64)]) {
						expect(
							(yield* json(`${base}/content?path=/workspace/notes.txt&at_commit=${commit}`)).status,
						).toBe(404)
					}
					const tooBig = yield* json(`${base}/content?path=/workspace/big.bin`)
					expect(tooBig.status).toBe(400)
					expect(tooBig.body.error?.message).toContain("/workspace/files/raw")

					// An object cannot answer with a file of any size, so a large one never comes from it.
					const store = world.repoClient.storeFor(
						world.sessionClient.storeFor(session.id).getMeta().lineageId,
					)
					const getBlob = store.getBlob
					vi.spyOn(store, "getBlob").mockImplementation(async (...asked) => {
						const blob = await getBlob(...asked)
						if (blob !== null && blob.bytes.byteLength > MAX_CACHED_BLOB_BYTES) {
							throw new Error("The answer is too large for one message.")
						}
						return blob
					})
					const readFileAtRef = store.readFileAtRef
					vi.spyOn(store, "readFileAtRef").mockImplementation(async (...asked) => {
						const file = await readFileAtRef(...asked)
						if (file !== null && file.bytes.byteLength > MAX_CACHED_BLOB_BYTES) {
							throw new Error("The answer is too large for one message.")
						}
						return file
					})

					// Both reads saw the first entry just before the second save moved the ref.
					const prior = store.entryAtRef(
						world.sessionClient.storeFor(session.id).getMeta().refName,
						"workspace/notes.txt",
						first,
					)
					const entry = vi
						.spyOn(store, "entryAtRef")
						.mockReturnValueOnce(prior)
						.mockReturnValueOnce(prior)
					const sha = createHash("sha256").update("one\n").digest("hex")
					const snapshot = yield* json(`${base}/content?path=/workspace/notes.txt`)
					const range = yield* get(apiFetch, `${base}/raw?path=/workspace/notes.txt`, {
						range: "bytes=0-2",
						"if-range": `"${sha}"`,
					})
					entry.mockRestore()
					expect.soft(snapshot.body).toMatchObject({ content: "one\n", sha256: sha })
					expect(range.status).toBe(206)
					expect(range.headers.get("etag")).toBe(`"${sha}"`)
					expect(yield* bytesOf(range)).toEqual(text("one"))

					const raw = `${base}/raw?path=/workspace/big.bin`
					const whole = yield* get(apiFetch, raw)
					expect(whole.status).toBe(200)
					expect(whole.headers.get("content-type")).toBe("application/octet-stream")
					expect(whole.headers.get("accept-ranges")).toBe("bytes")
					const etag = whole.headers.get("etag") ?? ""
					expect(etag).toMatch(/^"[0-9a-f]{64}"$/u)
					expect(yield* bytesOf(whole)).toEqual(big)

					const half = 1024 * 1024
					const head = yield* get(apiFetch, raw, { range: `bytes=0-${half - 1}` })
					expect(head.status).toBe(206)
					expect(head.headers.get("content-range")).toBe(`bytes 0-${half - 1}/${big.byteLength}`)
					const tail = yield* get(apiFetch, raw, { range: `bytes=${half}-`, "if-range": etag })
					expect(tail.status).toBe(206)
					const joined = new Uint8Array(big.byteLength)
					joined.set(yield* bytesOf(head), 0)
					joined.set(yield* bytesOf(tail), half)
					expect(joined).toEqual(big)

					const outside = yield* get(apiFetch, raw, { range: `bytes=${big.byteLength}-` })
					expect(outside.status).toBe(416)
					expect(outside.headers.get("content-range")).toBe(`bytes */${big.byteLength}`)
					expect(
						(yield* get(apiFetch, raw, { range: "bytes=0-9", "if-range": '"stale"' })).status,
					).toBe(200)
					expect((yield* get(apiFetch, raw, { "if-none-match": etag })).status).toBe(304)

					// The bytes stay stored after a later save drops the file: only the commit shows them.
					yield* Effect.promise(() =>
						store.applyFileChanges({
							refName: world.sessionClient.storeFor(session.id).getMeta().refName,
							author: "test",
							message: "third",
							deletes: ["workspace/big.bin"],
						}),
					)
					expect((yield* get(apiFetch, raw)).status).toBe(404)
					expect((yield* get(apiFetch, `${raw}&at_commit=${first}`)).status).toBe(404)
					expect((yield* get(apiFetch, `${raw}&at_commit=${foreign}`)).status).toBe(404)
					const kept = yield* get(apiFetch, `${raw}&at_commit=${second}`, { range: "bytes=5-9" })
					expect(kept.status).toBe(206)
					expect(yield* bytesOf(kept)).toEqual(big.subarray(5, 10))

					const earlier = yield* get(
						apiFetch,
						`${base}/raw?path=/workspace/notes.txt&at_commit=${first}`,
					)
					expect(new TextDecoder().decode(yield* bytesOf(earlier))).toBe("one\n")
					expect((yield* get(apiFetch, `${base}/raw?path=/workspace`)).status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	}, 30_000)
})
