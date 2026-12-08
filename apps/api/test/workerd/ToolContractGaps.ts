import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { CaseName } from "./ToolContract.ts"

export const gaps: ReadonlyArray<{
	readonly harness: AgentHarness
	readonly case: CaseName
	readonly why: string
}> = []

export const gapOf = (harness: AgentHarness, name: CaseName) =>
	gaps.find((gap) => gap.harness === harness && gap.case === name)?.why
