import { NATIVE_RELAY_ORIGIN, nativeToolAliases } from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import type * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"
import { nativeModelPrice } from "../src/Harness/Native/NativeModel.ts"

it("replays only the original Claude tool receipt and never dispatches a tool or a model", async () => {
	const begin = vi.fn(async () => {})
	const relay = makeNativeRelay({
		session: "sess_00000000000000000000000000000000",
		storage: {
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
				provider: "anthropic",
				endpoint: "https://provider.test/v1/messages",
				key: "test",
			},
			pricing: nativeModelPrice("anthropic", "claude-sonnet-4-6"),
			signal: AbortSignal.timeout(10_000),
			observed: () => {},
		})
	const params = {
		name: nativeToolAliases([tool])[0]?.alias ?? "",
		arguments: retained.arguments,
		_meta: { "claudecode/toolUseId": retained.id },
	}
	const call = (token: string, input: Schema.JsonObject = params) =>
		relay.fetch(
			new Request(`${NATIVE_RELAY_ORIGIN}/mcp`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: input }),
			}),
		)
	const first = open([])
	expect(await (await call(first.token)).json()).toHaveProperty("error")
	first.close()
	const continuing = open([retained])
	expect((await call(first.token)).status).toBe(404)
	for (const wrong of [
		{ ...params, name: "different" },
		{ ...params, arguments: { order: "43" } },
		{ ...params, _meta: { "claudecode/toolUseId": "toolu_b" } },
	]) {
		expect(await (await call(continuing.token, wrong)).json()).toHaveProperty("error")
	}
	const result = { content: [{ type: "text", text: retained.text }], isError: true }
	expect(await (await call(continuing.token)).json()).toEqual({ id: 1, jsonrpc: "2.0", result })
	expect(await (await call(continuing.token)).json()).toEqual({ id: 1, jsonrpc: "2.0", result })
	continuing.close()
	expect((await call(continuing.token)).status).toBe(404)
	expect(begin).not.toHaveBeenCalled()
})
