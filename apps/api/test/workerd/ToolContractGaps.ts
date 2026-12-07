import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { CaseName } from "./ToolContract.ts"

export const gaps: ReadonlyArray<{
	readonly harness: AgentHarness
	readonly case: CaseName
	readonly why: string
}> = (["codex", "claude-code", "antigravity", "grok-build"] as const).map((harness) => ({
	harness,
	case: "long-script",
	why: "a call over 16,384 characters ends the turn until harnesses#84 ships",
}))

export const gapOf = (harness: AgentHarness, name: CaseName) =>
	gaps.find((gap) => gap.harness === harness && gap.case === name)?.why
