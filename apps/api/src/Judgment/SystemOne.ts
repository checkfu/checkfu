import { answerCount } from "@checkfu/domain/Automation/Graph"
import {
	JUDGMENT_UNAVAILABLE,
	Judgment,
	JudgmentRefused,
} from "@checkfu/domain/Automation/Judgment.external"
import type { AutomationQuestion } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { optionalSecret } from "../Secrets.ts"

export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone"
export const SYSTEM_ONE_KEY_ENV = "TYPESAFE_API_KEY"
export const JUDGMENT_CREDENTIAL_REJECTED = "judgment_credential_rejected"
export const JUDGMENT_REQUEST_REFUSED = "judgment_request_refused"
export const JUDGMENT_FAILED = "judgment_failed"

const ANSWER = "answer"
const ATTEMPT_TIMEOUT_MS = 20_000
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

const decodeResponse = Schema.decodeOption(
	Schema.fromJsonString(Schema.Struct({ answers: Schema.Record(Schema.String, SystemOneAnswer) })),
)

const criteriaOf = (question: AutomationQuestion) => {
	if (question.type === "choose") {
		return { type: "choice", instructions: question.ask, criteria: question.options }
	}
	if (question.type === "score") {
		return { type: "score", instructions: question.ask, criteria: question.levels }
	}
	return question.yes === undefined || question.no === undefined
		? { type: "noul", instructions: question.ask }
		: {
				type: "noul",
				instructions: question.ask,
				criteria: { true: question.yes, false: question.no },
			}
}

export const systemOneRequest = (model: string, state: string, question: AutomationQuestion) =>
	JSON.stringify({ model, state, questions: { [ANSWER]: criteriaOf(question) } })

const aligned = (names: ReadonlyArray<string>, given: Readonly<Record<string, number>>) => {
	const probabilities = names.map((name) => given[name])
	const total = probabilities.reduce<number>((sum, value) => sum + (value ?? 0), 0)
	return probabilities.every((value) => value !== undefined) &&
		Object.keys(given).length === names.length &&
		Math.abs(total - 1) <= TOLERANCE
		? probabilities.map((value) => value ?? 0)
		: null
}

export const systemOneProbabilities = (
	question: AutomationQuestion,
	text: string,
): ReadonlyArray<number> | null => {
	const answer = Option.getOrUndefined(decodeResponse(text))?.answers[ANSWER]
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

const refusalOf = (status: number): JudgmentRefused | typeof RETRYABLE | null => {
	if (status === 200) {
		return null
	}
	if (status === 401 || status === 403) {
		return refused(
			JUDGMENT_CREDENTIAL_REJECTED,
			`The decision model refused ${SYSTEM_ONE_KEY_ENV}.`,
			true,
		)
	}
	if (status === 429 || status >= 500) {
		return RETRYABLE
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
		const post = (authorization: string, body: string) =>
			Effect.tryPromise({
				try: async (signal) => {
					const response = await network(SYSTEM_ONE_URL, {
						method: "POST",
						redirect: "manual",
						headers: { authorization, "content-type": "application/json" },
						body,
						signal: AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]),
					})
					return { status: response.status, text: await response.text() }
				},
				catch: (): typeof RETRYABLE => RETRYABLE,
			}).pipe(
				Effect.flatMap((response) => {
					const refusal = refusalOf(response.status)
					return refusal === null ? Effect.succeed(response.text) : Effect.fail(refusal)
				}),
			)
		return {
			ask: ({ model, state, question }) =>
				Effect.gen(function* () {
					if (key === null) {
						return yield* Effect.fail(
							refused(
								JUDGMENT_UNAVAILABLE,
								`Set ${SYSTEM_ONE_KEY_ENV} on the deployment to use decide nodes.`,
								true,
							),
						)
					}
					const text = yield* post(
						`Bearer ${Redacted.value(key)}`,
						systemOneRequest(model, state, question),
					).pipe(
						Effect.retry({ times: RETRIES, while: (failure) => failure === RETRYABLE }),
						Effect.mapError((failure) =>
							failure === RETRYABLE
								? refused(JUDGMENT_FAILED, "The decision model could not be reached.", false)
								: failure,
						),
					)
					const probabilities = systemOneProbabilities(question, text)
					return probabilities === null
						? yield* Effect.fail(
								refused(
									JUDGMENT_FAILED,
									"The decision model returned an answer that does not fit the question.",
									false,
								),
							)
						: { probabilities }
				}),
		}
	}),
)
