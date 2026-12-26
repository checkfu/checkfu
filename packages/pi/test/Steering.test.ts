import type { TranscriptContext } from "@earendil-works/pi-ai"
import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { expect, it } from "vitest"
import { actionsExtension, customToolsExtension } from "../src/Pi/PiActions.ts"
import { runPiDurableTurn, steerPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { exportPiContext } from "../src/Pi/PiTurnHistory.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const deferred = () => {
	let resolve = () => {}
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

const turn = (operationId: string, text: string) => ({
	operationId,
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text,
})

it("places a message sent mid-turn before the turn's next model call", async () => {
	const firstCall = deferred()
	const release = deferred()
	const prompts: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		prompts.push(extractLastUserText(context))
		if (prompts.length === 1) {
			firstCall.resolve()
			await release.promise
			return {
				...makeAssistantReply(model, null, "", 10, 5),
				content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
				stopReason: "toolUse",
			}
		}
		return makeAssistantReply(model, null, `Answered: ${extractLastUserText(context)}`, 10, 5)
	})
	const backend = await createInMemoryPiDurableBackend(models)
	try {
		const running = Effect.runPromise(runPiDurableTurn(backend, turn("turn:1", "Find the report")))
		await firstCall.promise
		expect(
			await Effect.runPromise(
				steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
			),
		).toBe("steered")
		release.resolve()
		const outcome = await running
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Answered: Only the March one" } })
		expect(prompts).toEqual(["Find the report", "Only the March one"])
	} finally {
		await backend.close()
	}
})

const texts = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? []
			: [
					`${message.role}: ${
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					}`,
				],
	)

// Pi answers a message that came after the run's last model call in a run of its own. The turn ends that run,
// whether it is still calling the model or has already answered.
it.each(["while Pi is answering it", "after Pi has answered it"] as const)(
	"keeps its own answer and leaves a message that came after its last model call to the next turn, %s",
	async (when) => {
		const firstCall = deferred()
		const release = deferred()
		let nextTurn = false
		const contexts: Array<ReadonlyArray<string>> = []
		const models = makeScriptedPiModels(async (model, context) => {
			contexts.push(texts(context))
			if (contexts.length === 1) {
				firstCall.resolve()
				await release.promise
				return makeAssistantReply(model, null, "Here is the report.", 10, 5)
			}
			if (!nextTurn) {
				if (when === "while Pi is answering it") {
					await new Promise(() => {})
				}
				return makeAssistantReply(model, null, "An answer nobody is shown.", 20, 7)
			}
			return makeAssistantReply(model, null, "Here is the March report.", 30, 9)
		})
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const running = Effect.runPromise(
				runPiDurableTurn(backend, turn("turn:1", "Find the report")),
			)
			await firstCall.promise
			expect(
				await Effect.runPromise(
					steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
				),
			).toBe("steered")
			// Holding the lock the turn ends its steers under lets Pi finish answering the message first.
			const answered =
				when === "after Pi has answered it"
					? Effect.runPromise(
							backend.withLock(Effect.promise(() => backend.wait("turn:1:steer:a"))),
						)
					: undefined
			release.resolve()
			expect(await answered).toEqual(
				when === "after Pi has answered it" ? { status: "done" } : undefined,
			)
			expect(await running).toMatchObject({
				ok: true,
				reply: { text: "Here is the report.", late_steers: ["turn:1:steer:a"] },
			})
			expect(
				await Effect.runPromise(steerPiDurableTurn(backend, "turn:1", "turn:1:steer:b", "Thanks")),
			).toBe("idle")

			nextTurn = true
			const next = await Effect.runPromise(
				runPiDurableTurn(backend, { ...turn("turn:2", "Only the March one"), turn: 2 }),
			)
			expect(next).toMatchObject({ ok: true, reply: { text: "Here is the March report." } })
			expect(next).not.toHaveProperty("reply.late_steers")
			expect(contexts.at(-1)).toEqual([
				"user: Find the report",
				"assistant: Here is the report.",
				"user: Only the March one",
			])
		} finally {
			await backend.close()
		}
	},
)

/** A turn that Pi aborted while a message handed to it still waits, as a restart in the middle of an interrupt leaves it. */
const abortedWithWaitingSteer = async () => {
	const firstCall = deferred()
	const contexts: Array<ReadonlyArray<string>> = []
	const models = makeScriptedPiModels(async (model, context, signal) => {
		contexts.push(texts(context))
		if (contexts.length === 1) {
			await new Promise<void>((resolve) => {
				signal?.addEventListener("abort", () => resolve(), { once: true })
				firstCall.resolve()
			})
			return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" }
		}
		return makeAssistantReply(model, null, "Here is the March report.", 30, 9)
	})
	const backend = await createInMemoryPiDurableBackend(models)
	const watching = Effect.runFork(runPiDurableTurn(backend, turn("turn:1", "Find the report")))
	await firstCall.promise
	await Effect.runPromise(
		steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
	)
	await Effect.runPromise(Fiber.interrupt(watching))
	await Effect.runPromise(backend.abort("turn:1"))
	await backend.wait("turn:1")
	return { backend, contexts }
}

