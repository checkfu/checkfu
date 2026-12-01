import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { importInputSchema } from "../../apps/mcp/src/GeneratedRuntime.ts"
import { GENERATED_TOOLS } from "../../apps/mcp/src/generated/Tools.ts"

it("accepts the documented Agent create arguments through the published MCP schema", () => {
	const guide = readFileSync(new URL("../../apps/docs/reference/mcp.mdx", import.meta.url), "utf8")
	const tools = guide.split("\n## Tools\n")[1]?.split("\n## ")[0]
	const [, name, sample] =
		tools?.match(/call `([a-z]+_[a-zA-Z]+)` with these arguments\.\s*```json\n([\s\S]*?)\n```/u) ??
		[]
	assert.ok(
		name && sample,
		"The Tools section must show the named create tool and its JSON arguments.",
	)
	const tool = GENERATED_TOOLS.find((entry) => entry.name === name)
	assert.ok(tool, "The named tool must have a published descriptor.")
	expect({ method: tool.method, path: tool.path }).toEqual({ method: "POST", path: "/v1/agents" })
	const args = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(sample)
	const validate = Schema.decodeUnknownSync(importInputSchema(tool.inputSchema))
	const options = { onExcessProperty: "error" } as const

	expect(validate(args, options)).toEqual(args)
	expect(() =>
		validate(
			{
				...args,
				path: { agent_id: "agent_example" },
				query: { limit: 10 },
			},
			options,
		),
	).toThrow("Expected no excess property")
})
