import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { text } from "node:stream/consumers"
import { openDeepSeekSession } from "deepseek-durable-objects"
import type { DeepSeekStorage, DeepSeekTurn } from "deepseek-durable-objects"
import { expect, it } from "vitest"

it("runs without a Checkfu host and restores the native conversation in a new runtime", async () => {
	const requests: Array<string> = []
	const provider = createServer((request, response) => {
		void text(request).then(
			(body) => {
				requests.push(body)
				const reply = requests.length === 1 ? "The marker is violet." : "Violet is still saved."
				const frames = [
					{
						type: "message_start",
						message: {
							id: `msg_${requests.length}`,
							type: "message",
							role: "assistant",
							model: "deepseek-flash",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 19, output_tokens: 0 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: "end_turn" },
						usage: { output_tokens: 7 },
					},
					{ type: "message_stop" },
				]
				response.writeHead(200, { "content-type": "text/event-stream" })
				response.end(
					frames
						.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
						.join(""),
				)
			},
			(error: unknown) =>
				response.destroy(
					error instanceof Error ? error : new Error("Unreadable request.", { cause: error }),
				),
		)
	})
	try {
		provider.listen(0, "127.0.0.1")
		await once(provider, "listening")
		const address = provider.address()
		assert.ok(address && typeof address !== "string")
		const rows = new Map<string, unknown>()
		const storage: DeepSeekStorage = {
			kv: {
				get: <Value>(key: string) => rows.get(key) as Value | undefined,
				put: (key, value) => {
					rows.set(key, structuredClone(value))
				},
			},
			list: async () => new Map(),
			sync: async () => {},
			transactionSync: (transaction) => transaction(),
			setAlarm: async () => {},
		}
		const first: DeepSeekTurn = {
			operationId: "first",
			provider: "deepseek",
			modelId: "deepseek-flash",
			system: null,
			text: "Remember violet.",
			unpublishedOperationIds: [],
		}
		const reopen = () =>
			openDeepSeekSession({
				storage,
				sessionId: "external-host",
				first,
				apiKey: "fixture",
				baseUrl: `http://127.0.0.1:${address.port}`,
				tools: {
					list: async () => [],
					call: async () => {
						throw Error("Unexpected tool call.")
					},
				},
			})
		const signal = AbortSignal.timeout(10_000)
		const driver = await reopen()
		await driver.submit(first, signal)
		const result = await driver.settle(first, signal)
		expect(result).toMatchObject({ kind: "finished", text: "The marker is violet." })
		const restarted = await reopen()
		expect(await restarted.settle(first, signal)).toEqual(result)
		const followup = { ...first, operationId: "second", text: "What is the marker?" }
		await restarted.submit(followup, signal)
		expect(await restarted.settle(followup, signal)).toMatchObject({
			kind: "finished",
			text: "Violet is still saved.",
		})
		expect(requests).toHaveLength(2)
		expect(requests[1]).toContain("Remember violet.")
		expect(requests[1]).toContain("The marker is violet.")
	} finally {
		provider.closeAllConnections()
		await new Promise<void>((resolve, reject) => {
			provider.close((error) => (error === undefined ? resolve() : reject(error)))
		})
	}
})
