import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { CaseName } from "./ToolContract.ts"

const longCall = "a call over 16,384 characters ends the turn until harnesses#84 ships"

export const gaps: ReadonlyArray<{
	readonly harness: AgentHarness
	readonly case: CaseName
	readonly why: string
}> = [
	{ harness: "codex", case: "long-script", why: longCall },
	{ harness: "claude-code", case: "long-script", why: longCall },
	{ harness: "antigravity", case: "long-script", why: longCall },
	{ harness: "grok-build", case: "long-script", why: longCall },
	{
		harness: "opencode",
		case: "slow-restart",
		why: "a call cut off by a restart is reported as aborted, without the may-have-run warning or a tool event",
	},
	{
		harness: "antigravity",
		case: "large-no-codemode",
		why: "with code mode off the model is offered only 140 of the 500 connector tools, so later tools cannot be reached",
	},
	{
		harness: "deepseek",
		case: "slow-restart",
		why: "a restart during a call ends the turn as interrupted instead of telling the model",
	},
]

export const gapOf = (harness: AgentHarness, name: CaseName) =>
	gaps.find((gap) => gap.harness === harness && gap.case === name)?.why
