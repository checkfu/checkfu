import { describe, expect, it } from "vitest"
import { rosterSection } from "../src/Harness/SubagentPrompt.ts"

describe("the subagents prompt", () => {
	it("describes subagent sessions on their own copy, with a copy of the agent or a listed one", () => {
		const section = rosterSection({
			maxConcurrent: 2,
			agents: [
				{
					name: "reader",
					description: "Reads notes.",
					system: "",
					provider: "openai",
					modelId: "gpt-4o-mini",
				},
			],
		})
		expect(section).toContain(
			"subagent_start starts a subagent as a session of its own, with your agent or the listed agent you name, on its own copy of the workspace as you last saved it.",
		)
		expect(section).toContain(
			"subagent_read, subagent_message, subagent_wait, subagent_stop, subagent_list",
		)
		expect(section).toContain("- reader: Reads notes.")
		expect(section).not.toContain("within this turn")
	})
})
