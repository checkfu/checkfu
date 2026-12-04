import { describe, expect, it } from "@effect/vitest"
import { callSignal, withCallSignal } from "../src/Workspace/CallSignal.ts"
import { writeFileIn } from "../src/Workspace/SessionWorkspace.do.ts"

describe("Checkfu workspace script output", () => {
	it("does not dispatch the provider write when cancellation arrives during mkdir", async () => {
		const blocked = Promise.withResolvers<void>()
		const entered = Promise.withResolvers<void>()
		const writes: Array<string> = []
		const signal = new AbortController()
		const path = "/workspace/.scripts/run/output"
		const fs = {
			mkdir: async () => {
				entered.resolve()
				await blocked.promise
			},
			writeFile: async (path: string) => {
				writes.push(path)
			},
		}
		const writing = withCallSignal(signal.signal, () => writeFileIn(fs, path, "stop"))
		await entered.promise
		signal.abort()
		blocked.resolve()
		await expect(writing).rejects.toMatchObject({ name: "AbortError" })
		expect(writes).toEqual([])
		await writeFileIn(fs, path, "keep")
		expect(writes).toEqual([path])
	})

	it("passes cancellation to an already dispatched mounted write", async () => {
		const entered = Promise.withResolvers<void>()
		const invocation = new AbortController()
		const path = "/workspace/.scripts/run/output"
		const fs = {
			mkdir: () => Promise.resolve(),
			writeFile: async () => {
				const signal = callSignal()
				expect(signal).toBe(invocation.signal)
				const stopped = Promise.withResolvers<void>()
				signal?.addEventListener("abort", () => stopped.resolve(), { once: true })
				entered.resolve()
				await stopped.promise
				signal?.throwIfAborted()
			},
		}
		const writing = withCallSignal(invocation.signal, () => writeFileIn(fs, path, "stop"))
		await entered.promise
		invocation.abort()
		await expect(writing).rejects.toMatchObject({ name: "AbortError" })
	})
})
