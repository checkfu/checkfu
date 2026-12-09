import { readFileSync } from "node:fs"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
const section = (text: string, heading: string) =>
	text.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? ""

it("makes every supported Agent harness discoverable from the repository overview", () => {
	const overview = section(read("README.md"), "Agent harnesses")
	const reference = section(read("apps/docs/concepts/agents.mdx"), "Harnesses")
	const listed = AGENT_HARNESSES.filter((harness) =>
		overview.split("\n").some((line) => line.startsWith(`| \`${harness}\``)),
	)
	expect(listed).toHaveLength(AGENT_HARNESSES.length - 2)
	expect(overview).toContain(
		"Two choices in the [Agent harness reference](apps/docs/concepts/agents.mdx#harnesses)",
	)
	for (const harness of AGENT_HARNESSES) {
		expect(reference).toContain(`\`${harness}\``)
	}
	expect(overview).toContain("Session sandbox container")
})
