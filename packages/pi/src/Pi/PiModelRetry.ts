import type { Api, AssistantMessage, AssistantMessageEvent, Model } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow"
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry"
import { logWarning } from "../Log.ts"
import {
	isUnderSpendCap,
	isUnpricedUnderSpendCap,
	providerFailureOf,
	providerFailureStatus,
	providerRetryAfterMs,
	withProviderFailure,
} from "../Providers/ProviderFailures.ts"
import { isLoopAbort } from "./RunValidation.ts"
import { isRefusalAssistantMessage } from "../Providers/Refusals.ts"

/** How often and how long a model request that failed before any output is tried again. */
export interface ModelRetryPolicy {
	/** Further attempts after the first. */
	readonly maxRetries: number
	/** Backoff before the first retry; it doubles for each later one, then half of it is jittered. */
	readonly baseDelayMs: number
	/** The longest backoff, before a `Retry-After` that asks for more. */
	readonly maxDelayMs: number
	/** The longest `Retry-After` honoured. A provider that asks for more is not retried. */
	readonly maxRetryAfterMs: number
	readonly random: () => number
}

/**
 * Eight retries over two to three minutes, and up to five minutes for one that the provider asks to wait. The turn's
 * deadline still ends the wait.
 */
export const MODEL_RETRY_POLICY: ModelRetryPolicy = {
	maxRetries: 8,
	baseDelayMs: 1000,
	maxDelayMs: 60_000,
	maxRetryAfterMs: 300_000,
	random: Math.random,
}

/** Retries before a backup model takes over: waiting minutes for the first model would defeat having a second. */
const RETRIES_BEFORE_BACKUP = 2

/** The longest `Retry-After` waited for while a backup model is left. */
const MAX_WAIT_BEFORE_BACKUP_MS = 10_000

/** The backup models of the running turn. A turn that moved to one stays on it. */
export interface BackupModels {
	/** The model a request for `model` goes to now. */
	readonly current: (model: Model<Api>) => Model<Api>
	/** The backup after `model`, if one is left. */
	readonly after: (model: Model<Api>) => Model<Api> | undefined
	/** Moves the turn from one model to the next. */
	readonly moved: (from: Model<Api>, to: Model<Api>, failed: AssistantMessage) => void
}

/**
 * A failure of the provider rather than of the request, which another model may not share. Under a spend cap, one of
 * unknown cost is not: the cap refuses whatever would follow, and its refusal would hide what the provider said.
 */
const isProviderOutage = (message: AssistantMessage): boolean =>
	message.stopReason === "error" &&
	!isContextOverflow(message) &&
	!isRefusalAssistantMessage(message) &&
	!isUnpricedUnderSpendCap(message) &&
	providerFailureOf(message).retryable &&
	(providerFailureStatus(message) !== undefined || isRetryableAssistantError(message))

/** The session could not be asked, so no provider saw the request: another model would not help, waiting does. */
const isUnsent = (message: AssistantMessage): boolean =>
	message.stopReason === "error" && providerFailureOf(message).error_type === "harness_unavailable"

/**
 * The model sent nothing for the turn's idle timeout, and the request may go out again. Under a spend cap it may not:
 * what the silent request cost is unknown, so another could pass the cap.
 */
const isRepeatableSilence = (message: AssistantMessage): boolean =>
	message.stopReason === "error" &&
	providerFailureOf(message).error_type === "model_stream_idle" &&
	!isUnderSpendCap(message)

const isModelMissing = (message: AssistantMessage): boolean =>
	message.stopReason === "error" &&
	providerFailureStatus(message) === 404 &&
	providerFailureOf(message).error_type === "model_request_failed_error"

/** A provider's 404 is retried once, and only for a session its model already answered: then it is not a wrong model. */
const isRetryableNotFound = (
	message: AssistantMessage,
	attempt: number,
	answeredBefore: boolean,
): boolean => answeredBefore && attempt === 1 && isModelMissing(message)

/**
 * The wait before retrying `message`, the failed attempt numbered `attempt`, or undefined when it is not retried:
 * only a failure classified retryable, with an HTTP status or a transient transport error, is. A request that never
 * reached the session also is, and once a 404, when the session's model had `answeredBefore`. The first silence is
 * too, unless a backup is left or a spend cap holds the turn: each one already took the turn's whole idle timeout.
 */
export const modelRetryDelayMs = (
	message: AssistantMessage,
	attempt: number,
	policy: ModelRetryPolicy,
	answeredBefore = false,
	firstSilence = false,
): number | undefined => {
	if (
		attempt > policy.maxRetries ||
		!(
			isProviderOutage(message) ||
			(attempt <= 2 && isLoopAbort(message) && !isUnderSpendCap(message)) ||
			isUnsent(message) ||
			(firstSilence && isRepeatableSilence(message)) ||
			isRetryableNotFound(message, attempt, answeredBefore)
		)
	) {
		return undefined
	}
	const asked = providerRetryAfterMs(message) ?? 0
	if (asked > policy.maxRetryAfterMs) {
		return undefined
	}
	const backoff = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs)
	return Math.max(asked, Math.round(backoff / 2 + (policy.random() * backoff) / 2))
}

