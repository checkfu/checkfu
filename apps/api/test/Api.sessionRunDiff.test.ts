import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { WORKSPACE_COMMIT_STEP } from "../src/Session/SessionStore.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Diff {
	readonly type: string
	readonly run_id: string
	readonly base_commit_id: string | null
	readonly commit_id: string | null
	readonly files: ReadonlyArray<{
		readonly path: string
		readonly status: string
		readonly size: number | null
		readonly previous_size: number | null
	}>
	readonly file_count: number
	readonly patch: string
	readonly patch_truncated: boolean
}

type ApiFetch = Parameters<typeof sendRequest>[0]

const text = (value: string) => new TextEncoder().encode(value)

describe("Session run diff", () => {
	it("reports the files each run changed and a patch of the text ones", async () => {
		const world = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "Done.", 8, 4)),
		)
		const run = (apiFetch: ApiFetch, sessionId: string) =>
			Effect.gen(function* () {
				const res = yield* sendRequest(apiFetch, {
					method: "POST",
					path: `/v1/sessions/${sessionId}/runs`,
					headers: AUTH_HEADERS,
					body: { prompt: "Go", wait: true, timeout_ms: 10_000 },
				})
				expect(res.status).toBe(201)
				return (yield* Effect.promise(() => res.json())) as { readonly id: string; turn: number }
			})
		const diffOf = (apiFetch: ApiFetch, sessionId: string, runId: string) =>
			Effect.gen(function* () {
				const res = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${sessionId}/runs/${runId}/diff`,
					headers: AUTH_HEADERS,
				})
				return { status: res.status, body: (yield* Effect.promise(() => res.json())) as Diff }
			})
		const save = async (
			sessionId: string,
			turn: number,
			changes: {
				readonly writes?: ReadonlyArray<{
					readonly path: string
					readonly bytes: Uint8Array
					readonly mode?: number
				}>
				readonly deletes?: ReadonlyArray<string>
			},
		) => {
			const store = world.sessionClient.storeFor(sessionId)
			const meta = store.getMeta()
			const repo = world.repoClient.storeFor(meta.lineageId)
			repo.ensureLineage(meta.tenantId, meta.lineageId)
			const { commit } = await repo.applyFileChanges({
				refName: meta.refName,
				author: "test",
				message: `turn ${turn}`,
				...changes,
			})
			await store.recordStep({
				runId: "",
				turn,
				kind: WORKSPACE_COMMIT_STEP,
				commitId: commit.commitId,
				payload: {},
			})
			return commit.commitId
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)

					const first = yield* run(apiFetch, session.id)
					expect((yield* diffOf(apiFetch, session.id, first.id)).body).toMatchObject({
						type: "session_run_diff",
						run_id: first.id,
						base_commit_id: null,
						commit_id: null,
						files: [],
						file_count: 0,
						patch: "",
						patch_truncated: false,
					})
					const firstCommit = yield* Effect.promise(() =>
						save(session.id, 1, {
							writes: [
								{ path: "workspace", bytes: new Uint8Array(), mode: 0o4_0755 },
								{ path: "workspace/notes.txt", bytes: text("one\ntwo\n") },
								{ path: "workspace/old.txt", bytes: text("gone soon\n") },
								{ path: "workspace/image.bin", bytes: Uint8Array.of(1, 0, 2) },
								{
									path: "workspace/long.txt",
									bytes: text(Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")),
								},
							],
						}),
					)
					const firstDiff = (yield* diffOf(apiFetch, session.id, first.id)).body
					expect(firstDiff.base_commit_id).toBeNull()
					expect(firstDiff.commit_id).toBe(firstCommit)
					expect(firstDiff.files).toEqual([
						{ path: "/workspace/image.bin", status: "added", size: 3, previous_size: null },
						{ path: "/workspace/long.txt", status: "added", size: 28_889, previous_size: null },
						{ path: "/workspace/notes.txt", status: "added", size: 8, previous_size: null },
						{ path: "/workspace/old.txt", status: "added", size: 10, previous_size: null },
					])
					expect(firstDiff.patch).toContain("--- /dev/null\n+++ b/workspace/notes.txt\n")
					expect(firstDiff.patch).not.toContain("image.bin")
					// A long new file is patched whole, and one rewritten past the comparison bound is only listed.
					expect(firstDiff.patch).toContain(
						"+++ b/workspace/long.txt\n@@ -0,0 +1,3000 @@\n+line 0\n",
					)
					expect(firstDiff.patch).toContain("+line 2999\n\\ No newline at end of file\n")

					const second = yield* run(apiFetch, session.id)
					const secondCommit = yield* Effect.promise(() =>
						save(session.id, 2, {
							writes: [
								{ path: "workspace/notes.txt", bytes: text("one\nthree\n") },
								{
									path: "workspace/long.txt",
									bytes: text(Array.from({ length: 3000 }, (_, i) => `changed ${i}`).join("\n")),
								},
							],
							deletes: ["workspace/old.txt"],
						}),
					)
					const secondDiff = (yield* diffOf(apiFetch, session.id, second.id)).body
					expect(secondDiff).toMatchObject({
						base_commit_id: firstCommit,
						commit_id: secondCommit,
						files: [
							{ path: "/workspace/long.txt", status: "modified" },
							{ path: "/workspace/notes.txt", status: "modified", size: 10, previous_size: 8 },
							{ path: "/workspace/old.txt", status: "deleted", size: null, previous_size: 10 },
						],
						file_count: 3,
						patch_truncated: true,
					})
					expect(secondDiff.patch).toBe(
						[
							"--- a/workspace/notes.txt",
							"+++ b/workspace/notes.txt",
							"@@ -1,2 +1,2 @@",
							" one",
							"-two",
							"+three",
							"--- a/workspace/old.txt",
							"+++ /dev/null",
							"@@ -1,1 +0,0 @@",
							"-gone soon",
							"",
						].join("\n"),
					)
					// The first run still reads as it did.
					expect((yield* diffOf(apiFetch, session.id, first.id)).body.files).toHaveLength(4)

					// A run that saved nothing changed nothing.
					const third = yield* run(apiFetch, session.id)
					expect((yield* diffOf(apiFetch, session.id, third.id)).body).toMatchObject({
						base_commit_id: secondCommit,
						commit_id: secondCommit,
						files: [],
						patch: "",
					})

					// A repository the session cloned before its first run is the run's starting point, not its change.
					const cloned = yield* createIdleSession(apiFetch)
					const clone = yield* Effect.promise(() =>
						save(cloned.id, 0, {
							writes: [
								{ path: "workspace", bytes: new Uint8Array(), mode: 0o4_0755 },
								{ path: "workspace/repo/README", bytes: text("hello\n") },
								{ path: "workspace/repo/.git/HEAD", bytes: text("ref: refs/heads/main\n") },
							],
						}),
					)
					const reading = yield* run(apiFetch, cloned.id)
					expect((yield* diffOf(apiFetch, cloned.id, reading.id)).body).toMatchObject({
						base_commit_id: clone,
						commit_id: clone,
						files: [],
						file_count: 0,
						patch: "",
					})
					const writing = yield* run(apiFetch, cloned.id)
					const written = yield* Effect.promise(() =>
						save(cloned.id, writing.turn, {
							writes: [{ path: "workspace/repo/README", bytes: text("hello\nagent\n") }],
						}),
					)
					expect((yield* diffOf(apiFetch, cloned.id, writing.id)).body).toMatchObject({
						base_commit_id: clone,
						commit_id: written,
						files: [{ path: "/workspace/repo/README", status: "modified" }],
						file_count: 1,
					})

					// A fork starts from its source's files: its first own run is compared with them.
					const forkRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/fork`,
						headers: AUTH_HEADERS,
						body: {},
					})
					expect(forkRes.status).toBe(201)
					const fork = (yield* Effect.promise(() => forkRes.json())) as { readonly id: string }
					const forked = yield* run(apiFetch, fork.id)
					yield* Effect.promise(() =>
						save(fork.id, forked.turn, {
							writes: [{ path: "workspace/fork.txt", bytes: text("fork\n") }],
						}),
					)
					expect((yield* diffOf(apiFetch, fork.id, forked.id)).body).toMatchObject({
						base_commit_id: secondCommit,
						files: [{ path: "/workspace/fork.txt", status: "added" }],
						file_count: 1,
					})

					for (const path of [
						`/v1/sessions/${fork.id}/runs/${second.id}/diff`,
						`/v1/sessions/${session.id}/runs/nope/diff`,
					]) {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path,
							headers: AUTH_HEADERS,
						})
						expect(res.status).toBe(404)
					}
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	}, 30_000)
})
