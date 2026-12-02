import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import { NATIVE_RELAY_ORIGIN, nativeToolAliases } from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import type * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeDocumentsSqlite } from "../src/ArtifactData/ArtifactDatabaseMemory.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { makeTurnPreviews } from "../src/Harness/TurnPreviews.ts"
import { modelEventId } from "@checkfu/domain/Session/Session.id"

const memoryKv = () => {
	const values = new Map<string, unknown>()
	return {
		get: <A>(key: string) => values.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			values.set(key, value)
		},
		delete: (key: string) => values.delete(key),
	}
}

it.each([
	"marker",
	"terminal EOF",
	"early EOF",
	"partial frame",
	"tool call",
	"refusal",
	"provider error",
	"delta after stop",
	"malformed final choice",
] as const)(
	"matches the native reply preview only after a complete Chat Completions stream (%s)",
	async (ending) => {
		const session = "sess_00000000000000000000000000000000"
		const startedAt = 1000
		const signal = AbortSignal.timeout(10_000)
		const publish = vi.fn()
		const previews = makeTurnPreviews(session, publish)
		const closePreview = previews.start("turn:1", 1, 1, signal)
		const settle = vi.fn(async () => {})
		const relay = makeNativeRelay({
			session,
			storage: {
				kv: memoryKv(),
				sql: { exec: () => [] },
				transactionSync: (action) => action(),
				sync: async () => {},
			},
			record: { begin: async () => {}, settle },
		})
		const text = "The reply is complete."
		const trailingText = " Still writing."
		const frame = (value: Schema.JsonObject) => `data: ${JSON.stringify(value)}\n\n`
		const first = frame({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
		const choice =
			ending === "tool call" ? "tool_calls" : ending === "refusal" ? "content_filter" : "stop"
		const terminal = frame({ choices: [{ index: 0, delta: {}, finish_reason: choice }] })
		const usage = frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } })
		const tool = frame({
			choices: [
				{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "CallMcpTool" } }] } },
			],
		})
		const endings = {
			marker: "data: [DONE]\n\n",
			"terminal EOF": "",
			"early EOF": "",
			"partial frame": 'data: {"choices":[',
			"tool call": "",
			refusal: "data: [DONE]\n\n",
			"provider error": frame({ error: { message: "Provider failed." } }),
			"malformed final choice": frame({ choices: [null] }),
			"delta after stop": frame({
				choices: [{ index: 0, delta: { content: trailingText }, finish_reason: null }],
			}),
		}
		const wire =
			first +
			(ending === "tool call" ? tool : "") +
			(ending === "early EOF" ? "" : terminal + usage) +
			endings[ending]
		const model = "fixture/model"
		const fetchUpstream = vi.fn(
			async () => new Response(wire, { headers: { "content-type": "text/event-stream" } }),
		)
		const lease = relay.open({
			step: {
				harness: "grok-build",
				turn: 1,
				model,
				instructions: "",
				input: "Reply.",
				history: [],
				tools: [{ name: "read_note", description: "Read the note.", parameters: {} }],
				results: [],
			},
			storedSession: undefined,
			binding: {
				format: "chat-completions",
				provider: "openrouter",
				model,
				endpoint: new URL("https://provider.test/v1/chat/completions"),
				headers: {},
				fetch: fetchUpstream,
			},
			pricing: providerModelPrice("openrouter", model),
			signal,
			observed: () => {},
			startPreview: () => previews.response("turn:1", startedAt),
		})
		const attempt = () =>
			relay.fetch(
				new Request(`${NATIVE_RELAY_ORIGIN}/v1/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${lease.token}` },
					body: JSON.stringify({
						model,
						messages: [{ role: "user", content: "Reply." }],
						stream: true,
					}),
				}),
			)
		try {
			const result = await attempt()
			expect(result.status).toBe(200)
			if (ending === "partial frame") {
				await expect(result.text()).rejects.toThrow("partial stream frame")
			} else {
				await expect(result.text()).resolves.toBe(wire)
			}
			const previewId = modelEventId(session, 1, startedAt, "agent.message")
			expect(publish).toHaveBeenNthCalledWith(1, {
				request: { turn: 1, segment: 1 },
				offset: 0,
				event: { type: "event_start", event: { type: "agent.message", id: previewId } },
			})
			const knownUsage = ending !== "partial frame" && ending !== "early EOF"
			expect(settle).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining(
					knownUsage
						? { usage_known: true, input_tokens: 5, output_tokens: 3 }
						: { usage_known: false },
				),
			)
			expect(lease.previewOrigin("A different reply.")).toBeUndefined()
			const matchingText = ending === "delta after stop" ? text + trailingText : text
			expect(lease.previewOrigin(matchingText)).toBe(
				ending === "marker" || ending === "terminal EOF" ? startedAt : undefined,
			)
			if (ending === "refusal") {
				expect(lease.ending()).toEqual({
					type: "refusal",
					text: "The model refused to complete the request.",
				})
				const retry = await attempt()
				expect(retry.status).toBe(400)
				expect(retry.headers.get("x-should-retry")).toBe("false")
				await retry.body?.cancel()
				expect(fetchUpstream).toHaveBeenCalledTimes(1)
			}
		} finally {
			lease.close()
			closePreview()
		}
	},
)

