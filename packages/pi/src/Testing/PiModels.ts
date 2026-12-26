import type {
	Api,
	AssistantMessage,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai"
import { createModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { allProviders } from "../Host/Providers.ts"
import { buildPiProvider, withDynamicModelLookup } from "../Providers/Runtime.ts"
import type { ProviderSpec } from "../Providers/Types.ts"
import { observedProviderFetch } from "../Providers/RequestObserver.ts"
import type { MutableModels } from "@earendil-works/pi-ai/models"

export const extractSystemText = (context: TranscriptContext): string =>
	context.messages
		.filter((msg) => msg.role === "system")
		.map((msg) => {
			const base = typeof msg.content === "string" ? msg.content : ""
			const sections =
				"sections" in msg && typeof msg.sections === "object" && msg.sections !== null
					? Object.values(msg.sections).join("\n")
					: ""
			return [base, sections].filter((s) => s.length > 0).join("\n")
		})
		.join("\n")

export const extractConversationMessageCount = (context: TranscriptContext): number =>
	context.messages.filter((msg) => msg.role === "user" || msg.role === "assistant").length

export const extractLastUserText = (context: TranscriptContext): string => {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const msg = context.messages[i]
		if (msg?.role === "user") {
			if (typeof msg.content === "string") {
				return msg.content
			}
			return msg.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		}
	}
	return ""
}

export const makeScriptedPiModels = (
	handler: (
		model: Model<Api>,
		context: TranscriptContext,
		signal?: AbortSignal,
		options?: Pick<SimpleStreamOptions, "maxTokens" | "reasoning">,
	) => Promise<AssistantMessage>,
	customProviders?: ReadonlyArray<ProviderSpec>,
) => {
	const models = createModels({
		authContext: {
			env: () => Promise.resolve("sk-scripted-test"),
			fileExists: () => Promise.resolve(false),
		},
	})

	const streamImpl = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => {
		const stream = createAssistantMessageEventStream()
		void handler(model, context, options?.signal, options)
			.then((message) => {
				stream.push({ type: "start", partial: message })
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					stream.push({ type: "error", reason: message.stopReason, error: message })
				} else {
					stream.push({
						type: "done",
						reason: message.stopReason === "length" ? "length" : "stop",
						message,
					})
				}
			})
			.catch((error: unknown) => {
				const errorMsg: AssistantMessage = {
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
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: 0,
				}
				stream.push({ type: "error", reason: "error", error: errorMsg })
			})
		return stream
	}

	const testAuth = {
		apiKey: {
			name: "Test API key",
			login: () => Promise.reject(new Error("unused")),
			resolve: () => Promise.resolve({ auth: { apiKey: "sk-test" }, source: "test" }),
		},
	}

	const scriptedStreams = { stream: streamImpl, streamSimple: streamImpl }
	for (const spec of allProviders(customProviders)) {
		models.setProvider(
			buildPiProvider(spec, { env: {} }, { streams: scriptedStreams, auth: testAuth }),
		)
	}
	return withDynamicModelLookup(models, {
		env: {},
		...(customProviders === undefined ? {} : { customProviders }),
	})
}

export const makeAssistantReply = (
	model: Model<Api>,
	thinking: string | null,
	text: string,
	inputTokens: number,
	outputTokens: number,
): AssistantMessage => ({
	role: "assistant",
	content: [
		...(thinking === null ? [] : [{ type: "thinking" as const, thinking }]),
		{ type: "text" as const, text },
	],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: inputTokens,
		output: outputTokens,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
})

/** Sends each request of `models` to a provider that answers with `statusOf`, and refuses it from 400 on. */
export const answeringWithStatus = (
	models: MutableModels,
	statusOf: (model: Model<Api>) => number,
): MutableModels => ({
	...models,
	streamSimple: (model, context, options) => {
		const output = createAssistantMessageEventStream()
		void (async () => {
			const status = statusOf(model)
			const send = observedProviderFetch(options, () =>
				Promise.resolve(Response.json({ error: { message: "Refused" } }, { status })),
			)
			await send("https://provider.test/v1/responses")
			if (status >= 400) {
				const error: AssistantMessage = {
					...makeAssistantReply(model, null, "", 0, 0),
					content: [],
					stopReason: "error",
					errorMessage: `${status} Refused`,
				}
				output.push({ type: "error", reason: "error", error })
				return
			}
			for await (const event of models.streamSimple(model, context, options)) {
				output.push(event)
			}
		})()
		return output
	},
})
