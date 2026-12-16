import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { CreateAgentBody } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { findMatchingOperation, makeCodeModeMcp } from "../../apps/mcp/src/CodeMode.ts"
import { GENERATED_TOOLS } from "../../apps/mcp/src/generated/Tools.ts"

it("accepts the documented Agent create arguments through the Code Mode MCP surface", async () => {
	const guide = readFileSync(new URL("../../apps/docs/reference/mcp.mdx", import.meta.url), "utf8")
	const sample = guide.split("```json create-agent.json\n")[1]?.split("\n```")[0]
	assert.ok(sample, "reference/mcp.mdx must include the create-agent.json execute_write example.")
	const args = Schema.decodeSync(
		Schema.fromJsonString(
			Schema.Struct({
				endpoints: Schema.Array(Schema.Struct({ method: Schema.String, path: Schema.String })),
				calls: Schema.Array(
					Schema.Struct({
						method: Schema.String,
						path: Schema.String,
						body: Schema.Json,
						idempotency_key: Schema.optionalKey(Schema.String),
					}),
				),
			}),
		),
	)(sample)
	const executed: Array<{ method: string; path: string; body: unknown }> = []
	const mcp = makeCodeModeMcp(GENERATED_TOOLS, async (call) => {
		executed.push({ method: call.method, path: call.path, body: call.body })
		return { status: 201, body: { id: "agent_fixture" } }
	})
	const results = await mcp.executeWrite(args)
	expect(results).toHaveLength(1)
	expect(executed).toHaveLength(1)
	const [call] = executed
	assert.ok(call)
	const matched = findMatchingOperation(GENERATED_TOOLS, call.method, call.path)
	assert.ok(matched, "The documented call must match a published API descriptor.")
	expect({ method: matched.method, path: matched.path }).toEqual({
		method: "POST",
		path: "/v1/agents",
	})
	const validate = Schema.decodeUnknownSync(CreateAgentBody)
	expect(() => validate(call.body, { onExcessProperty: "error" })).not.toThrow()
})
