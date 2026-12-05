import { answerCount } from "@checkfu/domain/Automation/Graph"
import {
	JUDGMENT_UNAVAILABLE,
	Judgment,
	JudgmentRefused,
} from "@checkfu/domain/Automation/Judgment.external"
import { cloudflareDecisionModel, NonNegativeInt } from "@checkfu/sdk/Schemas"
import type { AutomationQuestion, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"
import { optionalSecret } from "../Secrets.ts"
import {
	ProviderCredentialRegistry,
	SYSTEM_ONE_ATTEMPT_TIMEOUT_MS,
	SYSTEM_ONE_URL,
} from "../Connection/ProviderCredentialRegistry.ts"
import { harnessCall } from "../HarnessCall.ts"
import { CLOUDFLARE_DECISION_MESSAGE, cloudflareDecisionTransport } from "./CloudflareDecision.ts"

export const SYSTEM_ONE_KEY_ENV = "TYPESAFE_API_KEY"
export const SYSTEM_ONE_KEY_MESSAGE = `Set ${SYSTEM_ONE_KEY_ENV} on the deployment to use decide nodes.`
export const JUDGMENT_CREDENTIAL_REJECTED = "judgment_credential_rejected"
export const JUDGMENT_REQUEST_REFUSED = "judgment_request_refused"
export const JUDGMENT_FAILED = "judgment_failed"

const ANSWER = "answer"
const RETRIES = 2
const TOLERANCE = 0.001

export const SystemOneNetwork = Context.Reference<typeof fetch>(
	"@checkfu/api/Judgment/SystemOneNetwork",
	{ defaultValue: () => fetch },
)

const Probability = Schema.Finite.check(
	Schema.isGreaterThanOrEqualTo(0),
	Schema.isLessThanOrEqualTo(1),
)
const Distribution = Schema.Record(Schema.String, Probability)

const SystemOneAnswer = Schema.Union([
	Schema.Struct({ type: Schema.Literal("noul"), noul: Probability }),
	Schema.Struct({ type: Schema.Literal("choice"), probabilities: Distribution }),
	Schema.Struct({ type: Schema.Literal("score"), probabilities: Distribution }),
])

const DecisionResponse = Schema.Struct({
	answers: Schema.Record(Schema.String, SystemOneAnswer),
	usage: Schema.Struct({ input_tokens: NonNegativeInt }),
})
const decodeResponse = Schema.decodeOption(Schema.fromJsonString(DecisionResponse))
const CloudflareDecisionResult = Schema.Union([
	DecisionResponse,
	Schema.Struct({ state: Schema.Unknown, result: DecisionResponse }),
])
const decodeCloudflareResponse = Schema.decodeOption(
	Schema.fromJsonString(
		Schema.Union([
			CloudflareDecisionResult,
			Schema.Struct({ success: Schema.Literal(true), result: CloudflareDecisionResult }),
		]),
	),
)

const criteriaOf = (question: AutomationQuestion) => {
	if (question.type === "choose") {
		return { type: "choice", instructions: question.ask, criteria: question.options }
	}
	if (question.type === "score") {
		return { type: "score", instructions: question.ask, criteria: question.levels }
	}
	return question.yes === undefined && question.no === undefined
		? { type: "noul", instructions: question.ask }
		: {
				type: "noul",
				instructions: question.ask,
				criteria: {
					...(question.yes === undefined ? {} : { true: question.yes }),
					...(question.no === undefined ? {} : { false: question.no }),
				},
			}
}

export const systemOneRequest = (model: string, state: string, question: AutomationQuestion) =>
	JSON.stringify({ model, state, questions: { [ANSWER]: criteriaOf(question) } })

export interface SystemOneInput {
	readonly state: string
	readonly questions: Readonly<Record<string, ReturnType<typeof criteriaOf>>>
}

const aligned = (names: ReadonlyArray<string>, given: Readonly<Record<string, number>>) => {
	const probabilities = names.map((name) => given[name])
	const total = probabilities.reduce<number>((sum, value) => sum + (value ?? 0), 0)
	return probabilities.every((value) => value !== undefined) &&
		Object.keys(given).length === names.length &&
		Math.abs(total - 1) <= TOLERANCE
		? probabilities.map((value) => value ?? 0)
		: null
}

const systemOneProbabilities = (
	question: AutomationQuestion,
	answer: typeof SystemOneAnswer.Type | undefined,
): ReadonlyArray<number> | null => {
	if (answer === undefined) {
		return null
	}
	if (question.type === "yes_no") {
		return answer.type === "noul" ? [answer.noul] : null
	}
	if (question.type === "choose") {
		return answer.type === "choice"
			? aligned(Object.keys(question.options), answer.probabilities)
			: null
	}
	return answer.type === "score"
		? aligned(
				Array.from({ length: answerCount(question) }, (_, index) => String(index)),
				answer.probabilities,
			)
		: null
}

const refused = (error_type: string, message: string, unrecoverable: boolean) =>
	JudgmentRefused.make({ error_type, message, unrecoverable })

const RETRYABLE = "retryable"
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504, 529])

