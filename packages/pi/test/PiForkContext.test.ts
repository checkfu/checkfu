import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import type { ConversationCut } from "../src/Harness/TurnContract.ts"
import { PI_HARNESS_SETTINGS } from "../src/Pi/PiContextBudget.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import {
	InheritedContextLimit,
	changePiContext,
	exportPiContext,
	importPiContext,
} from "../src/Pi/PiTurnHistory.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import type { InMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const texts = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "toolResult" || message.role === "system"
			? []
			: [
					`${message.role}: ${
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					}`,
				],
	)

const conversations = () => {
	const contexts: Array<ReadonlyArray<string>> = []
	const models = makeScriptedPiModels((model, context) => {
		const shown = texts(context)
		contexts.push(shown)
		return Promise.resolve(
			makeAssistantReply(model, null, `Reply to ${shown.at(-1)?.slice("user: ".length)}`, 10, 5),
		)
	})
	const opened: Array<InMemoryPiDurableBackend> = []
	return {
		contexts,
		open: async () => {
			const backend = await createInMemoryPiDurableBackend(models)
			opened.push(backend)
			return backend
		},
		close: () => Promise.all(opened.map((backend) => backend.close())),
	}
}

const ask = (
	backend: InMemoryPiDurableBackend,
	turn: number,
	text: string,
	unpublishedOperationIds: ReadonlyArray<string> = [],
) =>
	Effect.runPromise(
		runPiDurableTurn(backend, {
			operationId: `turn:${turn}`,
			unpublishedOperationIds,
			turn,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		}),
	)

const fork = async (
	source: InMemoryPiDurableBackend,
	target: InMemoryPiDurableBackend,
	cut: ConversationCut,
	limit?: number,
): Promise<boolean> => {
	const messages = await Effect.runPromise(
		limit === undefined
			? exportPiContext(source, cut)
			: exportPiContext(source, cut).pipe(Effect.provideService(InheritedContextLimit, limit)),
	)
	if (messages === null) {
		return false
	}
	await Effect.runPromise(importPiContext(target, cut.turn, messages))
	return true
}

it("starts a fork from everything its source's model had seen", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The code word is heron")
		await ask(source, 2, "The colour is teal")
		const target = await world.open()
		expect(await fork(source, target, { turn: 2, unpublishedOperationIds: [] })).toBe(true)

		await ask(target, 3, "What is the code word?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The code word is heron",
			"assistant: Reply to The code word is heron",
			"user: The colour is teal",
			"assistant: Reply to The colour is teal",
			"user: What is the code word?",
		])
		// The source goes on without what the fork was asked.
		await ask(source, 3, "And the shape?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The code word is heron",
			"assistant: Reply to The code word is heron",
			"user: The colour is teal",
			"assistant: Reply to The colour is teal",
			"user: And the shape?",
		])
	} finally {
		await world.close()
	}
})

it("leaves the turns after the cut out of a fork taken at an earlier turn", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		await ask(source, 2, "The hill is Schiehallion")
		await ask(source, 3, "The loch is Rannoch")
		const target = await world.open()
		expect(await fork(source, target, { turn: 1, unpublishedOperationIds: [] })).toBe(true)

		await ask(target, 2, "Which river?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The river is the Tay",
			"assistant: Reply to The river is the Tay",
			"user: Which river?",
		])
	} finally {
		await world.close()
	}
})

it("leaves out a turn whose answer the source never published", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		await ask(source, 2, "Forget this one")
		const target = await world.open()
		expect(await fork(source, target, { turn: 2, unpublishedOperationIds: ["turn:2"] })).toBe(true)

		await ask(target, 3, "Which river?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The river is the Tay",
			"assistant: Reply to The river is the Tay",
			"user: Which river?",
		])
		// The source's own next turn leaves it out the same way.
		await ask(source, 3, "Which river?", ["turn:2"])
		expect(world.contexts.at(-1)).toEqual(world.contexts.at(-2))
	} finally {
		await world.close()
	}
})

it("hands over an empty context after a reset without a summary", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		expect(await Effect.runPromise(changePiContext(source, { _tag: "Reset" }))).toBe("changed")
		const target = await world.open()
		expect(await fork(source, target, { turn: 1, unpublishedOperationIds: [] })).toBe(true)
		await ask(target, 2, "Which river?")
		expect(world.contexts.at(-1)).toEqual(["user: Which river?"])
	} finally {
		await world.close()
	}
})

it("hands over a compacted context as its summary and what came after", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		await ask(source, 2, "The hill is Schiehallion")
		const pi = await source.pi()
		const root = await pi.root(BACKGROUND_CONTEXT)
		await root.configure(
			{ compaction: { ...PI_HARNESS_SETTINGS.compaction, keepRecentTokens: 1 } },
			BACKGROUND_CONTEXT,
		)
		await pi.waitForTask(await root.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT)
		await ask(source, 3, "The loch is Rannoch")
		const compacted = world.contexts.at(-1) ?? []
		expect(compacted.join("\n")).not.toContain("user: The river is the Tay")
		const target = await world.open()
		expect(await fork(source, target, { turn: 3, unpublishedOperationIds: [] })).toBe(true)

		await ask(target, 4, "Which loch?")
		expect(world.contexts.at(-1)).toEqual([
			...compacted,
			"assistant: Reply to The loch is Rannoch",
			"user: Which loch?",
		])
	} finally {
		await world.close()
	}
})

