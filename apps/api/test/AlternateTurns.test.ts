import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { makeAlternateTurns } from "../src/Harness/AlternateTurns.ts"
import { PiHarnessCalls } from "../src/Pi/PiTurn.ts"
import type { PiTurnRequest } from "../src/Pi/PiTurn.ts"

it.each(["unknown", "pi", "deepseek"])("does not dispatch a stored %s request", async (harness) => {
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
	const stored = { ...request, harness }
	const decode = Schema.decodeUnknownSync(PiHarnessCalls.runTurn.args)
	expect(decode(["session", stored])[1]).toEqual(stored)
	const values = new Map<string, unknown>([
		["checkfu-session-harness", request.harness],
		["harness-last-operation", request.operationId],
		[`harness-operation:${request.operationId}`, stored],
	])
	const cancelled = new Set<string>()
	const enter = vi.fn(async () => true)
	const open = vi.fn(async () => {
		throw new Error("The harness driver must stay closed.")
	})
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
