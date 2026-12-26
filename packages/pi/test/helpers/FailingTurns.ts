import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import { expect } from "vitest"
import { runPiDurableTurn } from "../../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../../src/Testing/PiMemory.ts"
import type { InMemoryStorage } from "../../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../../src/Testing/PiModels.ts"

export const HISTORY = 26

type Messages = TranscriptContext["messages"]

/**
 * A provider that refuses what is longer than `window`. `broken` breaks off every answer, `reads` asks for that many
 * large files first, `readsAtOnce` of them in one answer.
 */
export const makeProvider = () => {
	const provider = {
		broken: false,
		onBroken: () => {},
		beforeSummary: () => Promise.resolve(),
		/** What the next answers are, before `reads` and `broken` decide: `empty` ones are cut off with no text. */
		script: new Array<"reads" | "empty" | "ok">(),
		onScripted: (_left: number) => Promise.resolve(),
		reads: 0,
		readsAtOnce: 1,
		window: Number.POSITIVE_INFINITY,
	}
	const summaries: Array<string> = []
	const answered: Array<string> = []
	const contexts: Array<Messages> = []
	const models = makeScriptedPiModels(async (model, context) => {
		const body = JSON.stringify(context.messages)
		const reply = makeAssistantReply(model, null, "ok", 10, 1)
		const failed = (errorMessage: string) => ({
			...reply,
			content: [],
			stopReason: "error" as const,
			errorMessage,
		})
		if (body.length > provider.window) {
			return failed("400 Your input exceeds the context window of this model.")
		}
		if (body.includes("<conversation>")) {
			const summary = `summary-${summaries.push(body)}.`
			await provider.beforeSummary()
			return makeAssistantReply(model, null, summary, 10, 1)
		}
		answered.push(body)
		contexts.push(context.messages)
		const scripted = provider.script.shift()
		if (scripted !== undefined) {
			await provider.onScripted(provider.script.length)
		}
		if (scripted === "empty") {
			return { ...reply, content: [], stopReason: "length" as const }
		}
		if (scripted === "ok") {
			return reply
		}
		if (scripted === "reads" || provider.reads > 0) {
			provider.reads = Math.max(0, provider.reads - 1)
			return {
				...reply,
				stopReason: "toolUse",
				content: [
					{ type: "thinking" as const, thinking: "Look.", thinkingSignature: "signed-thought" },
					...Array.from({ length: provider.readsAtOnce }, (_, index) => ({
						type: "toolCall" as const,
						id: `tc_${answered.length}_${index}`,
						name: "read_file",
						arguments: {},
					})),
				],
			}
		}
		if (provider.broken) {
			provider.onBroken()
			return failed("terminated")
		}
		return reply
	})
	return { provider, summaries, answered, contexts, models }
}

type Provider = ReturnType<typeof makeProvider>

interface Progress {
	readonly turn: number
	readonly unpublished: ReadonlyArray<string>
}

/** The session object over `storage`, going on after `progress`. */
export const openSession = async (
	{ models }: Provider,
	storage?: InMemoryStorage,
	progress: Progress = { turn: 0, unpublished: [] },
) => {
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.read",
			tools: [
				defineTool({
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: {} },
					callers: ["model"],
					replay: "safe",
					execute: async () => ({
						output: [
							{ type: "text", text: `failed-turn-file ${"f".repeat(45_000)}` },
							{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
						],
					}),
				}),
			],
		}),
	)
	const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
		model: (name, modelId) => models.getModel(name, modelId),
		...(storage === undefined ? {} : { storage }),
	})
	let { turn, unpublished } = progress
	return {
		backend,
		progress: (): Progress => ({ turn, unpublished }),
		send: async (text: string) => {
			turn++
			const operationId = `turn:${turn}`
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId,
					unpublishedOperationIds: unpublished,
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text,
				}),
			)
			unpublished = outcome.ok === true ? [] : [...unpublished, operationId]
			return outcome.ok
		},
		close: () => backend.close(),
	}
}

/** A session whose history fills the model's window: not even a short message fits any more. */
export const setUp = async (storage?: InMemoryStorage) => {
	const provider = makeProvider()
	const session = await openSession(provider, storage)
	for (let index = 1; index <= HISTORY; index++) {
		expect(await session.send(`published-${index}. ${"x".repeat(15_000)}`)).toBe(true)
	}
	expect(provider.summaries).toHaveLength(0)
	provider.provider.window = provider.answered.at(-1)?.length ?? 0
	return { ...provider, ...session }
}

export const count = (text: string | undefined, part: string): number =>
	(text ?? "").split(part).length - 1
