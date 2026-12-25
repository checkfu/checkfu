import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { createHash } from "node:crypto"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

const write = (apiFetch: ApiFetch, sessionId: string, body: unknown) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method: "POST",
			path: `/v1/sessions/${sessionId}/workspace/files`,
			headers: AUTH_HEADERS,
			body,
		})
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as unknown }
	})

describe("Writing a file into a session's workspace", () => {
	it("hands the file to the session's workspace and refuses paths, sizes and stale commits it cannot take", async () => {
		const { layer, closeAll, workspaceCalls } = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "ok", 1, 1)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)

					const written = yield* write(apiFetch, session.id, {
						path: "/workspace/input/data.json",
						content: '{"rows":3}',
					})
					expect(written).toEqual({
						status: 200,
						body: {
							type: "session_workspace_file_written",
							path: "/workspace/input/data.json",
							bytes: 10,
							sha256: sha256('{"rows":3}'),
							commit: null,
						},
					})
					const binary = yield* write(apiFetch, session.id, {
						path: "/workspace/logo.png",
						content: btoa(String.fromCharCode(0, 255, 7)),
						encoding: "base64",
					})
					expect(binary).toMatchObject({ status: 200, body: { bytes: 3 } })
					expect(workspaceCalls.filter((call) => call.startsWith("write "))).toEqual([
						`write ${session.id} 0 /workspace/input/data.json 10`,
						`write ${session.id} 0 /workspace/logo.png 3`,
					])

					for (const path of ["/etc/passwd", "/workspace", "/workspace/../etc/x", "workspace/a"]) {
						expect((yield* write(apiFetch, session.id, { path, content: "x" })).status).toBe(400)
					}
					expect(
						(yield* write(apiFetch, session.id, {
							path: "/workspace/big.txt",
							content: "x".repeat(1024 * 1024 + 1),
						})).status,
					).toBe(400)
					expect(
						(yield* write(apiFetch, session.id, {
							path: "/workspace/a.txt",
							content: "%%%",
							encoding: "base64",
						})).status,
					).toBe(400)
					const stale = yield* write(apiFetch, session.id, {
						path: "/workspace/a.txt",
						content: "x",
						expected_commit: "c_old",
					})
					expect(stale.status).toBe(409)
					expect(workspaceCalls.filter((call) => call.startsWith("write "))).toHaveLength(2)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("deletes and moves a saved file, and passes on what the caller last read", async () => {
		const world = makePiDurableTestLayer((model) =>
			Promise.resolve(makeAssistantReply(model, null, "ok", 1, 1)),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const meta = world.sessionClient.storeFor(session.id).getMeta()
					const repo = world.repoClient.storeFor(meta.lineageId)
					repo.ensureLineage(meta.tenantId, meta.lineageId)
					const { commit } = yield* Effect.promise(() =>
						repo.applyFileChanges({
							refName: meta.refName,
							author: "test",
							message: "save",
							writes: [
								{ path: "workspace", bytes: new Uint8Array(), mode: 0o4_0755 },
								{ path: "workspace/a.txt", bytes: new TextEncoder().encode("a") },
								{ path: "workspace/src", bytes: new Uint8Array(), mode: 0o4_0755 },
								{ path: "workspace/src/b.txt", bytes: new TextEncoder().encode("b") },
								{ path: "workspace/docs/c.txt", bytes: new TextEncoder().encode("c") },
							],
						}),
					)
					const base = `/v1/sessions/${session.id}/workspace/files`
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path: `${base}${path}`,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as unknown,
							}
						})
					const saved = { type: "session_workspace_commit", id: commit.commitId }

					expect(
						yield* call("DELETE", `?path=/workspace/a.txt&expected_sha256=${sha256("a")}`),
					).toMatchObject({
						status: 200,
						body: {
							type: "session_workspace_file_deleted",
							path: "/workspace/a.txt",
							commit: saved,
						},
					})
					expect(
						yield* call("POST", "/move", { from: "/workspace/a.txt", to: "/workspace/b/c.txt" }),
					).toMatchObject({
						status: 200,
						body: {
							type: "session_workspace_file_moved",
							from: "/workspace/a.txt",
							to: "/workspace/b/c.txt",
							commit: saved,
						},
					})
					expect(
						(yield* write(apiFetch, session.id, {
							path: "/workspace/new.txt",
							content: "x",
							expected_sha256: null,
						})).status,
					).toBe(200)
					const calls = world.workspaceCalls.filter((each) => !each.startsWith("prepare"))
					expect(calls).toEqual([
						`delete ${session.id} 0 /workspace/a.txt expecting ${sha256("a")}`,
						`move ${session.id} 0 /workspace/a.txt /workspace/b/c.txt`,
						`write ${session.id} 0 /workspace/new.txt 1 expecting null`,
					])

					expect((yield* call("DELETE", "?path=/workspace/gone.txt")).status).toBe(404)
					for (const folder of ["/workspace/src", "/workspace/docs"]) {
						for (const refused of [
							yield* call("DELETE", `?path=${folder}`),
							yield* call("POST", "/move", { from: folder, to: "/workspace/lib" }),
						]) {
							expect(refused).toMatchObject({
								status: 409,
								body: { error: { message: expect.stringContaining(`${folder} is a directory`) } },
							})
						}
					}
					expect((yield* call("GET", "/content?path=/workspace/src")).status).toBe(404)
					expect(world.workspaceCalls.filter((each) => !each.startsWith("prepare"))).toEqual(calls)
					expect((yield* call("DELETE", "?path=/workspace")).status).toBe(400)
					expect(
						(yield* call("DELETE", "?path=/workspace/a.txt&expected_commit=c_old")).status,
					).toBe(409)
					expect(
						(yield* call("POST", "/move", { from: "/workspace/a.txt", to: "/etc/a" })).status,
					).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	})
})
