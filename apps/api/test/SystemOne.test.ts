import * as Cloudflare from "@alchemy.run/cloudflare"
import { AutomationId, Judgment } from "@checkfu/domain/Automation"
import type { AutomationQuestion } from "@checkfu/sdk/Schemas"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it, vi } from "vitest"
import { StoredJudgmentDispatch } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeCloudflareDecisionGateway } from "../src/Judgment/CloudflareDecision.ts"
import { CloudflareDecisionGateway } from "../src/Judgment/CloudflareDecisionGateway.ts"
import { SystemOneJudgmentLive, SystemOneNetwork } from "../src/Judgment/SystemOne.ts"
import { TestRuntimeContext } from "./helpers/ApiHarness.ts"

const systemOne = (
	network: typeof fetch,
	key: string | null = "fixture-key",
	env: Readonly<Record<string, string>> = {},
) =>
	SystemOneJudgmentLive.pipe(
		Layer.provide(Layer.effect(CloudflareDecisionGateway, makeCloudflareDecisionGateway(network))),
		Layer.provide([
			Layer.succeed(SystemOneNetwork, network),
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({ ...env, ...(key === null ? {} : { TYPESAFE_API_KEY: key }) }),
			),
		]),
		Layer.provideMerge(TestRuntimeContext),
	)

const input = { model: "jev", state: "The rendered input", node: "gate" } as const
const question = { type: "yes_no", ask: "Is the report reproducible?" } as const
const ask = Effect.flatMap(Judgment, (judgment) => judgment.ask({ ...input, question }))

it("passes the admitted run identity to stored credential dispatch without putting it in the provider body", async () => {
	const network = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 500 })))
	const dispatchJudgment = vi.fn(() =>
		Effect.succeed({
			status: 200,
			text: JSON.stringify({
				answers: { answer: { type: "noul", noul: 0.83 } },
				usage: { input_tokens: 31 },
			}),
		}),
	)
	const stored = systemOne(network, null).pipe(
		Layer.provide(Layer.succeed(StoredJudgmentDispatch, dispatchJudgment)),
	)
	const automation_id = AutomationId.make("workflow-fixture")
	const provider_credential_id = "pcrd_0123456789abcdef0123456789abcdef"
	const result = await Effect.runPromise(
		Effect.flatMap(Judgment, (judgment) =>
			judgment.ask({ ...input, automation_id, run: 7, provider_credential_id, question }),
		).pipe(Effect.provide(stored)),
	)
	expect(result).toEqual({ probabilities: [0.83], input_tokens: 31 })
	expect(dispatchJudgment).toHaveBeenCalledExactlyOnceWith(
		provider_credential_id,
		JSON.stringify({
			model: input.model,
			state: input.state,
			questions: { answer: { type: "noul", instructions: question.ask } },
		}),
		{ automation_id, run: 7 },
	)
	expect(network).not.toHaveBeenCalled()
})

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
	{ providerStatus: 400, error: "judgment_request_refused", unrecoverable: false, attempts: 1 },
	{ providerStatus: 402, error: "judgment_failed", unrecoverable: false, attempts: 1 },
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

