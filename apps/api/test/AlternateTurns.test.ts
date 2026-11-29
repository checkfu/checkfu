import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeAlternateTurns } from "../src/Harness/AlternateTurns.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import type { HarnessTurnDriver } from "../src/Harness/HarnessTurn.ts"
import { PiHarnessCalls } from "../src/Pi/PiTurn.ts"
import type { PiTurnOutcome, PiTurnRequest } from "../src/Pi/PiTurn.ts"

const request: PiTurnRequest = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "fixture",
	modelId: "fixture-model",
	system: null,
	text: "Look up a file.",
	unpublishedOperationIds: [],
}

const fixture = (
	open: () => Promise<HarnessTurnDriver>,
	values = new Map<string, unknown>(),
	actions: Parameters<typeof makeAlternateTurns>[4] = {
		ready: () => false,
		events: () => [],
		answerCall: () => "gone",
	},
) => {
	const cancelled = new Set<string>()
	const enter = vi.fn(async () => true)
	const turns = makeAlternateTurns(
		{
			kv: {
				get: <T>(key: string) => values.get(key) as T | undefined,
				put: (key, value) => {
					values.set(key, value)
				},
			},
			transactionSync: (perform) => perform(),
		},
		{
			isCancelled: (id) => cancelled.has(id),
			markCancelled: (id) => {
				cancelled.add(id)
			},
		},
		enter,
		open,
		actions,
	)
	return { cancelled, enter, turns }
}

it.each(["unknown", "pi", "deepseek"])("does not dispatch a stored %s request", async (harness) => {
	const stored = { ...request, harness }
	const decode = Schema.decodeUnknownSync(PiHarnessCalls.runTurn.args)
	expect(decode(["session", stored])[1]).toEqual(stored)
	const values = new Map<string, unknown>([
		["checkfu-session-harness", request.harness],
		["harness-last-operation", request.operationId],
		[`harness-operation:${request.operationId}`, stored],
	])
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
	const { enter, turns } = fixture(open, values)
	await turns.alarm()
	await expect(turns.recover(request.operationId)).resolves.toBeNull()
	await expect(turns.run(request)).resolves.toMatchObject({
		ok: false,
		error: { error_type: "harness_mismatch", terminal: true },
	})
	await expect(turns.abort(request.operationId)).resolves.toBe(true)
	expect(values.get(`harness-operation:${request.operationId}`)).toBe(stored)
	expect(turns.closeUnsubmitted(request.operationId)).toBe(false)
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})

it.each([0, 1.5])("refuses turn %s before opening the runtime or workspace", async (turn) => {
	const values = new Map<string, unknown>()
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
	const { enter, turns } = fixture(open, values)
	await expect(turns.run({ ...request, turn })).resolves.toMatchObject({
		ok: false,
		error: { error_type: "invalid_turn", terminal: true },
	})
	expect(values.size).toBe(0)
	expect(enter).not.toHaveBeenCalled()
	expect(open).not.toHaveBeenCalled()
})

it("fences an in-flight submission and confirms cancellation once", async () => {
	const entering = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const startModel = vi.fn()
	const submit = vi.fn(async (_request: PiTurnRequest, signal?: AbortSignal) => {
		entering.resolve()
		await release.promise
		signal?.throwIfAborted()
		startModel()
	})
	const abort = vi.fn(async () => true)
	const settle = vi.fn(async () => interruptedTurn)
	const { cancelled, turns } = fixture(async () => ({
		submit,
		abort,
		settle,
		alarm: async () => {},
	}))
	const run = turns.run(request)
	await entering.promise
	const duplicateRun = turns.run(request)
	const cancel = turns.abort(request.operationId)
	const duplicateCancel = turns.abort(request.operationId)
	const recover = turns.recover(request.operationId)
	await Promise.resolve()
	expect(cancelled.has(request.operationId)).toBe(true)
	expect(abort).not.toHaveBeenCalled()
	release.resolve()
	await expect(Promise.all([cancel, duplicateCancel])).resolves.toEqual([true, true])
	await expect(Promise.all([run, duplicateRun, recover])).resolves.toEqual([
		interruptedTurn,
		interruptedTurn,
		interruptedTurn,
	])
	await expect(turns.abort(request.operationId)).resolves.toBe(true)
	await expect(turns.run(request)).resolves.toEqual(interruptedTurn)
	expect(submit).toHaveBeenCalledTimes(1)
	expect(abort).toHaveBeenCalledExactlyOnceWith(request.operationId)
	expect(startModel).not.toHaveBeenCalled()
	expect(settle).not.toHaveBeenCalled()
})