const pause = (ms: number, signal: AbortSignal | undefined): Promise<boolean> =>
	new Promise((resolve) => {
		if (signal?.aborted === true) {
			resolve(false)
			return
		}
		const stop = () => {
			clearTimeout(timer)
			resolve(false)
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop)
			resolve(true)
		}, ms)
		signal?.addEventListener("abort", stop, { once: true })
	})

const countAttempts = (message: AssistantMessage, attempts: number): void => {
	const failure = providerFailureOf(message)
	withProviderFailure(message, { ...failure, message: `${failure.message} (${attempts} attempts)` })
}

const errorMessageOf = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message
	}
	try {
		return String(error)
	} catch {
		return "Model stream failed."
	}
}

const streamErrorEvent = (model: Model<Api>, error: unknown): AssistantMessageEvent => ({
	type: "error",
	reason: "error",
	error: {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: errorMessageOf(error),
		timestamp: Date.now(),
	},
})

/**
 * Decorates a `MutableModels` registry to retry a request that failed transiently before streaming anything, with
 * jittered exponential backoff that honours `Retry-After`, and then to send it to the turn's next backup model. A
 * silent model is asked once more only when no backup is left, and nothing is sent after its silence under a spend cap.
 * A request that streamed output is never sent again. Each attempt goes through the decorated registry, so each is
 * admitted and recorded on its own.
 */
export const retryTransientModelFailures = (
	models: MutableModels,
	sessionId: string,
	policy: ModelRetryPolicy = MODEL_RETRY_POLICY,
	backups?: BackupModels,
): MutableModels => {
	// Set once a call answered through this registry, which the session builds again each time it opens: only then is a 404 retried.
	let answered = false
	const retrying = <M extends Model<Api>>(
		first: M,
		signal: AbortSignal | undefined,
		start: (model: M) => AssistantMessageEventStream,
		backup?: {
			readonly after: (model: M) => M | undefined
			readonly moved: (from: M, to: M, failed: AssistantMessage) => void
		},
	) => {
		const output = createAssistantMessageEventStream()
		void (async () => {
			let started = false
			let terminal = false
			let silent = false
			let model = first
			try {
				for (let attempt = 1; ; attempt++) {
					let streamed = false
					let next: M | undefined
					let retry: { readonly failed: AssistantMessage; readonly delay: number } | undefined
					for await (const event of start(model)) {
						if (event.type === "start") {
							if (!started) {
								started = true
								output.push(event)
							}
							continue
						}
						if (event.type === "error") {
							const available = streamed || isUnsent(event.error) ? undefined : backup?.after(model)
							const delay = streamed
								? undefined
								: modelRetryDelayMs(
										event.error,
										attempt,
										available === undefined
											? policy
											: {
													...policy,
													maxRetries: Math.min(policy.maxRetries, RETRIES_BEFORE_BACKUP),
													maxRetryAfterMs: Math.min(
														policy.maxRetryAfterMs,
														MAX_WAIT_BEFORE_BACKUP_MS,
													),
												},
										answered,
										!silent && available === undefined,
									)
							if (delay !== undefined) {
								silent ||= isRepeatableSilence(event.error)
								retry = { failed: event.error, delay }
								continue
							}
							if (
								available !== undefined &&
								(isProviderOutage(event.error) ||
									isRepeatableSilence(event.error) ||
									isModelMissing(event.error))
							) {
								backup?.moved(model, available, event.error)
								next = available
								continue
							}
							if (attempt > 1 && event.reason === "error") {
								countAttempts(event.error, attempt)
							}
							terminal = true
						} else if (event.type === "done") {
							answered = true
							terminal = true
						} else {
							streamed = true
						}
						output.push(event)
					}
					if (next !== undefined) {
						model = next
						attempt = 0
						continue
					}
					if (retry === undefined) {
						if (!terminal) {
							terminal = true
							output.push(
								streamErrorEvent(
									model,
									new Error("The model stream ended without a terminal event."),
								),
							)
						}
						return
					}
					const failure = providerFailureOf(retry.failed)
					logWarning("pi model request retry", {
						session_id: sessionId,
						provider: model.provider,
						model: model.id,
						error_type: failure.error_type,
						status: providerFailureStatus(retry.failed),
						attempt,
						delay_ms: retry.delay,
					})
					if (!(await pause(retry.delay, signal))) {
						const { errorMessage: _errorMessage, ...failed } = retry.failed
						terminal = true
						output.push({
							type: "error",
							reason: "aborted",
							error: { ...failed, stopReason: "aborted" },
						})
						return
					}
				}
			} catch (error) {
				if (!terminal) {
					terminal = true
					output.push(streamErrorEvent(model, error))
				}
			} finally {
				output.end()
			}
		})()
		return output
	}
	const retried: MutableModels = {
		...models,
		streamSimple: (model, context, options) =>
			retrying<Model<Api>>(
				backups?.current(model) ?? model,
				options?.signal,
				(target) => models.streamSimple(target, context, options),
				backups,
			),
		stream: (model, context, options) =>
			retrying(model, options?.signal, (target) => models.stream(target, context, options)),
		completeSimple: (model, context, options) =>
			retried.streamSimple(model, context, options).result(),
		complete: (model, context, options) => retried.stream(model, context, options).result(),
	}
	return retried
}