it("replays only the original Claude tool receipt and never dispatches a tool or a model", async () => {
	const begin = vi.fn(async () => {})
	const relay = makeNativeRelay({
		session: "sess_00000000000000000000000000000000",
		storage: {
			kv: memoryKv(),
			transactionSync: (action) => action(),
			sync: async () => {},
			sql: {
				exec: () => {
					throw new Error("The tool receipt needs no transcript IO.")
				},
			},
		},
		record: { begin, settle: async () => {} },
	})
	const tool = { name: "mcp__orders__lookup", description: "Look up an order", parameters: {} }
	const retained = {
		id: "toolu_a",
		name: tool.name,
		arguments: { order: "42" },
		text: "Unavailable.",
		isError: true,
	} as const
	const image = { type: "image", mimeType: "image/png", data: "iVBORw==" } as const
	const open = (results: NativeStepRequest["results"]) =>
		relay.open({
			step: {
				harness: "claude-code",
				turn: 1,
				model: "claude-sonnet-4-6",
				instructions: "",
				input: "",
				history: [],
				tools: [tool],
				results,
			},
			storedSession: undefined,
			binding: {
				format: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-6",
				endpoint: new URL("https://provider.test/v1/messages"),
				headers: { "x-api-key": "test" },
			},
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
			toolImages: new Map([[retained.id, [image]]]),
			signal: AbortSignal.timeout(10_000),
			observed: () => {},
		})
	const params = {
		name: nativeToolAliases([tool])[0]?.alias ?? "",
		arguments: retained.arguments,
		_meta: { "claudecode/toolUseId": retained.id },
	}
	const request = (token: string, body: string | ReadableStream<Uint8Array>) => {
		// Node requires duplex for request streams; the Worker RequestInit omits it.
		const init: RequestInit & { readonly duplex: "half" } = {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-protocol-version": "2025-03-26",
			},
			body,
			duplex: "half",
		}
		return new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, init)
	}
	const send = (
		token: string,
		message: { readonly id?: number; readonly method: string; readonly params?: Schema.JsonObject },
	) => relay.fetch(request(token, JSON.stringify({ jsonrpc: "2.0", ...message })))
	const call = (token: string, input: Schema.JsonObject = params) =>
		send(token, { id: 1, method: "tools/call", params: input })
	const first = open([])
	const refused = {
		id: 1,
		jsonrpc: "2.0",
		error: { code: -32_602, message: "No retained result for this call" },
	}
	expect(await (await call(first.token)).json()).toEqual(refused)
	const initialize = await send(first.token, {
		id: 2,
		method: "initialize",
		params: {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "claude-fixture", version: "1" },
		},
	})
	expect(await initialize.json()).toMatchObject({ result: { protocolVersion: "2025-03-26" } })
	expect((await send(first.token, { method: "notifications/initialized" })).status).toBe(202)
	const catalog = await send(first.token, { id: 3, method: "tools/list" })
	expect(await catalog.json()).toMatchObject({
		result: { tools: [{ name: params.name, inputSchema: { type: "object" } }] },
	})
	first.close()
	const continuing = open([retained])
	expect((await call(first.token)).status).toBe(404)
	for (const wrong of [
		{ ...params, name: "different" },
		{ ...params, arguments: { order: "43" } },
		{ ...params, _meta: { "claudecode/toolUseId": "toolu_b" } },
	]) {
		expect(await (await call(continuing.token, wrong)).json()).toEqual(refused)
	}
	const result = { content: [{ type: "text", text: retained.text }, image], isError: true }
	expect(await (await call(continuing.token)).json()).toEqual({ id: 1, jsonrpc: "2.0", result })
	expect(await (await call(continuing.token)).json()).toEqual({ id: 1, jsonrpc: "2.0", result })
	const waiting = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const inFlight = relay.fetch(
		request(
			continuing.token,
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					waiting.resolve()
					await finish.promise
					controller.enqueue(
						new TextEncoder().encode(
							JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
						),
					)
					controller.close()
				},
			}),
		),
	)
	await waiting.promise
	continuing.close()
	finish.resolve()
	expect((await inFlight).status).toBe(404)
	expect((await call(continuing.token)).status).toBe(404)
	expect(begin).not.toHaveBeenCalled()
})

