import { parseScriptedDirectives } from "@checkfu/pi/testing/pi"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"

// gpt-4o-mini catalog pricing in @checkfu/pi: $0.15 / 1M input tokens, $0.60 / 1M output tokens.
// Using output tokens = Math.round(costUsd / 0.0000006) makes settled spend match `[cost:N]` cleanly.
const GPT_4O_MINI_OUTPUT_USD_PER_TOKEN = 0.6 / 1_000_000

const waitWithAbort = (
	ms: number,
	waitAborted: Promise<void>,
	aborted: () => boolean,
): Promise<boolean> => {
	if (aborted()) {
		return Promise.resolve(false)
	}
	if (ms <= 0) {
		return Promise.resolve(true)
	}
	return new Promise((resolve) => {
		let settled = false
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true
				resolve(true)
			}
		}, ms)
		void waitAborted.then(() => {
			if (!settled) {
				settled = true
				clearTimeout(timer)
				resolve(false)
			}
		})
	})
}

/**
 * Drive `FakeOpenAIResponsesServer` from the prompt directives parsed by
 * `packages/pi/src/Testing/ScriptedModel.ts` (`[call:...]`, `[parallel:...]`, `[delay:N]`,
 * `[cost:N]`, `[reply:...]`).
 */
export const makeScriptedOpenAIHandler =
	() =>
	async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
		const directives = parseScriptedDirectives(request.lastUserText)

		if (directives.delayMs !== undefined) {
			const completed = await waitWithAbort(
				directives.delayMs,
				request.waitAborted,
				request.aborted,
			)
			if (!completed) {
				return { kind: "hold" }
			}
		}

		if (directives.calls.length > 0 && request.toolOutputs.length === 0) {
			if (directives.calls.length === 1) {
				const first = directives.calls[0]
				if (first !== undefined) {
					return {
						kind: "tool_call",
						callId: `scripted_call_${request.id}_1`,
						name: first.name,
						arguments: first.arguments,
					}
				}
			}
			return {
				kind: "tool_calls",
				calls: directives.calls.map((call, index) => ({
					callId: `scripted_call_${request.id}_${index + 1}`,
					name: call.name,
					arguments: call.arguments,
				})),
			}
		}

		const text =
			request.toolOutputs.length > 0
				? (directives.reply ?? `Tool outputs: ${request.toolOutputs.join(" | ")}`)
				: (directives.reply ?? (request.lastUserText.trim() || "ok"))

		const inputTokens =
			directives.costUsd !== undefined ? 0 : Math.max(1, Math.ceil(request.lastUserText.length / 4))
		const outputTokens =
			directives.costUsd !== undefined
				? Math.max(1, Math.round(directives.costUsd / GPT_4O_MINI_OUTPUT_USD_PER_TOKEN))
				: Math.max(1, Math.ceil(text.length / 4))

		return {
			kind: "reply",
			text,
			inputTokens,
			outputTokens,
		}
	}
