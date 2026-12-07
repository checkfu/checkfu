import { describe, expect, it } from "vitest"
import { toolPage } from "../src/pages/ConnectionCheck.ts"

const tools = [
	{ name: "list_issues", description: "List open issues in a repository." },
	{ name: "create_issue", description: "Open a new issue." },
	{ name: "get_file", description: "Read a FILE from a repository." },
]

describe("tool filter", () => {
	it("keeps tools whose name or description holds every word, in catalog order", () => {
		expect(toolPage(tools, "  Issue  ", 0, 10).items.map(({ name }) => name)).toEqual([
			"list_issues",
			"create_issue",
		])
		expect(toolPage(tools, "repository file", 0, 10).items.map(({ name }) => name)).toEqual([
			"get_file",
		])
		expect(toolPage(tools, "issue file", 0, 10).total).toBe(0)
	})

	it("lists everything for an empty search and pages through it", () => {
		expect(toolPage(tools, "", 0, 2)).toMatchObject({ total: 3, nextOffset: 2 })
		expect(toolPage(tools, "", 2, 2)).toMatchObject({
			items: [tools[2]],
			total: 3,
			nextOffset: null,
		})
	})
})
