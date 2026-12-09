import type { TestContext } from "vitest"

export const recordExpectedAutomationHarnessFailure = async (
	{ annotate, task }: TestContext,
	reason: string,
): Promise<boolean> => {
	if (process.env["CHECKFU_RELEASE_CANDIDATES"] !== undefined) {
		return false
	}
	// Vitest's JSON reporter includes task metadata and omits test annotations.
	Object.assign(task.meta, { expectedHarnessFailure: reason })
	await annotate(reason, "expected harness failure")
	return true
}
