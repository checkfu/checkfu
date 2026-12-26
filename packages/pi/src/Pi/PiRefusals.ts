import type { TurnFailed } from "../Protocol/TurnStops.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../Protocol/SessionFields.ts"
import type { ModelUsage } from "../Protocol/SessionFields.ts"
import { truncateText } from "../Protocol/TextBounds.ts"
import { MAX_THINKING_TEXT_LENGTH } from "../Protocol/ProtocolSchemas.ts"
import {
	DEFAULT_REFUSAL_TEXT,
	isRefusalAssistantMessage,
	normalizeRefusalAssistantMessage as normalizeWireRefusalAssistantMessage,
} from "../Providers/Refusals.ts"
import {
	PROVIDER_FAILURE_MESSAGE,
	isBrokenOff,
	isModelUnavailable,
	providerFailureOf,
	providerFailureStatus,
	settleProviderFailure,
} from "../Providers/ProviderFailures.ts"
import type { ProviderFailure } from "../Providers/ProviderFailures.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow"
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry"
import { GenerationTask, createRegistry, defineExtension, hook } from "@earendil-works/pi-durable"

import type { HarnessTurnOutcome } from "../Harness/TurnContract.ts"
import { boundedCompactionExtension, compactionShortCircuitFor } from "./Compaction.ts"
import { storedSummaryFailure, summaryFailureText } from "./SummaryFailure.ts"
import { resultBoundsExtension } from "./PiResultBounds.ts"
import { rejectionProvenanceExtension } from "./PiRejection.ts"
import { promptCacheExtension } from "./PromptCache.ts"
import { runningTurnExtension } from "./RunningTurn.ts"
import { outputSchemaExtension } from "./PiOutputSchema.ts"
import { runValidationExtension } from "./RunValidation.ts"
import { logWarning } from "../Log.ts"

const ABORTED_ERROR: TurnFailed = {
	_tag: "TurnFailed",
	error_type: "model_request_aborted",
	message: "Model request was aborted.",
	terminal: false,
}

const logRefusalFallback = (message: AssistantMessage, sessionId?: string): void => {
	const detail = message.errorMessage?.trim()
	if (detail !== undefined && detail.length > 0 && detail !== DEFAULT_REFUSAL_TEXT) {
		logWarning("pi refusal fallback", {
			...(sessionId === undefined ? {} : { session_id: sessionId }),
			provider: message.provider,
			model: message.model,
			rawStopReason: message.rawStopReason,
		})
	}
}

const refusalFallbackText = (message: AssistantMessage): string => {
	logRefusalFallback(message)
	return DEFAULT_REFUSAL_TEXT
}

/** Creates the standard Pi Durable extension registry with bounds, compaction, caching, refusal, and validation hooks. */
export const createCheckfuRegistry = (sessionId?: string) => {
	const registry = createRegistry()
	registry.install(
		resultBoundsExtension(() =>
			registry
				.snapshot()
				.tools()
				.map(({ tool }) => tool),
		),
	)
	registry.install(rejectionProvenanceExtension)
	registry.install(promptCacheExtension())
	registry.install(runningTurnExtension)
	registry.install(boundedCompactionExtension(compactionShortCircuitFor(registry)))

	registry.install(
		defineExtension({
			name: "checkfu-refusal-normalization",
			hooks: [
				hook(GenerationTask, {
					afterResponse(message) {
						if (!isRefusalAssistantMessage(message)) {
							return
						}
						if (message.stopReason !== "error" && message.stopReason !== "stop") {
							return
						}
						const normalized = normalizeWireRefusalAssistantMessage(message, (refused) =>
							logRefusalFallback(refused, sessionId),
						)
						message.content = normalized.content
						message.stopReason = normalized.stopReason
						delete message.errorMessage
					},
				}),
			],
		}),
	)
	registry.install(runValidationExtension())
	registry.install(outputSchemaExtension())
	registry.install(
		defineExtension({
			name: "checkfu-provider-failures",
			hooks: [
				hook(GenerationTask, {
					afterResponse(message) {
						if (message.stopReason === "error" && !isContextOverflow(message)) {
							settleProviderFailure(message)
						}
					},
				}),
			],
		}),
	)
	return registry
}

/** Returns true when an assistant message contains non-empty text or a normalized refusal without error/abort. */
export const hasAssistantReply = (message: AssistantMessage): boolean =>
	message.stopReason !== "error" &&
	message.stopReason !== "aborted" &&
	(message.content.some((block) => block.type === "text" && block.text.length > 0) ||
		isRefusalAssistantMessage(message))

