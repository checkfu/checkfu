import { describe, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { CUSTOM_PROVIDERS_ENV, WIRE_FORMATS } from "@checkfu/pi-providers/catalog"
import { PiTurnExecutor } from "../src/Pi/PiDurableHarness.ts"
import { makeAssistantReply, makePiDurableTestLayer, TEST_API_KEY } from "./helpers/ApiHarness.ts"
import { scriptedToolUsage, turnExecutorContract } from "./TurnExecutorContract.ts"
import type { ExecutorFactory, ModelMove, Seen } from "./TurnExecutorContract.ts"

type Message = { readonly role: string; readonly content: unknown }

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.map((part: { readonly type?: string; readonly text?: string }) =>
						part.type === "text" ? (part.text ?? "") : "",
					)
					.join("")
			: ""

const seenIn = (messages: ReadonlyArray<Message>): Seen => {
	const last = messages.at(-1)
	const dialogue = messages.flatMap<Seen["dialogue"][number]>(({ role, content }) =>
		role === "user" || role === "assistant" ? [{ role, text: textOf(content) }] : [],
	)
	const prompt = dialogue.findLast((message) => message.role === "user")
	return {
		dialogue,
		prompt: prompt?.text ?? "",
		toolResult: last?.role === "toolResult" ? textOf(last.content) : null,
	}
}

const untilAborted = (signal: AbortSignal | undefined) => {
	if (signal === undefined) {
		throw new Error("The held model requires an abort signal.")
	}
	if (signal.aborted) {
		return Promise.resolve()
	}
	return new Promise<void>((resolve) => {
		signal.addEventListener("abort", () => resolve(), { once: true })
	})
}

const model = { provider: "scripted", modelId: "scripted-dialogue" }

const piExecutor: ExecutorFactory = {
	model,
	make: (script) =>
		Effect.gen(function* () {
			let calls = 0
			let holding = false
			let holdReleased = false
			const pi = makePiDurableTestLayer(
				async (model, context, signal) => {
					calls += 1
					const move: ModelMove = script(seenIn(context.messages))
					if ("hold" in move) {
						const released = untilAborted(signal)
						holding = true
						await released
						holdReleased = true
						return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
					}
					if ("call" in move) {
						return {
							...makeAssistantReply(
								model,
								null,
								"",
								scriptedToolUsage.input,
								scriptedToolUsage.output,
							),
							content: [
								{
									type: "toolCall",
									id: move.call.id,
									name: move.call.name,
									arguments: { ...move.call.input },
								},
							],
							stopReason: "toolUse",
						}
					}
					return makeAssistantReply(model, null, move.reply, 1, 1)
				},
				{
					mcpTools: [],
					env: {
						CHECKFU_API_KEY: TEST_API_KEY,
						[CUSTOM_PROVIDERS_ENV]: JSON.stringify({
							[model.provider]: {
								name: "Scripted",
								format: WIRE_FORMATS[0],
								base_url: "https://model.example.test/v1",
								api_key_env: "CHECKFU_PROVIDER_SECRET_SCRIPTED_API_KEY",
								default_model: model.modelId,
							},
						}),
						CHECKFU_PROVIDER_SECRET_SCRIPTED_API_KEY: "scripted-test",
					},
				},
			)
			yield* Effect.addFinalizer(() => Effect.promise(() => pi.closeAll()))
			const context = yield* Layer.build(pi.executorLayer)
			return {
				executor: Context.get(context, PiTurnExecutor),
				modelCalls: () => calls,
				holding: () => holding,
				holdReleased: () => holdReleased,
			}
		}).pipe(Effect.orDie),
}

describe("the Pi turn executor keeps the turn executor contract", () => {
	it.live.each(turnExecutorContract.map((clause, index) => ({ ...clause, index })))(
		"$name",
		({ check, index }) => Effect.scoped(check(piExecutor, `contract-${index}`)),
		30_000,
	)
})
