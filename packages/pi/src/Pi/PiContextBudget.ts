import type { Api, Model, StreamOptions } from "@earendil-works/pi-ai"
import type { Models } from "@earendil-works/pi-ai/models"
import { MAX_MODEL_OUTPUT_TOKENS } from "../Protocol/Limits.ts"
import { PROMPT_CACHE_RETENTION } from "./PromptCache.ts"

/** Minimum model context window in tokens required for default compaction support. */
export const PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW = 65_536

/** Default upper bound on model output tokens requested per generation call. */
const PI_DEFAULT_MAX_OUTPUT_TOKENS = MAX_MODEL_OUTPUT_TOKENS

/** Default Pi harness compaction, stream caching, and retry settings. */
export const PI_HARNESS_SETTINGS = {
	compaction: {
		backgroundTokens: 0,
	},
	stream: { maxRetries: 0, cacheRetention: PROMPT_CACHE_RETENTION },
	retry: { enabled: false, maxRetries: 0 },
} as const

const capped = <TApi extends Api>(model: Model<TApi>): Model<TApi> =>
	model.maxTokens <= PI_DEFAULT_MAX_OUTPUT_TOKENS
		? model
		: { ...model, maxTokens: PI_DEFAULT_MAX_OUTPUT_TOKENS }

/** A request moved to a backup model keeps the first model's limit, which the backup may refuse. */
const withinModelMaximum = <O extends { readonly maxTokens?: number | undefined }>(
	model: Model<Api>,
	options: O | undefined,
): O | undefined =>
	options?.maxTokens !== undefined && model.maxTokens > 0 && options.maxTokens > model.maxTokens
		? { ...options, maxTokens: model.maxTokens }
		: options

/** The dispatch cap is only a spend bound when the adapter sends it. */
export const sessionOutputReservation = (
	model: Model<Api>,
	options: StreamOptions | undefined,
	simple: boolean,
	openAIUsesApiKey: boolean,
) => {
	const requested = withinModelMaximum(model, options)?.maxTokens
	const ceiling = capped(model).maxTokens
	const limit = requested ?? ceiling
	const compat = model.compat
	if (model.api === "anthropic-messages") {
		// Non-adaptive thinking can add a budget to the caller's explicit limit.
		const adaptive = compat && "forceAdaptiveThinking" in compat && compat.forceAdaptiveThinking
		return simple && options && "reasoning" in options && options.reasoning && !adaptive
			? ceiling
			: limit
	}
	if ((!simple && requested === undefined) || !limit) {
		return model.maxTokens
	}
	if (model.api === "openai-responses") {
		const apiKey = options?.apiKey ?? options?.env?.["OPENAI_API_KEY"]
		const direct = model.provider === "openai" && model.baseUrl === "https://api.openai.com/v1"
		if (
			(compat && "supportsMaxOutputTokens" in compat && compat.supportsMaxOutputTokens === false) ||
			(direct && !(apiKey?.startsWith("sk-") ?? openAIUsesApiKey))
		) {
			return model.maxTokens
		}
		// pi-ai floors max_output_tokens at 16 on the Responses wire.
		return Math.max(16, limit)
	}
	return model.api === "openai-completions" ? limit : model.maxTokens
}

/**
 * pi-ai reserves `model.maxTokens` for every request; Pi asks for at most the default output cap,
 * and never for more than the model can write.
 */
export const capOutputTokens = <M extends Models>(models: M): M => {
	const bounded: M = {
		...models,
		stream: (model, context, options) =>
			models.stream(capped(model), context, withinModelMaximum(model, options)),
		streamSimple: (model, context, options) =>
			models.streamSimple(capped(model), context, withinModelMaximum(model, options)),
		complete: (model, context, options) => bounded.stream(model, context, options).result(),
		completeSimple: (model, context, options) =>
			bounded.streamSimple(model, context, options).result(),
	}
	return bounded
}
