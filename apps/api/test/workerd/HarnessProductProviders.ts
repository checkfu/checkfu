import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { productPrompt } from "./HarnessProductJourney.ts"
import {
	latestAnthropicPrompt,
	productCustomAnswer,
	productModelAnswer,
	productOpenAIAnswer,
	productVendorAnswer,
	readVendorRequest,
} from "./HarnessProductMessages.ts"

export const startProductProviders = async (
	workflowReply?: (prompt: string) => string | undefined,
) => {
	let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>> | undefined
	let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>> | undefined
	const unexpected: Array<string> = []
	const unknown = (request: unknown) => {
		unexpected.push(JSON.stringify(request).slice(0, 2000))
		return "Unknown scripted request."
	}
	const openAI = await startFakeOpenAIResponsesServer((request) => {
		const reply = workflowReply?.(request.lastUserText)
		if (reply !== undefined) {
			return { kind: "reply", text: reply }
		}
		return (
			productOpenAIAnswer(request) ?? {
				kind: "http_error",
				status: 400,
				message: unknown(request.body),
			}
		)
	})
	try {
		provider = await startScriptedMessagesServer(({ body, model, path }) => {
			const reply = workflowReply?.(body)
			if (reply !== undefined) {
				return { text: reply }
			}
			if (path?.endsWith("/chat/completions")) {
				const request = readVendorRequest(body)
				return request !== undefined &&
					productPrompt((prompt) => request.prompt.task === prompt) !== undefined
					? productVendorAnswer(request)
					: { text: request === undefined ? "Checkfu vendor harness fixture." : unknown(request) }
			}
			const prompt = latestAnthropicPrompt(body) ?? productPrompt((text) => body.includes(text))
			return prompt === undefined
				? { text: unknown(body) }
				: productModelAnswer(body, model === "claude-sonnet-4-6", prompt)
		})
		custom = await startScriptedCustomHarnessServer((request) => {
			const reply = workflowReply?.(request.input)
			if (reply !== undefined) {
				return { version: 1, type: "reply", text: reply }
			}
			return productPrompt((prompt) => request.input === prompt) === undefined
				? { version: 1, type: "reply", text: unknown(request) }
				: productCustomAnswer(request)
		})
		return { openAI, provider, custom, unexpected }
	} catch (error) {
		await Promise.all([openAI.close(), provider?.close(), custom?.close()])
		throw error
	}
}
