import { expect, it, vi } from "vitest"
import { withCustomModelTool } from "../src/Harness/CustomModelTool.ts"
import type { HarnessToolHost } from "../src/Harness/HarnessTools.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

it("keeps a stored Agent tool in control of its name on recovered managed turns", async () => {
	const declaration = {
		name: "checkfu_generate_text",
		description: "Ask this application's author for prepared text.",
		parameters: { type: "object" },
	} as const
	const request: HarnessTurnRequest = {
		harness: "custom",
		operationId: "turn:1",
		turn: 1,
		provider: "custom",
		modelId: "checkfu/openai/gpt-4o-mini",
		system: null,
		text: "Prepare the text.",
		unpublishedOperationIds: [],
	}
	const recovered = {
		...request,
		operationId: "turn:2",
		turn: 2,
		tools: JSON.stringify([
			{
				type: "custom",
				name: declaration.name,
				description: declaration.description,
				input_schema: declaration.parameters,
			},
		]),
	}
	const outcome = {
		kind: "paused",
		action: {
			tool_use_id: "tu_2_1",
			awaits: "result",
			name: declaration.name,
			mcp_server_name: "",
			input: { prompt: "Prepare the text." },
		},
	} as const
	const host = {
		list: async (input) => (input === recovered ? [declaration] : []),
		call: vi.fn(async () => outcome),
	} satisfies HarnessToolHost
	const actions = { invoke: vi.fn() }
	const tools = withCustomModelTool({
		tools: host,
		actions,
		config: { env: {} },
		selection: { provider: "openai", id: "gpt-4o-mini" },
		session: "sess_00000000000000000000000000000000",
		receipts: { begin: async () => {}, settle: async () => {} },
	})
	const signal = new AbortController().signal
	expect(await tools.list(request, signal)).toEqual([
		expect.objectContaining({ name: declaration.name }),
	])
	expect(await tools.list(recovered, signal)).toEqual([declaration])
	const call = { id: "prepare", name: declaration.name, arguments: outcome.action.input }
	expect(await tools.call(recovered, call, signal)).toEqual(outcome)
	expect(host.call).toHaveBeenCalledExactlyOnceWith(recovered, call, signal)
	expect(actions.invoke).not.toHaveBeenCalled()
})
