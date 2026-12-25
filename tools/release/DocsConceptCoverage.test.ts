import { readdir, readFile } from "node:fs/promises"
import { MAX_PENDING_USER_MESSAGES, MAX_SCHEDULED_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { BudgetMetric, MAX_HANDOFF_TOOLS } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"

const page = (path: string) => readFile(new URL(`../../apps/docs/${path}`, import.meta.url), "utf8")

it("lists every budget metric in the Budgets page's field table", async () => {
	const row = (await page("concepts/budgets.mdx"))
		.split("\n")
		.find((line) => line.startsWith("| `metric`"))
	for (const metric of BudgetMetric.literals) {
		expect(row).toContain(`\`${metric}\``)
	}
})

it("states the queue's length from the limit the API enforces", async () => {
	const row = (await page("reference/limits.mdx"))
		.split("\n")
		.find((line) => line.startsWith("| Queued messages during a turn"))
	expect(row?.split("|")[2]?.trim().split(" ")[0]).toBe(String(MAX_PENDING_USER_MESSAGES))
})

it("describes scheduled messages, history imports, handoff tools and messaging an agent where their neighbours are", async () => {
	const sessions = await page("concepts/sessions.mdx")
	expect(sessions).toContain("### Schedule a message")
	expect(sessions).toContain(`at most ${MAX_SCHEDULED_USER_MESSAGES} scheduled messages`)
	expect(sessions).toContain("`POST /v1/sessions/{id}/import-history`")
	const agents = await page("concepts/agents.mdx")
	expect(agents).toContain(`**\`handoff_tools\`** (up to ${MAX_HANDOFF_TOOLS} tool names`)
	expect(agents).toContain("## Message an agent")
	expect(agents).toContain("`POST /v1/agents/{agent_id}/message")
})

it("says a subagent Session's parent link is Checkfu's alone and that it is archived with its parent", async () => {
	const agents = await page("concepts/agents.mdx")
	expect(agents).toContain("`GET /v1/sessions?metadata=parent_session_id=<id>`")
	expect(agents).toContain("Checkfu alone writes that key")
	expect(agents).toContain("Archiving or deleting the parent archives its subagent Sessions")
})

// A new name ships with kernel files, which cannot change the docs in the same pull request. Until its row
// follows, the release note that ships with it has to name it.
it("lists only names GET /v1/capabilities can answer, and explains each of them", async () => {
	const source = await readFile(
		new URL("../../apps/api/src/Http/Capabilities.ts", import.meta.url),
		"utf8",
	)
	const names = Array.from(
		source.matchAll(/(?:^\t|\[)"([a-z_]+)"|, "([a-z_]+)"\]/gmu),
		(match) => match[1] ?? match[2],
	)
	const section = (await page("reference/http-api.mdx")).split("## What a server can do")[1] ?? ""
	const listed = Array.from(section.matchAll(/^\| `([a-z_]+)`/gmu), (match) => match[1])
	expect(listed).toContain("workspace_write")
	expect(names).toEqual(expect.arrayContaining(listed))
	const directory = new URL("../../release-notes/", import.meta.url)
	const notes = await Promise.all(
		(await readdir(directory)).map((file) => readFile(new URL(file, directory), "utf8")),
	)
	const unexplained = names.filter(
		(name) => !listed.includes(name) && !notes.some((note) => note.includes(`\`${name}\``)),
	)
	expect(unexplained).toEqual([])
})
