import { describe, expect, it } from "vitest"
import { rosterSection } from "../src/Harness/SubagentPrompt.ts"

describe("the subagents prompt", () => {
	it("tells the in-turn subagent tool, which shares the workspace, apart from subagent sessions on their own copy", () => {
		const section = rosterSection({ maxConcurrent: 2 })
		expect(section).toContain(
			"The subagent tool runs a self-contained task within this turn and returns the subagent's final answer as the tool result. These subagents share your workspace.",
		)
		expect(section).toContain(
			"subagent_start starts a subagent as a session of its own, with your agent or the listed agent you name, on its own copy of the workspace as you last saved it.",
		)
		expect(section).toContain(
			"subagent_read, subagent_message, subagent_wait, subagent_stop, subagent_list",
		)
	})
})
