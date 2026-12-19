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
})
