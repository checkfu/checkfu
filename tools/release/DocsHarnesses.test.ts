import { readFileSync } from "node:fs"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
const section = (text: string, heading: string) =>
	text.split(`## ${heading}\n`)[1]?.split("\n## ")[0] ?? ""

it("documents the supported Pi Agent runtime in the repository overview and agent concept doc", () => {
	const readme = read("README.md")
	const runtime = section(read("apps/docs/concepts/agents.mdx"), "Runtime")
	expect(AGENT_HARNESSES).toEqual(["pi"])
	expect(readme).toContain("Pi Durable")
	for (const harness of AGENT_HARNESSES) {
		expect(runtime).toContain(`"${harness}"`)
	}
})
