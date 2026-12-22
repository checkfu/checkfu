import { expect, it } from "@effect/vitest"
import { parseAgentDefinition } from "../src/Document.ts"

it("rejects blank model IDs in YAML before applying an Agent", () => {
	for (const id of ["   ", "\t", ""]) {
		expect(() => parseAgentDefinition(`name: Bob\nmodel: ${JSON.stringify(id)}\n`)).toThrow(
			/model/iu,
		)
	}
	expect(parseAgentDefinition("name: Bob\nmodel: o3\n").model).toBe("o3")
})
