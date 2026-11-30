import type { StreamChunk } from "@deepseek-ai/dsh-llm"
import { expect, it, vi } from "vitest"
import { recordRequestsForTurn } from "../src/Harness/DeepSeek/RequestUsage.ts"
import { fetch as providerFetch } from "../src/Harness/DeepSeek/WorkerdTransport.ts"
import { startScriptedMessagesServer } from "./workerd/ScriptedMessagesServer.ts"

it("does not contact the provider when an interrupted turn finishes accounting admission", async () => {
	const provider = await startScriptedMessagesServer(() => ({ text: "Unexpected request." }))
	const admitted = Promise.withResolvers<void>()
	const started = Promise.withResolvers<void>()
	const begin = vi.fn(() => {
		started.resolve()
		return admitted.promise
	})
	const settle = vi.fn(async () => {})
	const controller = new AbortController()
	async function* source(): AsyncGenerator<StreamChunk> {
		const response = await providerFetch(`${provider.baseUrl}/v1/messages`, {
			method: "POST",
			body: JSON.stringify({ model: "deepseek-flash" }),
			signal: controller.signal,
		})
		yield { type: "text-delta", index: 0, text: await response.text() }
	}
	const stream = recordRequestsForTurn({
		session: "sess_00000000000000000000000000000001",
		turn: 1,
		provider: "deepseek",
		model: "deepseek-flash",
		active: () => true,
		record: { begin, settle },
	})(source())
	try {
		const next = stream.next()
		await started.promise
		controller.abort()
		admitted.resolve()
		await expect(next).rejects.toMatchObject({ name: "AbortError" })
		expect(provider.calls).toEqual([])
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				input_tokens: 0,
				output_tokens: 0,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			}),
		)
	} finally {
		admitted.resolve()
		await provider.close()
	}
})
