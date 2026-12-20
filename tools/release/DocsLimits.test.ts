import { readFile } from "node:fs/promises"
import { MAX_TOOL_CALLS_PER_TURN } from "@checkfu/pi/session-protocol"
import { expect, it } from "vitest"
import { DEFAULT_TURN_TIMEOUT_MS } from "../../packages/domain/src/Session/Harness.external.ts"

const doc = (path: string) => readFile(new URL(`../../apps/docs/${path}`, import.meta.url), "utf8")

const row = (page: string, label: string): string => {
	const line = page.split("\n").find((candidate) => candidate.startsWith(`| ${label} `))
	if (line === undefined) {
		throw new Error(`Expected a limits row named ${label}.`)
	}
	return line
}

it("states a turn's tool call cap and deadline as the code enforces them, on the limits and budgets pages", async () => {
	const minutes = DEFAULT_TURN_TIMEOUT_MS / 60_000
	const limits = await doc("reference/limits.mdx")
	expect(row(limits, "Tool calls per turn").split("|")[2]?.trim()).toBe(
		String(MAX_TOOL_CALLS_PER_TURN),
	)
	expect(row(limits, "Turn deadline")).toContain(`| ${minutes} minutes from start or resume`)
	const budgets = await doc("concepts/budgets.mdx")
	expect(budgets).toContain(
		`a turn is bounded by ${MAX_TOOL_CALLS_PER_TURN} tool calls and by a deadline of ${minutes} minutes`,
	)
	expect(budgets).not.toContain("no artificial turn ceiling")
})
