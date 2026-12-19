import { readFileSync } from "node:fs"
import { CredentialSend } from "@checkfu/sdk/CredentialTarget"
import { expect, it } from "vitest"

// Each row of the vaults guide's send rule table names the fields its rule takes. They must be the
// fields the API accepts, or a reader who copies a row is refused.

const guide = readFileSync(new URL("../../apps/docs/concepts/vaults.mdx", import.meta.url), "utf8")

const documentedRules = () =>
	[...guide.matchAll(/^\| `(\w+)`\s+\| `\{ type: "\1",? ?([^`]*)\}`/gmu)].map(([, type, rest]) => ({
		type: type ?? "",
		fields: (rest ?? "")
			.split(",")
			.map((field) => field.trim().split(":")[0]?.replace(/\?$/u, "").trim() ?? "")
			.filter((field) => field.length > 0),
	}))

it("names, for each send rule in the vaults guide, only fields the API accepts", () => {
	const accepted = new Map<string, ReadonlySet<string>>(
		CredentialSend.members.map((member) => [
			member.fields.type.literal,
			new Set(Object.keys(member.fields)),
		]),
	)
	const rules = documentedRules()
	expect(rules.map(({ type }) => type).toSorted()).toEqual([...accepted.keys()].toSorted())
	for (const { type, fields } of rules) {
		for (const field of fields) {
			expect(accepted.get(type)?.has(field), `${type}.${field}`).toBe(true)
		}
	}
})
