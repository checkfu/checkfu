import type { AutomationActionAttempt, AutomationActionRetry } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 502, 503, 504])

type ActionRefusal = {
	readonly error_type: string
	readonly retryable?: true
	readonly http_status?: number
}

export const retryWorkflowAction = <A, E extends ActionRefusal, R, RDelay>(
	retry: AutomationActionRetry,
	send: (attempt: number) => Effect.Effect<A, E, R>,
	backoff: (attempt: number, seconds: number) => Effect.Effect<void, never, RDelay>,
) =>
	Effect.gen(function* () {
		const attempts: Array<AutomationActionAttempt> = []
		for (let attempt = 1; ; attempt += 1) {
			const result = yield* Effect.result(send(attempt))
			if (Result.isSuccess(result)) {
				attempts.push({ attempt })
				return { output: result.success, attempts }
			}
			const failure = result.failure
			attempts.push({
				attempt,
				error_type: failure.error_type,
				...(failure.http_status === undefined ? {} : { http_status: failure.http_status }),
			})
			const repeat =
				failure.retryable === true ||
				(failure.http_status !== undefined && RETRYABLE_HTTP_STATUS.has(failure.http_status))
			if (!repeat || attempt >= retry.max_attempts) {
				return yield* Effect.fail({ ...failure, attempts })
			}
			yield* backoff(attempt, retry.backoff_seconds)
		}
	})
