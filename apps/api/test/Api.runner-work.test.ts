import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RunnerWork, makeLocalRunnerWork } from "../src/SelfHosted/RunnerWork.ts"
import type { WorkResult } from "../src/SelfHosted/WorkQueue.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Body {
	readonly id: string
	readonly key: string
	readonly items: ReadonlyArray<{ readonly id: string; readonly argv: ReadonlyArray<string> }>
	readonly cancel: ReadonlyArray<string>
	readonly expired: ReadonlyArray<string>
	readonly result: unknown
	readonly error: { readonly message: string }
}

describe("Runner work endpoints", () => {
	it("serve an environment's work only to that environment's runner key", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const local = yield* makeLocalRunnerWork
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(RunnerWork, local.service),
					)
					const call = (
						method: string,
						path: string,
						headers: Record<string, string>,
						body?: unknown,
					) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Body,
							}
						})
					const runner = (key: string) => ({ authorization: `Bearer ${key}` })
					const selfHosted = (name: string) =>
						call("POST", "/v1/environments", AUTH_HEADERS, {
							name,
							config: { type: "self_hosted" },
						})
					const a = (yield* selfHosted("A")).body.id
					const b = (yield* selfHosted("B")).body.id
					const keyA = (yield* call("POST", `/v1/environments/${a}/runner_key`, AUTH_HEADERS)).body
						.key
					const keyB = (yield* call("POST", `/v1/environments/${b}/runner_key`, AUTH_HEADERS)).body
						.key
					const lease = (environment: string, headers: Record<string, string>) =>
						call("POST", `/v1/environments/${environment}/work/lease`, headers, {
							runner_id: "runner-1",
							wait_seconds: 0,
						})

					const waiting = yield* Effect.forkChild(
						local.submit(a, {
							session_id: "sesn_1",
							op: "exec",
							argv: ["echo", "hi"],
							cwd: null,
							env: {},
							stdin_base64: null,
						}),
					)
					yield* Effect.yieldNow

					const none = yield* lease(a, {})
					expect(none.status).toBe(401)
					expect((yield* lease(a, AUTH_HEADERS)).status).toBe(401)
					expect((yield* lease(a, runner(keyB))).status).toBe(401)
					expect((yield* lease(b, runner(keyA))).status).toBe(401)
					const empty = yield* lease(b, runner(keyB))
					expect(empty).toMatchObject({ status: 200, body: { items: [] } })

					const leased = yield* lease(a, runner(keyA))
					expect(leased.status).toBe(200)
					expect(leased.body.items.map(({ argv }) => argv)).toEqual([["echo", "hi"]])
					const item = leased.body.items[0]!.id

					const beat = yield* call("POST", `/v1/environments/${a}/work/heartbeat`, runner(keyA), {
						runner_id: "runner-1",
						leased: [item, "work_missing"],
					})
					expect(beat.body).toMatchObject({ cancel: [], expired: ["work_missing"] })

					const report = (environment: string, key: string, id: string, result: WorkResult) =>
						call("POST", `/v1/environments/${environment}/work/${id}/result`, runner(key), {
							runner_id: "runner-1",
							...result,
						})
					expect(
						(yield* report(b, keyB, item, { exit_code: 0, stdout: "", stderr: "" })).status,
					).toBe(404)
					const first = yield* report(a, keyA, item, { exit_code: 0, stdout: "hi\n", stderr: "" })
					expect(first.status).toBe(200)
					const repeat = yield* report(a, keyA, item, { error: "too late" })
					expect(repeat.body.result).toEqual({ exit_code: 0, stdout: "hi\n", stderr: "" })
					expect(yield* Fiber.join(waiting)).toEqual({
						_tag: "completed",
						result: { exit_code: 0, stdout: "hi\n", stderr: "" },
					})

					yield* call("DELETE", `/v1/environments/${a}/runner_key`, AUTH_HEADERS)
					expect((yield* lease(a, runner(keyA))).status).toBe(401)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
