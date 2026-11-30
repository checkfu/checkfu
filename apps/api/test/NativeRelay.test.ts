import { providerModelPrice } from "../src/Harness/ProviderModelUsage.ts"
import { NATIVE_RELAY_ORIGIN, nativeToolAliases } from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import type * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeDocumentsSqlite } from "../src/ArtifactData/ArtifactDatabaseMemory.ts"
import { makeNativeRelay } from "../src/Harness/Native/NativeRelay.ts"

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
			pricing: providerModelPrice("anthropic", "claude-sonnet-4-6"),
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
		binding: { provider: "anthropic", endpoint: "https://provider.test/v1/messages", key: "test" },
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
