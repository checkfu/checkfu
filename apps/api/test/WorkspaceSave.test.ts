import { describe, expect, it } from "vitest"
import {
	MAX_PENDING_SAVE_ATTEMPTS,
	checkpointSave,
	boundedSave,
	finishPendingSave,
} from "../src/Workspace/WorkspaceSave.ts"
import type { WorkspaceSave } from "../src/Workspace/WorkspaceSave.ts"

const memoryStore = (initial?: WorkspaceSave) => {
	let save = initial
	return { get: () => save, put: (next: WorkspaceSave) => (save = next) }
}

const slow = (ms: number) => (signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const timer = setTimeout(resolve, ms)
		signal.addEventListener("abort", () => {
			clearTimeout(timer)
			reject(signal.reason)
		})
	})

describe("workspace save", () => {
	it("leaves ordinary checkpoint errors out of the pending queue", async () => {
		const store = memoryStore()
		await expect(
			checkpointSave(
				store,
				2,
				async () => {
					throw new Error("repo unavailable")
				},
				new AbortController().signal,
			),
		).rejects.toThrow("repo unavailable")
		expect(store.get()).toBeUndefined()
	})

	it("tells a save that ran out of time from one that finished or was stopped", async () => {
		const open = new AbortController().signal
		expect(await boundedSave(slow(1), 50, open)).toEqual({ _tag: "Saved" })
		expect(await boundedSave(slow(200), 10, open)).toEqual({ _tag: "TimedOut" })
		const stopped = new AbortController()
		const ended = boundedSave(slow(200), 1000, stopped.signal)
		stopped.abort(new Error("turn interrupted"))
		expect(await ended).toEqual({ _tag: "Aborted" })
		await expect(
			boundedSave(() => Promise.reject(new Error("disk full")), 50, open),
		).rejects.toThrow("disk full")
	})

	it("finishes a pending save later, and records it as failed after the last attempt", async () => {
		const open = new AbortController().signal
		const finished = memoryStore({ _tag: "Pending", turn: 3, attempts: 0 })
		expect(await finishPendingSave(finished, slow(1), open)).toEqual({
			_tag: "Done",
			save: { _tag: "Saved" },
		})
		expect(finished.get()).toEqual({ _tag: "Saved" })

		const failing = memoryStore({ _tag: "Pending", turn: 4, attempts: 0 })
		const refuse = () => Promise.reject(new Error("storage unreachable"))
		for (let attempt = 1; attempt < MAX_PENDING_SAVE_ATTEMPTS; attempt++) {
			expect(await finishPendingSave(failing, refuse, open)).toEqual({ _tag: "RetryLater" })
			expect(failing.get()).toEqual({ _tag: "Pending", turn: 4, attempts: attempt })
		}
		expect(await finishPendingSave(failing, refuse, open)).toEqual({
			_tag: "Done",
			save: { _tag: "Failed", turn: 4, message: "Error: storage unreachable" },
		})

		const nothing = memoryStore()
		expect(await finishPendingSave(nothing, refuse, open)).toEqual({
			_tag: "Done",
			save: { _tag: "Saved" },
		})
	})
})
