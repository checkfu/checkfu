import { expect } from "vitest"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { codexToolOutputs } from "./FakeOpenAIResponsesServer.ts"
import { adaptDeclaredToolCall, aliasOf } from "./HarnessProductMessages.ts"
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
	const declared = Array.isArray(request.body["tools"])
		? request.body["tools"].flatMap((tool: unknown) =>
				typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string"
					? [
							{
								name: tool.name,
								properties:
									"parameters" in tool &&
									typeof tool.parameters === "object" &&
									tool.parameters !== null &&
									"properties" in tool.parameters &&
									typeof tool.parameters.properties === "object" &&
									tool.parameters.properties !== null
										? (tool.parameters.properties as Record<string, never>)
										: undefined,
							},
						]
					: [],
			)
		: []
	const adapted = adaptDeclaredToolCall(declared, step.tool, step.input, true, true)
	const fallback = request.toolNames.find((tool) => aliasOf(tool) === step.tool)
	return adapted === undefined && fallback === undefined
		? { kind: "reply", text: `Runtime did not offer ${step.tool}.` }
		: {
				kind: "tool_call",
				name: adapted?.tool ?? fallback ?? step.tool,
				callId: step.id,
				arguments: adapted?.input ?? step.input,
			}
}

export const verifyMemoryContinuity = async (
	{
		apiJson,
		createResource,
		listAllEvents,
		replyAfterTurn,
		storedMemories,
	}: ReturnType<typeof piSessionHelpers>,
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

	const priorSeq = (await listAllEvents(session.id)).at(-1)?.seq ?? 0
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
	const events = (await listAllEvents(session.id)).filter(({ seq }) => seq > priorSeq)
	const uses = events.filter(({ type }) => type === "agent.tool_use")
	expect(uses.length).toBeGreaterThanOrEqual(2)
	const results = events.filter(({ type }) => type === "agent.tool_result")
	expect(results).toMatchObject(uses.map(({ tool_use_id }) => ({ tool_use_id, is_error: false })))
	expect(
		results.some((result) =>
			(result.content?.map(({ text }) => text).join("") ?? "").includes(
				writtenByDeepSeek.trimEnd(),
			),
		),
	).toBe(true)
}
