import type { AssistantMessage, Context } from "@earendil-works/pi-ai"
import { CodemodeSandbox } from "@earendil-works/pi-codemode"
import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it } from "vitest"
import { loadToolSurface } from "../src/Pi/Codemode.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import type { InMemoryStorage } from "../src/Testing/PiMemory.ts"
import { makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const TURN = {
	operationId: "turn:1",
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text: "Save it, then order it.",
}

const SCRIPT = [
	'await tools.save({ path: "report.md" });',
	'await tools.refuse({ id: 7 }).catch(() => "refused");',
	'await tools.order({ item: "paper" }).catch(() => "unknown");',
	'return "all done";',
].join("\n")

const withToolSurface = await loadToolSurface()

/** Stores a script's start as the code mode version before this one did, and counts the starts it changed. */
const asEarlierVersion = (storage: InMemoryStorage) => {
	const commit = storage.commit.bind(storage)
	const seeded = { starts: 0 }
	storage.commit = (batches, receive, context) =>
		commit(
			batches.map((batch) =>
				batch.map((write) => {
					const stored = JSON.stringify(write)
					const earlier = stored.replace('"version":3,"startedAt"', '"version":2,"startedAt"')
					if (earlier === stored) {
						return write
					}
					seeded.starts += 1
					return JSON.parse(earlier) as typeof write
				}),
			),
			receive,
			context,
		)
	return seeded
}

const sandboxes: Array<CodemodeSandbox> = []

/** Cuts a script while its third call runs, and gives what the model reads once the session is open again. */
const afterCut = async (cut: {
	readonly version?: "earlier"
	readonly sandbox?: "changed"
}): Promise<{ readonly text: string; readonly ran: ReadonlyArray<string> }> => {
	const ran: Array<string> = []
	let ordered = () => {}
	const ordering = new Promise<void>((resolve) => {
		ordered = resolve
	})
	const contexts: Array<Context["messages"]> = []
	const models = makeScriptedPiModels((model, { messages }) => {
		contexts.push([...messages])
		const first = contexts.length === 1
		const reply: AssistantMessage = {
			role: "assistant",
			content: [
				first
					? { type: "toolCall", id: "call_script", name: "codemode", arguments: { code: SCRIPT } }
					: { type: "text", text: "Done." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: first ? "toolUse" : "stop",
			timestamp: 2,
		}
		return Promise.resolve(reply)
	})
	const registryOn = (sandbox: CodemodeSandbox) => {
		sandboxes.push(sandbox)
		const parameters = { type: "object", properties: {} } as const
		const tools = defineExtension({
			name: "test.shop",
			tools: [
				defineTool({
					name: "save",
					description: "Saves a file.",
					parameters,
					execute: () => {
						ran.push("save")
						return Promise.resolve({ output: [{ type: "text", text: "saved" }] })
					},
				}),
				defineTool({
					name: "refuse",
					description: "Refuses.",
					parameters,
					execute: () => {
						ran.push("refuse")
						return Promise.reject(new Error("no such id"))
					},
				}),
				defineTool({
					name: "order",
					description: "Orders an item.",
					parameters,
					execute: () => {
						ran.push("order")
						ordered()
						return new Promise<never>(() => {})
					},
				}),
			],
		})
		const registry = createCheckfuRegistry()
		for (const extension of withToolSurface(sandbox, [tools])) {
			registry.install(extension)
		}
		return registry
	}

	const before = await createInMemoryPiDurableBackend(models, 1, registryOn(new CodemodeSandbox()))
	const seeded = cut.version === "earlier" ? asEarlierVersion(before.storage) : undefined
	void Effect.runPromise(runPiDurableTurn(before, TURN)).catch(() => {})
	await ordering
	before.retire()
	expect(seeded?.starts ?? 1).toBe(1)

	const sandbox = new CodemodeSandbox()
	if (cut.sandbox === "changed") {
		const start = sandbox.start.bind(sandbox)
		sandbox.start = (code, options) =>
			start(code, { ...options, onStarted: () => options.onStarted?.("another build") })
	}
	const reopened = await createInMemoryPiDurableBackend(models, 1, registryOn(sandbox), undefined, {
		storage: before.storage,
	})
	try {
		expect(await Effect.runPromise(runPiDurableTurn(reopened, TURN))).toMatchObject({ ok: true })
	} finally {
		await reopened.close()
	}
	const result = contexts[1]?.filter((message) => message.role === "toolResult").at(-1)
	return {
		text: (result?.content ?? [])
			.flatMap((item) => (item.type === "text" ? [item.text] : []))
			.join("\n"),
		ran,
	}
}

describe("a script that cannot go on after the session was opened again", () => {
	afterEach(async () => {
		await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.close()))
	})

	it.each([
		[{ version: "earlier" }, "it started under code mode version 2, this is 3"],
		[{ sandbox: "changed" }, "the sandbox changed since it started"],
	] as const)("names the calls it had made (%o)", async (cut, reason) => {
		const { text, ran } = await afterCut(cut)
		expect(text).toContain(reason)
		expect(text).toContain('- finished: save({"path":"report.md"})')
		expect(text).toContain('- failed: refuse({"id":7})')
		expect(text).toContain('- outcome unknown: order({"item":"paper"})')
		expect(text).toContain("Do not repeat a finished call")
		expect(ran).toEqual(["save", "refuse", "order"])
	})

	it("leaves the result alone when the script did go on", async () => {
		const { text, ran } = await afterCut({})
		expect(text).toContain("all done")
		expect(text).not.toContain("had already made")
		expect(ran).toEqual(["save", "refuse", "order"])
	})
})
