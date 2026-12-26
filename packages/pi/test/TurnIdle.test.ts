import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import {
	abortPiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
	TurnIdleTimeoutMs,
} from "../src/Pi/PiDurableEngine.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const turn = {
	operationId: "turn:1",
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text: "Start",
}

const silent = (started?: () => void) =>
	makeScriptedPiModels(async (model, _, signal) => {
		await new Promise<void>((resolve) => {
			signal?.addEventListener("abort", () => resolve())
			started?.()
		})
		return { ...makeAssistantReply(model, null, "", 1, 1), stopReason: "aborted" }
	})

it("settles a silent turn once with its idle reason, even when observed after reopening", async () => {
	const models = silent()
	const backend = await createInMemoryPiDurableBackend(models, 1)
	const expected = {
		ok: false,
		error: { _tag: "TurnFailed", terminal: false, error_type: "turn_idle_timeout" },
	}
	try {
		const result = await Effect.runPromise(
			runPiDurableTurn(backend, turn).pipe(Effect.provideService(TurnIdleTimeoutMs, 200)),
		)
		expect(result).toMatchObject(expected)
	} finally {
		backend.retire()
	}
	const reopened = await createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
		storage: backend.storage,
	})
	try {
		expect(
			await Effect.runPromise(recoverPiDurableTurn(reopened, turn.operationId, 1)),
		).toMatchObject(expected)
	} finally {
		await reopened.close()
	}
})

it.each([1, 601_000])(
	"recovers a silent request after %i ms offline without sending it again",
	async (elapsed) => {
		const started = Promise.withResolvers<void>()
		const before = await createInMemoryPiDurableBackend(
			silent(started.resolve),
			1,
			undefined,
			undefined,
			{ now: () => 0 },
		)
		void Effect.runPromise(runPiDurableTurn(before, turn)).catch(() => {})
		await started.promise
		before.retire()
		let repeated = false
		const reopened = await createInMemoryPiDurableBackend(
			silent(() => {
				repeated = true
			}),
			1,
			undefined,
			undefined,
			{ storage: before.storage, now: () => elapsed },
		)
		try {
			const outcome = await Effect.runPromise(recoverPiDurableTurn(reopened, turn.operationId, 1))
			expect(outcome).toMatchObject({
				ok: false,
				error:
					elapsed > 600_000
						? { _tag: "TurnFailed", error_type: "turn_idle_timeout" }
						: { _tag: "TurnInterrupted" },
			})
			expect(repeated).toBe(false)
		} finally {
			await reopened.close()
		}
	},
)

it("does not turn a user interrupt into an idle timeout", async () => {
	const started = Promise.withResolvers<void>()
	const backend = await createInMemoryPiDurableBackend(silent(started.resolve))
	try {
		const result = Effect.runPromise(runPiDurableTurn(backend, turn))
		await started.promise
		await Effect.runPromise(abortPiDurableTurn(backend, turn.operationId))
		expect(await result).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
	} finally {
		await backend.close()
	}
})

it("lets a tool with buffered output run past the idle window", async () => {
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.buffered",
			tools: [
				defineTool({
					name: "build",
					description: "Compile",
					parameters: { type: "object", properties: {} },
					callers: ["model"],
					replay: "safe",
					execute: async () => {
						await new Promise<void>((resolve) => {
							setTimeout(resolve, 1600)
						})
						return { output: [{ type: "text", text: "Built" }] }
					},
				}),
			],
		}),
	)
	let requested = false
	const models = makeScriptedPiModels(async (model) => {
		const reply = makeAssistantReply(model, null, "Finished", 1, 1)
		if (requested) {
			return reply
		}
		requested = true
		return {
			...reply,
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "call_1", name: "build", arguments: {} }],
		}
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, registry)
	try {
		const result = await Effect.runPromise(
			runPiDurableTurn(backend, turn).pipe(Effect.provideService(TurnIdleTimeoutMs, 200)),
		)
		expect(result).toMatchObject({ ok: true, reply: { text: "Finished" } })
	} finally {
		await backend.close()
	}
})
