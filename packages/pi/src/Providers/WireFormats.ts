import type { ProviderStreams } from "@earendil-works/pi-ai"
import { hasApi } from "@earendil-works/pi-ai/models"
import { withoutFinishedThinking } from "./FinishedTurnThinking.ts"
import { orderedResponsesToolContent } from "./ResponsesToolContent.ts"
import type { WireFormat } from "./Types.ts"
import {
	runAnthropicMessagesRefusalGuard,
	runOpenAICompletionsRefusalGuard,
	runOpenAIResponsesRefusalGuard,
} from "./WireRefusalGuards.ts"
import { mismatchedApiStream, rejectedStream, validateModelEndpoint } from "./WireTransport.ts"
import type { WireFormatOptions } from "./WireTransport.ts"

export type { WireFormatOptions }

const loadAnthropicMessages = () => import("@earendil-works/pi-ai/api/anthropic-messages")
const loadOpenAIResponses = () => import("@earendil-works/pi-ai/api/openai-responses")
const loadOpenAICompletions = () => import("@earendil-works/pi-ai/api/openai-completions")

const createAnthropicMessagesWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "anthropic-messages")) {
			return mismatchedApiStream(model, "anthropic-messages")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const sent = withoutFinishedThinking(model, context, options?.onPayload)
		return runAnthropicMessagesRefusalGuard(model, options, wireOptions, async (overrides) => {
			const anthropicMessages = await loadAnthropicMessages()
			return anthropicMessages.stream(model, sent.context, {
				...options,
				...overrides,
				...(sent.onPayload === undefined ? {} : { onPayload: sent.onPayload }),
			})
		})
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "anthropic-messages")) {
			return mismatchedApiStream(model, "anthropic-messages")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const sent = withoutFinishedThinking(model, context, options?.onPayload)
		return runAnthropicMessagesRefusalGuard(model, options, wireOptions, async (overrides) => {
			const anthropicMessages = await loadAnthropicMessages()
			return anthropicMessages.streamSimple(model, sent.context, {
				...options,
				...overrides,
				...(sent.onPayload === undefined ? {} : { onPayload: sent.onPayload }),
			})
		})
	},
})

const createOpenAIResponsesWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "openai-responses")) {
			return mismatchedApiStream(model, "openai-responses")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const onPayload = orderedResponsesToolContent(context, options?.onPayload)
		return runOpenAIResponsesRefusalGuard(model, options, wireOptions, async (overrides) => {
			const openAIResponses = await loadOpenAIResponses()
			return openAIResponses.stream(model, context, {
				...options,
				...overrides,
				...(onPayload === undefined ? {} : { onPayload }),
			})
		})
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "openai-responses")) {
			return mismatchedApiStream(model, "openai-responses")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		const onPayload = orderedResponsesToolContent(context, options?.onPayload)
		return runOpenAIResponsesRefusalGuard(model, options, wireOptions, async (overrides) => {
			const openAIResponses = await loadOpenAIResponses()
			return openAIResponses.streamSimple(model, context, {
				...options,
				...overrides,
				...(onPayload === undefined ? {} : { onPayload }),
			})
		})
	},
})

const createOpenAICompletionsWire = (wireOptions?: WireFormatOptions): ProviderStreams => ({
	stream: (model, context, options) => {
		if (!hasApi(model, "openai-completions")) {
			return mismatchedApiStream(model, "openai-completions")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runOpenAICompletionsRefusalGuard(model, options, wireOptions, async (overrides) => {
			const openAICompletions = await loadOpenAICompletions()
			return openAICompletions.stream(model, context, { ...options, ...overrides })
		})
	},
	streamSimple: (model, context, options) => {
		if (!hasApi(model, "openai-completions")) {
			return mismatchedApiStream(model, "openai-completions")
		}
		const endpointError = validateModelEndpoint(model, wireOptions)
		if (endpointError !== null) {
			return rejectedStream(model, endpointError)
		}
		return runOpenAICompletionsRefusalGuard(model, options, wireOptions, async (overrides) => {
			const openAICompletions = await loadOpenAICompletions()
			return openAICompletions.streamSimple(model, context, { ...options, ...overrides })
		})
	},
})

export const createWireFormatStreams = (
	format: WireFormat,
	wireOptions?: WireFormatOptions,
): ProviderStreams => {
	switch (format) {
		case "anthropic-messages":
			return createAnthropicMessagesWire(wireOptions)
		case "openai-responses":
			return createOpenAIResponsesWire(wireOptions)
		case "openai-completions":
			return createOpenAICompletionsWire(wireOptions)
	}
}
