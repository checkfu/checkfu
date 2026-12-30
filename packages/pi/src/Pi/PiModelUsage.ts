import { capOutputTokens, sessionOutputReservation } from "./PiContextBudget.ts"
import type { PiSessionProviders } from "./Providers.ts"
import { usesManagedTransport } from "../Providers/ProviderRegistry.ts"
import { findProvider } from "../Providers/Providers.ts"
import { compactionRequest } from "./CompactionRequest.ts"
import { logWarning } from "../Log.ts"
import { emptyTokenCounts } from "../Protocol/Usage.ts"
import { readFailedResponse } from "../Providers/FailedResponse.ts"
import type { FailedResponse } from "../Providers/FailedResponse.ts"
import {
	retryAfterMs,
	withProviderFailure,
	withProviderStatus,
	withSpendCap,
} from "../Providers/ProviderFailures.ts"
import { observeProviderRequests } from "../Providers/Runtime.ts"
import type { ModelPriceEvidence, ProviderRequestObserver } from "../Providers/Runtime.ts"
import { MAX_QUERY_INTEGER } from "../Protocol/Limits.ts"
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	StreamOptions,
	Context,
	Model,
} from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import {
	ModelTurnEnded,
	isModelSpendRefused,
	isModelTurnEnded,
	isModelUsageUnreachable,
} from "./ModelUsageCalls.ts"
import * as Predicate from "effect/Predicate"
import {
	openRouterReplyCost,
	possibleRequestCost,
	requestCost,
	snapshotRequestPricing,
} from "./PiRequestPricing.ts"
import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import { CONTEXT_CHANGE_REQUEST_PREFIX } from "../Protocol/UsageRpc.ts"
import { estimateContextTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate"
import { cancelledRequest, unknownRequest } from "../Harness/ProviderUsageReceipts.ts"
import type { ProviderUsageRecorder } from "../Harness/ProviderUsageReceipts.ts"

const MODEL_SPEND_REFUSAL_MESSAGE =
	"Checkfu blocked this model request under the Session spend limit."
const SESSION_UNREACHABLE_MESSAGE =
	"The session could not be reached, so the model request was not sent."
const TURN_ENDED_MESSAGE = new ModelTurnEnded().message

// Match the adapters' usage events before the SDK combines the fee and upstream charges.
const openRouterUsage = (api: Api, event: unknown) => {
	if (!Predicate.isObject(event)) {
		return undefined
	}
	if (api === "anthropic-messages") {
		return event["type"] === "message_delta" ? event["usage"] : undefined
	}
	if (api !== "openai-completions") {
		return undefined
	}
	const first: unknown = Array.isArray(event["choices"]) ? event["choices"][0] : undefined
	return event["usage"] ?? (Predicate.isObject(first) ? first["usage"] : undefined)
}

const countsOf = (message: AssistantMessage | null) => {
	if (message === null) {
		return { usage_known: false, ...emptyTokenCounts }
	}
	const usage = message.usage
	const values = [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.cacheWrite1h ?? 0,
	]
	if (
		!values.every(
			(value) => Number.isSafeInteger(value) && value >= 0 && value <= MAX_QUERY_INTEGER,
		) ||
		(usage.cacheWrite1h ?? 0) > usage.cacheWrite ||
		values.every((value) => value === 0)
	) {
		return { usage_known: false, ...emptyTokenCounts }
	}
	return {
		usage_known: true,
		input_tokens: usage.input,
		output_tokens: usage.output,
		cache_read_input_tokens: usage.cacheRead,
		cache_creation_input_tokens: usage.cacheWrite,
		cache_creation_5m_input_tokens: usage.cacheWrite - (usage.cacheWrite1h ?? 0),
		cache_creation_1h_input_tokens: usage.cacheWrite1h ?? 0,
	}
}

/**
 * Statuses of a gateway behind which the model may have answered: it stopped waiting (504, 522, 524), or it cannot say
 * what the origin did (520, 527). A 521, 523, 525, 526 or 530 says that no connection to the origin was made.
 */
const MAY_HIDE_AN_ANSWER: ReadonlySet<number> = new Set([504, 520, 522, 524, 527])

/** Whether a provider answered a request with an error status, for which it charges nothing. */
export const isRefusedUncharged = (status: number): boolean =>
	status >= 400 && !MAY_HIDE_AN_ANSWER.has(status)

const failed = (
	model: Model<Api>,
	errorMessage = "Model usage could not be recorded. The request was stopped.",
): AssistantMessage => ({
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
	errorMessage,
	timestamp: Date.now(),
})

const stopped = (message: AssistantMessage): AssistantMessageEvent => ({
	type: "error",
	reason: "aborted",
	error: { ...message, stopReason: "aborted", errorMessage: TURN_ENDED_MESSAGE },
})

/** Tests whether a request was not made because its turn was over. */
export const isTurnOverMessage = (message: AssistantMessage): boolean =>
	message.stopReason === "aborted" && message.errorMessage === TURN_ENDED_MESSAGE

const possibleCost = (
	api: Api,
	pricing: ModelPricingSnapshot,
	context: Context,
	maxOutputTokens: number,
): { readonly max_cost_micro_usd?: number } => {
	const input =
		estimateContextTokens(context.messages).tokens +
		estimateTextTokens(context.systemPrompt ?? "") +
		estimateTextTokens(JSON.stringify(context.tools ?? []))
	const cost = possibleRequestCost(pricing, input, maxOutputTokens, api)
	return cost === undefined ? {} : { max_cost_micro_usd: cost }
}

// A terminal event is released only after its receipt is durable. Tool loops
// cannot start another generation ahead of accounting for the previous one.
/** Decorates a `MutableModels` registry to admit, price, and settle every model call before releasing terminal events. */
export const recordModelRequests = (
	models: MutableModels,
	sessionId: string,
	turn: () => number,
	pricingFor: (model: Model<Api>) => ModelPriceEvidence,
	recorder: ProviderUsageRecorder,
	session?: Pick<PiSessionProviders, "openAIUsesApiKey">,
): MutableModels => {
	const dispatch = session === undefined ? models : capOutputTokens(models)
	const observe = <TApi extends Api, Options extends StreamOptions | undefined>(
		model: Model<TApi>,
		context: Context,
		options: Options,
		simple: boolean,
		start: (
			admitted: Model<TApi>,
			observed: Options & StreamOptions,
		) => AssistantMessageEventStream,
	) => {
		const signal = options?.signal
		const output = createAssistantMessageEventStream()
		const betweenTurns = compactionRequest in context && context[compactionRequest] === "idle"
		const request_id =
			(betweenTurns
				? CONTEXT_CHANGE_REQUEST_PREFIX
				: compactionRequest in context
					? "compact_"
					: "") + crypto.randomUUID()
		const admittedModel: Model<TApi> = {
			...model,
			cost: {
				...model.cost,
				...(model.cost.tiers === undefined
					? {}
					: { tiers: model.cost.tiers.map((tier) => ({ ...tier })) }),
			},
		}
		const pricing = snapshotRequestPricing(admittedModel, pricingFor(admittedModel))
		const session_id = sessionId
		const input = {
			session_id,
			request_id,
			// A forked conversation has a context before its first turn.
			turn: betweenTurns ? Math.max(1, turn()) : turn(),
			provider: model.provider,
			model: model.id,
			// Capture capacity with the request's rate snapshot. A later turn may use another fallback or catalog.
			pricing_json: JSON.stringify({
				...pricing,
				window_tokens: findProvider(model.provider) === undefined ? null : model.contextWindow,
			}),
			...possibleCost(
				admittedModel.api,
				pricing,
				context,
				session === undefined
					? (options?.maxTokens ?? model.maxTokens)
					: sessionOutputReservation(admittedModel, options, simple, () => {
							const apiKey = options?.apiKey ?? options?.env?.["OPENAI_API_KEY"]
							return (
								usesManagedTransport(models, admittedModel.provider) ||
								(apiKey?.startsWith("sk-") ?? session.openAIUsesApiKey === true)
							)
						}),
			),
		}
		const turnOver = () => signal?.aborted === true || (!betweenTurns && turn() !== input.turn)
		const ensureActive = () => {
			if (turnOver()) {
				throw new ModelTurnEnded()
			}
		}
		void (async () => {
			let admitted = false
			let settling = false
			let dispatched = false
			let accountingFailed = false
			let status: number | undefined
			let retryAfter: number | undefined
			// What the provider said to a send that it rejected, read from a clone while the SDK reads its own.
			let rejection: Promise<FailedResponse> | undefined
			let resendRefused = false
			let transport: Promise<void> = Promise.resolve()
			const costsNothing = () => !dispatched || (status !== undefined && isRefusedUncharged(status))
			const observe: ProviderRequestObserver = (send) => {
				const sent = transport.then(async () => {
					if (accountingFailed) {
						throw new Error("Model usage could not be recorded. The request was stopped.")
					}
					ensureActive()
					if (dispatched) {
						// The first send can already have incurred usage even without a response.
						resendRefused = true
						throw new Error("The model request has already been sent.")
					}
					try {
						await recorder.beforeDispatch?.(session_id, request_id)
					} catch {
						accountingFailed = true
						throw new Error("Model usage could not be recorded. The request was stopped.")
					}
					ensureActive()
					dispatched = true
					const response = await send()
					status = response.status
					retryAfter = retryAfterMs(response.headers, Date.now())
					if (response.status >= 400) {
						rejection = readFailedResponse(response.clone()).then((failure) => {
							logWarning("pi model response failed", {
								session_id,
								turn: input.turn,
								provider: model.provider,
								model: model.id,
								status: failure.status,
								...(failure.errorType === undefined
									? {}
									: { provider_error_type: failure.errorType }),
								message: failure.message,
								...(failure.requestId === undefined ? {} : { request_id: failure.requestId }),
							})
							return failure
						})
					}
					return response
				})
				transport = sent.then(
					() => undefined,
					() => undefined,
				)
				return sent
			}
			try {
				ensureActive()
				const capped = (await recorder.begin(input, signal)) === "capped"
				admitted = true
				ensureActive()
				const observed = observeProviderRequests(options, observe)
				let bill: ReturnType<typeof openRouterReplyCost> | undefined
				if (model.provider === "openrouter") {
					observed.onProviderStreamEvent = (data, eventModel) => {
						const usage = openRouterUsage(model.api, data)
						if (usage !== undefined && usage !== null) {
							const cost = openRouterReplyCost(usage)
							bill = cost.type === "provider_reported" ? cost : undefined
						}
						return options?.onProviderStreamEvent?.(data, eventModel)
					}
				}
				const source = start(admittedModel, observed)
				let terminal = false
				for await (const event of source) {
					if (event.type === "done" || event.type === "error") {
						await transport
						if (accountingFailed || !admitted) {
							throw new Error("Model usage admission or settlement failed.")
						}
						const message = event.type === "done" ? event.message : event.error
						if (event.type === "error" && status !== undefined && status >= 400) {
							const failure = await rejection
							// The SDK reports a refused second send as a connection error: the provider's answer
							// to the first send is the failure.
							if (resendRefused && failure !== undefined && failure.message.length > 0) {
								event.error.errorMessage = `${status} ${failure.message}`
							}
							withProviderStatus(event.error, status, retryAfter, failure?.errorType)
						}
						const counts = countsOf(message)
						const reported = message.usage.cost.totalFromProvider === true
						const usage = counts.usage_known || reported ? message.usage : null
						const receipt =
							event.type === "error" && !counts.usage_known && costsNothing()
								? cancelledRequest
								: {
										...counts,
										cost: reported && bill !== undefined ? bill : requestCost(pricing, usage),
									}
						if (event.type === "error" && capped) {
							withSpendCap(event.error, receipt.cost.type === "unknown")
						}
						settling = true
						await recorder.settle({ session_id, request_id, ...receipt })
						terminal = true
					}
					output.push(
						event.type === "error" && !dispatched && turnOver() ? stopped(event.error) : event,
					)
				}
				if (!terminal) {
					throw new Error("The model stream ended without a receipt.")
				}
				output.end()
			} catch (error) {
				// A transport loss may leave a pending receipt. Never overwrite an
				// attempted known settlement with fabricated zero usage or cost.
				if (admitted && !settling) {
					try {
						await recorder.settle({
							session_id,
							request_id,
							...(costsNothing() && !accountingFailed ? cancelledRequest : unknownRequest),
						})
					} catch {
						/* Keep the pending receipt visible. */
					}
				}
				const spendRefused = !admitted && isModelSpendRefused(error)
				if (!spendRefused && !dispatched && (isModelTurnEnded(error) || turnOver())) {
					output.push(stopped(failed(model)))
					output.end()
					return
				}
				const unreachable = !admitted && isModelUsageUnreachable(error)
				const message = failed(
					model,
					spendRefused
						? MODEL_SPEND_REFUSAL_MESSAGE
						: unreachable
							? SESSION_UNREACHABLE_MESSAGE
							: undefined,
				)
				if (spendRefused) {
					withProviderFailure(message, {
						error_type: "billing_error",
						retryable: false,
						message: MODEL_SPEND_REFUSAL_MESSAGE,
					})
				}
				if (unreachable) {
					withProviderFailure(message, {
						error_type: "harness_unavailable",
						retryable: true,
						message: SESSION_UNREACHABLE_MESSAGE,
					})
				}
				output.push({ type: "error", reason: "error", error: message })
				output.end()
			}
		})()
		return output
	}
	const recorded: MutableModels = {
		...models,
		streamSimple: (model, context, options) =>
			observe(model, context, options, true, (admitted, observed) =>
				dispatch.streamSimple(admitted, context, observed),
			),
		stream: (model, context, options) =>
			observe(model, context, options, false, (admitted, observed) =>
				dispatch.stream(admitted, context, observed),
			),
		completeSimple: (model, context, options) =>
			recorded.streamSimple(model, context, options).result(),
		complete: (model, context, options) => recorded.stream(model, context, options).result(),
	}
	return recorded
}
