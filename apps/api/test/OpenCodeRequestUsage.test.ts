import { expect, it, vi } from "vitest"
import { openCodeRequestUsage } from "../src/Harness/OpenCodeRequestUsage.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"
import type { ModelUsageRecorder } from "../src/Pi/ModelUsageCalls.ts"

const endpoint = new URL("https://provider.test/v1/messages")
const owner: HarnessTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "anthropic",
	modelId: "fixture-model",
	system: null,
	text: "Check the source.",
	unpublishedOperationIds: [],
}
const message = "msg_turn-1"
const request = (signal: AbortSignal = AbortSignal.timeout(10_000)) =>
	new Request(endpoint, {
		method: "POST",
		signal,
		body: JSON.stringify({ model: owner.modelId, stream: true, metadata: { user_id: message } }),
	})
const receiptStorage = () => {
	const rows = new Map<string, unknown>()
	return {
		get: <A>(key: string) => rows.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			rows.set(key, structuredClone(value))
		},
		delete: (key: string) => rows.delete(key),
	}
}
const transport = (record: ModelUsageRecorder, storage = receiptStorage()) =>
	openCodeRequestUsage({
		endpoint,
		session: "sess_00000000000000000000000000000000",
		record,
		storage,
		readRequest: (operation) => (operation === owner.operationId ? owner : undefined),
		ownsRequest: (operation, id) => operation === owner.operationId && id === message,
	})

it("settles unknown usage when a request aborts without a response reader", async () => {
	const caller = new AbortController()
	const begin = vi.fn(async () => {})
	const settle = vi.fn(async () => {})
	const cancel = vi.fn()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(
				new TextEncoder().encode(
					'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
				),
			)
		},
		cancel,
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	try {
		const response = await transport({ begin, settle }).fetch(request(caller.signal))
		expect(response.bodyUsed).toBe(false)
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).not.toHaveBeenCalled()
		caller.abort()
		await vi.waitFor(() =>
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ usage_known: false, cost: { type: "unknown", micro_usd: null } }),
			),
		)
		expect(cancel).toHaveBeenCalledOnce()
		await expect(response.text()).rejects.toMatchObject({ name: "AbortError" })
	} finally {
		fetcher.mockRestore()
	}
})

it("fences retries after a dispatched request cannot settle its receipt", async () => {
	const begin = vi.fn(async () => {})
	const settle = vi.fn(async () => {
		throw new Error("Meter unavailable.")
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(null, { status: 429 }))
	try {
		const relay = transport({ begin, settle })
		await expect(relay.fetch(request())).rejects.toThrow("Meter unavailable.")
		await expect(relay.fetch(request())).rejects.toThrow("could not account")
		expect(begin).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledOnce()
		expect(fetcher).toHaveBeenCalledOnce()
	} finally {
		fetcher.mockRestore()
	}
})

it("reconciles a dispatched receipt when the runtime is reopened before settlement", async () => {
	const storage = receiptStorage()
	const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {})
	const settle = vi.fn(async () => {})
	const caller = new AbortController()
	const upstream = new ReadableStream<Uint8Array>()
	const send = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	try {
		await transport({ begin, settle }, storage).fetch(request(caller.signal))
		expect(settle).not.toHaveBeenCalled()
		const reopened = transport({ begin, settle }, storage)
		await reopened.recover()
		await reopened.recover()
		expect(begin).toHaveBeenCalledOnce()
		expect(send).toHaveBeenCalledOnce()
		expect(settle).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				request_id: begin.mock.calls[0]?.[0].request_id,
				usage_known: false,
				cost: { type: "unknown", micro_usd: null },
			}),
		)
	} finally {
		send.mockRestore()
	}
})

it.each([false, true])(
	"closes a lost admission reply when initial settlement fails: %s",
	async (fails) => {
		const storage = receiptStorage()
		const begin = vi.fn<ModelUsageRecorder["begin"]>(async () => {
			throw new Error("Admission reply lost.")
		})
		const settle = vi.fn(async () => {})
		if (fails) {
			settle.mockRejectedValueOnce(new Error("Meter unavailable."))
		}
		const send = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null))
		try {
			const relay = transport({ begin, settle }, storage)
			await expect(relay.fetch(request())).rejects.toThrow("Admission reply lost.")
			await expect(relay.fetch(request())).rejects.toThrow("could not account")
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					request_id: begin.mock.calls[0]?.[0].request_id,
					usage_known: true,
					close_unadmitted: true,
					cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
				}),
			)
			const reopened = transport({ begin, settle }, storage)
			await reopened.recover()
			await reopened.recover()
			expect(begin).toHaveBeenCalledOnce()
			expect(send).not.toHaveBeenCalled()
			expect(settle).toHaveBeenCalledTimes(fails ? 2 : 1)
			expect(settle.mock.lastCall).toEqual(settle.mock.calls[0])
		} finally {
			send.mockRestore()
		}
	},
)