it.each([false, true])(
	"reads a message once after the turn it was handed to was aborted (forked in between: %s)",
	async (forked) => {
		const { backend, contexts } = await abortedWithWaitingSteer()
		try {
			if (forked) {
				expect(
					await Effect.runPromise(
						exportPiContext(backend, { turn: 1, unpublishedOperationIds: ["turn:1"] }),
					),
				).toBeNull()
				expect(await backend.wait("turn:1:steer:a")).toMatchObject({ status: "unanswered" })
			}
			const next = await Effect.runPromise(
				runPiDurableTurn(backend, {
					...turn("turn:2", "Only the March one"),
					turn: 2,
					unpublishedOperationIds: ["turn:1"],
				}),
			)
			expect(next).toMatchObject({ ok: true, reply: { text: "Here is the March report." } })
			expect(contexts.slice(1)).toEqual([["user: Only the March one"]])
		} finally {
			await backend.close()
		}
	},
)

it("starts the next turn while Pi still answers a message of a turn whose answer nobody took", async () => {
	const firstCall = deferred()
	const release = deferred()
	const ownRun = deferred()
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.lookup",
			tools: [
				defineTool({
					name: "lookup",
					description: "Takes a while to stop",
					parameters: { type: "object", properties: {} },
					callers: ["model"],
					replay: "safe",
					execute: async (_input, _api, { abortSignal }) => {
						await new Promise<void>((resolve) => {
							abortSignal?.addEventListener("abort", () => setTimeout(resolve, 100), { once: true })
							ownRun.resolve()
						})
						return { output: [{ type: "text", text: "stopped" }] }
					},
				}),
			],
		}),
	)
	const contexts: Array<ReadonlyArray<string>> = []
	const models = makeScriptedPiModels(async (model, context) => {
		contexts.push(texts(context))
		if (contexts.length === 1) {
			firstCall.resolve()
			await release.promise
			return makeAssistantReply(model, null, "Here is the report.", 10, 5)
		}
		if (contexts.length === 2) {
			return {
				...makeAssistantReply(model, null, "", 10, 5),
				content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
				stopReason: "toolUse",
			}
		}
		return makeAssistantReply(model, null, "Here is the March report.", 30, 9)
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, registry)
	try {
		const watching = Effect.runFork(runPiDurableTurn(backend, turn("turn:1", "Find the report")))
		await firstCall.promise
		await Effect.runPromise(
			steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
		)
		await Effect.runPromise(Fiber.interrupt(watching))
		release.resolve()
		await ownRun.promise

		const next = await Effect.runPromise(
			runPiDurableTurn(backend, {
				...turn("turn:2", "Only the March one"),
				turn: 2,
				unpublishedOperationIds: ["turn:1"],
			}),
		)
		expect(next).toMatchObject({ ok: true, reply: { text: "Here is the March report." } })
		expect(contexts.slice(2)).toEqual([["system: ", "user: Only the March one"]])
	} finally {
		await backend.close()
	}
})

// Ending a turn aborts it first and the messages it had not taken in after it. A next turn or a copy can come between.
it.each([
	"in the same object",
	"after the object restarted",
	"when its context is copied first",
] as const)(
	"does not answer a message of a turn that was cut off before its messages were ended, %s",
	async (where) => {
		const firstCall = deferred()
		const release = deferred()
		const contexts: Array<ReadonlyArray<string>> = []
		const models = makeScriptedPiModels(async (model, context) => {
			contexts.push(texts(context))
			if (contexts.length === 1) {
				firstCall.resolve()
				await release.promise
				return {
					...makeAssistantReply(model, null, "", 10, 5),
					content: [{ type: "toolCall", id: "call_ask", name: "ask_human", arguments: {} }],
					stopReason: "toolUse",
				}
			}
			return makeAssistantReply(model, null, "Here is the March report.", 30, 9)
		})
		const registry = () => {
			const installed = createCheckfuRegistry()
			installed.install(
				customToolsExtension([
					{
						type: "custom",
						name: "ask_human",
						description: "Asks a person.",
						input_schema: { type: "object", properties: {} },
					},
				]),
			)
			installed.install(
				actionsExtension(
					() => undefined,
					undefined,
					(name) => name === "ask_human",
				),
			)
			return installed
		}
		const first = await createInMemoryPiDurableBackend(models, 1, registry())
		const running = Effect.runPromise(runPiDurableTurn(first, turn("turn:1", "Find the report")))
		await firstCall.promise
		await Effect.runPromise(
			steerPiDurableTurn(first, "turn:1", "turn:1:steer:a", "Only the March one"),
		)
		release.resolve()
		expect(await running).toMatchObject({ ok: "paused" })
		await Effect.runPromise(first.abort("turn:1"))
		expect(await first.wait("turn:1")).toMatchObject({ status: "unanswered" })
		if (where === "after the object restarted") {
			first.retire()
		}
		const backend =
			where === "after the object restarted"
				? await createInMemoryPiDurableBackend(models, 1, registry(), undefined, {
						storage: first.storage,
					})
				: first
		try {
			if (where === "when its context is copied first") {
				await Effect.runPromise(
					exportPiContext(backend, { turn: 1, unpublishedOperationIds: ["turn:1"] }),
				)
			}
			const next = await Effect.runPromise(
				runPiDurableTurn(backend, { ...turn("turn:2", "Only the March one"), turn: 2 }),
			)
			expect(next).toMatchObject({ ok: true, reply: { text: "Here is the March report." } })
			expect(
				contexts.slice(1).map((read) => read.filter((text) => text.startsWith("user: "))),
			).toEqual([["user: Only the March one"]])
		} finally {
			await backend.close()
		}
	},
)
