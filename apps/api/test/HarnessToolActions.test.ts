import { turnCalls } from "@checkfu/domain/Session/ToolEventBounds"
import { expect, it, vi } from "vitest"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { PiTurnRequest } from "../src/Pi/PiTurn.ts"

const request: PiTurnRequest = {
	harness: "custom",
	operationId: "turn:1",
	turn: 1,
	provider: "custom",
	modelId: "fixture",
	system: null,
	text: "Look up the order.",
	unpublishedOperationIds: [],
}
const call = { id: "provider-call", name: "lookup", arguments: { id: "42" } }
const result = {
	content: [{ type: "text" as const, text: "Order 42 was shipped." }],
	isError: false,
}
const resultTool = { name: "lookup", server: "", awaits: "result" as const }
const confirmation = { type: "confirmation" as const, allow: true, deny_message: "" }
const signal = () => new AbortController().signal

const fixture = () => {
	const data = new Map<string, unknown>()
	const cancelled = new Set<string>()
	const calls = turnCalls()
	const open = () =>
		makeHarnessToolActions(
			{
				kv: {
					get: <T>(key: string) => data.get(key) as T | undefined,
					put: (key, value) => {
						data.set(key, value)
					},
				},
				transactionSync: (perform) => perform(),
				sync: async () => {},
			},
			(operation) => cancelled.has(operation),
			() => calls,
		)
	return { open, cancelled }
}

it("parks for a customer result and keeps the first answer through a reopen", async () => {
	const { open } = fixture()
	const answer = { type: "result" as const, text: "Order 42 was shipped.", is_error: false }
	await expect(open().invoke(request, call, resultTool, signal())).resolves.toEqual({
		kind: "paused",
		action: {
			tool_use_id: "tu_1_1",
			awaits: "result",
			name: "lookup",
			mcp_server_name: "",
			input: { id: "42" },
		},
	})
	const reopened = open()
	expect(reopened.answerCall("tu_1_1", confirmation)).toBe("gone")
	expect(reopened.answerCall("tu_1_1", answer)).toBe("delivered")
	expect(open().answerCall("tu_1_1", answer)).toBe("delivered")
	expect(reopened.answerCall("tu_1_1", { ...answer, text: "Replacement" })).toBe("gone")
	expect(reopened.ready("tu_1_1")).toBe(true)
	await expect(open().invoke(request, call, resultTool, signal())).resolves.toEqual({
		kind: "result",
		managed: true,
		taskId: 1,
		result,
	})
	await expect(
		open().invoke(request, { ...call, arguments: { id: "99" } }, resultTool, signal()),
	).resolves.toMatchObject({ kind: "result", result: { isError: true } })
	expect(reopened.events(request)).toEqual([])
})

it("runs an approved tool once and returns the same captured result after a reopen", async () => {
	const { open } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "paused",
		action: { tool_use_id: "tu_1_1", awaits: "confirmation", mcp_server_name: "orders" },
	})
	expect(execute).not.toHaveBeenCalled()
	expect(open().answerCall("tu_1_1", confirmation)).toBe("delivered")
	expect(open().answerCall("tu_1_1", confirmation)).toBe("delivered")
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result,
	})
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result,
	})
	expect(execute).toHaveBeenCalledTimes(1)
	expect(execute).toHaveBeenCalledWith(call.arguments, expect.any(AbortSignal))
	expect(open().events(request)).toMatchObject([
		{ type: "tool_result", tool_use_id: "tu_1_1", mcp: true, is_error: false },
	])
})

it("returns a denial and discards answers to interrupted calls", async () => {
	const { open, cancelled } = fixture()
	const execute = vi.fn(async () => result)
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const actions = open()
	await actions.invoke(request, call, tool, signal())
	expect(
		actions.answerCall("tu_1_1", { ...confirmation, allow: false, deny_message: "Restricted." }),
	).toBe("delivered")
	await expect(open().invoke(request, call, tool, signal())).resolves.toMatchObject({
		kind: "result",
		result: {
			isError: true,
			content: [{ type: "text", text: "The user denied this call: Restricted." }],
		},
	})
	expect(execute).not.toHaveBeenCalled()
	expect(open().events(request)).toEqual([
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			mcp: true,
			is_error: true,
			rejected: "blocked",
			content: [{ type: "text", text: "The user denied this call: Restricted." }],
		},
	])
	await actions.invoke(request, { ...call, id: "another" }, tool, signal())
	cancelled.add(request.operationId)
	expect(open().answerCall("tu_1_2", confirmation)).toBe("gone")
	expect(execute).not.toHaveBeenCalled()
})

it("refuses to resend an approved remote call whose outcome is unknown", async () => {
	const { open } = fixture()
	const invoked = Promise.withResolvers<void>()
	const held = Promise.withResolvers<typeof result>()
	const execute = vi.fn(() => {
		invoked.resolve()
		return held.promise
	})
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const old = open()
	await old.invoke(request, call, tool, signal())
	expect(old.answerCall("tu_1_1", confirmation)).toBe("delivered")
	void old.invoke(request, call, tool, signal())
	await invoked.promise
	const reopened = open()
	const unknown = await reopened.invoke(request, call, tool, signal())
	expect(unknown).toMatchObject({
		kind: "result",
		result: { isError: true },
	})
	expect(open().events(request)).toEqual([
		{
			type: "tool_result",
			tool_use_id: "tu_1_1",
			mcp: true,
			is_error: true,
			content: [
				{ type: "text", text: "The tool was already attempted. Its result is unavailable." },
			],
		},
	])
	await expect(open().invoke(request, call, tool, signal())).resolves.toEqual(unknown)
	expect(execute).toHaveBeenCalledTimes(1)
})

it("joins concurrent retries of the same live approved tool execution", async () => {
	const { open } = fixture()
	const invoked = Promise.withResolvers<void>()
	const held = Promise.withResolvers<typeof result>()
	const execute = vi.fn(() => {
		invoked.resolve()
		return held.promise
	})
	const tool = { name: "lookup", server: "orders", awaits: "confirmation" as const, execute }
	const actions = open()
	await actions.invoke(request, call, tool, signal())
	expect(actions.answerCall("tu_1_1", confirmation)).toBe("delivered")
	const first = actions.invoke(request, call, tool, signal())
	await invoked.promise
	const retry = actions.invoke(request, call, tool, signal())
	held.resolve(result)
	await expect(first).resolves.toMatchObject({ kind: "result", result })
	await expect(retry).resolves.toMatchObject({ kind: "result", result })
	expect(execute).toHaveBeenCalledTimes(1)
})
