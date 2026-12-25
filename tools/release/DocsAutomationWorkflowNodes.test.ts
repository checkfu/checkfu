import { readFileSync } from "node:fs"
import { AutomationNode } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"

// Each row of the workflow reference's control-flow table names the fields its node takes. A field
// named outside parentheses must be a top-level field of that node type, or a reader who copies the
// row is refused.

const reference = readFileSync(
	new URL("../../apps/docs/reference/automation-workflows.mdx", import.meta.url),
	"utf8",
)

const withoutAsides = (cell: string): string => {
	let text = cell
	for (let before = ""; before !== text;) {
		before = text
		text = text.replaceAll(/\([^()]*\)/gu, "")
	}
	return text
}

const documentedNodes = () => {
	const table = reference.slice(
		reference.indexOf("| Node "),
		reference.indexOf("\n\n", reference.indexOf("| Node ")),
	)
	return [...table.matchAll(/^\| `(\w+)`\s*\| (.*?) \|/gmu)].map(([, type, cell]) => ({
		type: type ?? "",
		fields: [...withoutAsides(cell ?? "").matchAll(/`([a-z_]+)\??(?::[^`]*)?`/gu)].map(
			([, field]) => field ?? "",
		),
	}))
}

it("names, for each node in the workflow reference's control-flow table, only fields the API accepts", () => {
	const accepted = new Map<string, Set<string>>()
	for (const member of AutomationNode.members) {
		const fields = accepted.get(member.fields.type.literal) ?? new Set<string>()
		for (const field of Object.keys(member.fields)) {
			fields.add(field)
		}
		accepted.set(member.fields.type.literal, fields)
	}
	const nodes = documentedNodes()
	expect(nodes.map(({ type }) => type)).toContain("decide")
	for (const { type, fields } of nodes) {
		expect(accepted.has(type), type).toBe(true)
		for (const field of fields) {
			expect(accepted.get(type)?.has(field), `${type}.${field}`).toBe(true)
		}
	}
})

it("names every node type the API accepts in the workflow reference", () => {
	for (const member of AutomationNode.members) {
		const type = member.fields.type.literal
		const mentions = [`\n| \`${type}\` `, `\n### \`${type}\`\n`, `\`type: ${type}\``]
		expect(
			mentions.some((mention) => reference.includes(mention)),
			type,
		).toBe(true)
	}
})
