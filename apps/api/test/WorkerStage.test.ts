import { expect, it, vi } from "vitest"
import { newWorkerStage, stageAlchemyDirectory } from "./workerd/WorkerdStack.ts"

it("isolates Workers started in the same process and millisecond", () => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
	try {
		const first = stageAlchemyDirectory(newWorkerStage())
		const second = stageAlchemyDirectory(newWorkerStage())
		expect(second).not.toBe(first)
	} finally {
		clock.mockRestore()
	}
})
