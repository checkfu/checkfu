import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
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
})
