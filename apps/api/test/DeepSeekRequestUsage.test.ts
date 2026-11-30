import { SessionId } from "@checkfu/domain/Session/Session.id"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import type { StreamChunk } from "@deepseek-ai/dsh-llm"
import { expect, it, vi } from "vitest"
import {
	makeDeepSeekReceipts,
	recordRequestsForTurn,
} from "../src/Harness/DeepSeek/RequestUsage.ts"
import type { ModelUsageRecorder, SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import { fetch as providerFetch } from "../src/Harness/DeepSeek/WorkerdTransport.ts"
import { startScriptedMessagesServer } from "./workerd/ScriptedMessagesServer.ts"

const receiptsFor = (record: ModelUsageRecorder, rows = new Map<string, unknown>()) =>
	makeDeepSeekReceipts(
		{
			kv: {
				get: <T>(key: string) => rows.get(key) as T | undefined,
				put: (key: string, value: unknown) => {
					rows.set(key, structuredClone(value))
				},
				delete: (key: string) => rows.delete(key),
			},
			sync: async () => {},
		},
		record,
	)

it("recovers the known DeepSeek settlement when the ledger acknowledgement is lost", async () => {
	const rows = new Map<string, unknown>()
	const settle = vi.fn(async () => {})
	settle.mockRejectedValueOnce(new Error("Ledger acknowledgement was lost."))
	const record = { begin: vi.fn(async () => {}), settle }
	const receipts = receiptsFor(record, rows)
	const session_id = SessionId.make("sess_00000000000000000000000000000001")
	const request_id = crypto.randomUUID()
	const unknown: SettleUsageInput = {
		...emptyTokenCounts,
		session_id,
		request_id,
		usage_known: false,
		cost: { type: "unknown", micro_usd: null },
	}
	await receipts.begin(
		{
			session_id,
			request_id,
			turn: 1,
			provider: "deepseek",
			model: "deepseek-flash",
			pricing_json: "{}",
		},
		{
			...unknown,
			usage_known: true,
			close_unadmitted: true,
			cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
		},
	)
	await receipts.checkpoint(unknown)
	const known = { ...unknown, usage_known: true, input_tokens: 19, output_tokens: 7 }
	await expect(receipts.settle(known)).rejects.toThrow("Ledger acknowledgement was lost.")

	const restarted = receiptsFor(record, rows)
	await Promise.all([restarted.recover(), restarted.recover()])
	await restarted.recover()
	expect(record.begin).toHaveBeenCalledOnce()
	expect(settle.mock.calls).toEqual([[known], [known]])
	expect(rows.size).toBe(0)
})

it("does not contact the provider when an interrupted turn finishes accounting admission", async () => {
	const provider = await startScriptedMessagesServer(() => ({ text: "Unexpected request." }))
	const admitted = Promise.withResolvers<void>()
	const started = Promise.withResolvers<void>()
	const begin = vi.fn(() => {
		started.resolve()
		return admitted.promise
	})
	const settle = vi.fn(async () => {})
	const receipts = receiptsFor({ begin, settle })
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
		receipts,
	})(source())
	try {
		const next = stream.next()
		await started.promise
		await receipts.recover()
		expect(settle).not.toHaveBeenCalled()
		controller.abort()
		admitted.resolve()
		await expect(next).rejects.toMatchObject({ name: "AbortError" })
		expect(provider.calls).toEqual([])
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				close_unadmitted: true,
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

it.each([
	{
		name: "an explicit zero input and terminal output",
		start: { input_tokens: 0 },
		interim: undefined,
		terminal: { output_tokens: 0 },
		late: undefined,
		tail: undefined,
		reported: { inputTokens: 0, outputTokens: 0 },
		known: true,
	},
	{
		name: "a trailing input count in the same network chunk",
		start: {},
		interim: undefined,
		terminal: { output_tokens: 7 },
		late: undefined,
		tail: { type: "message_start", message: { usage: { input_tokens: 19 } } },
		reported: { inputTokens: 0, outputTokens: 7 },
		known: false,
	},
	{
		name: "an interim output count without a terminal one",
		start: { input_tokens: 19 },
		interim: { type: "message_delta", delta: {}, usage: { output_tokens: 5 } },
		terminal: {},
		late: undefined,
		tail: undefined,
		reported: { inputTokens: 19, outputTokens: 5 },
		known: false,
	},
	{
		name: "an output count that differs from the terminal count",
		start: { input_tokens: 19 },
		interim: undefined,
		terminal: { output_tokens: 7 },
		late: { type: "message_delta", delta: {}, usage: { output_tokens: 19 } },
		tail: undefined,
		reported: { inputTokens: 19, outputTokens: 19 },
		known: false,
	},
])("accounts for $name from the first complete message", async (input) => {
	const body = [
		{ type: "message_start", message: { usage: input.start } },
		input.interim,
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: input.terminal },
		input.late,
		{ type: "message_stop" },
		input.tail,
	]
		.flatMap((frame) => (frame === undefined ? [] : [`data: ${JSON.stringify(frame)}\n\n`]))
		.join("")
	const response = new Response(body, { headers: { "content-type": "text/event-stream" } })
	const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(response)
	const settle = vi.fn(async () => {})
	async function* source(): AsyncGenerator<StreamChunk> {
		const decorated = await providerFetch("https://provider.test/v1/messages", { method: "POST" })
		expect(await decorated.text()).toBe(body)
		yield { type: "usage", usage: input.reported }
	}
	try {
		const stream = recordRequestsForTurn({
			session: "sess_00000000000000000000000000000001",
			turn: 1,
			provider: "deepseek",
			model: "deepseek-flash",
			active: () => true,
			receipts: receiptsFor({ begin: async () => {}, settle }),
		})(source())
		expect(await stream.next()).toEqual({
			done: false,
			value: { type: "usage", usage: input.reported },
		})
		expect(await stream.next()).toEqual({ done: true, value: undefined })
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: input.known,
				input_tokens: 0,
				output_tokens: 0,
				cost: { type: "unknown", micro_usd: null },
			}),
		)
	} finally {
		fetch.mockRestore()
	}
})
