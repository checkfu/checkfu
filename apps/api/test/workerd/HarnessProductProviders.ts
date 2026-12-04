import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { productPrompt } from "./HarnessProductJourney.ts"
import {
	productCustomAnswer,
	productModelAnswer,
	productOpenAIAnswer,
	productVendorAnswer,
	readVendorRequest,
} from "./HarnessProductMessages.ts"

type OpenAIResponse = Parameters<typeof startFakeOpenAIResponsesServer>[0]
type ProductOpenAIOverride = (
	request: Parameters<OpenAIResponse>[0],
) => Awaited<ReturnType<OpenAIResponse>> | undefined

export const startProductProviders = async (override?: ProductOpenAIOverride) => {
	let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>> | undefined
	let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>> | undefined
	const openAI = await startFakeOpenAIResponsesServer(
		(request) =>
			override?.(request) ??
			productOpenAIAnswer(request) ?? {
				kind: "http_error",
				status: 400,
				message: "Unknown scripted request.",
			},
	)
	try {
		provider = await startScriptedMessagesServer(({ body, model, path }) => {
			if (path?.endsWith("/chat/completions")) {
				const request = readVendorRequest(body)
				return request !== undefined &&
					productPrompt((prompt) => request.prompt.task === prompt) !== undefined
					? productVendorAnswer(request)
					: { text: "Checkfu vendor harness fixture." }
			}
			const prompt = productPrompt((text) => body.includes(text))
			return prompt === undefined
				? { text: "Unknown scripted request." }
				: productModelAnswer(body, model === "claude-sonnet-4-6", prompt)
		})
		custom = await startScriptedCustomHarnessServer((request) =>
			productPrompt((prompt) => request.input === prompt) === undefined
				? undefined
				: productCustomAnswer(request),
		)
		return { openAI, provider, custom }
	} catch (error) {
		await Promise.all([openAI.close(), provider?.close(), custom?.close()])
		throw error
	}
}
