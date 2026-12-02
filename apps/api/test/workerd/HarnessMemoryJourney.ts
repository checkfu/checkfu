import { expect } from "vitest"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { codexToolOutputs } from "./FakeOpenAIResponsesServer.ts"
import { aliasOf } from "./HarnessProductMessages.ts"
import type { piSessionHelpers } from "./PiSessionStack.ts"

const path = "/mnt/memory/runtime-handoff/note.md"
const writtenByDeepSeek = "Saved on DeepSeek. Café ✓\nKeep this exact text.\n"
const writtenByCodex = "Updated on Codex. 東京 ✓\nSame Checkfu Memory Store.\n"
const readCall = "call_read_runtime_memory"
const writeCall = "call_update_runtime_memory"
const updateReply = "Read the saved Memory and replaced it."
export const memoryUpdatePrompt = "Read the Checkfu Memory from the previous runtime and update it."

export const memorySeedCall = {
	prompt: "Save a note in the Checkfu Memory Store before changing runtimes.",
	tool: "write",
	id: "toolu_seed_runtime_memory",
	input: { path, content: writtenByDeepSeek },
	reply: (result: string) =>
		result.includes("note.md") ? "Memory saved." : `Unexpected Memory write: ${result}`,
}

export const codexMemoryAnswer = (request: RecordedOpenAIRequest): FakeOpenAIAction => {
	const input = request.body.input
	const calls = Array.isArray(input)
		? input.filter(
				(item: unknown) =>
					typeof item === "object" &&
					item !== null &&
					"type" in item &&
					(item.type === "function_call" || item.type === "function_call_output"),
			)
		: []
	process.stderr.write("MEMORY_WIRE " + JSON.stringify(calls) + "\n")
	const read = codexToolOutputs(request, readCall).at(-1)
	const write = codexToolOutputs(request, writeCall).at(-1)
	if (read !== undefined && !read.includes("Saved on DeepSeek. Café ✓")) {
		return { kind: "reply", text: `The stored Memory was missing from the tool result: ${read}` }
	}
	if (write !== undefined) {
		return {
			kind: "reply",
			text: write.includes("note.md") ? updateReply : `Unexpected Memory write: ${write}`,
		}
	}
	const step =
		read === undefined
			? { tool: "read", id: readCall, input: { path } }
			: {
					tool: "write",
					id: writeCall,
					input: { path, content: writtenByCodex },
				}
	const name = request.toolNames.find((tool) => aliasOf(tool) === step.tool)
	return name === undefined
		? { kind: "reply", text: `Runtime did not offer ${step.tool}.` }
		: { kind: "tool_call", name, callId: step.id, arguments: step.input }
}

export const verifyMemoryContinuity = async (
	{ apiJson, createResource, replyAfterTurn, storedMemories }: ReturnType<typeof piSessionHelpers>,
	models: { readonly deepseek: string; readonly codex: string },
) => {
	const store = await createResource("/v1/memory_stores", { name: "Runtime handoff" })
	const agent = await createResource("/v1/agents", {
		name: "Memory handoff agent",
		harness: "deepseek",
		model: models.deepseek,
	})
	const environment = await createResource("/v1/environments", { name: "Memory handoff" })
	const mount = { type: "memory_store", memory_store_id: store.id, access: "read_write" }
	const session = await createResource("/v1/sessions", {
		agent: agent.id,
		environment_id: environment.id,
		resources: [mount],
	})
	expect(await replyAfterTurn(session.id, memorySeedCall.prompt, 1)).toBe("Memory saved.")
	await expect.poll(() => storedMemories(store.id)).toEqual({ "/note.md": writtenByDeepSeek })

	const selected = await apiJson(`/v1/sessions/${session.id}/runtime`, {
		method: "POST",
		body: { harness: "codex", model: models.codex },
	})
	expect(selected).toMatchObject({
		status: 200,
		body: {
			id: session.id,
			agent: { id: agent.id, harness: "deepseek", version: 1 },
			environment_id: environment.id,
			runtime: { harness: "codex", model: { id: models.codex } },
			resources: [expect.objectContaining(mount)],
		},
	})
	expect(await replyAfterTurn(session.id, memoryUpdatePrompt, 2)).toBe(updateReply)
	await expect.poll(() => storedMemories(store.id)).toEqual({ "/note.md": writtenByCodex })
}