it("streams an ordered transcript snapshot and preserves scope, retries and cleanup", async () => {
	const { sql } = makeDocumentsSqlite()
	const relay = makeNativeRelay({
		session: "sess_00000000000000000000000000000000",
		storage: { kv: memoryKv(), sql, transactionSync: sql.transaction, sync: async () => {} },
		record: { begin: async () => {}, settle: async () => {} },
	})
	const key = { sessionId: "00000000-0000-4000-a000-000000000000", projectKey: "project" }
	const lease = relay.open({
		step: {
			harness: "claude-code",
			turn: 1,
			model: "claude-sonnet-4-6",
			instructions: "",
			input: "",
			history: [],
			tools: [],
			results: [],
		},
		storedSession: key.sessionId,
		binding: {
			format: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			endpoint: new URL("https://provider.test/v1/messages"),
			headers: { "x-api-key": "test" },
		},
		pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
		signal: AbortSignal.timeout(10_000),
		observed: () => {},
	})
	const send = (action: string, data: unknown) =>
		relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/transcript/${action}`, {
				method: "POST",
				headers: { authorization: `Bearer ${lease.token}` },
				body: JSON.stringify(data),
			}),
		)
	const load = () => send("load", key)
	expect(await (await load()).json()).toBeNull()
	expect(
		(await send("load", { ...key, sessionId: "00000000-0000-4000-a000-000000000001" })).status,
	).toBe(404)
	const entries: Array<Schema.JsonObject> = []
	const content = "🙂".repeat(4096)
	for (let batch = 1; batch <= 16; batch += 1) {
		const next = Array.from({ length: 8 }, (_, index) => ({ type: "note", batch, index, content }))
		const receipt = { type: "receipt", uuid: "same", batch }
		if (batch === 1) {
			entries.push(receipt)
		}
		entries.push(...next)
		expect((await send("append", { key, entries: [receipt, ...next] })).status).toBe(204)
		if ([1, 8, 16].includes(batch)) {
			const response = await load()
			expect(await response.text()).toBe(JSON.stringify(entries))
		}
	}

	const interrupted = (await load()).body?.getReader()
	expect((await interrupted?.read())?.done).toBe(false)
	await interrupted?.cancel()
	const snapshot = await load()
	relay.clear(key.sessionId)
	expect(await (await load()).json()).toBeNull()
	expect(await snapshot.json()).toEqual(entries)
	await send("append", { key, entries: [{ type: "record" }] })
	sql.exec("UPDATE native_transcript SET entry = 'broken' WHERE session = ?", key.sessionId)
	expect((await load()).status).toBe(502)
	lease.close()
	expect((await load()).status).toBe(404)
})
