import { readFileSync } from "node:fs"
import { EvalGrader } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"

const read = (path: string) =>
	readFileSync(new URL(`../../apps/docs/${path}`, import.meta.url), "utf8")

it("documents evals on a concepts page in the navigation, naming every grader", () => {
	expect(read("docs.json")).toContain('"concepts/evals"')
	const page = read("concepts/evals.mdx")
	for (const route of ["/v1/eval_sets", "/v1/eval_runs", "/compare?with="]) {
		expect(page, route).toContain(route)
	}
	const graders = EvalGrader.members.map((member) => member.fields.type.literal)
	expect(graders.length).toBeGreaterThan(0)
	for (const grader of graders) {
		expect(page, grader).toContain(`| \`${grader}\``)
	}
})

it("says how to answer an MCP server that asks the person for input", () => {
	const section = read("concepts/tools.mdx").split("### A server that asks the person for input")[1]
	expect(section).toBeDefined()
	const body = (section ?? "").split("\n### ")[0] ?? ""
	for (const term of [
		"input_requests",
		"mcp_server_name",
		"user.custom_tool_result",
		'"decline"',
	]) {
		expect(body, term).toContain(term)
	}
})