it("writes the history once, and not again from the published turns", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		const target = await world.open()
		const cut = { turn: 1, unpublishedOperationIds: [] }
		expect(await fork(source, target, cut)).toBe(true)
		expect(await fork(source, target, cut)).toBe(true)

		await Effect.runPromise(
			runPiDurableTurn(target, {
				operationId: "turn:2",
				unpublishedOperationIds: [],
				turn: 2,
				provider: "openai",
				modelId: "gpt-4o-mini",
				system: null,
				text: "Which river?",
				published: [{ turn: 1, user: "The river is the Tay", assistant: "Published reply" }],
			}),
		)
		expect(world.contexts.at(-1)).toEqual([
			"user: The river is the Tay",
			"assistant: Reply to The river is the Tay",
			"user: Which river?",
		])
	} finally {
		await world.close()
	}
})

it("hands over nothing for a cut before the history a conversation was started from", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		await ask(source, 2, "The hill is Schiehallion")
		const first = await world.open()
		expect(await fork(source, first, { turn: 2, unpublishedOperationIds: [] })).toBe(true)
		await ask(first, 3, "The loch is Rannoch")

		const early = await world.open()
		expect(await fork(first, early, { turn: 1, unpublishedOperationIds: [] })).toBe(false)
		const exact = await world.open()
		expect(await fork(first, exact, { turn: 2, unpublishedOperationIds: [] })).toBe(true)
		await ask(exact, 3, "Which hill?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The river is the Tay",
			"assistant: Reply to The river is the Tay",
			"user: The hill is Schiehallion",
			"assistant: Reply to The hill is Schiehallion",
			"user: Which hill?",
		])
	} finally {
		await world.close()
	}
})

it("hands over nothing from a conversation with no turns", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		const target = await world.open()
		expect(await fork(source, target, { turn: 0, unpublishedOperationIds: [] })).toBe(false)
	} finally {
		await world.close()
	}
})

it("hands over only the newest turns that fit the size limit", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		const second = "B".repeat(2000)
		const third = "C".repeat(2000)
		await ask(source, 1, "A".repeat(2000))
		await ask(source, 2, second)
		await ask(source, 3, third)
		const target = await world.open()
		const cut = { turn: 3, unpublishedOperationIds: [] }
		expect(await fork(source, target, cut, 9000)).toBe(true)

		await ask(target, 4, "Which letters?")
		expect(world.contexts.at(-1)).toEqual([
			"user: [Earlier messages of this conversation are no longer available.]",
			`user: ${second}`,
			`assistant: Reply to ${second}`,
			`user: ${third}`,
			`assistant: Reply to ${third}`,
			"user: Which letters?",
		])
	} finally {
		await world.close()
	}
})

it("holds its source's history once when an earlier version had written a part of it", async () => {
	const world = conversations()
	try {
		const source = await world.open()
		await ask(source, 1, "The river is the Tay")
		await ask(source, 2, "The hill is Schiehallion")
		const messages = await Effect.runPromise(
			exportPiContext(source, { turn: 2, unpublishedOperationIds: [] }),
		)
		const target = await world.open()
		const conversation = await (await target.pi()).root(BACKGROUND_CONTEXT)
		const begun = await conversation.submit(
			{
				type: "write",
				requestId: "checkfu:published-history:0",
				entry: { kind: "checkfu.published-history", model: messages?.slice(0, 2) ?? [] },
			},
			BACKGROUND_CONTEXT,
		)
		await begun.wait(BACKGROUND_CONTEXT)
		await Effect.runPromise(importPiContext(target, 2, messages ?? []))

		await ask(target, 3, "Which river?")
		expect(world.contexts.at(-1)).toEqual([
			"user: The river is the Tay",
			"assistant: Reply to The river is the Tay",
			"user: The hill is Schiehallion",
			"assistant: Reply to The hill is Schiehallion",
			"user: Which river?",
		])
	} finally {
		await world.close()
	}
})

it.each(["fork", "reset", "compact"] as const)(
	"leads the request with the session's system messages after a %s, when the agent has no prompt",
	async (change) => {
		const leading: Array<unknown> = []
		const models = makeScriptedPiModels((model, context) => {
			if (!JSON.stringify(context.messages).includes("<conversation>")) {
				leading.push(context.messages.filter((message) => message.role === "system"))
			}
			return Promise.resolve(makeAssistantReply(model, null, "ok", 10, 5))
		})
		const source = await createInMemoryPiDurableBackend(models)
		const target = await createInMemoryPiDurableBackend(models)
		const send = (backend: InMemoryPiDurableBackend, turn: number, systemContext: string) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `turn:${turn}`,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					systemContext,
					text: `Question ${turn} ${"x".repeat(15_000)}`,
				}),
			)
		const instructions = (content: string) => ({
			role: "system",
			content,
			timestamp: expect.any(Number),
		})
		try {
			for (let turn = 1; turn <= 8; turn++) {
				await send(source, turn, "Answer in French")
			}
			expect(leading.at(-1)).toEqual([instructions("Answer in French")])
			if (change === "fork") {
				expect(await fork(source, target, { turn: 8, unpublishedOperationIds: [] })).toBe(true)
			} else {
				expect(
					await Effect.runPromise(
						changePiContext(
							source,
							change === "reset" ? { _tag: "Reset", summary: "Start here." } : { _tag: "Compact" },
						),
					),
				).toBe("changed")
			}
			const changed = change === "fork" ? target : source
			await send(changed, 9, "Answer in French")
			expect(leading.at(-1)).toEqual([{ ...instructions("Answer in French"), sections: {} }])
			await send(changed, 10, "Answer in French\n\nAnswer briefly")
			expect(leading.at(-1)).toEqual([
				{ ...instructions("Answer in French\n\nAnswer briefly"), sections: {} },
			])
		} finally {
			await Promise.all([source.close(), target.close()])
		}
	},
)