interface BoundedParts {
	readonly parts: Array<string>
	size: number
}

const appendBounded = (target: BoundedParts, part: string, limit: number): void => {
	if (part.length === 0 || target.size >= limit) {
		return
	}
	const prefix = part.slice(0, limit - target.size)
	target.parts.push(prefix)
	target.size += prefix.length
}

/** Translates a completed Pi `AssistantMessage` and usage into a bounded `HarnessTurnOutcome`. */
export const mapAssistantMessageToOutcome = (
	message: AssistantMessage,
	modelUsage: ModelUsage,
	thinkingMessages?: ReadonlyArray<AssistantMessage>,
): Exclude<HarnessTurnOutcome, { readonly ok: "paused" }> => {
	if (message.stopReason === "error") {
		const failure = providerFailureOf(message)
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: failure.error_type,
				model_usage: modelUsage,
				message: failure.message,
				terminal: false,
			},
		}
	}
	if (message.stopReason === "aborted") {
		return { ok: false, error: { ...ABORTED_ERROR, model_usage: modelUsage } }
	}

	const refusal = isRefusalAssistantMessage(message)
	const textParts: BoundedParts = { parts: [], size: 0 }
	const thinkingParts: BoundedParts = { parts: [], size: 0 }
	// Keep one extra code unit so the shared bound handles overflow and surrogate pairs.
	for (const block of message.content) {
		if (block.type === "text") {
			appendBounded(textParts, block.text, MAX_MESSAGE_TEXT_LENGTH + 1)
		}
	}
	const sources = refusal ? [message] : (thinkingMessages ?? [message])
	for (const source of sources) {
		if (source.stopReason === "error" || source.stopReason === "aborted") {
			continue
		}
		let firstInMessage = true
		for (const block of source.content) {
			if (block.type === "thinking" && block.thinking.length > 0) {
				if (thinkingParts.size > 0) {
					appendBounded(thinkingParts, firstInMessage ? "\n\n" : "\n", MAX_THINKING_TEXT_LENGTH + 1)
				}
				appendBounded(thinkingParts, block.thinking, MAX_THINKING_TEXT_LENGTH + 1)
				firstInMessage = false
			}
		}
	}

	const text =
		textParts.size > 0
			? truncateText(textParts.parts.join(""), MAX_MESSAGE_TEXT_LENGTH)
			: refusal
				? refusalFallbackText(message)
				: ""

	if (text.length === 0) {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "empty_model_reply",
				model_usage: modelUsage,
				message: "Model provider returned an empty reply.",
				terminal: false,
			},
		}
	}

	const thinking =
		thinkingParts.size > 0
			? truncateText(thinkingParts.parts.join(""), MAX_THINKING_TEXT_LENGTH)
			: null
	const stopReason = { type: refusal ? "refusal" : "end_turn" } as const
	const truncated = textParts.size > MAX_MESSAGE_TEXT_LENGTH || message.stopReason === "length"
	const textBlockLengths: Array<number> = []
	let remaining = text.length
	for (const part of textParts.parts) {
		if (remaining === 0) {
			break
		}
		const length = Math.min(remaining, part.length)
		textBlockLengths.push(length)
		remaining -= length
	}

	return {
		ok: true,
		reply: {
			thinking,
			text,
			...modelUsage,
			stop_reason: stopReason,
			...(truncated ? { truncated: true as const } : {}),
			...(textBlockLengths.length > 1 ? { text_block_lengths: textBlockLengths } : {}),
		},
	}
}

/** Whose key the request used, and what its owner can do about the refusal. */
const keyStep = (
	failure: ProviderFailure,
	status: number | undefined,
	savedCredential: string | null | undefined,
): string | undefined => {
	if (savedCredential === undefined) {
		return undefined
	}
	const replace = `on the Models page of the Dashboard, with "checkfu provider-credentials update" or with POST /v1/provider_credentials/${savedCredential}`
	if (failure.error_type === "billing_error") {
		return savedCredential === null
			? "The request used the deployment's own key for this provider: the deployment's operator has to add credit or raise the limit of its account at the provider."
			: `The request used the saved provider credential ${savedCredential}: its account at the provider needs credit or a higher limit.`
	}
	// A provider also answers 403 to a valid key: for a region, a permission or the key's own limit.
	if (status === 403) {
		return savedCredential === null
			? "The request used the deployment's own key or settings for this provider. The deployment's operator has to check at the provider what that key may do, and replace it if it is not valid."
			: `The request used the saved provider credential ${savedCredential}. Check at the provider what its key may do; if the key is not valid, replace it ${replace}.`
	}
	return savedCredential === null
		? "The request used the deployment's own key or settings for this provider, which the deployment's operator has to replace."
		: `The request used the saved provider credential ${savedCredential}; replace its key ${replace}.`
}