const refusalOf = (
	status: number,
	credential: string,
): JudgmentRefused | typeof RETRYABLE | null => {
	if (status === 200) {
		return null
	}
	if (status === 401 || status === 403) {
		return refused(JUDGMENT_CREDENTIAL_REJECTED, `The decision model refused ${credential}.`, true)
	}
	if (RETRYABLE_STATUS_CODES.has(status)) {
		return RETRYABLE
	}
	if (status >= 500) {
		return refused(JUDGMENT_FAILED, `The decision model failed (HTTP ${status}).`, false)
	}
	return refused(
		JUDGMENT_REQUEST_REFUSED,
		`The decision model refused the question (HTTP ${status}).`,
		false,
	)
}

export const SystemOneJudgmentLive = Judgment.toLayer(
	Effect.gen(function* () {
		const key = yield* Effect.orDie(optionalSecret(SYSTEM_ONE_KEY_ENV))
		const network = yield* SystemOneNetwork
		const registry = yield* ProviderCredentialRegistry
		const cloudflare = yield* cloudflareDecisionTransport
		const post = (url: string, headers: HeadersInit, body: string) =>
			Effect.tryPromise({
				try: async (signal) => {
					const response = await network(url, {
						method: "POST",
						redirect: "manual",
						headers,
						body,
						signal: AbortSignal.any([signal, AbortSignal.timeout(SYSTEM_ONE_ATTEMPT_TIMEOUT_MS)]),
					})
					if (response.status !== 200) {
						await response.body?.cancel().catch(() => undefined)
						return { status: response.status, text: "" }
					}
					return { status: response.status, text: await response.text() }
				},
				catch: (): typeof RETRYABLE => RETRYABLE,
			})
		const send = (
			model: string,
			input: SystemOneInput,
			id: ProviderCredentialId | undefined,
		): Effect.Effect<
			{ readonly status: number; readonly text: string },
			JudgmentRefused | typeof RETRYABLE
		> => {
			const gatewayModel = cloudflareDecisionModel(model)
			if (gatewayModel !== undefined) {
				if (gatewayModel === "" || id !== undefined) {
					return Effect.fail(
						refused(
							JUDGMENT_REQUEST_REFUSED,
							"Use a gateway model ID with the deployment credential.",
							true,
						),
					)
				}
				if (cloudflare === null) {
					return Effect.fail(refused(JUDGMENT_UNAVAILABLE, CLOUDFLARE_DECISION_MESSAGE, true))
				}
				if (cloudflare._tag === "Binding") {
					return Effect.tryPromise({
						try: async () => ({
							status: 200,
							text: JSON.stringify(
								await cloudflare.binding.run(gatewayModel, input, {
									gateway: { id: cloudflare.gateway },
								}),
							),
						}),
						catch: (): typeof RETRYABLE => RETRYABLE,
					}).pipe(
						Effect.timeout(`${SYSTEM_ONE_ATTEMPT_TIMEOUT_MS} millis`),
						Effect.mapError((): typeof RETRYABLE => RETRYABLE),
					)
				}
				return post(
					cloudflare.url,
					{
						authorization: `Bearer ${Redacted.value(cloudflare.key)}`,
						"content-type": "application/json",
						"cf-aig-gateway-id": cloudflare.gateway,
					},
					JSON.stringify({ model: gatewayModel, input }),
				)
			}
			const body = JSON.stringify({ model, ...input })
			if (id === undefined) {
				return key === null
					? Effect.fail(refused(JUDGMENT_UNAVAILABLE, SYSTEM_ONE_KEY_MESSAGE, true))
					: post(
							SYSTEM_ONE_URL,
							{
								authorization: `Bearer ${Redacted.value(key)}`,
								"content-type": "application/json",
							},
							body,
						)
			}
			if (registry === null) {
				return Effect.fail(
					refused(
						JUDGMENT_UNAVAILABLE,
						"Stored decision credentials are unavailable on this deployment.",
						true,
					),
				)
			}
			return harnessCall(Effect.suspend(() => registry.dispatchJudgment(id, body))).pipe(
				Effect.mapError((): typeof RETRYABLE => RETRYABLE),
			)
		}
		const askMany: typeof Judgment.Service.askMany = Effect.fn(function* ({
			model,
			state,
			questions,
			provider_credential_id,
		}) {
			const gateway = cloudflareDecisionModel(model) !== undefined
			const input = {
				state,
				questions: Object.fromEntries(
					Object.entries(questions).map(([name, question]) => [name, criteriaOf(question)]),
				),
			}
			const text = yield* send(model, input, provider_credential_id).pipe(
				Effect.flatMap((response): Effect.Effect<string, JudgmentRefused | typeof RETRYABLE> => {
					if (
						provider_credential_id !== undefined &&
						(response.status === 401 || response.status === 403)
					) {
						return Effect.fail(
							refused(
								JUDGMENT_CREDENTIAL_REJECTED,
								"The stored decision credential is no longer usable.",
								true,
							),
						)
					}
					const refusal = refusalOf(
						response.status,
						gateway ? "the Cloudflare AI credential" : SYSTEM_ONE_KEY_ENV,
					)
					return refusal === null ? Effect.succeed(response.text) : Effect.fail(refusal)
				}),
				Effect.retry({
					times: RETRIES,
					schedule: Schedule.exponential("200 millis"),
					while: (failure) => failure === RETRYABLE,
				}),
				Effect.mapError((failure) =>
					failure === RETRYABLE
						? refused(JUDGMENT_FAILED, "The decision model could not be reached.", false)
						: failure,
				),
			)
			const decoded = gateway ? decodeCloudflareResponse(text) : decodeResponse(text)
			const payload = Option.getOrUndefined(decoded)
			const result = payload !== undefined && "result" in payload ? payload.result : payload
			const response = result !== undefined && "result" in result ? result.result : result
			const invalid = refused(
				JUDGMENT_FAILED,
				"The decision model returned an answer that does not fit the question.",
				false,
			)
			if (response === undefined) {
				return yield* Effect.fail(invalid)
			}
			const probabilities: Array<readonly [string, ReadonlyArray<number>]> = []
			for (const [name, question] of Object.entries(questions)) {
				const answer = systemOneProbabilities(question, response.answers[name])
				if (answer === null) {
					return yield* Effect.fail(invalid)
				}
				probabilities.push([name, answer])
			}
			return {
				probabilities: Object.fromEntries(probabilities),
				input_tokens: response.usage.input_tokens,
			}
		})
		return {
			askMany,
			ask: ({ question, ...inputs }) =>
				askMany({ ...inputs, questions: { [ANSWER]: question } }).pipe(
					Effect.map(({ probabilities, input_tokens }) => ({
						probabilities: probabilities[ANSWER] ?? [],
						...(input_tokens === undefined ? {} : { input_tokens }),
					})),
				),
		}
	}),
)
