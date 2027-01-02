import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { actionsExtension } from "../src/Pi/PiActions.ts"
import {
	answerPiDurableCall,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const INPUT_SCHEMA = {
	type: "object",
	properties: { text: { type: "string" } },
	required: ["text"],
}

/** A turn that asked before posting "draft"; `gate` is what the tool's rule says from then on. */
const askedToPost = async () => {
	const posted: Array<string> = []
	const contexts: Array<string> = []
	const gate = { rule: "ask" as "ask" | "allow" | "refuse" }
	const models = makeScriptedPiModels((model, context) => {
		contexts.push(JSON.stringify(context.messages))
		const reply = makeAssistantReply(model, null, "", 1, 1)
		return Promise.resolve(
			contexts.length > 1
				? makeAssistantReply(model, null, "Done.", 1, 1)
				: {
						...reply,
						stopReason: "toolUse" as const,
						content: [
							{ type: "toolCall" as const, id: "tc_1", name: "post", arguments: { text: "draft" } },
						],
					},
		)
	})
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.post",
			tools: [
				defineTool({
					name: "post",
					description: "Post a message",
					parameters: INPUT_SCHEMA,
					callers: ["model"],
					execute: (args) => {
						posted.push((args as { readonly text: string }).text)
						return Promise.resolve({ output: [{ type: "text", text: "posted" }] })
					},
				}),
			],
		}),
	)
	registry.install(
		actionsExtension(
			() => ({
				server: "social",
				tool: "post",
				permission: gate.rule === "allow" ? "allow" : "ask",
				inputSchema: INPUT_SCHEMA,
			}),
			undefined,
			undefined,
			() => (gate.rule === "refuse" ? { approvals: "refuse", custom_tools: "refuse" } : undefined),
		),
	)
	const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
		model: (provider, modelId) => models.getModel(provider, modelId),
	})
	const paused = await Effect.runPromise(
		runPiDurableTurn(backend, {
			operationId: "op:1",
			unpublishedOperationIds: [],
			turn: 1,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text: "Post it",
		}),
	)
	const call = paused.ok === "paused" ? paused.calls[0] : undefined
	if (call === undefined) {
		throw new Error("The call did not wait for an answer.")
	}
	const answer = () =>
		Effect.runPromise(
			answerPiDurableCall(backend, call.tool_use_id, {
				type: "confirmation",
				allow: true,
				deny_message: "",
				edited_input: { text: "corrected" },
			}),
		)
	const settle = () => Effect.runPromise(recoverPiDurableTurn(backend, "op:1"))
	return { call, gate, posted, contexts, answer, settle, close: () => backend.close() }
}

it("parks a call with its input schema and runs it once with the changed input", async () => {
	const turn = await askedToPost()
	try {
		expect(turn.call).toMatchObject({ input: { text: "draft" }, input_schema: INPUT_SCHEMA })
		await turn.answer()
		await turn.answer()
		expect(await turn.settle()).toMatchObject({ ok: true })
		expect(turn.posted).toEqual(["corrected"])
		expect(turn.contexts.at(-1)).toContain("approved this call with a changed input")
	} finally {
		await turn.close()
	}
})

it("runs the changed input, never the original, when the tool no longer asks by then", async () => {
	const turn = await askedToPost()
	try {
		turn.gate.rule = "allow"
		await turn.answer()
		await turn.settle()
		expect(turn.posted).toEqual(["corrected"])
	} finally {
		await turn.close()
	}
})

it("does not run a changed call that the rules refuse by then", async () => {
	const turn = await askedToPost()
	try {
		turn.gate.rule = "refuse"
		await turn.answer()
		await turn.settle()
		expect(turn.posted).toEqual([])
	} finally {
		await turn.close()
	}
})
