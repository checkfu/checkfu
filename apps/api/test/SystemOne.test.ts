import { Judgment } from "@checkfu/domain/Automation/Judgment.external"
import type { AutomationQuestion } from "@checkfu/sdk/Schemas"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it, vi } from "vitest"
import { SystemOneJudgmentLive, SystemOneNetwork } from "../src/Judgment/SystemOne.ts"
import { TestRuntimeContext } from "./helpers/ApiHarness.ts"

const systemOne = (network: typeof fetch, key: string | null = "fixture-key") =>
	SystemOneJudgmentLive.pipe(
		Layer.provide([
			Layer.succeed(SystemOneNetwork, network),
			ConfigProvider.layer(
				ConfigProvider.fromUnknown(key === null ? {} : { TYPESAFE_API_KEY: key }),
			),
		]),
		Layer.provideMerge(TestRuntimeContext),
	)

const input = { model: "jev", state: "The rendered input", node: "gate" } as const
const question = { type: "yes_no", ask: "Is the report reproducible?" } as const
const ask = Effect.flatMap(Judgment, (judgment) => judgment.ask({ ...input, question }))

it("retries throttling and service unavailability and aligns each typed answer", async () => {
	const questions = {
		yes_no: { ...question, yes: "Includes clear steps." },
		choose: { type: "choose", ask: "Which team?", options: { bugs: "Defects", help: "Support" } },
		score: { type: "score", ask: "How urgent?", levels: ["Low", "Medium", "High"], pass_at: 1 },
	} satisfies Record<string, AutomationQuestion>
	const requests: Array<unknown> = []
	const network: typeof fetch = async (url, init) => {
		const request = new Request(url, init)
		expect(request.url).toBe("https://api.typesafe.ai/v1/systemone")
		expect(request.method).toBe("POST")
		expect(request.redirect).toBe("manual")
		expect(request.headers.get("authorization")).toBe("Bearer fixture-key")
		requests.push(await request.json())
		const status = [429, 503][requests.length - 1]
		if (status !== undefined) {
			return new Response(null, { status })
		}
		return Response.json({
			answers: {
				yes_no: { type: "noul", noul: 0.83 },
				choose: { type: "choice", probabilities: { help: 0.31, bugs: 0.69 } },
				score: { type: "score", probabilities: { 2: 0.71, 0: 0.19, 1: 0.1 } },
			},
			usage: { input_tokens: 31 },
		})
	}
	const result = await Effect.runPromise(
		Effect.flatMap(Judgment, (judgment) => judgment.askMany({ ...input, questions })).pipe(
			Effect.provide(systemOne(network)),
		),
	)
	const expected = {
		model: input.model,
		state: input.state,
		questions: {
			yes_no: {
				type: "noul",
				instructions: question.ask,
				criteria: { true: "Includes clear steps." },
			},
			choose: {
				type: "choice",
				instructions: "Which team?",
				criteria: { bugs: "Defects", help: "Support" },
			},
			score: { type: "score", instructions: "How urgent?", criteria: ["Low", "Medium", "High"] },
		},
	}
	expect(requests).toEqual([expected, expected, expected])
	expect(result).toEqual({
		probabilities: { yes_no: [0.83], choose: [0.69, 0.31], score: [0.19, 0.1, 0.71] },
		input_tokens: 31,
	})
})

it.each([
	{ providerStatus: 401, error: "judgment_credential_rejected", unrecoverable: true, attempts: 1 },
	{ providerStatus: 502, error: "judgment_failed", unrecoverable: false, attempts: 3 },
])(
	"handles HTTP $providerStatus in $attempts attempt(s)",
	async ({ providerStatus, error, unrecoverable, attempts }) => {
		let sent = 0
		const network: typeof fetch = () => {
			sent++
			return Promise.resolve(new Response(null, { status: providerStatus }))
		}
		const result = await Effect.runPromise(
			ask.pipe(Effect.provide(systemOne(network)), Effect.result),
		)
		expect(result).toMatchObject({ _tag: "Failure", failure: { error_type: error, unrecoverable } })
		expect(sent).toBe(attempts)
	},
)

it("refuses an answer of the wrong type without asking again", async () => {
	const network = vi.fn<typeof fetch>(() =>
		Promise.resolve(
			Response.json({
				answers: { answer: { type: "choice", probabilities: { yes: 1 } } },
				usage: { input_tokens: 31 },
			}),
		),
	)
	const result = await Effect.runPromise(
		ask.pipe(Effect.provide(systemOne(network)), Effect.result),
	)
	expect(result).toMatchObject({
		_tag: "Failure",
		failure: { error_type: "judgment_failed", unrecoverable: false },
	})
	expect(network).toHaveBeenCalledTimes(1)
})

it("refuses a missing deployment credential without contacting the provider", async () => {
	const network = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 401 })))
	const result = await Effect.runPromise(
		ask.pipe(Effect.provide(systemOne(network, null)), Effect.result),
	)
	expect(result).toMatchObject({
		_tag: "Failure",
		failure: { error_type: "judgment_unavailable", unrecoverable: true },
	})
	expect(network).not.toHaveBeenCalled()
})