const unusable = { answers: { answer: { type: "unheard_of" } }, usage: { input_tokens: 31 } }
it.each([
	["jev", unusable],
	["cloudflare-ai-gateway/@cf/cloudflare/clef", unusable],
	["cloudflare-ai-gateway/@cf/cloudflare/clef", { state: "", result: unusable }],
	["cloudflare-ai-gateway/@cf/cloudflare/clef", { success: true, result: unusable }],
	[
		"cloudflare-ai-gateway/@cf/cloudflare/clef",
		{ success: true, result: { state: "", result: unusable } },
	],
])("reports the tokens of an answer it cannot read from %s: %j", async (model, reply) => {
	const network: typeof fetch = async () => Response.json(reply)
	const env = {
		CLOUDFLARE_GATEWAY_ID: "test-gateway",
		CLOUDFLARE_ACCOUNT_ID: "00000000000000000000000000000001",
		CLOUDFLARE_AI_API_KEY: "gateway-fixture",
	}
	const result = await Effect.runPromise(
		Effect.flatMap(Judgment, (judgment) => judgment.ask({ ...input, model, question })).pipe(
			Effect.provide(systemOne(network, "fixture-key", env)),
			Effect.result,
		),
	)
	expect(result).toMatchObject({
		_tag: "Failure",
		failure: { error_type: "judgment_failed", usage: { input_tokens: 31 } },
	})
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

const gatewayModels = [
	{ gatewayModel: "typesafe/jev-1.14.0", selector: undefined },
	{ gatewayModel: "@cf/cloudflare/clef", selector: "clef" },
	{ gatewayModel: "@cf/cloudflare/clef-flash", selector: "clef-flash" },
	{ gatewayModel: "@cf/cloudflare/clef-omni", selector: "clef-omni" },
]

it.each(gatewayModels)(
	"routes $gatewayModel via Cloudflare",
	async ({ gatewayModel, selector }) => {
		const model = `cloudflare-ai-gateway/${gatewayModel}`
		const account = "00000000000000000000000000000001"
		let payload: unknown
		const network = vi.fn<typeof fetch>(async (url, init) => {
			const request = new Request(url, init)
			expect(request.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run`)
			expect(request.method).toBe("POST")
			expect(request.redirect).toBe("manual")
			expect(request.headers.get("authorization")).toBe("Bearer gateway-fixture")
			expect(request.headers.get("cf-aig-gateway-id")).toBe("test-gateway")
			payload = await request.json()
			return Response.json({
				success: true,
				result: {
					state: input.state,
					result: {
						answers: { answer: { type: "noul", noul: 0.91 } },
						usage: { input_tokens: 28 },
					},
				},
			})
		})
		const run = (model: string, env: Readonly<Record<string, string>>) =>
			Effect.runPromise(
				Effect.flatMap(Judgment, (judgment) => judgment.ask({ ...input, model, question })).pipe(
					Effect.provide(systemOne(network, null, env)),
					Effect.result,
				),
			)
		expect(await run(model, {})).toMatchObject({
			_tag: "Failure",
			failure: { error_type: "judgment_unavailable", unrecoverable: true },
		})
		expect(network).not.toHaveBeenCalled()
		expect(
			await run(model, {
				CLOUDFLARE_GATEWAY_ID: "test-gateway",
				CLOUDFLARE_ACCOUNT_ID: account,
				CLOUDFLARE_AI_API_KEY: "gateway-fixture",
			}),
		).toMatchObject({ _tag: "Success", success: { probabilities: [0.91], input_tokens: 28 } })
		expect(network).toHaveBeenCalledTimes(1)
		expect(payload).toEqual({
			model: gatewayModel,
			input: {
				...(selector === undefined ? {} : { model: selector }),
				state: input.state,
				questions: { answer: { type: "noul", instructions: question.ask } },
			},
		})
	},
)

it.each(["clef", "clef-flash", "clef-omni"])("uses the AI binding for %s", async (selector) => {
	const network = vi.fn<typeof fetch>(() => Promise.reject(new Error("Unexpected HTTP dispatch")))
	const run = vi.fn(async () => ({
		state: input.state,
		result: {
			answers: { answer: { type: "noul", noul: 0.92 } },
			usage: { input_tokens: 21 },
		},
	}))
	const layer = systemOne(network, null, { CLOUDFLARE_GATEWAY_ID: "test-gateway" }).pipe(
		Layer.provide(Layer.succeed(Cloudflare.Workers.WorkerEnvironment, { AI: { run } })),
	)
	const result = await Effect.runPromise(
		Effect.flatMap(Judgment, (judgment) =>
			judgment.ask({
				...input,
				model: `cloudflare-ai-gateway/@cf/cloudflare/${selector}`,
				question,
			}),
		).pipe(Effect.provide(layer)),
	)
	expect(result).toEqual({ probabilities: [0.92], input_tokens: 21 })
	expect(run).toHaveBeenCalledExactlyOnceWith(
		`@cf/cloudflare/${selector}`,
		{
			model: selector,
			state: input.state,
			questions: { answer: { type: "noul", instructions: question.ask } },
		},
		{ gateway: { id: "test-gateway" } },
	)
	expect(network).not.toHaveBeenCalled()
})
