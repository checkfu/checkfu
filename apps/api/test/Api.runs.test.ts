import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const post = <A>(apiFetch: ApiFetch, path: string, body: unknown, key?: string) =>
	Effect.gen(function* () {
		const headers = {
			...AUTH_HEADERS,
			...(key === undefined ? {} : { "Idempotency-Key": key }),
		}
		const res = yield* sendRequest(apiFetch, { method: "POST", path, headers, body })
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

const get = (apiFetch: ApiFetch, path: string) =>
	Effect.map(
		sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
		(res) => res.status,
	)

describe("Stateless runs", () => {
	it("returns a structured answer from one request and keeps no session", async () => {
		const prompts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			prompts.push(extractLastUserText(context))
			return Promise.resolve(makeAssistantReply(model, null, '{"label":"spam"}', 12, 5))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* post<{ readonly id: string }>(apiFetch, "/v1/agents", {
						name: "Classifier",
						model: "gpt-4o-mini",
						replies_only: true,
					})
					const schema = {
						type: "object",
						properties: { label: { type: "string", enum: ["spam", "ham"] } },
						required: ["label"],
						additionalProperties: false,
					}
					const run = yield* post<{
						readonly session_id: string
						readonly status: string
						readonly output: unknown
						readonly usage: { readonly input_tokens: number } | null
					}>(apiFetch, "/v1/runs", {
						agent: agent.body.id,
						prompt: "Win a free cruise now!",
						output_schema: schema,
						timeout_ms: 10_000,
					})
					expect(run.status).toBe(200)
					expect(run.body).toMatchObject({ status: "completed", output: { label: "spam" } })
					expect(run.body.usage?.input_tokens).toBe(12)
					expect(prompts[0]).toContain("Win a free cruise now!")
					expect(yield* get(apiFetch, `/v1/sessions/${run.body.session_id}`)).toBe(404)

					const refused = yield* post<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"/v1/runs",
						{ agent: agent.body.id, prompt: "Again", output_schema: { $ref: "#/missing" } },
					)
					expect(refused.status).toBe(400)
					const bogus = yield* post<{ readonly error: { readonly message: string } }>(
						apiFetch,
						"/v1/runs",
						{ agent: agent.body.id, prompt: "Again", output_schema: { type: "bogus" } },
					)
					expect([bogus.status, bogus.body.error.message]).toEqual([
						400,
						expect.stringContaining('output_schema is not a usable JSON Schema: /type is "bogus"'),
					])
					expect(prompts).toHaveLength(1)

					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					const runs = yield* read<{
						readonly data: ReadonlyArray<{ readonly session_id: string }>
					}>(`/v1/runs?session_id=${run.body.session_id}`)
					expect(runs.data.map((row) => row.session_id)).toEqual([run.body.session_id])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

interface QueuedRun {
	readonly id: string
	readonly automation_id: string
}

describe("Batch runs", () => {
	it("answers each item with a typed output, and retries only the ones that failed", async () => {
		let isBroken = true
		let asked = 0
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			asked += 1
			const isThird = JSON.stringify(context).includes("Classify third.")
			const reply = isBroken && isThird ? "I cannot say." : '{"label":"spam"}'
			return Promise.resolve(makeAssistantReply(model, null, reply, 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* post<{ readonly id: string }>(apiFetch, "/v1/agents", {
						name: "Classifier",
						model: "gpt-4o-mini",
					})
					const environment = yield* post<{ readonly id: string }>(apiFetch, "/v1/environments", {
						name: "Classify",
					})
					const batch = (items: ReadonlyArray<string>, output_schema: unknown, key?: string) =>
						post<QueuedRun>(
							apiFetch,
							"/v1/runs/batch",
							{
								agent: agent.body.id,
								environment_id: environment.body.id,
								prompt: "Classify {{trigger.item}}.",
								items,
								concurrency: 2,
								output_schema,
							},
							key,
						)
					const schema = {
						type: "object",
						properties: { label: { type: "string" } },
						required: ["label"],
					}
					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(apiFetch, { method: "GET", path, headers: AUTH_HEADERS }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					const ended = (run: QueuedRun) =>
						read<{ readonly status: string }>(`/v1/automation_runs/${run.id}`).pipe(
							Effect.repeat({
								until: ({ status }) => status !== "queued" && status !== "running",
								schedule: Schedule.spaced("50 millis"),
								times: 200,
							}),
							Effect.andThen(
								read<unknown>(`/v1/automation_runs/${run.id}/steps/batch/batch_items`),
							),
						)
					const retry = (run: QueuedRun) =>
						post<QueuedRun>(apiFetch, `/v1/automation_runs/${run.id}/rerun?items=failed`, undefined)

					expect((yield* batch(["first"], { $ref: "#/missing" })).status).toBe(400)
					const first = yield* batch(["first", "second", "third"], schema)
					expect(first.status).toBe(201)
					expect(yield* ended(first.body)).toMatchObject({
						data: [
							{ index: 0, status: "done", output: '{"label":"spam"}' },
							{ index: 1, status: "done", output: '{"label":"spam"}' },
							{
								index: 2,
								status: "failed",
								error: { type: "workflow_batch_item_output_invalid" },
							},
						],
						summary: { started: 3, running: 0, done: 2, failed: 1 },
					})
					expect(asked).toBe(4)

					isBroken = false
					const second = yield* retry(first.body)
					expect(second.status).toBe(201)
					expect(yield* ended(second.body)).toMatchObject({
						data: [{ index: 2, status: "done", output: '{"label":"spam"}' }],
						summary: { started: 1, running: 0, done: 1, failed: 0 },
					})
					expect(asked).toBe(5)
					expect((yield* retry(second.body)).status).toBe(409)

					const again = yield* batch(["fourth"], schema, "fourth-once")
					expect(again.body.automation_id).toBe(first.body.automation_id)
					const changed = yield* post(apiFetch, `/v1/agents/${agent.body.id}`, {
						version: 1,
						model: "gpt-4o",
					})
					expect(changed.status).toBe(200)
					const later = yield* batch(["fourth"], schema)
					expect(later.body.automation_id).not.toBe(first.body.automation_id)
					expect((yield* batch(["fourth"], schema, "fourth-once")).body.id).toBe(again.body.id)
					expect((yield* batch(["fifth"], schema)).body.automation_id).toBe(
						later.body.automation_id,
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 60_000)
})