it.each(["recover", "alarm"])(
	"retries cancellation from %s when the driver loses the acknowledgement for an admitted operation",
	async (trigger) => {
		const admitted = Promise.withResolvers<void>()
		const acknowledgement = Promise.withResolvers<void>()
		const submit = vi.fn(async () => {
			admitted.resolve()
			await acknowledgement.promise
			throw new Error("Submission acknowledgement was lost.")
		})
		const abort = vi
			.fn(async () => true)
			.mockRejectedValueOnce(new Error("Cancellation acknowledgement was lost."))
		const settle = vi.fn(async () => interruptedTurn)
		const alarm = vi.fn(async () => {
			expect(abort).toHaveBeenCalledTimes(2)
		})
		const { turns } = fixture(async () => ({ submit, abort, settle, alarm }))
		const run = turns.run(request)
		await admitted.promise
		const cancel = turns.abort(request.operationId)
		const stopped = Promise.allSettled([run, cancel])
		acknowledgement.resolve()
		expect(await stopped).toEqual([
			{ status: "rejected", reason: new Error("Cancellation acknowledgement was lost.") },
			{ status: "rejected", reason: new Error("Cancellation acknowledgement was lost.") },
		])
		if (trigger === "alarm") {
			await turns.alarm()
			expect(alarm).toHaveBeenCalledTimes(1)
		}
		await expect(turns.recover(request.operationId)).resolves.toEqual(interruptedTurn)
		await expect(turns.run(request)).resolves.toEqual(interruptedTurn)
		expect(submit).toHaveBeenCalledTimes(1)
		expect(abort).toHaveBeenCalledTimes(2)
		expect(settle).not.toHaveBeenCalled()
	},
)

it.each([true, false])(
	"reopens a parked turn and accounts for its pause exactly once (%s)",
	async (separateSegment) => {
		const deepSeek = { ...request, harness: "deepseek" } as const
		const data = new Map<string, unknown>()
		const pendingCall = {
			tool_use_id: "tu_1_2",
			awaits: "result",
			name: "lookup",
			mcp_server_name: "",
			input: {},
		} as const
		const secondCall = { ...pendingCall, tool_use_id: "tu_1_3" }
		const toolEvents = [
			{
				type: "tool_use",
				tool_use_id: "tu_1_1",
				name: "read",
				input: { path: "/workspace/records" },
			},
			{
				type: "tool_result",
				tool_use_id: "tu_1_1",
				content: [{ type: "text", text: "Read records." }],
				is_error: false,
			},
		] as const
		const paused: PiTurnOutcome = {
			ok: "paused",
			calls: [pendingCall, secondCall],
			tool_events: toolEvents,
		}
		const usage = { input_tokens: 3, output_tokens: 2 }
		const answers = new Set<string>()
		const actions: Parameters<typeof makeAlternateTurns>[4] = {
			ready: (id) => answers.has(id),
			events: () => toolEvents,
			answerCall: (id) => {
				answers.add(id)
				return "delivered"
			},
		}
		const submit = vi.fn(async () => {})
		const open = vi.fn(async (): Promise<HarnessTurnDriver> => ({
			submit,
			settle: async () =>
				answers.size === 2
					? {
							ok: true,
							reply: {
								thinking: null,
								text: "The order is ready.",
								input_tokens: 7,
								output_tokens: 1,
								stop_reason: { type: "end_turn" },
							},
						}
					: { ...paused, model_usage: usage, tool_events: [] },
			abort: async () => true,
			alarm: async () => {},
		}))
		const initial = fixture(open, data, actions).turns
		expect(await initial.run(deepSeek)).toMatchObject(paused)
		const restarted = fixture(open, data, actions).turns
		expect(await restarted.recover(request.operationId)).toMatchObject(paused)
		await restarted.alarm()
		expect(open).toHaveBeenCalledTimes(1)
		expect(submit).toHaveBeenCalledTimes(1)

		if (separateSegment) {
			expect(restarted.pauseUsage(request.operationId, "unrelated")).toEqual({
				input_tokens: 0,
				output_tokens: 0,
			})
			const batch = `${pendingCall.tool_use_id},${secondCall.tool_use_id}`
			expect(restarted.pauseUsage(request.operationId, batch, 1)).toEqual(usage)
		}
		expect(
			restarted.answerCall(pendingCall.tool_use_id, {
				type: "result",
				text: "Ready.",
				is_error: false,
			}),
		).toBe("delivered")
		if (separateSegment) {
			expect(restarted.pauseUsage(request.operationId, secondCall.tool_use_id, 1)).toEqual(usage)
			expect(await restarted.recover(request.operationId, 1)).toEqual({
				ok: "paused",
				calls: [],
				pause_usage: usage,
			})
		}
		expect(
			restarted.answerCall(secondCall.tool_use_id, {
				type: "result",
				text: "Also ready.",
				is_error: false,
			}),
		).toBe("delivered")
		if (separateSegment) {
			await restarted.alarm()
			expect(submit).toHaveBeenCalledTimes(1)
			expect(await restarted.run(deepSeek)).toMatchObject({ ok: "paused", pause_usage: usage })
			expect(submit).toHaveBeenCalledTimes(1)
		}
		const reply = await restarted.recover(request.operationId, separateSegment ? 2 : 1)
		expect(reply).toMatchObject({
			ok: true,
			reply: {
				input_tokens: separateSegment ? 7 : 10,
				output_tokens: separateSegment ? 1 : 3,
			},
		})
		expect(reply).not.toHaveProperty("tool_events")
		expect(await restarted.recover(request.operationId)).toEqual(reply)
		expect(submit).toHaveBeenCalledTimes(2)
	},
)
