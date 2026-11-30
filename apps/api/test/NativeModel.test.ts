import { expect, it, vi } from "vitest"
import { makeNativeModel, nativeModelPrice } from "../src/Harness/Native/NativeModel.ts"
import type { NativeModelScope } from "../src/Harness/Native/NativeModel.ts"
import { startFakeOpenAIResponsesServer } from "./workerd/FakeOpenAIResponsesServer.ts"

const tool = "cf0_lookup"
const model = "gpt-5.4"
const session = "sess_00000000000000000000000000000000"
const pricing = nativeModelPrice("openai", model)

const request = () =>
	new Request("http://checkfu-native.internal/v1/responses", {
		method: "POST",
		body: JSON.stringify({
			model,
			stream: true,
			input: "Please check this.",
			authorization: "guest-route-token",
			previous_response_id: "resp_untrusted",
			background: true,
			tools: [
				{ type: "function", name: tool, parameters: { type: "object" } },
				{ type: "mcp", name: tool, server_url: "https://example.test" },
				{ type: "function", name: "not-admitted", parameters: { type: "object" } },
			],
		}),
	})

const fixture = async (record: NativeModelScope["record"], signal: AbortSignal) => {
	const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "Checked." }))
	const relay = makeNativeModel(
		{ provider: "openai", endpoint: `${provider.baseUrl}/responses`, key: "worker-credential" },
		{
			session,
			turn: 1,
			model,
			pricing,
			history: [],
			names: new Set([tool]),
			active: () => !signal.aborted,
			signal,
			record,
			observed: () => {},
		},
	)
	return { provider, relay }
}

it("refuses another provider dispatch when a native step loses its metering receipt", async () => {
	const { provider, relay } = await fixture(
		{
			begin: async (input) => {
				expect(JSON.parse(input.pricing_json)).toMatchObject({ type: "catalog" })
			},
			settle: async (input) => {
				expect(input).toMatchObject({
					usage_known: true,
					input_tokens: 12,
					output_tokens: 6,
					cost: { type: "catalog_estimate", micro_usd: expect.any(Number) },
				})
				throw new Error("Meter unavailable.")
			},
		},
		AbortSignal.timeout(10_000),
	)
	try {
		const first = await relay(request())
		expect(first.status).toBe(200)
		await expect(first.text()).rejects.toThrow("Meter unavailable.")
		expect((await relay(request())).status).toBe(409)
		expect(provider.requests).toHaveLength(1)
		const upstream = provider.requests[0]
		expect(upstream?.authorization).toBe("Bearer worker-credential")
		expect(upstream?.body).toMatchObject({
			tools: [{ type: "function", name: tool, parameters: { type: "object" } }],
			store: false,
			parallel_tool_calls: false,
		})
		expect(upstream?.body).not.toHaveProperty("background")
		expect(upstream?.body).not.toHaveProperty("previous_response_id")
		expect(upstream?.body).not.toHaveProperty("authorization")
	} finally {
		await provider.close()
	}
})

it("records zero cost when interruption wins after admission but before dispatch", async () => {
	const interruption = new AbortController()
	const receipts: Array<Parameters<NativeModelScope["record"]["settle"]>[0]> = []
	const { provider, relay } = await fixture(
		{
			begin: async () => interruption.abort(),
			settle: async (input) => {
				receipts.push(input)
			},
		},
		interruption.signal,
	)
	try {
		expect((await relay(request())).status).toBe(403)
		expect(provider.requests).toHaveLength(0)
		expect(receipts).toMatchObject([
			{
				usage_known: true,
				input_tokens: 0,
				output_tokens: 0,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 },
			},
		])
	} finally {
		await provider.close()
	}
})

it("preserves a completed provider response when closing its connection fails", async () => {
	const frame =
		'data: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}\n\n'
	const upstream = new ReadableStream<Uint8Array>({
		start: (controller) => controller.enqueue(new TextEncoder().encode(frame)),
		cancel: () => Promise.reject(new Error("Connection already closed.")),
	})
	const fetcher = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(new Response(upstream, { headers: { "content-type": "text/event-stream" } }))
	const receipts = vi.fn(async () => {})
	try {
		const relay = makeNativeModel(
			{ provider: "openai", endpoint: "https://provider.test/v1/responses", key: "test-key" },
			{
				session,
				turn: 1,
				model,
				pricing,
				history: [],
				names: new Set([tool]),
				active: () => true,
				signal: AbortSignal.timeout(10_000),
				record: { begin: async () => {}, settle: receipts },
				observed: () => {},
			},
		)
		await expect((await relay(request())).text()).resolves.toBe(frame)
		expect(receipts).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				usage_known: true,
				input_tokens: 12,
				output_tokens: 6,
			}),
		)
	} finally {
		fetcher.mockRestore()
	}
})

it.each(["refusal", "parse failure"] as const)(
	"settles a %s while provider body cleanup is pending",
	async (mode) => {
		const cancelled = Promise.withResolvers<void>()
		const cleanup = Promise.withResolvers<void>()
		const receipts = vi.fn(async () => {})
		const { provider, relay } = await fixture(
			{ begin: async () => {}, settle: receipts },
			AbortSignal.timeout(10_000),
		)
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				if (mode === "parse failure") {
					controller.enqueue(new TextEncoder().encode("data: {broken}\n\n"))
				}
			},
			cancel() {
				cancelled.resolve()
				return cleanup.promise
			},
		})
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(body, {
					status: mode === "refusal" ? 429 : 200,
					headers: { "content-type": "text/event-stream" },
				}),
			)
			.mockImplementation(async () => new Response(null, { status: 429 }))
		try {
			const first = relay(request())
			const observed =
				mode === "refusal"
					? expect(first.then(({ status }) => status)).resolves.toBe(502)
					: expect(first.then((reply) => reply.text())).rejects.toThrow()
			await cancelled.promise
			await observed
			expect(receipts).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ usage_known: false }),
			)
			expect((await relay(request())).status).toBe(502)
			expect(fetcher).toHaveBeenCalledTimes(2)
			expect(receipts).toHaveBeenCalledTimes(2)
		} finally {
			cleanup.resolve()
			fetcher.mockRestore()
			await provider.close()
		}
	},
)
