import { AutomationToolNode } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { emptyMcpDraft, mcpDraftOf, mcpNodeOf } from "../src/pages/WorkflowMcpEditor.ts"

it("restores selected MCP argument fields after a workflow document round trip", () => {
	const node = mcpNodeOf({
		...emptyMcpDraft,
		url: "https://mcp.example.com/mcp",
		name: "echo",
		credential: { vault_id: `vlt_${"a".repeat(24)}`, credential_id: `vcrd_${"b".repeat(24)}` },
		argumentFields: { text: ["string"], count: ["integer"], value: [] },
	})
	if (node === undefined) {
		throw new Error("Expected an MCP node")
	}
	const saved = Schema.decodeSync(Schema.fromJsonString(AutomationToolNode))(JSON.stringify(node))
	if (saved.target.type !== "mcp") {
		throw new Error("Expected an MCP target")
	}
	expect(mcpDraftOf({ ...saved, target: saved.target })).toMatchObject({
		argumentFields: { text: ["string"], count: ["integer"], value: [] },
	})
})
