import type { RunVerifyStep } from "@checkfu/pi/session-protocol"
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

interface Run {
	readonly id: string
	readonly status: string
	readonly verification: unknown
}

const post = <A>(apiFetch: ApiFetch, path: string, body: unknown) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body })
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

describe("A run's verify step", () => {
	it("runs after the final reply, records what it found, and leaves a completed run completed when it fails", async () => {
		const steps: Array<RunVerifyStep> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			(model) => Promise.resolve(makeAssistantReply(model, null, "Fixed the bug.", 3, 2)),
			{
				verify: (step) => {
					steps.push(step)
					return {
						status: "failed",
						exit_code: 1,
						duration_ms: 1234,
						output_excerpt: "1 failed, 9 passed",
					}
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}/runs`
					const verify = { command: "bun test", timeout_seconds: 60, env: { CI: "1" } }
					const run = yield* post<Run>(apiFetch, path, {
						prompt: "Fix the failing test",
						verify,
						wait: true,
						timeout_ms: 10_000,
					})
					expect(run.status).toBe(201)
					expect(run.body).toMatchObject({
						status: "completed",
						verification: {
							status: "failed",
							exit_code: 1,
							duration_ms: 1234,
							output_excerpt: "1 failed, 9 passed",
						},
					})
					expect(steps).toEqual([verify])
					const read = yield* Effect.flatMap(
						sendRequest(apiFetch, {
							method: "GET",
							path: `${path}/${run.body.id}`,
							headers: AUTH_HEADERS,
						}),
						(res) => Effect.promise(() => res.json() as Promise<Run>),
					)
					expect(read.verification).toEqual(run.body.verification)

					const plain = yield* post<Run>(apiFetch, path, {
						prompt: "And now without a check",
						wait: true,
						timeout_ms: 10_000,
					})
					expect(plain.body).toMatchObject({ status: "completed", verification: null })
					expect(steps).toHaveLength(1)

					const steering = yield* post<unknown>(apiFetch, path, {
						prompt: "Steer",
						verify,
						while_running: "steer",
					})
					expect(steering.status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
