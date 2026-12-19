import { expect, it } from "vitest"
import { namedOptions } from "../src/option-labels.ts"

it("adds the id to every option whose name another option shares, whatever else its label says", () => {
	expect(
		namedOptions([
			{ id: "agent_a", label: "Support v1 (fake/fake-1)", name: "Support" },
			{ id: "agent_b", label: "Support v4 (fake/fake-1)", name: "Support" },
			{ id: "agent_c", label: "Triage v2 (fake/fake-1)", name: "Triage" },
		]),
	).toEqual([
		{ id: "agent_a", label: "Support v1 (fake/fake-1) · agent_a" },
		{ id: "agent_b", label: "Support v4 (fake/fake-1) · agent_b" },
		{ id: "agent_c", label: "Triage v2 (fake/fake-1)" },
	])
})

it("tells options apart by their whole label when they have no name", () => {
	expect(
		namedOptions([
			{ id: "env_a", label: "default" },
			{ id: "env_b", label: "default" },
			{ id: "env_c", label: "other" },
		]),
	).toEqual([
		{ id: "env_a", label: "default · env_a" },
		{ id: "env_b", label: "default · env_b" },
		{ id: "env_c", label: "other" },
	])
})
