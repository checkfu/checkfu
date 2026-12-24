import { expect, it } from "vitest"
import { agentProjectDefinition, canonicalProjectJson, lockedProjectJson } from "../src/Project.ts"

it("matches the hash an earlier release saved for an unchanged agent", () => {
	const { kind, body } = agentProjectDefinition({ name: "Reporter", model: "fixture-model" })
	expect(lockedProjectJson({ kind, body })).toBe(
		canonicalProjectJson({ kind, body: { ...body, harness: "pi" } }),
	)
	expect(lockedProjectJson({ kind, body })).toBe(
		'{"body":{"description":null,"harness":"pi","model":{"id":"fixture-model"},"name":"Reporter","system":null},"kind":"agent"}',
	)
})
