import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

it("refuses a turn whose tools it cannot read, and runs the next one", async () => {
	let requests = 0
	const models = makeScriptedPiModels(async (model) => {
		requests += 1
		return makeAssistantReply(model, null, "Done.", 1, 1)
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, undefined, () => true, {
		model: (provider, modelId) => models.getModel(provider, modelId),
	})
	const run = (turn: number, tools: string) =>
		Effect.runPromise(
			runPiDurableTurn(backend, {
				operationId: `tools:${turn}`,
				unpublishedOperationIds: [],
				turn,
				provider: "openai",
				modelId: "gpt-4o-mini",
				system: "",
				text: "Look up the title.",
				tools,
			}),
		)
	try {
		expect(await run(1, '[{"type":"from_the_next_release"}]')).toMatchObject({
			ok: false,
			error: { _tag: "TurnFailed", error_type: "agent_tools_unreadable", terminal: false },
		})
		expect(requests).toBe(0)
		expect(await run(2, "[]")).toMatchObject({ ok: true })
		expect(requests).toBe(1)
	} finally {
		await backend.close()
	}
})
