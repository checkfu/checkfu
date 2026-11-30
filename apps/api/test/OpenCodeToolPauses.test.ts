import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { expect, it, vi } from "vitest"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import { openCodeToolPauses } from "../src/Harness/OpenCodeToolPauses.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

const turn: HarnessTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	text: "Read the report.",
	system: null,
	provider: "fixture",
	modelId: "fixture-model",
	unpublishedOperationIds: [],
}

it.each([false, true])(
	"restores an OpenCode tool result with partial status %s",
	async (truncated) => {
		const text = "x".repeat(MAX_TOOL_RESULT_TEXT_LENGTH)
		const markerText = "\n[Tool result truncated.]"
		const expected = truncated ? text.slice(0, -markerText.length) + markerText : text
		const rows = new Map<string, unknown>()
		const storage = {
			kv: {
				get: <T>(key: string) => rows.get(key) as T | undefined,
				put: (key: string, value: unknown) => {
					rows.set(key, structuredClone(value))
				},
			},
			transactionSync: <T>(transaction: () => T) => transaction(),
		}
		const execute = vi.fn<HarnessToolHost["call"]>(async () => ({
			kind: "result",
			result: { content: [{ type: "text", text }], isError: truncated },
			...(truncated ? { truncated: true } : {}),
		}))
		const tools = { list: async () => [], call: execute }
		const open = () => openCodeToolPauses(storage, tools)
		const started = open()
		const stop = vi.fn(async () => true)
		const signal = new AbortController().signal
		await started.prepare(turn, signal, stop)
		const call = { id: "native-message:provider-call", name: "lookup", arguments: {} }
		const marker = started.record(turn.operationId, "provider-call", call, {
			awaits: "confirmation",
			tool_use_id: "tu_1_1",
			name: call.name,
			mcp_server_name: "reporting",
			input: call.arguments,
		})
		started.park(turn.operationId, [marker], undefined)
		await open().prepare(turn, signal, stop)
		const modelRequest: Pick<SessionRequest, "messages"> = {
			messages: [
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							id: "provider-call",
							name: call.name,
							result: { type: "text", value: marker },
						},
					],
				},
			],
		}
		await open().protect(modelRequest)
		expect(modelRequest.messages[0]?.content[0]).toEqual({
			type: "tool-result",
			id: "provider-call",
			name: call.name,
			result: { type: truncated ? "error" : "text", value: expected },
		})
		await open().prepare(turn, signal, stop)
		expect(execute).toHaveBeenCalledExactlyOnceWith(turn, call, signal)
	},
)
