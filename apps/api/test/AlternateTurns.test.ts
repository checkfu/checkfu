import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeAlternateTurns } from "../src/Harness/AlternateTurns.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import type { HarnessTurnDriver } from "../src/Harness/HarnessTurn.ts"
import { PiHarnessCalls } from "../src/Pi/PiTurn.ts"
import type { PiTurnRequest } from "../src/Pi/PiTurn.ts"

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

const fixture = (open: () => Promise<HarnessTurnDriver>, values = new Map<string, unknown>()) => {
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
