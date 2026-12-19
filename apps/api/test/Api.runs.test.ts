import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

const post = <A>(apiFetch: ApiFetch, path: string, body: unknown) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, { method: "POST", path, headers: AUTH_HEADERS, body })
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
					expect(prompts).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
