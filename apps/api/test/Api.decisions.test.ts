import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const SentState = Schema.Struct({ state: Schema.String })

const run = async (
	network: typeof fetch,
	env: Record<string, string>,
	body: (
		call: (
			method: string,
			path: string,
			payload?: unknown,
		) => Effect.Effect<{ readonly status: number; readonly body: any }>,
	) => Effect.Effect<void>,
) => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "", 1, 1), {
		metered: true,
		systemOneNetwork: network,
		env: { CHECKFU_API_KEY: TEST_API_KEY, ...env },
	})
	let keys = 0
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body((method, path, payload) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, "idempotency-key": `decisions-${++keys}` },
							...(payload === undefined ? {} : { body: payload }),
						})
						return { status: response.status, body: yield* Effect.promise(() => response.json()) }
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
}

const questions = {
	decisions: [
		{
			input: "Refund my order, it arrived broken.",
			question: { type: "yes_no", ask: "Is this a refund request?" },
		},
		{
			input: "The login page shows a blank screen.",
			question: {
				type: "choose",
				ask: "Which team owns this?",
				options: { billing: "Payments and refunds.", web: "The website." },
			},
		},
	],
}

it(
	"answers decisions outside an automation and counts each as a model request",
	{ timeout: 30_000 },
	() => {
		const sent: Array<string> = []
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.headers.get("authorization")).toBe("Bearer decisions-fixture")
			const { state } = Schema.decodeUnknownSync(SentState)(await request.json())
			sent.push(state)
			return Response.json(
				state.startsWith("Refund")
					? { answers: { answer: { type: "noul", noul: 0.96 } }, usage: { input_tokens: 30 } }
					: {
							answers: { answer: { type: "choice", probabilities: { billing: 0.1, web: 0.9 } } },
							usage: { input_tokens: 40 },
						},
			)
		}
		return run(network, { TYPESAFE_API_KEY: "decisions-fixture" }, (call) =>
			Effect.gen(function* () {
				const cap = yield* call("POST", "/v1/budgets", {
					name: "Token cap",
					scope_kind: "workspace",
					metric: "total_tokens",
					window_kind: "lifetime",
					soft_limit: 0,
					hard_limit: 50,
					action: "block",
				})
				expect(cap.status).toBe(201)
				const answered = yield* call("POST", "/v1/decisions", questions)
				expect(answered.status).toBe(200)
				expect(answered.body).toMatchObject({
					type: "decision_list",
					model: "jev-latest",
					decisions: [
						{ answer: "yes", probability: 0.96, input_tokens: 30 },
						{
							answer: "web",
							probability: 0.9,
							probabilities: { billing: 0.1, web: 0.9 },
							input_tokens: 40,
						},
					],
				})
				expect(sent.toSorted()).toEqual(questions.decisions.map(({ input }) => input).toSorted())

				const spent = yield* call("GET", `/v1/budgets/${cap.body.id}`)
				expect(spent.body.spent_units).toBe(70)
				const refused = yield* call("POST", "/v1/decisions", questions)
				expect(refused.status).toBe(429)
				expect(refused.body.error.message).toContain("budget")
				expect(sent).toHaveLength(2)

				const tooLong = yield* call("POST", "/v1/decisions", {
					decisions: [{ input: "x".repeat(65_537), question: questions.decisions[0]?.question }],
				})
				expect(tooLong.status).toBe(400)
				expect(tooLong.body.error.message).toContain("decisions[0].input")
			}),
		)
	},
)

it(
	"refuses decisions with decision_model_unavailable when the deployment has no decision key",
	{ timeout: 30_000 },
	() => {
		const network: typeof fetch = async () => {
			throw new Error("The decision model is not asked without a key.")
		}
		return run(network, {}, (call) =>
			Effect.gen(function* () {
				const refused = yield* call("POST", "/v1/decisions", questions)
				expect(refused.status).toBe(400)
				expect(refused.body.error.code).toBe("decision_model_unavailable")
				const unknownCredential = yield* call("POST", "/v1/decisions", {
					...questions,
					provider_credential_id: `pcrd_${"0".repeat(32)}`,
				})
				expect(unknownCredential.status).toBe(400)
				expect(unknownCredential.body.error.code).toBe("decision_model_unavailable")
			}),
		)
	},
)

it.each([
	["does not fit the question", { answer: { type: "score", probabilities: { "0": 1 } } }],
	["has a probability above 1", { answer: { type: "noul", noul: 1.5 } }],
])(
	"asks once and counts the tokens of an answer that %s",
	{ timeout: 30_000 },
	(_what, answers) => {
		let sent = 0
		const network: typeof fetch = async () => {
			sent++
			return Response.json({ answers, usage: { input_tokens: 40 } })
		}
		return run(network, { TYPESAFE_API_KEY: "decisions-fixture" }, (call) =>
			Effect.gen(function* () {
				const cap = yield* call("POST", "/v1/budgets", {
					name: "Token cap",
					scope_kind: "workspace",
					metric: "total_tokens",
					window_kind: "lifetime",
					soft_limit: 0,
					hard_limit: 1000,
					action: "block",
				})
				const used = Effect.gen(function* () {
					const budget = yield* call("GET", `/v1/budgets/${cap.body.id}`)
					const usage = yield* call("GET", "/v1/usage")
					return {
						spent: budget.body.spent_units,
						requests: usage.body.totals.requests,
						unpriced: usage.body.totals.unpriced_requests,
					}
				})
				const [question] = questions.decisions
				const refused = yield* call("POST", "/v1/decisions", { decisions: [question] })
				expect(refused.status).not.toBe(200)
				expect(sent).toBe(1)
				expect(yield* used).toEqual({ spent: 40, requests: 1, unpriced: 0 })

				const automation = yield* call("POST", "/v1/automations", {
					name: "Sort requests",
					start: "sort",
					nodes: {
						sort: {
							type: "decide",
							input: "Refund my order.",
							question: question?.question,
							then: { yes: "done", no: "done", unsure: "done", error: "failed" },
						},
						done: { type: "end", result: "sorted" },
						failed: { type: "end", result: "refused" },
					},
				})
				expect(automation).toMatchObject({ status: 201 })
				const queued = yield* call("POST", `/v1/automations/${automation.body.id}/run`)
				const settled = yield* call("GET", `/v1/automation_runs/${queued.body.id}`).pipe(
					Effect.repeat({
						while: ({ body }) => body.status === "queued" || body.status === "running",
						schedule: Schedule.spaced("50 millis"),
						times: 40,
					}),
				)
				expect(settled.body).toMatchObject({
					result: "refused",
					steps: [{ node: "sort", exit: "error", error: { type: "judgment_failed" } }, {}],
				})
				expect(sent).toBe(2)
				expect(yield* used).toEqual({ spent: 80, requests: 2, unpriced: 0 })
			}),
		)
	},
)