/** The provider may answer the same request later. */
const isPassing = (failed: AssistantMessage, failure: ProviderFailure): boolean =>
	failure.error_type === "model_rate_limited_error" ||
	failure.error_type === "model_overloaded_error" ||
	(failure.error_type === "model_request_failed_error" &&
		failure.retryable &&
		(providerFailureStatus(failed) !== undefined || isRetryableAssistantError(failed)))

const SWITCH_MODEL = "POST /v1/sessions/{session_id}/runtime"

/** What the person can do about a failed model request, where the provider's own text does not say it. */
const nextStep = (
	failed: AssistantMessage,
	failure: ProviderFailure,
	toolsRan: boolean,
	savedCredential: ((provider: string) => string | null | undefined) | undefined,
): string | undefined => {
	const status = providerFailureStatus(failed)
	// A billing error without a status can be a spend limit of Checkfu itself.
	if (
		failure.error_type === "model_authentication_error" ||
		(failure.error_type === "billing_error" && status !== undefined)
	) {
		const step = keyStep(failure, status, savedCredential?.(failed.provider))
		return step === undefined || toolsRan || failure.error_type !== "billing_error"
			? step
			: `${step} Then send the message again.`
	}
	if (failure.error_type === "prompt_too_long") {
		return toolsRan
			? `Ask for a smaller part of the work, so that its tool results fit, or switch this session to a model with a larger context window with ${SWITCH_MODEL}.`
			: `Send a shorter message. If a short one does not fit either, the agent's instructions and tools are too large for this model: switch this session to a model with a larger context window with ${SWITCH_MODEL}, or shorten them or choose a larger model on the agent, and start a new session.`
	}
	if (isModelUnavailable(failed)) {
		return `If the provider does not offer "${failed.model}" to this key, choose another model on the agent, and switch this session with ${SWITCH_MODEL}.`
	}
	if (toolsRan) {
		return undefined
	}
	if (isBrokenOff(failed)) {
		return "Send the message again."
	}
	return isPassing(failed, failure) ? "Wait a while, then send the message again." : undefined
}

/** Repeating the message could repeat this work, so the person has to know that the model does not see it. */
const TOOLS_RAN =
	"What this turn's tools did is not undone, but the model no longer sees this turn: say in the next message what is already done."

const withSentence = (text: string, sentence: string | undefined): string =>
	sentence === undefined ? text : `${text}${/[.!?]$/.test(text) ? "" : "."} ${sentence}`

const unansweredFailure = (failed: AssistantMessage): ProviderFailure => {
	const failure = providerFailureOf(failed)
	return failure.error_type === "model_request_failed_error" && isContextOverflow(failed)
		? { ...failure, error_type: "prompt_too_long" }
		: failure
}

/** Maps an unanswered Pi turn reason and optional failed assistant message into a `TurnFailed` error. `toolsRan`: the turn called tools before it failed; `detail`: Pi's own text, which names a failed summary. */
export const mapUnansweredToError = (
	reason: string | undefined,
	failed?: AssistantMessage,
	toolsRan = false,
	savedCredential?: (provider: string) => string | null | undefined,
	detail?: string,
): TurnFailed => {
	if (reason === "no_model") {
		return {
			_tag: "TurnFailed",
			error_type: "unknown_model_error",
			message: "The agent's model is not available.",
			terminal: true,
		}
	}
	if (reason !== "model_error" || failed === undefined) {
		const summary = reason === "model_error" ? storedSummaryFailure(detail) : undefined
		return {
			_tag: "TurnFailed",
			error_type: "model_request_failed_error",
			message:
				summary === undefined
					? PROVIDER_FAILURE_MESSAGE
					: withSentence(summaryFailureText(summary, "turn"), toolsRan ? TOOLS_RAN : undefined),
			terminal: false,
		}
	}
	const failure = unansweredFailure(failed)
	const step = nextStep(failed, failure, toolsRan, savedCredential)
	return {
		_tag: "TurnFailed",
		error_type: failure.error_type,
		message: withSentence(withSentence(failure.message, step), toolsRan ? TOOLS_RAN : undefined),
		terminal: false,
	}
}
