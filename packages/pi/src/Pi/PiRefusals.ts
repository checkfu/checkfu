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
	providerFailureOf,
	settleProviderFailure,
} from "../Providers/ProviderFailures.ts"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow"
import { GenerationTask, createRegistry, defineExtension, hook } from "@earendil-works/pi-durable"

import type { HarnessTurnOutcome } from "../Harness/TurnContract.ts"
import {
	bindCompactionShortCircuit,
	boundedCompactionExtension,
	createCompactionShortCircuit,
} from "./Compaction.ts"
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
	const shortCircuit = createCompactionShortCircuit()
	const registry = createRegistry()
	bindCompactionShortCircuit(registry, shortCircuit)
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
	registry.install(boundedCompactionExtension(shortCircuit))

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

const withKeyOrigin = (message: string, savedCredential: string | null | undefined): string => {
	if (savedCredential === undefined) {
		return message
	}
	const origin =
		savedCredential === null
			? "The request used the deployment's own key or settings for this provider, which the deployment's operator has to replace."
			: `The request used the saved provider credential ${savedCredential}; replace its key with "checkfu provider-credentials update" or POST /v1/provider_credentials/${savedCredential}.`
	return `${message}${/[.!?]$/.test(message) ? "" : "."} ${origin}`
}

/** Maps an unanswered Pi turn reason and optional failed assistant message into a `TurnFailed` error. */
export const mapUnansweredToError = (
	reason: string | undefined,
	failed?: AssistantMessage,
	savedCredential?: (provider: string) => string | null | undefined,
): TurnFailed => {
	if (reason === "no_model") {
		return {
			_tag: "TurnFailed",
			error_type: "unknown_model_error",
			message: "The agent's model is not available.",
			terminal: true,
		}
	}
	const failure =
		reason === "model_error" && failed !== undefined ? providerFailureOf(failed) : undefined
	return {
		_tag: "TurnFailed",
		error_type: failure?.error_type ?? "model_request_failed_error",
		message:
			failure?.error_type === "model_authentication_error" && failed !== undefined
				? withKeyOrigin(failure.message, savedCredential?.(failed.provider))
				: (failure?.message ?? PROVIDER_FAILURE_MESSAGE),
		terminal: false,
	}
}
