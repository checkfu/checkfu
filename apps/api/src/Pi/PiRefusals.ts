import { SessionSystemContext } from "./PiDocRegistry.ts"
import type { TurnFailed } from "@checkfu/domain/Session/Harness.external"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import {
	DEFAULT_REFUSAL_TEXT,
	isRefusalAssistantMessage,
	isWireFormatRefusalStopReason,
	normalizeRefusalAssistantMessage as normalizeWireRefusalAssistantMessage,
} from "@checkfu/pi-providers/refusals"
import type { Api, AssistantMessage } from "@earendil-works/pi-ai"
import { GenerationTask, createRegistry, defineExtension, hook } from "@earendil-works/pi-durable"

import type { HarnessTurnOutcome } from "../Harness/TurnContract.ts"
import { resultBoundsExtension } from "./PiResultBounds.ts"
import { rejectionProvenanceExtension } from "./PiRejection.ts"

export { DEFAULT_REFUSAL_TEXT, isRefusalAssistantMessage }

export const PROVIDER_FAILURE_MESSAGE = "The model provider returned an error."

const ABORTED_ERROR: TurnFailed = {
	_tag: "TurnFailed",
	error_type: "model_request_aborted",
	message: "Model request was aborted.",
	terminal: false,
}

export const isProviderRefusalStopReason = (
	api: Api,
	_provider: string,
	rawStopReason: string | undefined,
): boolean => isWireFormatRefusalStopReason(api, rawStopReason)

const logRefusalFallback = (message: AssistantMessage): void => {
	const detail = message.errorMessage?.trim()
	if (detail !== undefined && detail.length > 0 && detail !== DEFAULT_REFUSAL_TEXT) {
		console.warn("pi refusal fallback", {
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

export const normalizeRefusalAssistantMessage = (message: AssistantMessage): AssistantMessage =>
	normalizeWireRefusalAssistantMessage(message, logRefusalFallback)

export const createCheckfuRegistry = () => {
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
	registry.install(
		defineExtension({
			name: "checkfu-session-system-context",
			hooks: [
				hook(GenerationTask, {
					async beforeRequest(request, api, context) {
						const stored = await api.snapshot(SessionSystemContext, context)
						if (stored === undefined || stored.text.length === 0) {
							return undefined
						}
						const messages = [...request.messages]
						const lastUser = messages.findLastIndex((message) => message.role === "user")
						messages.splice(lastUser < 0 ? messages.length : lastUser, 0, {
							role: "system",
							content: stored.text,
							timestamp: stored.updated_at,
						})
						return { messages }
					},
				}),
			],
		}),
	)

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
						const normalized = normalizeRefusalAssistantMessage(message)
						message.content = normalized.content
						message.stopReason = normalized.stopReason
						delete message.errorMessage
					},
				}),
			],
		}),
	)
	return registry
}

export const hasAssistantReply = (message: AssistantMessage): boolean =>
	message.stopReason !== "error" &&
	message.stopReason !== "aborted" &&
	(message.content.some((block) => block.type === "text" && block.text.length > 0) ||
		isRefusalAssistantMessage(message))

interface BoundedParts {
	readonly parts: Array<string>
	size: number
}

const appendBounded = (target: BoundedParts, part: string, limit: number, separator = ""): void => {
	if (part.length === 0 || target.size >= limit) {
		return
	}
	if (separator !== "" && target.size !== 0) {
		target.parts.push(separator)
		target.size += separator.length
	}
	const prefix = part.slice(0, limit - target.size)
	target.parts.push(prefix)
	target.size += prefix.length
}

export const mapAssistantMessageToOutcome = (
	message: AssistantMessage,
	modelUsage: ModelUsage,
): Exclude<HarnessTurnOutcome, { readonly ok: "paused" }> => {
	if (message.stopReason === "error") {
		return {
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "model_request_failed_error",
				model_usage: modelUsage,
				message: PROVIDER_FAILURE_MESSAGE,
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
		if (block.type === "thinking") {
			appendBounded(thinkingParts, block.thinking, MAX_THINKING_TEXT_LENGTH + 1, "\n")
		} else if (block.type === "text") {
			appendBounded(textParts, block.text, MAX_MESSAGE_TEXT_LENGTH + 1)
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

export const mapUnansweredToError = (reason: string | undefined): TurnFailed => {
	if (reason === "no_model") {
		return {
			_tag: "TurnFailed",
			error_type: "unknown_model_error",
			message: "The agent's model is not available.",
			terminal: true,
		}
	}
	return {
		_tag: "TurnFailed",
		error_type: "model_request_failed_error",
		message: PROVIDER_FAILURE_MESSAGE,
		terminal: false,
	}
}
